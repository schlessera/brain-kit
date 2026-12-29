/**
 * An agent's copy of a finished export in its own turn temp (#2778, N4): it
 * fits or is refused before a byte is written, it is called complete only
 * when its own bytes were read back, and whatever ends it early leaves no
 * copy. The worker owns the tree, so these tests also play a worker that
 * changes it mid-copy. The last one is a real worker reading a real copy.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnTempAccess } from "@schlessera/brain-ui-sdk/server";
import type { ExportRequester, SessionExports } from "../src/session-evidence/exports.js";
import { copyToWorker } from "../src/session-evidence/worker-copy.js";
import {
  launchFixtureAgentWorker,
  prepareFixtureWorkerSandbox,
} from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { claudeLine, EVIDENCE_SESSION, lines } from "./helpers/evidence-fixture.js";
import { ExportsHost, MIB, opened, stateOf, TELEMACHUS } from "./helpers/exports-fixture.js";

const AGENT: ExportRequester = { ...TELEMACHUS, surface: "bridge" };
const PAGE = 4096;
let host: ExportsHost, tmp: string;
/** Runs at each authority check of a copy: once before it, per chunk, and before it is named. */
let onCheck: ((check: number) => void) | undefined;
let checks = 0;
beforeEach(() => {
  host = new ExportsHost();
  tmp = mkdtempSync(join(tmpdir(), "session-export-copy-"));
  onCheck = undefined;
  checks = 0;
});
afterEach(async () => {
  await host.close();
  rmSync(tmp, { recursive: true, force: true });
});

const access = (root: () => string | undefined = () => tmp): TurnTempAccess => ({
  root,
  allowanceBytes: 64 * MIB,
  scratch: "/tmp/brain-worker-scratch",
  exclude: [],
  keep: [],
  linkedText: () => "",
});
/** Three chunks: two of 64 KiB and a rest. */
async function finished() {
  host.source.text = lines(
    Array.from({ length: 5 }, (_, at) =>
      claudeLine("user", `u${at}`, null, at, "oar ".repeat(8 * 1024)),
    ),
  );
  const service = host.service(
    {},
    {
      authorize: ({ principalId, surface }) => {
        if (surface === "bridge") onCheck?.(++checks);
        return !host.refused.has(principalId);
      },
    },
  );
  const { id, artifact } = await host.finish(service);
  expect(Math.ceil(artifact!.bytes / (64 * 1024)), "the fixture spans three chunks").toBe(3);
  return { service, id, artifact: artifact! };
}
const copy = (
  service: SessionExports,
  id: string,
  options: { requester?: ExportRequester; access?: TurnTempAccess; signal?: AbortSignal } = {},
) =>
  copyToWorker(
    service,
    options.requester ?? AGENT,
    id,
    "access" in options ? options.access : access(),
    options.signal ?? new AbortController().signal,
  );
const left = () =>
  existsSync(join(tmp, "brain-exports")) ? readdirSync(join(tmp, "brain-exports")) : [];
const inFlight = () =>
  join(
    tmp,
    "brain-exports",
    left().find((name) => name.endsWith(".part"))!,
  );

describe("a complete copy", () => {
  let umask: number;
  beforeEach(() => {
    umask = process.umask(0o077);
  });
  afterEach(() => void process.umask(umask));

  test("is the export's own bytes under the answered path, and one bridge transfer", async () => {
    const { service, id, artifact } = await finished();
    const result = await copy(service, id);
    const name = `session-export-${artifact.filename.replace("session-", "")}`;
    expect(result).toEqual({
      complete: {
        // tmp-path: the worker's name for the copy; nothing is created there
        path: `/tmp/brain-exports/${name}`,
        bytes: artifact.bytes,
        sha256: artifact.sha256,
      },
    });
    expect(left()).toEqual([name]);
    const bytes = readFileSync(join(tmp, "brain-exports", name));
    const download = await opened(service.open(TELEMACHUS, id));
    expect(bytes.equals(Buffer.from(await new Response(download.stream).arrayBuffer()))).toBe(true);
    // A worker under another account can read it, whatever this server's umask.
    expect(statSync(join(tmp, "brain-exports")).mode & 0o777).toBe(0o755);
    expect(statSync(join(tmp, "brain-exports", name)).mode & 0o777).toBe(0o644);
    // A second fetch replaces the first instead of adding to it.
    expect(await copy(service, id)).toEqual(result);
    expect(left()).toEqual([name]);
    expect(stateOf(service, TELEMACHUS, id)!.transfer).toMatchObject({
      surface: "bridge",
      state: "sent",
      bytesSent: artifact.bytes,
    });
  });
});

describe("refused before a byte is written", () => {
  test("when the free space is one byte short of the file, its last page and the spare", async () => {
    const { service, id, artifact } = await finished();
    const needed = Math.ceil(artifact.bytes / PAGE) * PAGE + MIB;
    let free = needed - 1;
    const statfs = spyOn(fs, "statfsSync").mockImplementation((() => ({
      bsize: 1,
      blocks: 64 * MIB,
      bfree: free,
      bavail: free,
    })) as never);
    try {
      expect(await copy(service, id)).toEqual({
        refused: { code: "worker-capacity", retry: true, limitBytes: needed, observedBytes: free },
      });
      expect(existsSync(join(tmp, "brain-exports"))).toBe(false);
      expect(stateOf(service, TELEMACHUS, id)!.transfer, "no slot was taken").toBeUndefined();
      free = needed;
      expect(await copy(service, id)).toHaveProperty("complete");
    } finally {
      statfs.mockRestore();
    }
  });

  test("for another session's export, a guessed id, a stranger, a full transfer slot and no worker", async () => {
    const { service, id } = await finished();
    host.refused.add("melanthius");
    const refused = async (options: Parameters<typeof copy>[2], exportId = id) =>
      (await copy(service, exportId, options)) as { refused: { code: string; retry: boolean } };
    const cases = [
      [
        { requester: { ...AGENT, sessionId: "33333333-3333-4333-8333-333333333333" } },
        "unknown-export",
      ],
      [{ requester: { ...AGENT, principalId: "melanthius" } }, "not-permitted"],
      [{ access: undefined }, "no-worker"],
      [{ access: access(() => undefined) }, "no-worker"],
      [{ signal: AbortSignal.abort() }, "cancelled"],
    ] as const;
    for (const [options, code] of cases) expect((await refused(options)).refused.code).toBe(code);
    expect((await refused({}, "0".repeat(32))).refused.code).toBe("unknown-export");
    const held = [
      await opened(service.open(TELEMACHUS, id)),
      await opened(service.open(TELEMACHUS, id)),
    ];
    expect((await refused({})).refused).toEqual({ code: "transfer-busy", retry: true });
    await held[0]!.stream.cancel();
    expect(existsSync(join(tmp, "brain-exports"))).toBe(false);
    host.clock.advance(60_000);
    expect((await refused({})).refused.code).toBe("expired");
    await held[1]!.stream.cancel();
  });
});

describe("ended early", () => {
  /** The check that precedes the second chunk: one is written, two are not. */
  const MID = 5;
  for (const [ending, code, act] of [
    [
      "the turn is cancelled",
      "cancelled",
      (_: SessionExports, __: string, abort: AbortController) => abort.abort(),
    ],
    ["the right is lost", "revoked", () => void host.refused.add(AGENT.principalId)],
    [
      "the principal is revoked",
      "revoked",
      (service: SessionExports) => service.revoke([AGENT.principalId]),
    ],
    [
      "the owner discards the export",
      "cancelled",
      (service: SessionExports, id: string) => void service.cancel(TELEMACHUS, id),
    ],
    ["the transfer deadline passes", "incomplete", () => host.clock.advance(90_000)],
    ["the stored file is damaged", "artifact-lost", () => {}],
  ] as const)
    test(`no copy is left when ${ending}`, async () => {
      const { service, id } = await finished();
      const abort = new AbortController();
      if (code === "artifact-lost") {
        const stored = join(host.store, `${id}.jsonl`);
        const bytes = readFileSync(stored);
        bytes[bytes.length - 2] = 0x20;
        writeFileSync(stored, bytes);
      }
      let partial = 0;
      onCheck = (check) => {
        if (check !== MID) return;
        partial = statSync(inFlight()).size;
        act(service, id, abort);
      };
      const result = await copy(service, id, { signal: abort.signal });
      expect(partial, "the copy had begun").toBe(64 * 1024);
      expect(result).toEqual({ refused: { code, retry: code !== "revoked" } });
      expect(left()).toEqual([]);
      onCheck = undefined;
      host.refused.clear();
      if (stateOf(service, TELEMACHUS, id)!.state === "ready")
        expect(await copy(service, id), "its slot is free again").toHaveProperty("complete");
    });

  test("a right lost after the last byte still ends in no copy", async () => {
    const { service, id } = await finished();
    onCheck = () => {
      const name = left()[0];
      if (name && statSync(join(tmp, "brain-exports", name)).size > 128 * 1024)
        host.refused.add(AGENT.principalId);
    };
    expect(await copy(service, id)).toEqual({ refused: { code: "revoked", retry: false } });
    expect(left()).toEqual([]);
  });

  test("a partial copy that cannot be removed is named, with its size", async () => {
    const { service, id } = await finished();
    const abort = new AbortController();
    onCheck = (check) => check === MID && abort.abort();
    const unlink = spyOn(fs, "unlinkSync").mockImplementation(() => {
      throw Object.assign(new Error("held"), { code: "EACCES" });
    });
    try {
      const result = await copy(service, id, { signal: abort.signal });
      expect(left()).toHaveLength(1);
      expect(result).toEqual({
        refused: { code: "cancelled", retry: true },
        // tmp-path: the worker's name for the copy; nothing is created there
        residual: { path: `/tmp/brain-exports/${left()[0]}`, bytes: 64 * 1024 },
      });
    } finally {
      unlink.mockRestore();
    }
  });
});

describe("a worker that changes the tree", () => {
  const REFUSED = { refused: { code: "incomplete" as const, retry: true } };

  test("cannot aim the copy outside turn temp", async () => {
    const { service, id } = await finished();
    const outside = mkdtempSync(join(tmpdir(), "session-export-outside-"));
    try {
      symlinkSync(outside, join(tmp, "brain-exports"));
      expect(await copy(service, id)).toEqual(REFUSED);
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("gets the copy in place of a link it left under the final name", async () => {
    const { service, id, artifact } = await finished();
    const target = join(tmp, "crew-list.md");
    writeFileSync(target, "Eurylochus\n");
    mkdirSync(join(tmp, "brain-exports"));
    const name = `session-export-${artifact.filename.replace("session-", "")}`;
    symlinkSync(target, join(tmp, "brain-exports", name));
    expect(await copy(service, id)).toHaveProperty("complete");
    expect(readFileSync(target, "utf8")).toBe("Eurylochus\n");
    expect(statSync(join(tmp, "brain-exports", name)).size).toBe(artifact.bytes);
  });

  for (const [change, act] of [
    [
      "changes a byte",
      () => {
        const fd = fs.openSync(inFlight(), "r+");
        fs.writeSync(fd, "X", 0);
        fs.closeSync(fd);
      },
    ],
    ["adds to it after it was read back", () => {}],
    ["links it a second time", () => linkSync(inFlight(), join(tmp, "second-name"))],
    [
      "moves its directory away",
      () => {
        renameSync(join(tmp, "brain-exports"), join(tmp, "moved"));
        mkdirSync(join(tmp, "brain-exports"));
      },
    ],
  ] as const)
    test(`never gets a copy called complete when it ${change}`, async () => {
      const { service, id } = await finished();
      let done = false;
      onCheck = () => {
        const name = left().find((entry) => entry.endsWith(".part"));
        const size = name ? statSync(join(tmp, "brain-exports", name)).size : 0;
        // The byte changes while chunks still arrive; the rest between the read-back and the name.
        const due = change === "changes a byte" ? size > 64 * 1024 : size > 128 * 1024;
        if (done || !due) return;
        done = true;
        if (change.startsWith("adds")) appendFileSync(inFlight(), "\n");
        else act();
      };
      expect(await copy(service, id)).toEqual(REFUSED);
      expect(done).toBe(true);
      expect(left()).toEqual([]);
      if (existsSync(join(tmp, "moved"))) expect(readdirSync(join(tmp, "moved"))).toEqual([]);
    });
});

test.skipIf(process.platform !== "linux" || !Bun.which("bwrap"))(
  "a real worker reads the verified copy in its own /tmp, and it ends with the worker",
  async () => {
    const { service, id, artifact } = await finished();
    const brain = join(tmp, "brain");
    mkdirSync(join(brain, ".brain/scratch"), { recursive: true });
    const worker = launchFixtureAgentWorker({
      brainPath: brain,
      command: [
        process.execPath,
        "-e",
        "const path = (await new Response(Bun.stdin.stream()).text()).trim(); console.log(new Bun.CryptoHasher('sha256').update(await Bun.file(path).bytes()).digest('hex'))",
      ],
      env: { HOME: tmp },
      sandbox: prepareFixtureWorkerSandbox(brain),
      turnTempBytes: 8 * MIB,
    });
    try {
      const result = await copy(service, id, { access: access(() => worker.turnTemp!.root) });
      if (!("complete" in result)) throw new Error(JSON.stringify(result));
      worker.stdin.write(`${result.complete.path}\n`);
      worker.stdin.end();
      const [code, output, errors] = await Promise.all([
        worker.exited,
        new Response(worker.stdout as unknown as ReadableStream).text(),
        new Response(worker.stderr as unknown as ReadableStream).text(),
      ]);
      expect(errors).toBe("");
      expect(code).toBe(0);
      expect(output.trim()).toBe(artifact.sha256);
      expect(artifact.filename).toContain(EVIDENCE_SESSION.slice(0, 8));
    } finally {
      worker.kill("SIGKILL");
      worker.turnTemp?.close();
      worker.state?.close();
    }
  },
);
