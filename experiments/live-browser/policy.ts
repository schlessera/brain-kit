/**
 * The 2026-12-30 rulings on browser actions and networking between turns
 * (#3123), as prototypes. Nothing here is product code.
 */
import { createServer, connect, type Socket } from "node:net";
import type { CDPSession } from "puppeteer-core";

/** Who may use the network now. `none` is the time between turns. */
export type Phase = "agent" | "human" | "none";
export interface Write {
  method: string;
  url: string;
  /** Chromium's request id. One request can pause in more than one target. */
  id: string;
}

/** What caused a write. Only `actor` may proceed; a guess is `unknown`. */
export type Cause = "actor" | "background" | "unknown";
export type Attribute = (write: Write, sinceActionMs: number) => Cause;

/**
 * A candidate that was measured and rejected: near an action means caused by
 * it. A page's own timer near a click passes as the click's effect.
 */
export const byTiming =
  (windowMs: number): Attribute =>
  (_write, sinceActionMs) =>
    sinceActionMs <= windowMs ? "actor" : "background";

/**
 * Asks for the agent's writes, passes a person's, and refuses the page's own.
 * Without proof of the cause it refuses, whoever has control.
 */
export class WriteGate {
  #phase: Phase = "none";
  #generation = 0;
  #acting = 0;
  #ended = -Infinity;
  #decided = new Map<string, { generation: number; answer: Promise<boolean> }>();
  readonly refused: Write[] = [];

  constructor(
    private readonly ask: (write: Write) => Promise<boolean>,
    private readonly attribute: Attribute = () => "unknown",
    private readonly now: () => number = () => performance.now(),
  ) {}

  enter(phase: Phase): void {
    this.#phase = phase;
    this.#generation++;
    this.#acting = 0;
    this.#ended = -Infinity;
  }

  /** Runs one action. One that ends after a transition leaves no trace. */
  async act<T>(action: () => Promise<T>): Promise<T> {
    const generation = this.#generation;
    this.#acting++;
    try {
      return await action();
    } finally {
      if (generation === this.#generation) {
        this.#acting--;
        this.#ended = this.now();
      }
    }
  }

  async decide(write: Write): Promise<boolean> {
    const generation = this.#generation;
    let known = this.#decided.get(write.id);
    if (!known) {
      known = { generation, answer: this.#decide(write) };
      this.#decided.set(write.id, known);
    }
    // An answer from before a takeover or turn end is no longer a grant.
    return (
      known.generation === generation && (await known.answer) && generation === this.#generation
    );
  }

  async #decide(write: Write): Promise<boolean> {
    const since = this.#acting > 0 ? 0 : this.now() - this.#ended;
    if (this.#phase !== "none" && this.attribute(write, since) === "actor")
      return this.#phase === "human" || this.ask(write).catch(() => false);
    this.refused.push(write);
    return false;
  }
}

const CONSEQUENTIAL =
  /\b(accept|agree|allow|consent|buy|purchase|order|pay|checkout|subscribe|send|submit|post|publish|share|delete|remove|cancel|erase|discard)\b/i;

/** Null means the label could not be read, which also needs an approval. */
export function labelNeedsApproval(label: string | null): boolean {
  return label === null || CONSEQUENTIAL.test(label);
}

const CONTROLS = new Set(["button", "link", "checkbox", "radio", "switch", "menuitem", "tab"]);
async function labelOf(cdp: CDPSession, node: { backendNodeId: number } | { objectId: string }) {
  const { nodes } = await cdp.send("Accessibility.getPartialAXTree", {
    ...node,
    fetchRelatives: true,
  });
  const byId = new Map(nodes.map((entry) => [entry.nodeId, entry]));
  let at: (typeof nodes)[number] | undefined = nodes[0];
  const own = String(at?.name?.value ?? "");
  while (at && !CONTROLS.has(String(at.role?.value)))
    at = at.parentId ? byId.get(at.parentId) : undefined;
  // A control without a name is unreadable. Plain page area without one is not.
  return at ? String(at.name?.value ?? "") || null : own;
}

/** The visible label under a point, or null when it cannot be read. */
export async function labelAt(cdp: CDPSession, x: number, y: number): Promise<string | null> {
  try {
    const { backendNodeId } = await cdp.send("DOM.getNodeForLocation", {
      x: Math.round(x),
      y: Math.round(y),
    });
    const { node } = await cdp.send("DOM.describeNode", { backendNodeId });
    if (node.nodeName === "IFRAME" || node.nodeName === "CANVAS") return null;
    return await labelOf(cdp, { backendNodeId });
  } catch {
    return null;
  }
}

/** The label of the button that Enter would press in the focused form. */
export async function labelForEnter(cdp: CDPSession): Promise<string | null> {
  try {
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
    });
    const { result } = await cdp.send("Runtime.evaluate", {
      contextId: executionContextId,
      expression: `(()=>{const e=document.activeElement;if(!e||e===document.body)return null;if(e.matches("button,a,input[type=submit]")||e.tagName==="IFRAME")return e;
return [...(e.form?.elements??[])].find(b=>b.type==="submit"||b.type==="image")??null})()`,
    });
    if (!result.objectId) return "";
    if (result.className === "HTMLIFrameElement") return null;
    return await labelOf(cdp, { objectId: result.objectId });
  } catch {
    return null;
  }
}

/**
 * The one proxy address Chromium knows. It forwards to the current turn's or
 * takeover's proxy, and to nothing between them.
 */
export class NetworkGate {
  #target: string | null = null;
  #sockets = new Set<Socket>();
  #server = createServer((client) => {
    if (!this.#target) return void client.destroy();
    const upstream = connect(this.#target);
    for (const socket of [client, upstream]) {
      this.#sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => {
        this.#sockets.delete(socket);
        (socket === client ? upstream : client).destroy();
      });
    }
    client.pipe(upstream).pipe(client);
  });

  listen(): Promise<number> {
    return new Promise((resolve) =>
      this.#server.listen(0, "127.0.0.1", () =>
        resolve((this.#server.address() as { port: number }).port),
      ),
    );
  }

  /** Cuts every open connection, so none outlives the authority it began under. */
  use(socketPath: string | null): void {
    this.#target = socketPath;
    for (const socket of this.#sockets) socket.destroy();
  }

  close(): void {
    this.use(null);
    this.#server.close();
  }
}
