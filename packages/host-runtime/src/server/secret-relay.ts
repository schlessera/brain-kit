/**
 * The per-turn secret relay (#5703; docs/decisions/host-secret-relay.md).
 *
 * A governed or strict interactive turn worker holds no third-party API token.
 * A skill script or `brain` command that needs one sends its request to this
 * Unix socket instead, naming the host-held secret and the origin it meant:
 *
 * ```sh
 * curl --unix-socket "$BRAIN_SECRET_RELAY_SOCKET" \
 *   -H 'x-brain-secret: ITHACA_HARBOUR' \
 *   -H 'x-brain-secret-origin: https://api.ithaca.invalid' \
 *   http://relay/v1/ships
 * ```
 *
 * The relay has the provider relay's shape (`startProviderRelay`,
 * `packages/host-runtime/src/server/provider-relay.ts`) and reuses its parts:
 *
 * - a secret is released only to an exact `https:` origin its owner bound it
 *   to; a worker-chosen origin or name never selects anything else;
 * - every credential the worker sent is stripped, and the host places the
 *   secret only in the header its owner chose at capture, never in the URL,
 *   the query or the body;
 * - a redirect is never followed (`upstream_redirected`);
 * - the secret is scrubbed from the response, raw or encoded.
 *
 * Unlike the provider relay, it forwards any path of a bound origin with one of
 * {@link SECRET_RELAY_METHODS}: the owner, not brain-kit, knows the service's
 * routes. Every request is an ordinary turn connection (the turn's deny and
 * allow rules, taint narrowing, recording and byte ceiling) that is always
 * outward: it asks on an approval card before anything is sent, whatever a
 * call in progress covers (`secretRelayed`, `packages/host-runtime/src/server/egress-proxy.ts`).
 * A destination resolving to a non-public address is refused unless the
 * owner's `ssrf.allowRanges` allows it, and the request is sent to the address
 * that was checked.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { rmSync } from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relayAllowance } from "./egress-accounting.js";
import {
  captureEgressFailure,
  egressAddressRefusal,
  egressChargeRefusal,
  rangeList,
  WORKER_EGRESS_DIR,
  type EgressChargeFailure,
  type EgressRefusal,
  type startEgressProxy,
} from "./egress-proxy.js";
import { createPrivateSocketDirectory, securePrivateSocket } from "./private-socket-dir.js";
import {
  readRelayRequestHead,
  readRelayResponse,
  relayCapacity,
  RelayResponseRefused,
  RelayResponseTooLarge,
  RELAY_REQUEST_STRIPPED,
  RELAY_RESPONSE_STRIPPED,
} from "./relay-response.js";
import { workerIdentityHelper } from "./worker-identity.js";

/** The relay's socket name inside the turn's egress directory. */
export const SECRET_RELAY_SOCKET_NAME = "secrets.sock";
/** Where a governed or strict interactive turn worker reaches the relay. */
export const WORKER_SECRET_RELAY_SOCKET = `${WORKER_EGRESS_DIR}/${SECRET_RELAY_SOCKET_NAME}`;
/** The variable the launcher names the socket in. */
export const SECRET_RELAY_SOCKET_ENV = "BRAIN_SECRET_RELAY_SOCKET";
/** The host-held secret a request needs. A name, never a value. */
export const SECRET_RELAY_NAME_HEADER = "x-brain-secret";
/** The exact origin the request is for: one the secret is bound to. */
export const SECRET_RELAY_ORIGIN_HEADER = "x-brain-secret-origin";
/** The methods the relay forwards. */
export const SECRET_RELAY_METHODS: readonly string[] = Object.freeze([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

/**
 * Where the host places a secret: each a header and the prefix before the
 * value. The owner picks one at capture; a request cannot change it.
 */
export const SECRET_PLACEMENTS = Object.freeze({
  bearer: { header: "authorization", prefix: "Bearer " },
  token: { header: "authorization", prefix: "Token " },
  "x-api-key": { header: "x-api-key", prefix: "" },
  "api-key": { header: "api-key", prefix: "" },
  "x-auth-token": { header: "x-auth-token", prefix: "" },
  "x-access-token": { header: "x-access-token", prefix: "" },
  "private-token": { header: "private-token", prefix: "" },
} as const);
export type SecretPlacement = keyof typeof SECRET_PLACEMENTS;
export const SECRET_PLACEMENT_NAMES = Object.freeze(
  Object.keys(SECRET_PLACEMENTS) as SecretPlacement[],
);

/** A secret as the relay receives it from the host store. */
export interface RelaySecret {
  value: string;
  /** Exact `https:` origins. */
  origins: readonly string[];
  placement: SecretPlacement;
}

/** A request body larger than this is refused before anything is forwarded. */
const MAX_SECRET_REQUEST_BYTES = 8 * 1024 * 1024;
/** A response is read whole, so it can be scrubbed; a larger one is refused. */
export const MAX_SECRET_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_SECRET_CONCURRENT_REQUESTS = 4;
const MAX_SECRET_BUFFERED_BYTES = 32 * 1024 * 1024;
/** The request body must arrive within this. */
const SECRET_REQUEST_UPLOAD_MS = 60_000;
/** The upstream must answer, whole, within this. */
const SECRET_RESPONSE_MS = 120_000;
const STOP_SETTLE_MS = 5_000;

/** A request refused before anything was sent upstream, or whose answer was not handed back. */
export interface SecretRelayRefusal {
  /** The secret named, when it is a valid name. Never a value. */
  name: string | null;
  status: number;
  reason:
    | "method_not_allowed"
    | "secret_not_named"
    | "secret_unavailable"
    | "origin_not_bound"
    | "path_not_allowed"
    | "destination_refused"
    | "egress_refused"
    | "request_too_large"
    | "upload_timeout"
    | "relay_busy"
    | "cancelled"
    | "upstream_unreachable"
    | "upstream_redirected"
    | "response_too_large"
    /** The upstream answered with part of a resource; the relay scrubs only whole answers. */
    | "response_partial";
  /** The turn proxy's cause for an egress refusal (`outward_not_approved`, `taint_allowlist`, ...). */
  cause?: string;
}

export interface SecretRelayOptions {
  /**
   * The host store's lookup. Undefined for a name it does not hold; a throw
   * is `secret_unavailable`, with the store's cause kept on the host.
   */
  secret(name: string): RelaySecret | undefined | Promise<RelaySecret | undefined>;
  /** The concrete turn proxy: its admission, outward approval, records and byte ceiling. */
  egress?: Pick<Awaited<ReturnType<typeof startEgressProxy>>, "secretRelayed"> &
    Partial<Pick<Awaited<ReturnType<typeof startEgressProxy>>, "remainingBytes">>;
  /** The owner's own private ranges (`ssrf.allowRanges`); cloud metadata stays refused. */
  allowRanges?: readonly string[];
  /** @internal Test seam: the resolver. */
  lookup?(host: string): Promise<ReadonlyArray<{ address: string; family: number }>>;
  /** @internal Test seam: an extra CA certificate (PEM) the upstream connection trusts. */
  ca?: string;
  refused?(refusal: SecretRelayRefusal): void;
}

export interface SecretRelay {
  dir: string;
  socketPath: string;
  /** Closes the socket, cancels what is in flight and resolves once it settled (or after a short bound). */
  stop(): Promise<void>;
}

const NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Whether `value` is a name the store and relay accept. */
export function isSecretName(value: string): boolean {
  return NAME.test(value);
}

/** An exact `https:` origin: scheme, host and optional port, nothing else. */
export function isExactSecretOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value && !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * The secret as a response may echo it character by character: each
 * character literal, percent-encoded in either hex case (any URL or form
 * encoder, whichever characters it leaves alone), or JSON-escaped (`\u00XX`,
 * and `\/` for a slash). A value has no space, so `+` for a space never
 * arises.
 */
function secretPattern(value: string): RegExp {
  // The value and each of its base64 forms, every character in any of its spellings: a base64
  // echo that is itself JSON-escaped or percent-encoded is the same secret.
  return new RegExp(
    [...new Set([value, ...secretNeedles(value)])]
      .sort((a, b) => b.length - a.length)
      .map(spelledPattern)
      .join("|"),
    "g",
  );
}

/** One text, each character literal, percent-encoded in either hex case, or JSON-escaped. */
function spelledPattern(value: string): string {
  const hexCase = (hex: string) =>
    [...hex]
      .map((digit) => (/[a-f]/.test(digit) ? `[${digit}${digit.toUpperCase()}]` : digit))
      .join("");
  const parts = [...value].map((character) => {
    const hex = hexCase(character.charCodeAt(0).toString(16).padStart(2, "0"));
    const forms = [character.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&"), `%${hex}`, `\\\\u00${hex}`];
    if (character === "/") forms.push("\\\\/");
    if (character === '"' || character === "\\") forms.push(`\\\\\\${character}`);
    return `(?:${forms.join("|")})`;
  });
  return `(?:${parts.join("")})`;
}

/**
 * The secret's base64 and base64url forms: the characters that do not depend
 * on the bytes around it, at each of the three alignments, with the raw value.
 */
export function secretNeedles(value: string): string[] {
  const needles = new Set<string>([value]);
  const bytes = Buffer.from(value, "utf8");
  for (let offset = 0; offset < 3; offset++) {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64");
    // Character i holds bits [6i, 6i + 6); keep those entirely within the value's bytes.
    const first = Math.ceil((8 * offset) / 6);
    const last = Math.floor((8 * (offset + bytes.length)) / 6) - 1;
    if (last - first + 1 < 4) continue;
    const core = encoded.slice(first, last + 1);
    needles.add(core);
    needles.add(core.replace(/\+/g, "-").replace(/\//g, "_"));
  }
  return [...needles].filter((needle) => needle.length > 0);
}

/** Replaces every echo of the secret, per {@link secretPattern} and {@link secretNeedles}, with `[redacted]`. */
function scrubText(bytes: Uint8Array, pattern: RegExp): Uint8Array {
  // Latin-1 maps each byte to one character and back, so binary bodies pass unchanged.
  let text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
  const before = text;
  text = text.replace(pattern, "[redacted]");
  if (text === before) return bytes;
  const out = Buffer.from(text, "latin1");
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/** Whether `text` echoes the secret in any form. */
function echoes(text: string, pattern: RegExp): boolean {
  pattern.lastIndex = 0;
  const found = pattern.test(text);
  pattern.lastIndex = 0;
  return found;
}

const ROUTING_HEADERS = new Set([SECRET_RELAY_NAME_HEADER, SECRET_RELAY_ORIGIN_HEADER]);
/**
 * Partial-content requests: an echo fetched in byte ranges comes back in
 * pieces too short to scrub, so the relay asks only for whole answers.
 */
const PARTIAL_HEADERS: ReadonlySet<string> = new Set(["range", "if-range"]);
const PLACEMENT_HEADERS: ReadonlySet<string> = new Set(
  Object.values(SECRET_PLACEMENTS).map((entry) => entry.header),
);

export function startSecretRelay(options: SecretRelayOptions): SecretRelay {
  // A malformed owner range allows nothing; it never stops the relay, or the turn, from starting.
  const allowList = rangeList(
    (options.allowRanges ?? []).filter((range) => {
      try {
        rangeList([range]);
        return true;
      } catch {
        return false;
      }
    }),
  );
  const resolve =
    options.lookup ??
    (async (host: string) => (await dnsLookup(host, { all: true, verbatim: true })) ?? []);
  const separateIdentity = Boolean(workerIdentityHelper());
  const dir = createPrivateSocketDirectory(join(tmpdir(), "brain-secrets-"), separateIdentity);
  const socketPath = join(dir, "relay.sock");
  const capacity = relayCapacity(MAX_SECRET_CONCURRENT_REQUESTS, MAX_SECRET_BUFFERED_BYTES);
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      unix: socketPath,
      // The upstream's answer has its own deadline below.
      ...({ idleTimeout: 0 } as object),
      async fetch(request) {
        const slot = capacity.enter();
        if (!slot) {
          report({ name: null, status: 503, reason: "relay_busy" });
          return refusal(503, "relay_busy", "Secret relay busy");
        }
        try {
          return await handle(request, slot.reserve, slot.free, slot.leave);
        } catch (error) {
          slot.leave();
          throw error;
        }
      },
    });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  function report(entry: SecretRelayRefusal): void {
    try {
      options.refused?.(entry);
    } catch {
      /* Diagnostics never answer for the relay. */
    }
  }
  function refusal(
    status: number,
    reason: SecretRelayRefusal["reason"] | string,
    message: string,
  ): Response {
    return Response.json(
      { type: "error", error: { type: "brain_secret_refused", message, reason } },
      { status },
    );
  }

  async function handle(
    request: Request,
    reserve: (bytes: number) => boolean,
    free: () => void,
    done: () => void,
  ): Promise<Response> {
    const url = new URL(request.url);
    const named = request.headers.get(SECRET_RELAY_NAME_HEADER)?.trim() ?? "";
    const name = isSecretName(named) ? named : null;
    const refuse = (
      status: number,
      reason: SecretRelayRefusal["reason"],
      message: string,
      egress?: EgressRefusal,
      /** The host's own cause, kept with the refusal, such as the store's. Never a value. */
      hostCause?: string,
    ): Response => {
      done();
      const cause = egress?.cause ?? hostCause;
      report({ name, status, reason, ...(cause ? { cause } : {}) });
      return refusal(status, egress?.cause ?? reason, egress?.message ?? message);
    };
    if (!SECRET_RELAY_METHODS.includes(request.method))
      return refuse(
        405,
        "method_not_allowed",
        `Only ${SECRET_RELAY_METHODS.join(", ")} are relayed`,
      );
    if (!name)
      return refuse(400, "secret_not_named", `Name the secret in ${SECRET_RELAY_NAME_HEADER}`);
    const origin = request.headers.get(SECRET_RELAY_ORIGIN_HEADER)?.trim() ?? "";
    if (!isExactSecretOrigin(origin))
      return refuse(
        403,
        "origin_not_bound",
        `${SECRET_RELAY_ORIGIN_HEADER} must be an exact https origin the secret is bound to`,
      );
    let secret: RelaySecret | undefined;
    try {
      secret = await options.secret(name);
    } catch (error) {
      // The store's detail names its setting and problem, never a path or a value.
      const detail = error instanceof Error && error.message ? error.message : "unknown";
      return refuse(
        503,
        "secret_unavailable",
        `The host's secret store cannot be read; ${name} is unavailable: ${detail}`,
        undefined,
        detail,
      );
    }
    const value = secret?.value;
    if (!secret || !value || /[^\x21-\x7e]/.test(value))
      return refuse(403, "secret_unavailable", `The host holds no secret named ${name}`);
    if (!secret.origins.includes(origin))
      return refuse(403, "origin_not_bound", `${name} is not bound to ${origin}`);
    // The path is resolved against the bound origin and must stay on it: a
    // scheme-relative or backslash path that names another host is refused.
    let target: URL;
    try {
      target = new URL(`${url.pathname}${url.search}`, origin);
    } catch {
      return refuse(400, "path_not_allowed", "The request path is not a path on the origin");
    }
    if (target.origin !== origin || !url.pathname.startsWith("/") || url.pathname.startsWith("//"))
      return refuse(400, "path_not_allowed", "The request path is not a path on the origin");
    const placement = SECRET_PLACEMENTS[secret.placement];
    if (!placement)
      return refuse(403, "secret_unavailable", `${name} has no placement the relay knows`);
    // Every address must be public, or inside the owner's own ranges; the
    // request goes to the first one checked, so a later answer cannot swap it.
    const hostname = target.hostname.startsWith("[")
      ? target.hostname.slice(1, -1)
      : target.hostname;
    let addresses: ReadonlyArray<{ address: string; family: number }>;
    try {
      addresses = isIP(hostname)
        ? [{ address: hostname, family: isIP(hostname) }]
        : await resolve(hostname);
    } catch {
      return refuse(502, "destination_refused", `${target.host} does not resolve`);
    }
    if (!addresses.length)
      return refuse(502, "destination_refused", `${target.host} does not resolve`);
    for (const entry of addresses) {
      if (egressAddressRefusal(entry.address, allowList))
        return refuse(
          403,
          "destination_refused",
          `${target.host} resolves to a non-public address; list its range in ssrf.allowRanges to reach it`,
        );
    }
    const pinned = addresses[0]!;
    const dial = new URL(target);
    dial.hostname =
      pinned.family === 6 || isIP(pinned.address) === 6 ? `[${pinned.address}]` : pinned.address;

    const operation = options.egress?.secretRelayed(request.method, target, request.signal, name);
    const signal = operation ? AbortSignal.any([request.signal, operation.signal]) : request.signal;
    const allowance = relayAllowance(
      operation,
      options.egress?.remainingBytes?.bind(options.egress),
      MAX_SECRET_REQUEST_BYTES,
    );
    const chargeDenied = (failure: EgressChargeFailure): Response => {
      const detail = egressChargeRefusal(failure, "Secret relay");
      return refuse(
        detail.status,
        failure.reason === "cancelled" ? "cancelled" : "egress_refused",
        detail.message,
        operation?.refusal(),
      );
    };
    const pendingRecording = async (): Promise<boolean> => {
      try {
        for (const pending of operation?.pendingRecording?.() ?? []) await pending;
        return true;
      } catch {
        operation?.finish("denied", "egress_unavailable");
        return false;
      }
    };
    // Admission asks the owner on an outward card before anything else is read.
    if (operation && !(await operation.admit()))
      return chargeDenied(operation.failure() ?? { ok: false, reason: "unavailable" });
    if (!(await pendingRecording()))
      return chargeDenied(operation?.failure() ?? { ok: false, reason: "unavailable" });
    const initial = operation?.charge(0);
    if (initial && !initial.ok) return chargeDenied(initial);
    const requestHead = readRelayRequestHead(
      `${request.method} ${url.pathname}${url.search} HTTP/1.1`,
      request.headers,
      allowance,
    );
    if (requestHead.failure) return chargeDenied(requestHead.failure);
    const denied = (
      reason: string,
      status: number,
      refusalReason: SecretRelayRefusal["reason"],
      message: string,
    ) => {
      operation?.finish("denied", reason);
      return refuse(status, refusalReason, message, operation?.refusal());
    };
    if (Number(request.headers.get("content-length") ?? "0") > MAX_SECRET_REQUEST_BYTES)
      return denied(
        "secret_request_too_large",
        413,
        "request_too_large",
        "Secret relay request too large",
      );
    const chunks: Uint8Array[] = [];
    let length = 0;
    const reader = request.body?.getReader();
    const uploadDeadline = AbortSignal.timeout(SECRET_REQUEST_UPLOAD_MS);
    const cancelBody = () => void reader?.cancel().catch(() => {});
    signal.addEventListener("abort", cancelBody, { once: true });
    uploadDeadline.addEventListener("abort", cancelBody, { once: true });
    if (signal.aborted) cancelBody();
    try {
      if (reader)
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          if (!(await pendingRecording())) {
            await reader.cancel().catch(() => {});
            return chargeDenied(operation?.failure() ?? { ok: false, reason: "unavailable" });
          }
          length += next.value.byteLength;
          if (length > MAX_SECRET_REQUEST_BYTES) {
            await reader.cancel().catch(() => {});
            return denied(
              "secret_request_too_large",
              413,
              "request_too_large",
              "Secret relay request too large",
            );
          }
          const failure = allowance.charge(next.value.byteLength + 16);
          if (failure) {
            await reader.cancel().catch(() => {});
            return chargeDenied(failure);
          }
          if (!reserve(next.value.byteLength)) {
            await reader.cancel().catch(() => {});
            return denied("relay_busy", 503, "relay_busy", "Secret relay busy");
          }
          chunks.push(next.value);
        }
      if (uploadDeadline.aborted) throw new Error("upload deadline");
    } catch {
      const late = uploadDeadline.aborted && !signal.aborted,
        cause = captureEgressFailure(signal, operation);
      if (late)
        return denied(
          "secret_upload_timeout",
          408,
          "upload_timeout",
          "Request body did not arrive in time",
        );
      operation?.finish(cause.outcome, "request_body_failed");
      return cause.failure
        ? chargeDenied(cause.failure)
        : refuse(cause.status, "upstream_unreachable", "Request interrupted");
    } finally {
      signal.removeEventListener("abort", cancelBody);
      uploadDeadline.removeEventListener("abort", cancelBody);
      reader?.releaseLock();
    }
    const body = Buffer.concat(chunks);
    // Everything the worker sent but credentials, routing and hop-by-hop
    // headers, and any header a placement uses; then the host's one header.
    const headers = new Headers();
    for (const [header, item] of request.headers) {
      const lower = header.toLowerCase();
      if (
        !RELAY_REQUEST_STRIPPED.has(lower) &&
        !ROUTING_HEADERS.has(lower) &&
        !PARTIAL_HEADERS.has(lower) &&
        !PLACEMENT_HEADERS.has(lower)
      )
        headers.set(header, item);
    }
    headers.set("host", target.host);
    headers.set(placement.header, `${placement.prefix}${value}`);
    if (signal.aborted) {
      const cause = captureEgressFailure(signal, operation);
      operation?.finish(cause.outcome, "client_disconnected");
      return chargeDenied(cause.failure ?? { ok: false, reason: "cancelled" });
    }
    const forwardFailure = requestHead.forward(
      `${request.method} ${target.pathname}${target.search} HTTP/1.1`,
      headers,
    );
    if (forwardFailure) return chargeDenied(forwardFailure);
    if (!(await pendingRecording()))
      return chargeDenied(operation?.failure() ?? { ok: false, reason: "unavailable" });
    const prepared = operation?.prepare();
    if (prepared && !prepared.ok) return chargeDenied(prepared);
    const deadline = AbortSignal.timeout(SECRET_RESPONSE_MS);
    const upstreamSignal = AbortSignal.any([signal, deadline]);
    let response: Response;
    try {
      for (const pending of operation?.pendingRecording?.() ?? []) await pending;
      const finalFailure = allowance.charge(0) ?? captureEgressFailure(signal).failure;
      if (finalFailure) return chargeDenied(finalFailure);
      let pending!: Promise<Response>;
      const send = () => {
        pending = fetch(dial, {
          method: request.method,
          headers,
          ...(body.byteLength && request.method !== "GET" && request.method !== "HEAD"
            ? { body }
            : {}),
          // Never follow a redirect: the upstream must not choose another host.
          redirect: "manual",
          signal: upstreamSignal,
          tls: { serverName: hostname, ...(options.ca ? { ca: options.ca } : {}) },
        } as RequestInit);
        pending.catch(() => {});
      };
      const decision = operation ? operation.dispatch(send) : (send(), { ok: true as const });
      if (!decision.ok) return chargeDenied(decision);
      response = await pending;
    } catch {
      const cause = captureEgressFailure(signal, operation);
      operation?.finish(
        cause.outcome,
        deadline.aborted ? "upstream_timeout" : "upstream_unreachable",
      );
      return cause.failure
        ? chargeDenied(cause.failure)
        : refuse(cause.status, "upstream_unreachable", "Upstream unreachable");
    }
    free();
    const incoming = readRelayResponse(response, {
      charge: allowance.charge,
      remaining: allowance.remaining,
      maxBytes: MAX_SECRET_RESPONSE_BYTES,
      ...(operation?.pendingRecording ? { pendingRecording: operation.pendingRecording } : {}),
    });
    if (incoming.headerFailure) {
      await incoming.cancel().catch(() => {});
      return chargeDenied(incoming.headerFailure);
    }
    // A 304 answers a conditional request the worker sent; every other 3xx would choose another place.
    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      operation?.finish("failed", "upstream_redirected");
      await response.body?.cancel().catch(() => {});
      return refuse(
        502,
        "upstream_redirected",
        "The upstream redirected; redirects are not followed",
      );
    }
    if (response.status === 206) {
      operation?.finish("failed", "response_partial");
      await incoming.cancel().catch(() => {});
      return refuse(
        502,
        "response_partial",
        "The upstream answered with part of a resource; only whole answers are relayed",
      );
    }
    // Read whole, so an echo split across chunks or encoded is found.
    const answer: Uint8Array[] = [];
    try {
      for (;;) {
        const next = await incoming.read();
        if (next.done) break;
        answer.push(next.value);
      }
    } catch (error) {
      // Through the reader that holds the stream: a cancel on a locked body fails and leaves the upstream open.
      await incoming.cancel().catch(() => {});
      if (error instanceof RelayResponseTooLarge) {
        operation?.finish("failed", "response_too_large");
        return refuse(
          502,
          "response_too_large",
          "The upstream's answer exceeded the relay's size limit",
        );
      }
      if (error instanceof RelayResponseRefused) return chargeDenied(error.failure);
      const cause = captureEgressFailure(signal, operation);
      operation?.finish(cause.outcome, "upstream_response_failed");
      return cause.failure
        ? chargeDenied(cause.failure)
        : refuse(cause.status, "upstream_unreachable", "Upstream answer interrupted");
    } finally {
      incoming.release();
    }
    const fenced = incoming.fence();
    if (fenced) return chargeDenied(fenced);
    const pattern = secretPattern(value);
    const out = new Headers();
    // A header that echoes the secret in any form, in its name or its value, is dropped whole.
    for (const [header, item] of response.headers)
      if (
        !RELAY_RESPONSE_STRIPPED.has(header.toLowerCase()) &&
        !echoes(header, pattern) &&
        !echoes(item, pattern)
      )
        out.set(header, item);
    const clean = scrubText(Buffer.concat(answer), pattern);
    operation?.finish("completed");
    done();
    return new Response(request.method === "HEAD" ? null : (clean as Uint8Array<ArrayBuffer>), {
      status: response.status,
      headers: out,
    });
  }

  try {
    securePrivateSocket(dir, socketPath, separateIdentity);
  } catch (error) {
    void server.stop(true);
    throw error;
  }
  let stopping: Promise<void> | undefined;
  return {
    dir,
    socketPath,
    stop() {
      return (stopping ??= (async () => {
        void server.stop(true);
        rmSync(dir, { recursive: true, force: true });
        await capacity.settled(STOP_SETTLE_MS);
      })());
    },
  };
}
