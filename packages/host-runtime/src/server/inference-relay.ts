import { inferenceUsageObserver } from "@schlessera/brain-ui-sdk/internal";
import { chargeReceivedBytes, relayAllowance } from "./egress-accounting.js";
import {
  keyScrubber,
  readRelayResponse,
  readRelayRequestHead,
  relayCapacity,
  RELAY_REQUEST_STRIPPED,
  RELAY_RESPONSE_STRIPPED,
  type RelaySlot,
} from "./relay-response.js";
/**
 * The one network path out of a restricted (autonomous) worker (#676).
 *
 * A restricted worker has its own network namespace with only loopback, so
 * it reaches nothing on the host network. Its inference requests travel over
 * a Unix socket that the server owns and bind-mounts into the worker. This
 * relay forwards exactly the server-selected inference routes to the
 * server-selected upstream, replacing every credential header with the
 * server-held credential. The worker holds only a placeholder, so a hostile
 * document cannot read, print or reuse the real credential, and no other
 * method, path, host or redirect is reachable through it.
 */
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { createPrivateSocketDirectory, securePrivateSocket } from "./private-socket-dir.js";
import { workerIdentityHelper } from "./worker-identity.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureEgressFailure,
  egressChargeRefusal,
  type InferenceTimingMark,
  type startEgressProxy,
  type EgressChargeFailure,
} from "./egress-proxy.js";
import { INFERENCE_RELAY_PLACEHOLDER } from "@schlessera/brain-common/internal/provider-unavailable";
import { observeDiagnostic } from "@schlessera/brain-ui-sdk/internal";

import { WORKER_INFERENCE_DIR, WORKER_INFERENCE_SOCKET } from "./worker-constants.js";
/** Where the relay directory appears inside a restricted worker. */
export { WORKER_INFERENCE_DIR, WORKER_INFERENCE_SOCKET };
/** The value a worker holds where a credential would be. Never a secret; the CLI never sends it (#1673). */
export const INFERENCE_PLACEHOLDER = INFERENCE_RELAY_PLACEHOLDER;
/** A request body larger than this is refused before anything is forwarded. */
export const MAX_INFERENCE_REQUEST_BYTES = 32 * 1024 * 1024;
/**
 * Requests one relay serves at once, and the request bytes it holds across
 * them: host memory a worker cannot grow. Twice the provider relay's request
 * count, because one turn's parallel subagents each hold a live stream.
 */
export const MAX_INFERENCE_CONCURRENT_REQUESTS = 16;
export const MAX_INFERENCE_BUFFERED_BYTES = 64 * 1024 * 1024;
/** A request body must arrive within this; only the model's own answer may take longer. */
export const INFERENCE_REQUEST_UPLOAD_MS = 120_000;
/**
 * The longest a refusal at the dispatch boundary waits for what it recorded (a turn's Google audit line) before it is
 * answered all the same (#5612 review F1). A watchdog, not a product timing: the line is one governance write that
 * commits in milliseconds, and the host already counts a storage operation unsettled after ten seconds
 * (`STORAGE_SETTLEMENT_MS`, `packages/ui-server/src/db/settlement.ts`). Three times that lets a slow store that is
 * still working keep the order, and only a record that will not settle meets the bound. Meeting it sends nothing: the
 * request stays refused and its place in the relay is freed.
 */
export const INFERENCE_REFUSAL_RECORD_WAIT_MS = 30_000;

/**
 * The opaque identity a refusal answer carries at the end of its message (#5612 item 63), as in
 * `Inference request refused (brain-refusal-…)`: random, never a cause, and never sent upstream. The installed Claude
 * runtime repeats a refusal's message verbatim in the failure it reports, so that failure names the refusal it is.
 */
const REFUSAL_IDENTITY = /\bbrain-refusal-[0-9a-f]{32}\b/g;

/** A new refusal identity: 128 random bits, so no one who has not been shown it can name it. */
function refusalIdentity(): string {
  return `brain-refusal-${randomBytes(16).toString("hex")}`;
}

/**
 * The refusal identities a runtime reports for one failure, each once (#5612 items 63 and 78): those its failure text
 * repeats, and `requestId` when it is one, the request identifier the runtime reports with an API error, which it reads
 * from the answer's `request-id` header and keeps where it rewords the message (`refuse`).
 */
function inferenceRefusalIdentities(text: string, requestId?: string): string[] {
  const named = requestId?.trim().match(/^brain-refusal-[0-9a-f]{32}$/)?.[0];
  return [...new Set([...(text.match(REFUSAL_IDENTITY) ?? []), ...(named ? [named] : [])])];
}

/**
 * Every message a relay refusal answers with, ahead of its identity (#5612 F1 review F3): the words a runtime repeats
 * in the failure it reports. `refuse` takes no other, so a new refusal message is added here or does not compile.
 */
export const INFERENCE_REFUSAL_MESSAGES = Object.freeze([
  "Inference relay busy",
  "Only inference requests are relayed",
  "This path is not an authorized inference route",
  "Inference egress limit exceeded",
  "Inference request refused",
  "Inference request cancelled",
  "Inference network admission refused",
  "Inference request body did not arrive in time",
  "Inference request interrupted",
  "Inference credentials unavailable",
  "Inference upstream unreachable",
  "Inference upstream redirected; redirects are not followed",
] as const);
type InferenceRefusalMessage = (typeof INFERENCE_REFUSAL_MESSAGES)[number];

const REFUSAL_WORDS = INFERENCE_REFUSAL_MESSAGES.map((message) =>
  message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
).join("|");
/** A refusal's message and its identity, in whatever words a runtime wraps them. */
const NAMED_REFUSAL = new RegExp(`(?:${REFUSAL_WORDS}) \\(brain-refusal-[0-9a-f]{32}\\)`);
/** A refusal's message alone, as the Claude runtime worded one before the relay named its refusals. */
const UNNAMED_REFUSAL = new RegExp(
  `^(?:(?:Failed to authenticate\\. )?API Error: [1-5]\\d\\d )?(?:${REFUSAL_WORDS})\\.?$`,
);
/** The relay's refusal body, which pi's providers keep in the failure they report. */
const REFUSAL_BODY = /"type"\s*:\s*"brain_inference_refused"/;

/**
 * Whether a runtime's failure `text` is a relay refusal in the runtime's words (#5612 items 25, 50 and 63, F1 review
 * F3): the relay's refusal body; one of its messages followed by a refusal's identity, however the runtime wraps them;
 * or one of its messages alone, as the Claude runtime's API error words it (`API Error: 403 …`). The one reading the
 * Claude and pi backends give a failure, live and on replay, so a replay recognises every refusal a live turn binds.
 * The words alone are a provider's too: a live turn still needs its relay to bind the refusal
 * (`InferenceRefusalEvidence`), and a replay, which keeps nothing the relay observed, names no cause.
 */
export function inferenceRefusalText(text: string): boolean {
  return REFUSAL_BODY.test(text) || NAMED_REFUSAL.test(text) || UNNAMED_REFUSAL.test(text.trim());
}

/**
 * What one request carries upstream (#5612 F1 review F1), as the relay sends it: its request line and the worker's own
 * headers, never a server-held credential, and its body.
 */
export interface InferenceRelayForwarding {
  head: string;
  body: Uint8Array;
}

/**
 * Whether a request the relay sends carries the 32 hex digits `hex` to the provider (#5612 F1 review F1): in its head
 * as sent or percent-decoded, or in a string its body's JSON holds, a key included, once decoded, so an escape
 * (`\u0061`) cannot hide a digit, each in any case; or in its body's raw bytes, where a JSON number's digits stay. A
 * body that is not JSON (compressed, say) may decode at the provider into anything, so it carries every identity.
 * Built once per request.
 */
function carriedTo(sent: InferenceRelayForwarding): (hex: string) => boolean {
  const head = sent.head.toLowerCase();
  const decodedHead = sent.head
    .replace(/%([0-9a-f]{2})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)))
    .toLowerCase();
  const { body } = sent;
  const raw = Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString("latin1");
  let decoded = "";
  if (body.byteLength > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return () => true;
    }
    const strings: string[] = [];
    const pending: unknown[] = [parsed];
    while (pending.length > 0) {
      const value = pending.pop();
      if (typeof value === "string") strings.push(value);
      else if (Array.isArray(value)) for (const item of value) pending.push(item);
      else if (value !== null && typeof value === "object")
        for (const [key, item] of Object.entries(value)) {
          strings.push(key);
          pending.push(item);
        }
    }
    decoded = strings.join("\n").toLowerCase();
  }
  return (hex) =>
    head.includes(hex) || decodedHead.includes(hex) || raw.includes(hex) || decoded.includes(hex);
}

/** The most refusals one turn's evidence holds unspent; the oldest is forgotten first, and then explains nothing. */
const REFUSAL_EVIDENCE_HELD = 256;

/** What a failure in the relay's words explains: the host cause and status of the refusal it is, each undefined when unknown. */
export interface InferenceRefusalClaim {
  reason: string | undefined;
  status: number | undefined;
}

/**
 * The evidence one turn's relay gives the failures its runtime reports (#5612 items 50, 55, 63, 64, 77, 86 and 91), the
 * rule the Claude and pi backends share: a failure in the relay's words is the host's refusal only with a refusal this
 * binds to it, and each refusal is spent by the failure it explains. Host-only; nothing here reaches the provider.
 *
 * - A failure that repeats a refusal's identity is that refusal's and nothing else's, whatever was forwarded beside it:
 *   one this relay answered and no failure has spent. An identity it never answered, one already spent and a failure
 *   naming two explain nothing. The identity may be repeated in the failure's text or as the request identifier the
 *   runtime reports with it (#5612 item 78).
 * - A failure with no identity is bound by order (part E1's rule): the refusals answered since the newest forwarded
 *   request and since the previous such failure, which it spends. A provider failure since that previous failure makes
 *   the claim ambiguous, so the provider's classification stands: an error status, or a forwarded answer whose stream
 *   failed after its headers (`failed`). Only such a failure spends that ambiguity, as in part E1 (#5612 F1 review
 *   F2): a later forwarded answer, a 2xx included, and a refusal may each be another request's, so neither retires it.
 * - An identity a request the relay sends carries to the provider is retired before it is sent (#5612 F1 review F1,
 *   `forwarding`): the worker reaches the relay, so a tool's output can carry a refusal's identity into the provider's
 *   input, and a provider error could repeat it. A failure that repeats it afterwards keeps the provider's class.
 * - A forwarded answer whose stream the relay itself ended (#5612 item 77: its byte budget, its recording or its
 *   admission, a `failed` event that names a refusal) is the host's stop, not a provider failure. Its runtime never
 *   reads its words, only a broken connection, so it binds only a failure the runtime reports as a lost connection
 *   (`claimStop`), by the same order: the stops since the newest forwarded request and the previous failure without an
 *   identity, ambiguous while a provider failure since then could be the one reported. A stream that failed upstream
 *   stays a provider failure.
 * - A request whose answer streamed beside another forwarded request's (`overlapped`, #5612 item 86) gives order nothing
 *   to go on: the installed runtime gives a failure no identity of its attempt, so either request's failure may be
 *   reported for the other, and late. Its failure, a stop or a provider failure, binds nothing, and from then until the
 *   turn ends every failure without an identity keeps the provider's class (#5612 item 91). The turn's end is the only
 *   boundary the relay can trust: it never learns that every failure was reported, since a runtime retries an attempt
 *   without reporting it and words a provider error so that it is never claimed, so counting reports cannot tell an
 *   unrelated one from the delayed one it would spend.
 */
export class InferenceRefusalEvidence {
  /** Refusals by identity that no failure has spent, oldest first. */
  readonly #unspent = new Map<string, InferenceRefusalClaim>();
  /**
   * The unspent refusals answered, and the streams the relay stopped (`stop`), since the newest forwarded request and
   * the previous failure without an identity, by identity (a refusal without one by a key of its own).
   */
  #recent = new Map<string | symbol, InferenceRefusalClaim & { stop: boolean }>();
  /** A provider failure since that previous failure: a failure without an identity may be its own. */
  #providerFailed = false;
  /**
   * A failure of a request that streamed beside another (#5612 items 86 and 91): from then until the turn ends, every
   * failure without an identity is ambiguous, whatever reports come between.
   */
  #overlapped = false;

  observe(event: InferenceRelayEvent): void {
    if (event.outcome === "forwarded") {
      this.#recent = new Map();
      if (event.status >= 400) {
        if (event.overlapped) this.#overlapped = true;
        else this.#providerFailed = true;
      }
      return;
    }
    if (event.outcome === "failed") {
      // A failure beside another request's stream may be reported for either, and late: it binds nothing, and nothing
      // without an identity binds after it in this turn (#5612 items 86 and 91).
      if (event.overlapped) this.#overlapped = true;
      // The relay's own stop names itself; a stream that failed upstream is the provider's.
      else if (event.refusal)
        this.#recent.set(event.refusal, {
          reason: event.denialReason,
          status: undefined,
          stop: true,
        });
      else this.#providerFailed = true;
      return;
    }
    if (event.outcome !== "refused") return;
    const refusal = { reason: event.denialReason, status: event.status };
    this.#recent.set(event.refusal ?? Symbol(), { ...refusal, stop: false });
    if (!event.refusal) return;
    this.#unspent.set(event.refusal, refusal);
    if (this.#unspent.size > REFUSAL_EVIDENCE_HELD) {
      const oldest = this.#unspent.keys().next().value!;
      this.#unspent.delete(oldest);
      this.#recent.delete(oldest);
    }
  }

  /**
   * Retires every unspent refusal whose identity `sent`, a request the relay is sending, carries to the provider
   * (#5612 F1 review F1), so no later failure can claim it by name. Whatever cannot be read retires them all: their
   * failures then keep the provider's class, the conservative direction. Never throws.
   */
  forwarding(sent: InferenceRelayForwarding): void {
    if (this.#unspent.size === 0) return;
    let carries: (hex: string) => boolean;
    try {
      carries = carriedTo(sent);
    } catch {
      carries = () => true;
    }
    for (const identity of [...this.#unspent.keys()])
      if (carries(identity.slice(-32))) this.#unspent.delete(identity);
  }

  /**
   * The refusal the runtime's failure `text` explains, spending it; undefined when it binds none. `requestId` is the
   * request identifier the runtime reports with the failure, when it reports one (#5612 item 78). Ask once per
   * failure.
   */
  claim(text: string, requestId?: string): InferenceRefusalClaim | undefined {
    const identities = inferenceRefusalIdentities(text, requestId);
    if (identities.length > 0) {
      const identity = identities.length === 1 ? identities[0]! : undefined;
      const refusal = identity === undefined ? undefined : this.#unspent.get(identity);
      if (!refusal) return undefined;
      this.#unspent.delete(identity!);
      this.#recent.delete(identity!);
      return refusal;
    }
    return this.#claimRecent(false);
  }

  /**
   * The relay's own stop of a forwarded stream that a failure the runtime reports as a lost connection explains
   * (#5612 item 77), spending it; undefined when none is bound. Asked once per such failure, which names no identity.
   */
  claimStop(): InferenceRefusalClaim | undefined {
    return this.#claimRecent(true);
  }

  /** The order rule for a failure without an identity: refusals in the relay's words, or the relay's stops. */
  #claimRecent(stop: boolean): InferenceRefusalClaim | undefined {
    const recent = [...this.#recent].filter(([, entry]) => entry.stop === stop);
    const bound = recent.length > 0 && !this.#providerFailed && !this.#overlapped;
    this.#recent = new Map();
    this.#providerFailed = false;
    if (!bound) return undefined;
    for (const [key] of recent) if (typeof key === "string") this.#unspent.delete(key);
    const one = <T>(values: T[]): T | undefined =>
      new Set(values).size === 1 ? values[0] : undefined;
    return {
      reason: one(recent.map(([, entry]) => entry.reason)),
      status: one(recent.map(([, entry]) => entry.status)),
    };
  }
}

/** These fixed messages also classify stored provider errors as host refusals. */
function inferenceRefusalMessage(failure: EgressChargeFailure): InferenceRefusalMessage {
  return failure.reason === "budget"
    ? "Inference egress limit exceeded"
    : failure.reason === "cancelled"
      ? "Inference request cancelled"
      : "Inference network admission refused";
}

/**
 * Waits for what an operation still records, each failure ignored (#5612 item 22): a refusal at the dispatch
 * boundary sent nothing, so it is answered once its own record (a turn's Google audit line) settles. The wait is
 * bounded (#5612 review F1): it ends at {@link INFERENCE_REFUSAL_RECORD_WAIT_MS}, or when `request` aborts (the
 * request cancelled, or closed by the relay's stop, which force-closes every request). True once every record
 * settled; false when the wait ended first or the records could not be listed, so the refusal is answered with its
 * recording unsettled. A record that had already settled counts even when the wait has ended: it is given until the
 * event loop's next turn, by which its own reaction has run (#5612 C1 review F3's class). The bound is a timer the
 * wait owns, cleared with its listener however the wait ends (review F1's class). Never throws.
 */
export async function recordingSettled(
  operation: { pendingRecording?: (() => Iterable<Promise<void>>) | undefined } | undefined,
  request: AbortSignal,
): Promise<boolean> {
  const { promise: ended, resolve } = Promise.withResolvers<"ended">();
  const end = () => resolve("ended");
  const bound = setTimeout(end, INFERENCE_REFUSAL_RECORD_WAIT_MS);
  request.addEventListener("abort", end, { once: true });
  if (request.aborted) end();
  try {
    for (const pending of operation?.pendingRecording?.() ?? []) {
      const settled = pending.then(
        () => "settled" as const,
        () => "settled" as const,
      );
      if ((await Promise.race([settled, ended])) === "settled") continue;
      const nextTurn = new Promise<"ended">((done) => setImmediate(() => done("ended")));
      if ((await Promise.race([settled, nextTurn])) !== "settled") return false;
    }
    return true;
  } catch {
    // Records that cannot be listed hold no refusal back; whether they landed is unknown.
    return false;
  } finally {
    clearTimeout(bound);
    request.removeEventListener("abort", end);
  }
}

/**
 * When a request may leave after a tool result whose observation is still to
 * come (#4292). The hosting server puts it on the turn's `egress` as
 * `resultHold`, which a backend passes on whole. First-party wiring, so it is
 * not part of the public `egress` type. Absent: at once, as for a turn nothing
 * observes.
 */
export interface InferenceRelayResultHold {
  /** Settles once the turn is no longer paused; undefined when it is not. */
  paused(): Promise<void> | undefined;
  /**
   * Asked in the same tick as the send. A promise: nothing may leave; ask
   * again once it settled, and never send if it rejected.
   */
  dispatching(): Promise<void> | undefined;
  /** The worker is about to be answered without a send. */
  answering(): void;
  /**
   * Settles once what the turn's requests recorded has committed or
   * failed. A request refused after it waited here is answered only then.
   */
  recorded?(): Promise<void>;
}

export interface InferenceRelayOptions {
  /** Server-selected upstream base, e.g. `https://api.anthropic.com`. */
  upstream: string;
  /** Exact paths below the upstream base path that carry inference. */
  routes: readonly string[];
  /** Server-held headers, resolved for each dispatch after inbound credentials are removed. */
  credentials:
    | Readonly<Record<string, string>>
    | ((signal: AbortSignal, target: URL) => Promise<Readonly<Record<string, string>>>);
  /**
   * Whether a server-held header is known not to be a secret, so the relay
   * does not scrub its value from the response. Without it, every server-held
   * header value is a secret.
   */
  publicHeader?(name: string, value: string): boolean;
  /** Concrete turn proxy: share its destination admission, application-byte ceiling and audit. */
  egress?: {
    inference(method: string, target: URL, signal: AbortSignal): InferenceRelayOperation;
  } & Partial<Pick<Awaited<ReturnType<typeof startEgressProxy>>, "remainingBytes">>;
  /** Called for every request, forwarded or refused. Values are never logged. */
  observe?(event: InferenceRelayEvent): void;
  /**
   * Called with each request the moment the relay sends it upstream, before anything leaves (#5612 F1 review F1): its
   * request line, the worker's own headers and its body, never a server-held credential. A turn's refusal evidence
   * retires there every identity the request carries (`InferenceRefusalEvidence.forwarding`). A request refused before
   * its dispatch was sent nothing and is not handed over. Its failure is ignored.
   */
  forwarding?(sent: InferenceRelayForwarding): void;
  /** Host receipt of an authorized route, before egress admission or reading its body. Observability only. */
  received?(path: string): void;
  /**
   * The exact origin turn admission proved this turn's recipient from (#2695).
   * A relay whose upstream has another origin refuses to start, so a turn that
   * sees provider folders reaches no recipient but the one they were unmasked for.
   */
  recipientOrigin?: string;
}

/** One request's egress operation, as the turn's proxy gives it or a host wrapper of it does. */
export type InferenceRelayOperation = ReturnType<
  Awaited<ReturnType<typeof startEgressProxy>>["inference"]
> & {
  /**
   * Additively since #5612 (item 46): `unsettled` once a refusal at the operation's admission was answered before
   * what it recorded (a turn's Google audit line) settled, its wait having met its bound or ended with the request.
   */
  recording?(): InferenceRelayEvent["recording"];
};

export interface InferenceRelayEvent {
  method: string;
  path: string;
  /**
   * Additively since #5612 (item 63), `failed`: a request already reported `forwarded` whose answer's stream failed
   * after its headers, so its runtime saw a failure the status did not show. Reported at most once, after its
   * `forwarded` event; a client that cancelled its own stream reports nothing more. One the relay ended itself names a
   * refusal and its cause (`refusal`, `denialReason`, #5612 item 77); one that failed upstream names neither.
   */
  outcome: "forwarded" | "refused" | "failed";
  status: number;
  reason?: string;
  /** Host-only admission cause, on a refusal and on a stream the relay ended itself; the HTTP body remains unchanged. */
  denialReason?: string;
  /**
   * Additively since #5612 (item 63), on every refusal: the opaque identity its answer's message ends with and its
   * `request-id` header carries (#5612 item 78) (`InferenceRefusalEvidence`), so the failure a runtime reports for it
   * can be bound to it. Since #5612 (item 77) also on a `failed` stream the relay ended itself, which its runtime never
   * reads: a fresh identity of the same form that names that stop.
   */
  refusal?: string;
  /**
   * Additively since #5612 (review F1), `unsettled` on a refusal at the dispatch boundary that was answered before
   * what it recorded (a turn's Google audit line) settled: the wait for it met its bound, the request was cancelled or
   * the relay stopped. Additively since #5612 (item 46), also on a refusal at admission whose operation reports it
   * (`recording()`): the host's own wait for that line met its bound or ended with the request. The request was
   * refused and nothing was sent; the record may still land, or never. Since #4401 also on a request refused while it
   * waited for a tool result's observation (`resultHold`).
   */
  recording?: "unsettled";
  /**
   * Additively since #5612 (item 86), on `forwarded` and `failed`: this request's answer streamed while another
   * forwarded request's did. On `forwarded`, another was streaming when its headers arrived; on `failed`, another
   * streamed at some point beside it. A runtime gives its failure no identity of the attempt, so either request's failure
   * may be reported for the other (`InferenceRefusalEvidence`). Host-only.
   */
  overlapped?: true;
}

export interface InferenceRelay {
  /** Host directory to bind at {@link WORKER_INFERENCE_DIR}. */
  dir: string;
  /** Host path of the socket, for the server's own tests and diagnostics. */
  socketPath: string;
  stop(): void;
}

export function startInferenceRelay(options: InferenceRelayOptions): InferenceRelay {
  const resultHold = (options.egress as { resultHold?: InferenceRelayResultHold } | undefined)
    ?.resultHold;
  const upstream = new URL(options.upstream);
  if (upstream.protocol !== "https:" && upstream.protocol !== "http:") {
    throw new Error("The inference upstream must be an http(s) URL");
  }
  if (upstream.username || upstream.password || upstream.search || upstream.hash) {
    throw new Error("The inference upstream must not carry credentials, a query or a fragment");
  }
  if (options.recipientOrigin !== undefined && upstream.origin !== options.recipientOrigin) {
    throw new Error(
      `The inference upstream ${upstream.origin} is not the recipient this turn was admitted for (${options.recipientOrigin})`,
    );
  }
  const base = upstream.pathname.replace(/\/+$/, "");
  const routes = new Set(options.routes.map((route) => `${base}${route}`));
  const validateCredentials = (credentials: Readonly<Record<string, string>>): void => {
    for (const [name, value] of Object.entries(credentials)) {
      if (!value || /[\r\n]/.test(value) || !/^[a-z0-9-]+$/i.test(name))
        throw new Error("Invalid relay credential header");
    }
  };
  if (typeof options.credentials !== "function") validateCredentials(options.credentials);
  const capacity = relayCapacity(MAX_INFERENCE_CONCURRENT_REQUESTS, MAX_INFERENCE_BUFFERED_BYTES);
  /**
   * The forwarded requests whose answers are still streaming (#5612 item 86), each marked once another's streams beside
   * it, so its events say so (`InferenceRelayEvent.overlapped`).
   */
  const streaming = new Set<{ overlapped: boolean }>();
  // Private to this server user; the worker sees only the bind-mounted socket.
  const separateIdentity = Boolean(workerIdentityHelper());
  const dir = createPrivateSocketDirectory(join(tmpdir(), "brain-inference-"), separateIdentity);
  const socketPath = join(dir, "relay.sock");
  const refuse = (
    method: string,
    path: string,
    status: number,
    reason: InferenceRefusalMessage,
    denialReason?: string,
    recording?: InferenceRelayEvent["recording"],
  ): Response => {
    // Each answer names its own refusal (#5612 item 63), in its message and as its request identifier (`request-id`),
    // which the installed Claude runtime reports with the failure even where it rewords the message (#5612 item 78: a
    // managed `apiKeyHelper` that failed). The cause stays host-only.
    const refusal = refusalIdentity();
    observeDiagnostic(() =>
      options.observe?.({
        method,
        path,
        outcome: "refused",
        status,
        reason,
        ...(denialReason ? { denialReason } : {}),
        ...(recording ? { recording } : {}),
        refusal,
      }),
    );
    return Response.json(
      {
        type: "error",
        error: { type: "brain_inference_refused", message: `${reason} (${refusal})` },
      },
      { status, headers: { "request-id": refusal } },
    );
  };
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      unix: socketPath,
      // Streaming inference can idle between events for longer than Bun's 10s
      // default, e.g. while a model writes one large tool input. Bun 1.4 does
      // not honour a per-request `timeout(request, 0)` once the response
      // streams, so disable it here.
      // bun-types declares idleTimeout only for hostname servers; the runtime
      // honours it on a Unix socket too (#3441 regression tests prove it).
      ...({ idleTimeout: 0 } as object),
      async fetch(request) {
        const slot = capacity.enter();
        // A streamed answer leaves the relay when its stream ends; anything else on return.
        let streaming = false;
        try {
          if (!slot)
            return refuse(
              request.method,
              new URL(request.url).pathname,
              503,
              "Inference relay busy",
              "relay_busy",
            );
          return await handle(request, slot, () => {
            streaming = true;
          });
        } finally {
          // Every answer leaves here, a thrown one's 500 too. After a send this finds nothing left to take.
          resultHold?.answering();
          if (!streaming) slot?.leave();
        }
      },
    });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  /**
   * One request. `slot` holds its request bytes against the relay's aggregate
   * cap; `streams` hands the slot to a streamed answer, which leaves it when
   * the stream ends.
   */
  async function handle(request: Request, slot: RelaySlot, streams: () => void): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method !== "POST")
      return refuse(request.method, path, 405, "Only inference requests are relayed");
    if (!routes.has(path))
      return refuse(request.method, path, 403, "This path is not an authorized inference route");
    observeDiagnostic(() => options.received?.(path));
    const target = new URL(upstream.origin);
    target.pathname = path;
    target.search = url.search;
    const operation = options.egress?.inference(request.method, target, request.signal);
    const mark = (name: InferenceTimingMark) => observeDiagnostic(() => operation?.mark(name));
    const signal = operation ? AbortSignal.any([request.signal, operation.signal]) : request.signal;
    const denied = (reason: string, status = 403): Response => {
      operation?.finish("denied", reason);
      return refuse(
        request.method,
        path,
        status,
        reason === "max_bytes_per_turn"
          ? "Inference egress limit exceeded"
          : "Inference request refused",
        operation?.reason?.() ?? reason,
      );
    };
    const allowance = relayAllowance(
      operation,
      options.egress?.remainingBytes?.bind(options.egress),
      MAX_INFERENCE_REQUEST_BYTES,
    );
    const chargeFailure = allowance.charge;
    const receivedFailure = (count: number) =>
      chargeReceivedBytes(count, { charge: chargeFailure, remaining: allowance.remaining });
    const chargeDenied = (
      failure: EgressChargeFailure,
      recording?: InferenceRelayEvent["recording"],
    ) => {
      const detail = egressChargeRefusal(failure, "Inference");
      return refuse(
        request.method,
        path,
        detail.status,
        inferenceRefusalMessage(failure),
        operation?.reason?.() ?? detail.reason,
        recording,
      );
    };
    const admitFailure = async (): Promise<EgressChargeFailure | undefined> =>
      operation && !(await operation.admit())
        ? (operation.failure() ?? { ok: false, reason: "unavailable" })
        : undefined;
    const waitRecording = async (): Promise<boolean> => {
      try {
        for (const pending of operation?.pendingRecording?.() ?? []) await pending;
        return true;
      } catch {
        operation?.finish("denied", "egress_unavailable");
        return false;
      }
    };
    /** False once the wait ended without permission to send: the request, or the observation it waited for, failed. */
    const permitted = async (wait: Promise<void>): Promise<boolean> => {
      const { promise: stopped, reject } = Promise.withResolvers<never>();
      const stop = () => reject(new Error("request ended"));
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
      try {
        await Promise.race([wait, stopped]);
        return true;
      } catch {
        if (!signal.aborted) operation?.finish("denied", "egress_unavailable");
        return false;
      } finally {
        signal.removeEventListener("abort", stop);
      }
    };
    /** Nothing was sent, so the refusal waits for its own record (#4401), bounded as at the dispatch boundary. */
    const unpermitted = async () => {
      const cause = captureEgressFailure(signal, operation);
      operation?.finish(cause.outcome, "client_disconnected");
      const recorded = resultHold?.recorded;
      const settled = await recordingSettled(
        recorded && { pendingRecording: () => [recorded()] },
        request.signal,
      );
      return chargeDenied(
        cause.failure ?? { ok: false, reason: "cancelled" },
        settled ? undefined : "unsettled",
      );
    };
    const initialAdmissionFailure = await admitFailure();
    if (initialAdmissionFailure)
      return chargeDenied(initialAdmissionFailure, operation?.recording?.());
    mark("admitMs");
    if (!(await waitRecording()))
      return chargeDenied(operation?.failure() ?? { ok: false, reason: "unavailable" });
    const initialDecision = operation?.charge(0);
    if (initialDecision && !initialDecision.ok) return chargeDenied(initialDecision);
    const requestHead = readRelayRequestHead(
      `${request.method} ${url.pathname}${url.search} HTTP/1.1`,
      request.headers,
      { charge: chargeFailure, remaining: allowance.remaining },
    );
    if (requestHead.failure) return chargeDenied(requestHead.failure);
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > MAX_INFERENCE_REQUEST_BYTES) return denied("inference_request_too_large", 413);
    // Do not allocate an unbounded arrayBuffer before checking the ceiling.
    // Charge each received body chunk before retaining or forwarding it.
    const chunks: Uint8Array[] = [];
    let length = 0;
    const reader = request.body?.getReader();
    const uploadDeadline = AbortSignal.timeout(INFERENCE_REQUEST_UPLOAD_MS);
    const cancelBody = () => {
      void reader?.cancel().catch(() => {});
    };
    signal.addEventListener("abort", cancelBody, { once: true });
    uploadDeadline.addEventListener("abort", cancelBody, { once: true });
    if (signal.aborted) cancelBody();
    try {
      if (reader)
        for (;;) {
          const next = await reader.read();
          if (!(await waitRecording())) {
            await reader.cancel().catch(() => {});
            return chargeDenied(operation?.failure() ?? { ok: false, reason: "unavailable" });
          }
          if (next.done) break;
          length += next.value.byteLength;
          const failure = receivedFailure(next.value.byteLength + 16);
          if (length > MAX_INFERENCE_REQUEST_BYTES || failure) {
            await reader.cancel().catch(() => {});
            return failure ? chargeDenied(failure) : denied("inference_request_too_large", 413);
          }
          if (!slot.reserve(next.value.byteLength)) {
            await reader.cancel().catch(() => {});
            operation?.finish("denied", "relay_busy");
            return refuse(request.method, path, 503, "Inference relay busy", "relay_busy");
          }
          chunks.push(next.value);
        }
      if (uploadDeadline.aborted) throw new Error("upload deadline");
    } catch {
      const late = uploadDeadline.aborted && !signal.aborted,
        cause = captureEgressFailure(signal, operation);
      operation?.finish(
        late ? "denied" : cause.outcome,
        late ? "inference_upload_timeout" : "request_body_failed",
      );
      if (late)
        return refuse(
          request.method,
          path,
          408,
          "Inference request body did not arrive in time",
          "upload_timeout",
        );
      return cause.failure
        ? chargeDenied(cause.failure)
        : refuse(request.method, path, cause.status, "Inference request interrupted");
    } finally {
      signal.removeEventListener("abort", cancelBody);
      uploadDeadline.removeEventListener("abort", cancelBody);
      reader?.releaseLock();
    }
    mark("bodyMs");
    let body: Uint8Array<ArrayBuffer>;
    if (chunks.length === 0) {
      body = new Uint8Array(0);
    } else if (chunks.length === 1 && chunks[0]!.buffer instanceof ArrayBuffer) {
      body = chunks[0] as Uint8Array<ArrayBuffer>;
    } else {
      body = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }
    const headers = new Headers();
    for (const [name, value] of request.headers)
      if (!RELAY_REQUEST_STRIPPED.has(name.toLowerCase())) headers.set(name, value);
    // What the provider will read of this request besides its body, before a server-held credential joins it.
    const sentHead = options.forwarding
      ? [
          `${request.method} ${path}${url.search}`,
          ...[...headers].map(([n, v]) => `${n}: ${v}`),
        ].join("\n")
      : "";
    let credentials: Readonly<Record<string, string>>;
    // An owner may take long to answer a cap: the credential is resolved after that.
    for (let paused; (paused = resultHold?.paused());)
      if (!(await permitted(paused))) return unpermitted();
    if (signal.aborted) {
      const cause = captureEgressFailure(signal, operation);
      operation?.finish(cause.outcome, "client_disconnected");
      return chargeDenied(cause.failure ?? { ok: false, reason: "cancelled" });
    }
    try {
      credentials =
        typeof options.credentials === "function"
          ? await options.credentials(signal, new URL(target))
          : options.credentials;
      validateCredentials(credentials);
      mark("credentialMs");
      if (signal.aborted) {
        const cause = captureEgressFailure(signal, operation);
        operation?.finish(cause.outcome, "client_disconnected");
        return chargeDenied(cause.failure ?? { ok: false, reason: "cancelled" });
      }
      for (const [name, value] of Object.entries(credentials)) headers.set(name, value);
    } catch {
      // A resolver error may carry a provider reply, credential or host path.
      const cause = captureEgressFailure(signal, operation);
      operation?.finish(cause.outcome, "inference_credentials_unavailable");
      return cause.failure
        ? chargeDenied(cause.failure)
        : refuse(request.method, path, cause.status, "Inference credentials unavailable");
    }
    // HTTP application framing before provider TLS: never describe this as
    // measured TLS ciphertext/handshake bytes. Include every observable
    // query/header byte plus a conservative runtime framing allowance.
    if (!(await waitRecording()))
      return chargeDenied(operation?.failure() ?? { ok: false, reason: "unavailable" });
    const requestChargeFailure = requestHead.forward(
      `${request.method} ${path}${url.search} HTTP/1.1`,
      headers,
    );
    if (requestChargeFailure) return chargeDenied(requestChargeFailure);
    for (;;) {
      // Body/credential waits may have crossed an input-recording failure.
      // Re-enter the concrete host admission at the last dispatch boundary.
      const finalAdmissionFailure = await admitFailure();
      if (finalAdmissionFailure)
        return chargeDenied(finalAdmissionFailure, operation?.recording?.());
      const dispatchDecision = operation?.prepare();
      if (dispatchDecision && !dispatchDecision.ok) return chargeDenied(dispatchDecision);
      if (!(await waitRecording()))
        return chargeDenied(operation?.failure() ?? { ok: false, reason: "unavailable" });
      // The worker is stopped here, with its whole request read, and nothing is
      // awaited from here to the send below (#4292). A wait admits again.
      const wait = resultHold?.dispatching();
      if (!wait) break;
      if (!(await permitted(wait))) return unpermitted();
    }
    let response: Response;
    try {
      // Never follow a redirect: the upstream must not choose another host.
      signal.throwIfAborted();
      let pending!: Promise<Response>;
      // A dispatch that fails after the send leaves this request unawaited;
      // its rejection is the attempt's failure, reported below, not a crash.
      const send = () => {
        // Before anything leaves: a refusal's identity this request carries is retired (#5612 F1 review F1).
        observeDiagnostic(() => options.forwarding?.({ head: sentHead, body }));
        mark("dispatchMs");
        pending = fetch(target, { method: "POST", headers, body, redirect: "manual", signal });
        pending.catch(() => {});
      };
      const decision = operation ? operation.dispatch(send) : (send(), { ok: true as const });
      if (!decision.ok) {
        // Nothing was sent, so waiting crosses no dispatch boundary: what the refusal recorded (a turn's Google audit
        // line, #5612 item 22) settles before the refusal is answered. A record that failed still refuses. The wait is
        // bounded and ends with the request, which the relay's stop closes (#5612 review F1), never on `signal`: the
        // refusal already aborted the operation's own. A record still unsettled then is answered refused all the same
        // and reported.
        const settled = await recordingSettled(operation, request.signal);
        return chargeDenied(decision, settled ? undefined : "unsettled");
      }
      response = await pending;
      slot.free();
    } catch {
      const cause = captureEgressFailure(signal, operation);
      operation?.finish(cause.outcome, "upstream_unreachable");
      return cause.failure
        ? chargeDenied(cause.failure)
        : refuse(request.method, path, cause.status, "Inference upstream unreachable");
    }
    mark("headersMs");
    if (!(await waitRecording())) {
      await response.body?.cancel().catch(() => {});
      return chargeDenied(operation?.failure() ?? { ok: false, reason: "unavailable" });
    }
    let recordingLost = false;
    const responseWaits = operation
      ? function* () {
          const pending = operation.pendingRecording?.();
          if (!pending) return;
          for (const item of pending) {
            yield item.catch((error) => {
              recordingLost = true;
              throw error;
            });
          }
        }
      : undefined;
    const incoming = readRelayResponse(response, {
      charge: chargeFailure,
      remaining: allowance.remaining,
      pendingRecording: responseWaits,
    });
    if (incoming.headerFailure) {
      await incoming.cancel().catch(() => {});
      return chargeDenied(incoming.headerFailure);
    }
    if (response.status >= 300 && response.status < 400) {
      operation?.finish("failed", "upstream_redirected");
      await response.body?.cancel().catch(() => {});
      return refuse(
        request.method,
        path,
        502,
        "Inference upstream redirected; redirects are not followed",
      );
    }
    // From its headers until its answer ends, this request streams beside any other forwarded one (#5612 item 86).
    const attempt = { overlapped: streaming.size > 0 };
    for (const other of streaming) other.overlapped = true;
    streaming.add(attempt);
    const ended = () => streaming.delete(attempt);
    observeDiagnostic(() =>
      options.observe?.({
        method: request.method,
        path,
        outcome: "forwarded",
        status: response.status,
        ...(attempt.overlapped ? { overlapped: true as const } : {}),
      }),
    );
    // An upstream that echoes a credential (a gateway's diagnostics) must not hand it to the worker.
    const secrets = credentialSecrets(credentials, options.publicHeader);
    const out = new Headers();
    for (const [name, value] of response.headers)
      if (
        !RELAY_RESPONSE_STRIPPED.has(name.toLowerCase()) &&
        !secrets.some((secret) => value.includes(secret))
      )
        out.set(name, value);
    if (!response.body) {
      ended();
      const failure = incoming.fence();
      if (failure) return chargeDenied(failure);
      operation?.finish("completed");
      return new Response(null, { status: response.status, headers: out });
    }
    const upstreamReader = incoming;
    let observeUsage: ((chunk: Uint8Array) => void) | undefined;
    observeDiagnostic(() => {
      observeUsage = inferenceUsageObserver((usage) =>
        observeDiagnostic(() => operation?.observeUsage(usage)),
      );
    });
    let firstReadAttempted = false;
    const scrubbers = secrets.map(keyScrubber);
    const scrub = (chunk: Uint8Array, final: boolean) =>
      scrubbers.reduce((bytes, scrubber) => scrubber(bytes, final), chunk);
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        ended();
        upstreamReader.release();
        slot.leave();
      }
    };
    // An answer whose stream fails after its headers is reported before its client sees it, unless that client went away
    // itself (#5612 item 63). One that failed upstream is a provider failure its status did not show. One the relay
    // ended itself (`failure`: its byte budget, its recording or its admission) is the host's stop, a refusal of the
    // rest of the answer (#5612 item 77): it is named as a refused request is, with its cause, both host-only, since its
    // client sees only a broken stream.
    const failStream = (
      controller: ReadableStreamDefaultController<Uint8Array>,
      failure?: EgressChargeFailure,
    ) => {
      release();
      const message = failure ? inferenceRefusalMessage(failure) : "Inference response interrupted";
      if (!request.signal.aborted)
        observeDiagnostic(() =>
          options.observe?.({
            method: request.method,
            path,
            outcome: "failed",
            status: response.status,
            reason: message,
            ...(failure
              ? {
                  denialReason:
                    operation?.reason?.() ?? egressChargeRefusal(failure, "Inference").reason,
                  refusal: refusalIdentity(),
                }
              : {}),
            ...(attempt.overlapped ? { overlapped: true as const } : {}),
          }),
        );
      controller.error(new Error(message));
    };
    const output = new ReadableStream<Uint8Array>({
      async pull(controller) {
        let next: Awaited<ReturnType<typeof upstreamReader.read>>;
        try {
          next = await upstreamReader.read();
          if (!firstReadAttempted) {
            firstReadAttempted = true;
            mark("firstChunkMs");
          }
        } catch {
          if (recordingLost) {
            operation?.finish("denied", "egress_unavailable");
            failStream(controller, operation?.failure() ?? { ok: false, reason: "unavailable" });
            return;
          }
          const cause = captureEgressFailure(signal, operation);
          operation?.finish(cause.outcome, "upstream_response_failed");
          failStream(controller, cause.failure);
          return;
        }
        // `upstreamReader.read()` has already awaited `operation.pendingRecording?.()`
        // and charged the chunk immediately prior to returning `next`.
        const failure = next.deliver(() => {
          if (next.done) {
            const tail = scrub(new Uint8Array(0), true);
            if (tail.byteLength) controller.enqueue(tail);
            controller.close();
            operation?.finish("completed");
            release();
          } else {
            const clean = scrub(next.value, false);
            if (clean.byteLength) controller.enqueue(clean);
            observeDiagnostic(() => observeUsage?.(next.value));
          }
        });
        if (failure) failStream(controller, failure);
      },
      async cancel() {
        operation?.finish("cancelled", "client_disconnected");
        await upstreamReader.cancel().catch(() => {});
        release();
      },
    });
    // A client gone before its stream is read or cancelled still frees its place, and streams beside nothing more.
    signal.addEventListener("abort", slot.leave, { once: true });
    signal.addEventListener("abort", ended, { once: true });
    streams();
    return new Response(output, { status: response.status, headers: out });
  }
  try {
    securePrivateSocket(dir, socketPath, separateIdentity);
  } catch (error) {
    void server.stop(true);
    throw error;
  }
  let stopped = false;
  return {
    dir,
    socketPath,
    stop() {
      if (stopped) return;
      stopped = true;
      void server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * The secret part of each server-held credential header: the value without an
 * authorization scheme word, which alone is not a secret. A header the caller
 * proved public is not a secret.
 */
function credentialSecrets(
  credentials: Readonly<Record<string, string>>,
  publicHeader: InferenceRelayOptions["publicHeader"],
): string[] {
  const secrets = new Set<string>();
  for (const [name, value] of Object.entries(credentials)) {
    if (publicHeader?.(name, value)) continue;
    const secret = value.trim().replace(/^(?:Bearer|Basic|Token)\s+/i, "");
    if (secret) secrets.add(secret);
  }
  return [...secrets];
}

/** Anthropic Messages routes, the only ones a Claude or pi Anthropic turn needs. */
export const ANTHROPIC_INFERENCE_ROUTES = Object.freeze([
  "/v1/messages",
  "/v1/messages/count_tokens",
]);
