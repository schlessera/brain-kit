/** One browser session: a current page, one viewer and the input lock. */
import type { CDPSession, Page } from "puppeteer-core";
import { launchBrowser, type OwnedBrowser } from "./browser.js";
import { HumanInputDriver, type HumanInput } from "./human-input.js";
import { InputLock, type Outcome, type Refusal } from "./lock.js";
import { encodeFrame, FULL, PageView, type ViewSettings } from "./stream.js";

export const VIEWPORTS = {
  desktop: { width: 1280, height: 800, isMobile: false, hasTouch: false, deviceScaleFactor: 1 },
  mobile: { width: 412, height: 800, isMobile: true, hasTouch: true, deviceScaleFactor: 1 },
} as const;

export type ViewerMessage =
  | { type: "view"; settings: ViewSettings }
  | { type: "drawn" }
  | { type: "clock"; sent: number }
  | { type: "take-over" }
  | { type: "hand-back"; generation: number }
  | { type: "input"; generation: number; id: number; input: HumanInput }
  | { type: "files"; generation: number; paths: string[] }
  | { type: "dialog"; generation: number; accept: boolean };

export interface Viewer {
  id: string;
  send(data: string | Uint8Array<ArrayBuffer>): void;
}

export class LiveSession {
  readonly lock = new InputLock();
  #page!: Page;
  #cdp!: CDPSession;
  #driver!: HumanInputDriver;
  #view: PageView | null = null;
  #settings: ViewSettings = FULL;
  #viewer: Viewer | null = null;
  #fileInput: number | undefined;
  #queue: Promise<unknown> = Promise.resolve();

  private constructor(
    readonly owned: OwnedBrowser,
    readonly viewport: (typeof VIEWPORTS)[keyof typeof VIEWPORTS],
  ) {}

  static async open(
    url: string,
    viewport: keyof typeof VIEWPORTS = "desktop",
  ): Promise<LiveSession> {
    const session = new LiveSession(await launchBrowser(), VIEWPORTS[viewport]);
    await session.#show(await session.owned.browser.newPage());
    await session.#page.goto(url);
    return session;
  }

  get page() {
    return this.#page;
  }
  get cdp() {
    return this.#cdp;
  }
  get counts() {
    return this.#view?.counts;
  }

  /** Moves the view and input to a page, including a popup the page opened. */
  async #show(page: Page): Promise<void> {
    await this.#view?.stop();
    await this.#driver?.release().catch(() => {});
    this.#page = page;
    await page.setViewport({ ...this.viewport });
    this.#cdp = await page.createCDPSession();
    this.#driver = new HumanInputDriver(this.#cdp, this.viewport);
    await this.#cdp.send("Page.enable");
    await this.#cdp.send("Page.setInterceptFileChooserDialog", { enabled: true });
    this.#cdp.on("Page.fileChooserOpened", (event) => {
      this.#fileInput = event.backendNodeId;
      this.#tell({ type: "file-chooser", multiple: event.mode === "selectMultiple" });
    });
    this.#cdp.on("Page.javascriptDialogOpening", (event) =>
      this.#tell({ type: "dialog", kind: event.type, message: event.message }),
    );
    page.on("popup", (popup) => {
      if (!popup) return;
      popup.once("close", () => void this.#show(page));
      void this.#show(popup).then(() => this.#tell({ type: "page", title: "popup" }));
    });
    if (this.#viewer) await this.#startView();
  }

  #tell(message: object): void {
    this.#viewer?.send(JSON.stringify(message));
  }

  async #startView(): Promise<void> {
    await this.#view?.stop();
    this.#view = new PageView(this.#cdp, this.#settings, (frame) =>
      this.#viewer?.send(encodeFrame(frame)),
    );
    await this.#view.start();
  }

  async attach(viewer: Viewer): Promise<void> {
    this.#viewer = viewer;
    this.#tell({ type: "lock", ...this.lock.state });
  }

  async detach(viewer: Viewer): Promise<void> {
    if (this.#viewer !== viewer) return;
    this.#viewer = null;
    await this.#view?.stop();
    this.lock.disconnect(viewer.id);
    await this.#driver.release().catch(() => {});
  }

  async receive(viewer: Viewer, message: ViewerMessage): Promise<void> {
    if (viewer !== this.#viewer) return;
    if (message.type === "drawn") return this.#view?.drawn();
    if (message.type === "clock") return this.#tell({ ...message, server: Date.now() });
    if (message.type === "view") {
      this.#settings = message.settings;
      return this.#startView();
    }
    if (message.type === "take-over") {
      const { outcomes } = await this.lock.takeOver(viewer.id, 500);
      return this.#tell({ type: "lock", ...this.lock.state, interrupted: outcomes });
    }
    if (message.type === "hand-back") {
      await this.#driver.release();
      const refused = this.lock.handBack(viewer.id, message.generation);
      return this.#tell({ type: "lock", ...this.lock.state, refused });
    }
    const refused = this.lock.admitHuman(viewer.id, message.generation);
    if (refused) return this.#tell({ type: "refused", reason: refused });
    if (message.type === "files" && this.#fileInput) {
      await this.#cdp.send("DOM.setFileInputFiles", {
        files: message.paths,
        backendNodeId: this.#fileInput,
      });
    } else if (message.type === "dialog") {
      await this.#cdp.send("Page.handleJavaScriptDialog", { accept: message.accept });
    } else if (message.type === "input") {
      // Dispatch in order without waiting for the page to answer each event.
      const work = this.#driver
        .apply(message.input)
        .catch((error) => this.#tell({ type: "input-failed", reason: String(error) }));
      this.#queue = Promise.all([this.#queue, work]);
    }
  }

  /** Runs one scripted agent action under the lock. */
  async agent(generation: number, steps: (() => Promise<unknown>)[]): Promise<Outcome | Refusal> {
    const operation = this.lock.begin(generation);
    if (typeof operation === "string") return operation;
    try {
      for (const step of steps) if (!(await operation.step(step))) return operation.end(false);
      return operation.end(true);
    } catch {
      return operation.end(false);
    }
  }

  async observe(): Promise<{ generation: number; jpeg: string } | Refusal> {
    const { generation, owner } = this.lock.state;
    if (owner !== "agent") return "human-holds-input";
    const { data } = await this.#cdp.send("Page.captureScreenshot", {
      format: "jpeg",
      quality: 70,
    });
    // A takeover during capture makes this image unusable for the agent.
    return this.lock.observed(generation) ?? { generation, jpeg: data };
  }

  async dispose(): Promise<void> {
    await this.#view?.stop().catch(() => {});
    await this.owned.dispose();
  }
}
