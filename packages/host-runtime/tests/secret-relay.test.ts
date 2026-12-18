/**
 * The per-turn secret relay (#5703): a host-held secret reaches only an exact
 * https origin its owner bound it to, in the header its owner chose, and never
 * comes back in an answer; a redirect is not followed, a private address is
 * refused, and every request is an outward action the owner approves.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { until } from "../../../tests/helpers/until";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startEgressProxy } from "../src/server/egress-proxy.js";
import {
  secretNeedles,
  startSecretRelay,
  type RelaySecret,
  type SecretRelayOptions,
  type SecretRelayRefusal,
} from "../src/server/secret-relay.js";

const HOST = "api.ithaca.invalid";
const SENTINEL = "odysseus-sentinel-7c1f9e2a-harbour";
/** A value whose characters each encoder treats differently. */
const SPECIAL = 'odysseus/sent+inel~7c1f"9e2a\\harbour=ithaca';
/** A value whose base64 holds both `/` and `+`, which JSON and URL encoders escape. */
const B64_VALUE = "odysseus???sentinel>>>harbour";
/** An all-lowercase value, as a hex token is: a header name can carry it. */
const LOWER_VALUE = "odysseus-lower-7c1f9e2a4b";
let pki: string;
let ca: string;
let upstream: ReturnType<typeof Bun.serve>;
let origin: string;
const seen: Array<{ method: string; url: string; headers: Record<string, string>; body: string }> =
  [];
let reply: (request: Request, headers: Record<string, string>) => Response = () =>
  Response.json({ ok: true });

function openssl(argv: string[]): void {
  const child = Bun.spawnSync(["openssl", ...argv], {
    cwd: pki,
    env: { PATH: "/usr/bin:/bin", HOME: pki },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (child.exitCode !== 0) throw new Error(`openssl ${argv[0]} failed: ${child.stderr}`);
}

beforeAll(() => {
  pki = mkdtempSync(join(tmpdir(), "secret-relay-pki-"));
  openssl([
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=Odysseus fixture CA",
    "-keyout",
    "ca-key.pem",
    "-out",
    "ca.pem",
  ]);
  openssl([
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    `/CN=${HOST}`,
    "-keyout",
    "key.pem",
    "-out",
    "cert.csr",
  ]);
  writeFileSync(join(pki, "san.ext"), `subjectAltName=DNS:${HOST}\n`);
  openssl([
    "x509",
    "-req",
    "-in",
    "cert.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca-key.pem",
    "-CAcreateserial",
    "-days",
    "1",
    "-extfile",
    "san.ext",
    "-out",
    "cert.pem",
  ]);
  ca = readFileSync(join(pki, "ca.pem"), "utf8");
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: {
      cert: readFileSync(join(pki, "cert.pem"), "utf8"),
      key: readFileSync(join(pki, "key.pem"), "utf8"),
    },
    async fetch(request) {
      const headers = Object.fromEntries(request.headers);
      seen.push({ method: request.method, url: request.url, headers, body: await request.text() });
      return reply(request, headers);
    },
  });
  origin = `https://${HOST}:${upstream.port}`;
});
afterAll(() => {
  upstream.stop(true);
  rmSync(pki, { recursive: true, force: true });
});

const store = (): Record<string, RelaySecret> => ({
  ITHACA_HARBOUR: { value: SENTINEL, origins: [origin], placement: "bearer" },
  ITHACA_KEY: { value: SENTINEL, origins: [origin], placement: "x-api-key" },
  PLAIN_HTTP: {
    value: SENTINEL,
    origins: [`http://${HOST}:${upstream.port}`],
    placement: "bearer",
  },
  ITHACA_SPECIAL: { value: SPECIAL, origins: [origin], placement: "bearer" },
  ITHACA_B64: { value: B64_VALUE, origins: [origin], placement: "bearer" },
  ITHACA_LOWER: { value: LOWER_VALUE, origins: [origin], placement: "x-api-key" },
});

async function relayed(
  options: Partial<SecretRelayOptions>,
  request: {
    path?: string;
    name?: string | null;
    origin?: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    /** Runs once the answer arrived, while the relay is still serving. */
    whileOpen?: () => Promise<void>;
  } = {},
) {
  const refusals: SecretRelayRefusal[] = [];
  const secrets = store();
  const relay = startSecretRelay({
    secret: (name) => secrets[name],
    lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    allowRanges: ["127.0.0.0/8"],
    ca,
    refused: (refusal) => refusals.push(refusal),
    ...options,
  });
  seen.length = 0;
  try {
    const headers: Record<string, string> = {
      ...(request.name === null ? {} : { "x-brain-secret": request.name ?? "ITHACA_HARBOUR" }),
      "x-brain-secret-origin": request.origin ?? origin,
      ...request.headers,
    };
    const body = request.body === undefined ? undefined : Buffer.from(request.body);
    // node:http over the socket: an in-process Bun fetch to its own Unix server stalls.
    const response = await new Promise<{
      status: number;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    }>((resolve, reject) => {
      const outgoing = httpRequest(
        {
          socketPath: relay.socketPath,
          method: request.method ?? "GET",
          path: request.path ?? "/v1/ships",
          headers: { ...headers, ...(body ? { "content-length": String(body.byteLength) } : {}) },
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          incoming.on("data", (chunk) => chunks.push(chunk));
          incoming.on("end", () =>
            resolve({
              status: incoming.statusCode ?? 0,
              headers: incoming.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
          incoming.on("error", reject);
        },
      );
      outgoing.on("error", reject);
      outgoing.end(body);
    });
    await request.whileOpen?.();
    return { ...response, refusals, upstream: [...seen] };
  } finally {
    await relay.stop();
  }
}

const reason = (body: string) => (JSON.parse(body) as { error: { reason: string } }).error.reason;

describe("secret relay: recipients", () => {
  test("a bound https origin receives the secret in the owner's header, and only there", async () => {
    const result = await relayed(
      {},
      {
        method: "POST",
        path: "/v1/ships?harbour=ithaca",
        headers: {
          authorization: "Bearer worker-chosen",
          "x-api-key": "worker-chosen",
          cookie: "penelope=1",
          "x-auth-token": "worker-chosen",
          "private-token": "worker-chosen",
          "content-type": "application/json",
        },
        body: JSON.stringify({ ship: "Argo" }),
      },
    );
    expect(result.status).toBe(200);
    expect(result.upstream).toHaveLength(1);
    const sent = result.upstream[0]!;
    expect(sent.headers.authorization, "SECRET_IN_OWNER_HEADER").toBe(`Bearer ${SENTINEL}`);
    expect(sent.headers["x-api-key"]).toBeUndefined();
    expect(sent.headers.cookie).toBeUndefined();
    expect(
      ["x-auth-token", "private-token"].filter((name) => name in sent.headers),
      "WORKER_PLACEMENT_HEADERS_STRIPPED",
    ).toEqual([]);
    expect(sent.headers["x-brain-secret"]).toBeUndefined();
    expect(sent.headers["x-brain-secret-origin"]).toBeUndefined();
    expect(sent.headers.host).toBe(`${HOST}:${upstream.port}`);
    expect(new URL(sent.url).pathname).toBe("/v1/ships");
    expect(new URL(sent.url).search).toBe("?harbour=ithaca");
    expect(sent.body).toBe(JSON.stringify({ ship: "Argo" }));
  });

  test("the secret is never placed outside the host-chosen header", async () => {
    const result = await relayed(
      {},
      {
        name: "ITHACA_KEY",
        method: "PUT",
        path: "/v1/ships/ITHACA_KEY?token=ITHACA_KEY&key=$ITHACA_KEY",
        headers: { "x-token": "{{ITHACA_KEY}}", authorization: "Bearer ${ITHACA_KEY}" },
        body: "ITHACA_KEY ${ITHACA_KEY} {{ITHACA_KEY}}",
      },
    );
    expect(result.status).toBe(200);
    const sent = result.upstream[0]!;
    expect(sent.headers["x-api-key"], "SECRET_ONLY_IN_PLACEMENT").toBe(SENTINEL);
    const elsewhere = Object.entries(sent.headers)
      .filter(([name]) => name !== "x-api-key")
      .map(([name, value]) => `${name}: ${value}`);
    expect(`${sent.url}\n${elsewhere.join("\n")}\n${sent.body}`).not.toContain(SENTINEL);
    expect(sent.headers.authorization, "WORKER_AUTHORIZATION_STRIPPED").toBeUndefined();
  });

  test("an unknown name, an unbound origin and a plain-http origin are refused before contact", async () => {
    const unknown = await relayed({}, { name: "PENELOPE_LOOM" });
    expect(unknown.status).toBe(403);
    expect(reason(unknown.body)).toBe("secret_unavailable");
    const other = await relayed({}, { origin: "https://troy.invalid" });
    expect(other.status).toBe(403);
    expect(reason(other.body)).toBe("origin_not_bound");
    const plain = await relayed(
      {},
      { name: "PLAIN_HTTP", origin: `http://${HOST}:${upstream.port}` },
    );
    expect(plain.status).toBe(403);
    expect(reason(plain.body)).toBe("origin_not_bound");
    const unnamed = await relayed({}, { name: null });
    expect(reason(unnamed.body)).toBe("secret_not_named");
    for (const result of [unknown, other, plain, unnamed])
      expect(result.upstream, "NOTHING_SENT_ON_REFUSAL").toEqual([]);
  });

  test("a path that names another host is refused", async () => {
    for (const path of ["//troy.invalid/v1", "/\\troy.invalid/v1"]) {
      const result = await relayed({}, { path });
      expect(result.status).toBe(400);
      expect(reason(result.body)).toBe("path_not_allowed");
      expect(result.upstream).toEqual([]);
    }
  });

  test("only the listed methods are relayed", async () => {
    const result = await relayed({}, { method: "OPTIONS" });
    expect(result.status).toBe(405);
    expect(result.upstream).toEqual([]);
  });

  test("a store that cannot be read makes the secret unavailable, with the store's cause kept", async () => {
    const result = await relayed({
      secret: () => {
        throw new Error("BRAIN_UI_SECRETS_KEY is not set.");
      },
    });
    expect(result.status).toBe(503);
    expect(reason(result.body)).toBe("secret_unavailable");
    expect(JSON.parse(result.body).error.message).toContain("BRAIN_UI_SECRETS_KEY is not set.");
    expect(result.refusals, "STORE_CAUSE_KEPT_ON_REFUSAL").toEqual([
      {
        name: "ITHACA_HARBOUR",
        status: 503,
        reason: "secret_unavailable",
        cause: "BRAIN_UI_SECRETS_KEY is not set.",
      },
    ]);
  });

  test("an answer over the size limit is refused and the upstream's stream is cancelled", async () => {
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024).fill(0x41);
    reply = () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        }),
      );
    try {
      let cancelledWhileOpen = false;
      const result = await relayed(
        {},
        {
          // Before the relay stops, which would close every connection anyway.
          whileOpen: async () => {
            await until(() => cancelled, "the upstream's stream to be cancelled").catch(() => {});
            cancelledWhileOpen = cancelled;
          },
        },
      );
      expect(result.status).toBe(502);
      expect(reason(result.body)).toBe("response_too_large");
      expect(cancelledWhileOpen, "OVERSIZED_UPSTREAM_CANCELLED").toBe(true);
    } finally {
      reply = () => Response.json({ ok: true });
    }
  });
});

describe("secret relay: threats", () => {
  test("an echoed secret is scrubbed from the body and its header dropped, raw and encoded", async () => {
    const forms = (value: string) => {
      const base64 = [0, 1, 2].map((pad) =>
        Buffer.from(`${"x".repeat(pad)}${value}`).toString("base64"),
      );
      return {
        raw: value,
        url: encodeURIComponent(`${value}/+?`),
        base64,
        base64url: base64.map((text) => text.replace(/\+/g, "-").replace(/\//g, "_")),
        json: JSON.stringify({ seen: value }),
      };
    };
    reply = (_request, headers) =>
      new Response(JSON.stringify({ echoed: headers.authorization, forms: forms(SENTINEL) }), {
        headers: {
          "content-type": "application/json",
          "x-echo": headers.authorization ?? "",
          "x-echo-base64": Buffer.from(headers.authorization ?? "").toString("base64"),
          "x-ship": "Argo",
        },
      });
    try {
      const result = await relayed({});
      expect(result.status).toBe(200);
      expect(result.body, "ECHO_RAW_SCRUBBED").not.toContain(SENTINEL);
      for (const needle of secretNeedles(SENTINEL))
        expect(result.body, `ECHO_ENCODED_SCRUBBED ${needle}`).not.toContain(needle);
      expect(result.body).toContain("[redacted]");
      expect(result.headers["x-echo"], "ECHO_HEADER_DROPPED").toBeUndefined();
      expect(result.headers["x-echo-base64"], "ECHO_ENCODED_HEADER_DROPPED").toBeUndefined();
      expect(result.headers["x-ship"]).toBe("Argo");
    } finally {
      reply = () => Response.json({ ok: true });
    }
  });

  test("an echo in any URL, form or JSON encoder's spelling is scrubbed", async () => {
    // Python quote, form encoding, PHP json_encode, encodeURIComponent in both hex cases, and \\u escapes.
    const spellings = [
      SPECIAL,
      SPECIAL.replace("+", "%2B").replace("=", "%3D"),
      [...SPECIAL]
        .map((c) =>
          /[A-Za-z0-9\-_.*]/.test(c) ? c : `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
        )
        .join(""),
      SPECIAL.replaceAll("/", "\\/"),
      encodeURIComponent(SPECIAL),
      encodeURIComponent(SPECIAL).replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()),
      JSON.stringify(SPECIAL).slice(1, -1),
      JSON.stringify(SPECIAL).slice(1, -1).replace("o", "\\u006f"),
    ];
    reply = () =>
      new Response(spellings.map((text) => `<${text}>`).join("\n"), {
        headers: { "content-type": "text/plain", "x-echo-form": spellings[2]! },
      });
    try {
      const result = await relayed({}, { name: "ITHACA_SPECIAL" });
      expect(result.status).toBe(200);
      expect(result.body.split("\n"), "ECHO_EVERY_ENCODER_SCRUBBED").toEqual(
        spellings.map(() => "<[redacted]>"),
      );
      expect(result.headers["x-echo-form"], "ECHO_FORM_HEADER_DROPPED").toBeUndefined();
    } finally {
      reply = () => Response.json({ ok: true });
    }
  });

  test("a base64 echo that is itself JSON-escaped or percent-encoded is scrubbed", async () => {
    const base64 = Buffer.from(B64_VALUE).toString("base64");
    expect(/[/+]/.test(base64), "B64_FIXTURE_HOLDS_ESCAPED_CHARACTERS").toBe(true);
    const spellings = [
      base64,
      base64.replaceAll("/", "\\/"),
      encodeURIComponent(base64),
      encodeURIComponent(base64).replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()),
      Buffer.from(`x${B64_VALUE}`).toString("base64").replaceAll("/", "\\/"),
    ];
    reply = () =>
      new Response(spellings.map((text) => `<${text}>`).join("\n"), {
        headers: { "content-type": "text/plain", "x-echo-b64": spellings[1]! },
      });
    try {
      const result = await relayed({}, { name: "ITHACA_B64" });
      expect(result.status).toBe(200);
      const lines = result.body.split("\n");
      expect(
        lines.filter((line) => !line.includes("[redacted]")),
        "ESCAPED_BASE64_ECHO_SCRUBBED",
      ).toEqual([]);
      expect(result.headers["x-echo-b64"], "ESCAPED_BASE64_HEADER_DROPPED").toBeUndefined();
    } finally {
      reply = () => Response.json({ ok: true });
    }
  });

  test("a header whose name echoes the secret is dropped", async () => {
    reply = () =>
      new Response("ok", { headers: { [`x-echo-${LOWER_VALUE}`]: "1", "x-ship": "Argo" } });
    try {
      const result = await relayed({}, { name: "ITHACA_LOWER" });
      expect(result.status).toBe(200);
      expect(
        Object.keys(result.headers).filter((name) => name.includes(LOWER_VALUE)),
        "ECHO_HEADER_NAME_DROPPED",
      ).toEqual([]);
      expect(result.headers["x-ship"]).toBe("Argo");
    } finally {
      reply = () => Response.json({ ok: true });
    }
  });

  test("the encoded forms cover every alignment of the secret", () => {
    const needles = secretNeedles(SENTINEL);
    for (const pad of ["", "a", "ab", "abc"]) {
      const encoded = Buffer.from(`${pad}${SENTINEL}tail`).toString("base64");
      expect(needles.some((needle) => encoded.includes(needle))).toBe(true);
    }
  });

  test("a redirect is not followed, even to the bound origin", async () => {
    reply = () =>
      new Response(null, { status: 302, headers: { location: `${origin}/v1/elsewhere` } });
    try {
      const result = await relayed({});
      expect(result.status).toBe(502);
      expect(reason(result.body), "REDIRECT_NOT_FOLLOWED").toBe("upstream_redirected");
      expect(result.upstream).toHaveLength(1);
    } finally {
      reply = () => Response.json({ ok: true });
    }
  });

  test("a ranged request is sent whole, and a partial answer is refused", async () => {
    const full = await relayed({}, { headers: { range: "bytes=0-3", "if-range": '"argo-1"' } });
    expect(full.status).toBe(200);
    expect(
      ["range", "if-range"].filter((name) => name in full.upstream[0]!.headers),
      "RANGE_HEADERS_STRIPPED",
    ).toEqual([]);
    reply = () =>
      new Response("Bear", { status: 206, headers: { "content-range": "bytes 0-3/40" } });
    try {
      const partial = await relayed({});
      expect(partial.status).toBe(502);
      expect(reason(partial.body), "PARTIAL_ANSWER_REFUSED").toBe("response_partial");
    } finally {
      reply = () => Response.json({ ok: true });
    }
  });

  test("a 304 to a conditional request is relayed, not refused as a redirect", async () => {
    reply = () => new Response(null, { status: 304, headers: { etag: '"argo-1"' } });
    try {
      const result = await relayed({}, { headers: { "if-none-match": '"argo-1"' } });
      expect(result.status, "NOT_MODIFIED_RELAYED").toBe(304);
      expect(result.headers.etag).toBe('"argo-1"');
      expect(result.upstream[0]!.headers["if-none-match"]).toBe('"argo-1"');
    } finally {
      reply = () => Response.json({ ok: true });
    }
  });

  test("a bound host resolving to a private address is refused unless ssrf.allowRanges allows it", async () => {
    const refused = await relayed({ allowRanges: [] });
    expect(refused.status).toBe(403);
    expect(reason(refused.body), "PRIVATE_DESTINATION_REFUSED").toBe("destination_refused");
    expect(refused.upstream).toEqual([]);
    const mixed = await relayed({
      lookup: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.7", family: 4 },
      ],
      allowRanges: [],
    });
    expect(reason(mixed.body), "ANY_PRIVATE_ADDRESS_REFUSES").toBe("destination_refused");
    const malformed = await relayed({ allowRanges: ["not-a-range", "10.0.0.0/99", "127.0.0.0/8"] });
    expect(malformed.status, "MALFORMED_RANGE_SKIPPED_VALID_KEPT").toBe(200);
    const onlyMalformed = await relayed({ allowRanges: ["not-a-range"] });
    expect(reason(onlyMalformed.body), "MALFORMED_RANGE_ALLOWS_NOTHING").toBe(
      "destination_refused",
    );
    const metadata = await relayed({
      lookup: async () => [{ address: "169.254.169.254", family: 4 }],
      allowRanges: ["169.254.0.0/16"],
    });
    expect(reason(metadata.body), "METADATA_ALWAYS_REFUSED").toBe("destination_refused");
  });
});

describe("secret relay: outward approval", () => {
  const safety = {
    read: () => ({
      evidenceRevision: "1",
      trustRevision: "1",
      authorityEpoch: "1",
      scope: "ithaca",
      policyHash: null,
      restricted: false,
      recordingAvailable: true,
      authorityCurrent: true,
    }),
    subscribe: () => () => {},
  };
  async function withProxy(tainted: boolean, approve: boolean) {
    const asked: Array<{ host: string; port: number; method: string; secret?: string }> = [];
    let covered = 0;
    const proxy = await startEgressProxy({
      mode: "record",
      allow: [],
      deny: [],
      maxBytes: 1 << 20,
      outwardHosts: [],
      observe() {},
      admissionSafety: safety,
      // A call in progress claims to cover the host, as an outward.allow rule would.
      outwardCovered: () => {
        covered++;
        return true;
      },
      approveOutward: async (destination) => {
        asked.push(destination);
        return approve;
      },
      taint: {
        allow: [HOST],
        tainted: () => tainted,
        contacted: () => false,
      },
    });
    try {
      const result = await relayed({ egress: proxy }, { method: "POST", body: "{}" });
      return { result, asked, covered };
    } finally {
      proxy.stop();
    }
  }

  test("in a tainted session a secret-bearing request asks even when a call covers its bound destination", async () => {
    const allowed = await withProxy(true, true);
    expect(allowed.asked, "TAINTED_SECRET_REQUEST_ASKS").toEqual([
      { host: HOST, port: upstream.port!, method: "POST", secret: "ITHACA_HARBOUR" },
    ]);
    expect(allowed.covered, "COVERAGE_NOT_CONSULTED").toBe(0);
    expect(allowed.result.status).toBe(200);
    expect(allowed.result.upstream).toHaveLength(1);
    const declined = await withProxy(true, false);
    expect(declined.asked).toHaveLength(1);
    expect(declined.result.status).toBe(403);
    expect(declined.result.upstream, "DECLINED_SENDS_NOTHING").toEqual([]);
  });

  test("binding a destination approves nothing in a clean session either", async () => {
    const clean = await withProxy(false, false);
    expect(clean.asked).toHaveLength(1);
    expect(clean.result.upstream).toEqual([]);
  });
});
