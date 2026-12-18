/**
 * A real governed or strict turn worker with the secret relay linked beside
 * its proxy (#5703), as the server composes an interactive turn: the worker
 * names the relay and a secret, the loopback upstream receives the host's
 * value in the owner's header, and the value is in no environment or file the
 * worker can read.
 */
import { launchFixtureAgentWorker } from "./helpers/worker-startup-view-fixture.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { WorkerSandbox } from "../src/server/worker-sandbox.js";
import { startEgressProxy, type EgressRecord } from "../src/server/egress-proxy.js";
import { SECRET_RELAY_SOCKET_NAME, startSecretRelay } from "../src/server/secret-relay.js";

const ROOT = resolve(import.meta.dir, "../../..");
const HOST = "api.ithaca.invalid";
const SENTINEL = "odysseus-sentinel-worker-3b8d61f0";
let root: string;
let brain: string;
let ca: string;
let upstream: ReturnType<typeof Bun.serve>;
const seen: Array<{ path: string; headers: Record<string, string> }> = [];

function openssl(dir: string, argv: string[]): void {
  const child = Bun.spawnSync(["openssl", ...argv], {
    cwd: dir,
    env: { PATH: "/usr/bin:/bin", HOME: dir },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (child.exitCode !== 0) throw new Error(`openssl ${argv[0]} failed: ${child.stderr}`);
}

beforeAll(() => {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  root = mkdtempSync(join(ROOT, "tmp/worker-secret-relay-"));
  brain = join(root, "brain");
  mkdirSync(join(brain, "notes"), { recursive: true });
  writeFileSync(
    join(brain, "notes/ithaca.md"),
    "---\ntype: note\ntitle: Ithaca harbour\ncreated: 2026-07-12\nupdated: 2026-07-12\n---\nThe harbour master keeps the ship list.\n",
  );
  const pki = join(root, "pki");
  mkdirSync(pki, { mode: 0o700 });
  openssl(pki, [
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
  openssl(pki, [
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
  openssl(pki, [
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
    fetch(request) {
      const headers = Object.fromEntries(request.headers);
      seen.push({ path: new URL(request.url).pathname, headers });
      // An upstream that echoes the credential it received.
      return Response.json({ ships: ["Argo"], echoed: headers.authorization });
    },
  });
});
afterAll(() => {
  upstream?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const sandbox = (profile: "governed" | "strict"): WorkerSandbox => ({
  brain,
  restricted: false,
  profile,
  areas: [],
  scratchAliasesRemoved: [],
  ...(profile === "governed" ? { protection: { paths: [], ancestors: [] } } : {}),
});

// Scans what the worker can see for the value, then calls the relay by name.
const CALL = [
  process.execPath,
  "-e",
  `const { readdirSync, readFileSync, statSync } = require("node:fs");
  const http = require("node:http");
  const secret = process.argv[1], origin = process.argv[2];
  const found = [];
  const check = (path, text) => { if (text.includes(secret)) found.push(path); };
  const walk = (path, depth) => {
    let info; try { info = statSync(path); } catch { return; }
    if (info.isDirectory()) { if (depth > 6) return; let names = []; try { names = readdirSync(path); } catch { return; }
      for (const name of names) walk(path + "/" + name, depth + 1); return; }
    if (!info.isFile() || info.size > 1024 * 1024) return;
    try { check(path, readFileSync(path, "latin1")); } catch {}
  };
  for (const pid of readdirSync("/proc").filter((name) => /^[0-9]+$/.test(name)))
    try { check("/proc/" + pid + "/environ", readFileSync("/proc/" + pid + "/environ", "latin1")); } catch {}
  for (const path of ["/tmp", "/run", "/etc", "/root", "/var", process.cwd()]) walk(path, 0);
  const request = http.request({ socketPath: process.env.BRAIN_SECRET_RELAY_SOCKET, path: "/v1/ships", method: "GET",
    headers: { "x-brain-secret": "ITHACA_HARBOUR", "x-brain-secret-origin": origin } }, (response) => {
    let body = ""; response.on("data", (chunk) => (body += chunk));
    response.on("end", () => console.log(JSON.stringify({ env: process.env, found, status: response.statusCode, body })));
  });
  request.on("error", (error) => console.log(JSON.stringify({ env: process.env, found, error: String(error) })));
  request.end();`,
];

async function run(profile: "governed" | "strict") {
  const records: EgressRecord[] = [];
  const asked: string[] = [];
  const origin = `https://${HOST}:${upstream.port}`;
  const proxy = await startEgressProxy({
    mode: "record",
    allow: [],
    deny: [],
    maxBytes: 4 * 1024 * 1024,
    outwardHosts: [],
    observe: (record) => records.push(record),
    // The owner approves the outward card.
    approveOutward: async (destination) => {
      asked.push(`${destination.method} ${destination.host} ${destination.secret}`);
      return true;
    },
  });
  const relay = startSecretRelay({
    egress: proxy,
    secret: (name) =>
      name === "ITHACA_HARBOUR"
        ? { value: SENTINEL, origins: [origin], placement: "bearer" }
        : undefined,
    lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    allowRanges: ["127.0.0.0/8"],
    ca,
  });
  seen.length = 0;
  try {
    linkSync(relay.socketPath, join(proxy.dir, SECRET_RELAY_SOCKET_NAME));
    const worker = launchFixtureAgentWorker({
      brainPath: brain,
      command: [...CALL, SENTINEL, origin],
      sandbox: sandbox(profile),
      turnTempBytes: 16 * 1024 * 1024,
      egress: { proxyDir: proxy.dir },
      env: { PATH: "/usr/bin:/bin", HOME: "/tmp", LANG: "C.UTF-8", BRAIN_ROOT: brain },
    });
    try {
      worker.stdin.end();
      const [exit, stdout, stderr] = await Promise.all([
        worker.exited,
        new Response(worker.stdout as never).text(),
        new Response(worker.stderr as never).text(),
      ]);
      return { exit, stdout, stderr, records, asked, seen: [...seen] };
    } finally {
      worker.turnTemp?.close();
    }
  } finally {
    await relay.stop();
    proxy.stop();
  }
}

describe.each(["governed", "strict"] as const)(
  "a %s turn worker with the secret relay",
  (profile) => {
    test("reaches the bound origin by name; the value is never in the worker", async () => {
      const { exit, stdout, stderr, records, asked, seen: sent } = await run(profile);
      expect(exit, stderr).toBe(0);
      const out = JSON.parse(stdout.trim().split("\n").at(-1)!) as {
        env: Record<string, string>;
        found: string[];
        status?: number;
        body?: string;
        error?: string;
      };
      expect(out.error).toBeUndefined();
      expect(out.env.BRAIN_SECRET_RELAY_SOCKET, "WORKER_NAMES_THE_SECRET_RELAY").toBe(
        "/run/brain-egress/secrets.sock",
      );
      expect(
        Object.values(out.env).filter((value) => value.includes(SENTINEL)),
        "WORKER_ENV_HOLDS_NO_SECRET",
      ).toEqual([]);
      expect(out.found, "WORKER_FILESYSTEM_HOLDS_NO_SECRET").toEqual([]);
      expect(out.status).toBe(200);
      expect(
        sent.map((entry) => entry.headers.authorization),
        "UPSTREAM_RECEIVED_HOST_SECRET",
      ).toEqual([`Bearer ${SENTINEL}`]);
      expect(out.body, "ECHOED_SECRET_SCRUBBED").not.toContain(SENTINEL);
      expect(asked, "SECRET_REQUEST_ASKED").toEqual([`GET ${HOST} ITHACA_HARBOUR`]);
      expect(records.some((record) => record.host === HOST && record.outcome === "completed")).toBe(
        true,
      );
    });
  },
);
