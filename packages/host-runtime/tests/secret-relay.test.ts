/**
 * The per-turn secret relay (#5703): a host-held secret reaches only an exact
 * https origin its owner bound it to, in the header its owner chose, and never
 * comes back in an answer; a redirect is not followed, a private address is
 * refused, and every request is an outward action the owner approves.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
      [sent.headers["x-auth-token"], sent.headers["private-token"]],
      "WORKER_PLACEMENT_HEADERS_STRIPPED",
    ).toEqual([undefined, undefined]);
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

  test("a store that cannot be read makes the secret unavailable", async () => {
    const result = await relayed({
      secret: () => {
        throw new Error("store unreadable");
      },
    });
    expect(result.status).toBe(503);
    expect(reason(result.body)).toBe("secret_unavailable");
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
