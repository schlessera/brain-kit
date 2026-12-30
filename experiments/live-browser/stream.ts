/** Live and still views of one page, with bounded work in flight. */
import type { CDPSession } from "puppeteer-core";

export interface ViewSettings {
  /** `live` uses the screencast; `stills` polls bounded screenshots. */
  mode: "live" | "stills";
  width: number;
  height: number;
  quality: number;
  /** Upper bound on frames sent each second. */
  maxFps: number;
  /**
   * `relay` releases Chromium's next frame at once and keeps only the newest.
   * `viewer` releases it when the viewer has drawn the last one. `timed`
   * releases it once per frame period, so Chromium encodes less.
   */
  pacing: "relay" | "viewer" | "timed";
  /** Frames sent but not yet drawn, for `relay` pacing. */
  window: number;
}

export const THUMBNAIL: ViewSettings = {
  mode: "live",
  width: 320,
  height: 200,
  quality: 50,
  maxFps: 2,
  pacing: "relay",
  window: 1,
};
export const FULL: ViewSettings = {
  mode: "live",
  width: 1280,
  height: 800,
  quality: 70,
  maxFps: 60,
  pacing: "relay",
  window: 2,
};

export interface Frame {
  sequence: number;
  mode: ViewSettings["mode"];
  capturedAt: number;
  jpeg: Buffer;
}

export class PageView {
  #sequence = 0;
  #undrawn = 0;
  #newest: Omit<Frame, "sequence"> | null = null;
  #lastSent = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #heldAck: (() => void) | null = null;
  #stopped = false;
  readonly counts = { captured: 0, sent: 0, dropped: 0, bytes: 0 };

  constructor(
    private readonly cdp: CDPSession,
    readonly settings: ViewSettings,
    private readonly send: (frame: Frame) => void,
  ) {}

  async start(): Promise<void> {
    const { mode, width, height, quality } = this.settings;
    if (mode === "stills") return this.#still();
    this.cdp.on("Page.screencastFrame", this.#onFrame);
    await this.cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality,
      maxWidth: width,
      maxHeight: height,
    });
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.cdp.off("Page.screencastFrame", this.#onFrame);
    if (this.settings.mode === "live") await this.cdp.send("Page.stopScreencast").catch(() => {});
  }

  /** The viewer has drawn a frame. */
  drawn(): void {
    this.#undrawn = Math.max(0, this.#undrawn - 1);
    this.#heldAck?.();
    this.#heldAck = null;
    if (this.settings.mode === "stills") this.#schedule(() => void this.#still());
    else this.#flush();
  }

  #onFrame = (event: { data: string; sessionId: number; metadata: { timestamp?: number } }) => {
    const ack = () =>
      void this.cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => {});
    if (this.settings.pacing === "relay") ack();
    else if (this.settings.pacing === "timed") setTimeout(ack, 1000 / this.settings.maxFps);
    else this.#heldAck = ack;
    this.#offer(
      Buffer.from(event.data, "base64"),
      (event.metadata.timestamp ?? Date.now() / 1000) * 1000,
    );
  };

  #offer(jpeg: Buffer, capturedAt: number): void {
    this.counts.captured++;
    if (this.#newest) this.counts.dropped++;
    this.#newest = { mode: this.settings.mode, capturedAt, jpeg };
    this.#flush();
  }

  #schedule(work: () => void): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(
      work,
      Math.max(0, this.#lastSent + 1000 / this.settings.maxFps - Date.now()),
    );
  }

  #flush(): void {
    if (this.#stopped || !this.#newest || this.#undrawn >= this.settings.window) return;
    if (Date.now() < this.#lastSent + 1000 / this.settings.maxFps - 1)
      return this.#schedule(() => this.#flush());
    const frame = { sequence: ++this.#sequence, ...this.#newest };
    this.#newest = null;
    this.#undrawn++;
    this.#lastSent = Date.now();
    this.counts.sent++;
    this.counts.bytes += frame.jpeg.length;
    this.send(frame);
  }

  /** One capture at a time; the next waits until the viewer draws this one. */
  async #still(): Promise<void> {
    if (this.#stopped) return;
    const capturedAt = Date.now();
    const { quality, width, height } = this.settings;
    const metrics = await this.cdp.send("Page.getLayoutMetrics").catch(() => null);
    if (!metrics) return;
    const size = metrics.cssVisualViewport;
    const scale = Math.min(1, width / size.clientWidth, height / size.clientHeight);
    const shot = await this.cdp
      .send("Page.captureScreenshot", {
        format: "jpeg",
        quality,
        optimizeForSpeed: true,
        ...(scale < 1
          ? {
              clip: {
                x: size.pageX,
                y: size.pageY,
                width: size.clientWidth,
                height: size.clientHeight,
                scale,
              },
            }
          : {}),
      })
      .catch(() => null);
    // The page can close while a capture is running.
    if (shot && !this.#stopped) this.#offer(Buffer.from(shot.data, "base64"), capturedAt);
  }
}

/** Wire form: 4-byte sequence, 1-byte mode, 8-byte capture time, then JPEG. */
export function encodeFrame(frame: Frame): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(13 + frame.jpeg.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, frame.sequence);
  view.setUint8(4, frame.mode === "live" ? 1 : 0);
  view.setFloat64(5, frame.capturedAt);
  out.set(frame.jpeg, 13);
  return out;
}
