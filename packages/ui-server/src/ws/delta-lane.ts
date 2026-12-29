import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { MAX_WS_MESSAGE_BYTES, shrinkAndSerialize } from "./shrink.js";

/** How long a streamed fragment may wait for more of the same text (#6279). */
const DELTA_WINDOW_MS = 25;
/** Sessions whose last journal frame one socket remembers. */
const MAX_JOURNALS = 32;

type Payload = ReturnType<typeof shrinkAndSerialize<ServerMessage>>;

/** A streamed fragment split into its text and everything else about its frame. */
export interface DeltaFragment {
  /** The frame without its text: only identical ones are merged. */
  envelope: string;
  text: string;
  /** UTF-8 bytes the text adds to the serialized envelope. */
  bytes: number;
}

/**
 * The mergeable part of a frame, or null for one that is sent as it is: any
 * other type, one that names no session, turn or tool, or one cut to size.
 */
export function deltaFragment({ value: msg, bytes }: Payload): DeltaFragment | null {
  let envelope: ServerMessage;
  let text: string;
  if (msg.type === "text_delta" || msg.type === "thinking_delta") {
    ({ text } = msg);
    envelope = { ...msg, text: "" };
  } else if (msg.type === "tool_input_delta" && msg.toolUseId) {
    text = msg.partialJson;
    envelope = { ...msg, partialJson: "" };
  } else return null;
  if (!msg.sessionId || !msg.turnId || typeof text !== "string") return null;
  const rest = JSON.stringify(envelope);
  return { envelope: rest, text, bytes: bytes - Buffer.byteLength(rest) };
}

/** The frame a run of fragments amounts to. */
function merged(envelope: string, text: string): Payload {
  const frame = JSON.parse(envelope) as ServerMessage;
  if (frame.type === "tool_input_delta") frame.partialJson = text;
  else if (frame.type === "text_delta" || frame.type === "thinking_delta") frame.text = text;
  return shrinkAndSerialize(frame);
}

/**
 * One socket's outbound order (#6279). The first fragment of a streamed text
 * leaves at once; fragments that follow within {@link DELTA_WINDOW_MS} of it
 * are joined into one frame, sent when the window ends. A window's end never
 * moves, and every other write to the socket sends the waiting text first
 * (`flush`), so nothing overtakes it.
 *
 * It also drops a `turn_journal` frame byte-identical to the last one this
 * socket got for that session.
 */
export class DeltaLane {
  private envelope: string | null = null;
  private waiting: string[] = [];
  private bytes = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private onSendError: ((err: unknown) => void) | undefined;
  private readonly journals = new Map<string, string>();

  /** `write` puts one frame on the socket, and says whether it was taken. */
  constructor(private readonly write: (payload: Payload) => boolean) {}

  /** Hold `fragment` for the open window. False: the caller sends its frame now, and the window starts. */
  hold(fragment: DeltaFragment, onSendError?: (err: unknown) => void): boolean {
    if (this.envelope === fragment.envelope) {
      if (this.bytes + fragment.bytes > MAX_WS_MESSAGE_BYTES) this.send();
      if (this.waiting.length === 0) this.bytes = Buffer.byteLength(fragment.envelope);
      this.waiting.push(fragment.text);
      this.bytes += fragment.bytes;
      this.onSendError = onSendError;
      return true;
    }
    this.flush();
    this.envelope = fragment.envelope;
    this.arm();
    return false;
  }

  /** Send what waits and end the window: something else is about to be written. */
  flush(): void {
    this.close();
    this.send();
    this.envelope = null;
  }

  /** Whether this exact journal is the last one this socket got for its session. */
  repeats(msg: ServerMessage, json: string): boolean {
    return msg.type === "turn_journal" && this.journals.get(msg.sessionId ?? "") === json;
  }

  /** A frame the socket took. */
  sent(msg: ServerMessage, json: string): void {
    const sessionId = (msg as { sessionId?: string }).sessionId ?? "";
    if (msg.type === "turn_journal") {
      this.journals.delete(sessionId);
      this.journals.set(sessionId, json);
      if (this.journals.size > MAX_JOURNALS)
        this.journals.delete(this.journals.keys().next().value!);
    } else if (msg.type === "status" && msg.status === "idle") this.forgetJournal(sessionId);
  }

  forgetJournal(sessionId: string): void {
    this.journals.delete(sessionId);
  }

  /** The socket is gone: nothing waiting is written to it. */
  cancel(): void {
    this.close();
    this.waiting = [];
    this.envelope = null;
    this.journals.clear();
  }

  private arm(): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      // Text that kept coming opens the next window; a quiet one closes, and
      // the next fragment leaves at once.
      if (this.waiting.length === 0) this.envelope = null;
      else {
        this.send();
        this.arm();
      }
    }, DELTA_WINDOW_MS);
  }

  private close(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private send(): void {
    if (this.waiting.length === 0 || this.envelope === null) return;
    const text = this.waiting.join("");
    this.waiting = [];
    this.bytes = 0;
    try {
      if (!this.write(merged(this.envelope, text)))
        this.onSendError?.(new Error("send dropped: connection closed"));
    } catch (err) {
      this.onSendError?.(err);
    }
  }
}
