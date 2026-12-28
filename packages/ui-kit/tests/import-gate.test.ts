import { describe, expect, test } from "bun:test";
import { holdImport, importArrived, stopImport, type ImportGates } from "./visual/import-gate.ts";

type Handler = (route: {
  request(): { url(): string };
  fulfill(answer: { headers: Record<string, string> }): Promise<void>;
  continue(): Promise<void>;
}) => Promise<void>;
type Resource = { name: string; startTime: number };

/**
 * A page whose route takes effect only after `late` of the document's requests
 * went past it, as `page.route()` can return first (#5921). The command's page
 * functions run here, against the fake document's own fetch and resource
 * timeline.
 */
function fakePage(late: number) {
  let handler: Handler | null = null;
  const asked: string[] = [];
  const continued: string[] = [];
  const loaded: Resource[] = [];
  let observed = () => {};
  let gone = false;

  const request = async (path: string) => {
    const headers = new Headers();
    asked.push(path);
    if (handler && asked.length > late)
      await handler({
        request: () => ({ url: () => `http://localhost${path}` }),
        fulfill: async (answer) => {
          for (const [name, value] of Object.entries(answer.headers)) headers.set(name, value);
        },
        continue: async () => {
          continued.push(path);
        },
      });
    return { headers };
  };
  class Observer {
    constructor(private readonly seen: (list: unknown, observer: Observer) => void) {}
    observe() {
      observed = () => this.seen({ getEntries: () => loaded }, this);
      if (loaded.length > 0) observed();
    }
    disconnect() {
      observed = () => {};
    }
  }
  const evaluate = (run: (argument: string) => unknown, argument: string) => {
    const fakes = { fetch: request, PerformanceObserver: Observer };
    const real = Object.keys(fakes).map(
      (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
    );
    try {
      for (const [name, value] of Object.entries(fakes))
        Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
      return Promise.resolve(run(argument));
    } finally {
      for (const [name, descriptor] of real)
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
    }
  };
  const ctx = {
    page: {
      route: async (_pattern: string, next: Handler) => {
        handler = next;
      },
      unroute: async (_pattern: string, last: Handler) => {
        if (handler === last) handler = null;
      },
    },
    frame: async () => {
      if (gone) throw new Error("the document has gone");
      return { evaluate };
    },
  };
  return {
    ctx: ctx as never,
    key: ctx.page,
    gates: new WeakMap() as ImportGates,
    asked,
    continued,
    request,
    routed: () => handler !== null,
    close: () => (gone = true),
    load: (name: string, startTime: number) => {
      loaded.push({ name: `http://localhost${name}`, startTime });
      observed();
    },
  };
}

const chunk = "/packages/ui-react/src/components/settings/models-tab.tsx";

describe("the import gate (#5921)", () => {
  test("the hold returns only once the document's requests pass through it", async () => {
    const page = fakePage(3);
    const gate = await holdImport(page.ctx, page.gates, "raft", "models-tab");
    expect(page.asked).toEqual(Array(4).fill("/import-gate-check/models-tab.check"));

    // The very next request is held, and it is the only one counted.
    let through = false;
    const loading = page.request(chunk).then(() => (through = true));
    await importArrived(page.ctx, gate);
    expect(gate.requests).toBe(1);
    expect(through).toBe(false);
    await stopImport(page.ctx, page.gates, gate);
    await loading;
    expect(page.routed()).toBe(false);
  });

  test("a hold that never takes effect fails and leaves no route behind", async () => {
    const page = fakePage(Infinity);
    await expect(holdImport(page.ctx, page.gates, "raft", "models-tab")).rejects.toThrow(
      "The import gate never took effect: models-tab would not be held",
    );
    expect(page.routed()).toBe(false);
  });

  test("a hold that fails lets a module request it already holds go on", async () => {
    const page = fakePage(0);
    page.close();
    const holding = holdImport(page.ctx, page.gates, "raft", "models-tab");
    const loading = page.request(chunk);
    await expect(holding).rejects.toThrow("the document has gone");
    expect(page.continued).toEqual([chunk]);
    await loading;
    expect(page.routed()).toBe(false);
    expect(page.gates.has(page.key)).toBe(false);
  });

  test("a page has one gate, and it is there while the hold is still being confirmed", async () => {
    const page = fakePage(0);
    const first = holdImport(page.ctx, page.gates, "raft", "models-tab");
    await expect(holdImport(page.ctx, page.gates, "mast", "models-tab")).rejects.toThrow(
      "An import gate is already installed by raft",
    );
    const pending = page.gates.get(page.key)!;
    expect(pending.owner).toBe("raft");
    expect(await first).toBe(pending);
    await stopImport(page.ctx, page.gates, pending);
    expect(page.routed()).toBe(false);
    expect(page.gates.has(page.key)).toBe(false);
  });

  test("a module that loads past the hold ends the wait and says when it was asked for", async () => {
    const page = fakePage(0);
    const gate = await holdImport(page.ctx, page.gates, "raft", "models-tab");
    const waiting = importArrived(page.ctx, gate);
    page.load("/packages/ui-react/src/components/settings/models-tab-view.tsx", gate.since + 40);
    page.load(`${chunk}?v=1`, gate.since + 51);
    await expect(waiting).rejects.toThrow(
      "The import gate held nothing: models-tab has loaded, requested 51 ms after the hold, past the gate",
    );
    await stopImport(page.ctx, page.gates, gate);
  });

  test("a module nobody asks for ends the wait at its limit", async () => {
    const page = fakePage(0);
    const gate = await holdImport(page.ctx, page.gates, "raft", "models-tab");
    await expect(importArrived(page.ctx, gate, 20)).rejects.toThrow(
      "until: timed out after 20 ms waiting for a request for models-tab",
    );
    await stopImport(page.ctx, page.gates, gate);
  });
});
