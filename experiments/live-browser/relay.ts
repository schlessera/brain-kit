/**
 * Relays one page's DevTools session over an outbound WebSocket (#3124).
 *
 * The page host dials the server, so nothing listens on the page host. On a
 * phone `PageHost` would wrap the app's own WebView socket. Here it wraps
 * desktop Chromium, which says nothing about a WebView.
 */
import type { CDPSession } from "puppeteer-core";

/** Everything the frame, input and executor code sends, and nothing else. */
export const RELAYED = new Set([
  "Page.enable",
  "Page.navigate",
  "Page.getLayoutMetrics",
  "Page.captureScreenshot",
  "Page.startScreencast",
  "Page.stopScreencast",
  "Page.screencastFrameAck",
  "Runtime.evaluate",
  "Input.dispatchMouseEvent",
  "Input.dispatchTouchEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
  "Input.imeSetComposition",
]);
const EVENTS = ["Page.screencastFrame", "Page.frameNavigated", "Page.loadEventFired"] as const;

/** Why the page host refuses a command, or null. */
export function refuseRelayed(method: string, params: { url?: string } = {}): string | null {
  if (!RELAYED.has(method)) return `${method} is not relayed`;
  if (method === "Page.navigate" && !/^https?:\/\//i.test(params.url ?? ""))
    return "Only http and https pages can be opened";
  return null;
}

export class PageHost {
  #socket: WebSocket | null = null;
  #casting = false;
  constructor(
    private readonly page: CDPSession,
    private readonly onLost: () => void = () => {},
  ) {
    for (const event of EVENTS)
      page.on(event as "Page.screencastFrame", (params) => this.#send({ event, params }));
  }

  connect(url: string, token: string): Promise<void> {
    const socket = new WebSocket(url);
    this.#socket = socket;
    socket.onmessage = ({ data }) => void this.#answer(JSON.parse(String(data)));
    socket.onclose = () => void this.#lost(socket);
    return new Promise((resolve, reject) => {
      socket.onopen = () => {
        socket.send(JSON.stringify({ token }));
        resolve();
      };
      socket.onerror = () => reject(new Error("The relay did not connect"));
    });
  }

  close(): void {
    this.#socket?.close();
  }

  #send(message: object): void {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(message));
  }

  async #answer({
    id,
    method,
    params,
  }: {
    id: number;
    method: string;
    params?: { url?: string };
  }): Promise<void> {
    const refusal = refuseRelayed(method, params);
    if (refusal) return this.#send({ id, error: refusal });
    if (method === "Page.startScreencast") this.#casting = true;
    if (method === "Page.stopScreencast") this.#casting = false;
    await this.page.send(method as never, params as never).then(
      (result) => this.#send({ id, result }),
      (error) => this.#send({ id, error: String(error) }),
    );
  }

  /** A lost server leaves no capture running on the page host. */
  async #lost(socket: WebSocket): Promise<void> {
    if (socket !== this.#socket) return;
    this.#socket = null;
    if (this.#casting) await this.page.send("Page.stopScreencast").catch(() => {});
    this.#casting = false;
    this.onLost();
  }
}

/** Server end, with the parts of a `CDPSession` that this experiment uses. */
export class RelayedSession {
  #next = 0;
  #open = true;
  #waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  #listeners = new Map<string, Set<(params: never) => void>>();
  readonly used = new Set<string>();
  constructor(private readonly transmit: (text: string) => void) {}

  get cdp(): CDPSession {
    return this as unknown as CDPSession;
  }

  send(method: string, params?: object): Promise<unknown> {
    if (!this.#open) return Promise.reject(new Error("The page host is disconnected"));
    this.used.add(method);
    const id = ++this.#next;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    this.#waiting.set(id, { resolve, reject });
    this.transmit(JSON.stringify({ id, method, params }));
    return promise;
  }

  on(event: string, listener: (params: never) => void): this {
    this.#listeners.set(event, (this.#listeners.get(event) ?? new Set()).add(listener));
    return this;
  }

  off(event: string, listener: (params: never) => void): this {
    this.#listeners.get(event)?.delete(listener);
    return this;
  }

  receive(text: string): void {
    const message = JSON.parse(text) as {
      id?: number;
      result?: unknown;
      error?: string;
      event?: string;
      params?: never;
    };
    if (message.event)
      for (const listener of this.#listeners.get(message.event) ?? []) listener(message.params!);
    const waiting = message.id === undefined ? undefined : this.#waiting.get(message.id);
    if (!waiting) return;
    this.#waiting.delete(message.id!);
    if (message.error === undefined) waiting.resolve(message.result);
    else waiting.reject(new Error(message.error));
  }

  /** Commands without an answer may have run, so their effect is unknown. */
  disconnected(): number {
    this.#open = false;
    const unknown = this.#waiting.size;
    for (const { reject } of this.#waiting.values())
      reject(new Error("The page host disconnected; the effect is unknown"));
    this.#waiting.clear();
    return unknown;
  }
}
