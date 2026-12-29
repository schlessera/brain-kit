import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { open, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import type {
  SessionExportRefusalCode,
  SessionExportSqlite,
} from "@schlessera/brain-ui-sdk/protocol";
import { until } from "../../../tests/helpers/until";
import { ActivityEvidence, type SqliteCapability } from "../src/db/evidence-activity.js";
import { ExportLedger, ExportStoreUnavailable } from "../src/db/export-ledger.js";
import { mayExport, type ExportAuthority } from "../src/session-evidence/authorization.js";
import type { SessionExports } from "../src/session-evidence/exports.js";
import { prepareEvidence } from "../src/session-evidence/prepare.js";
import { EXPORT_METADATA_BYTES } from "../src/session-evidence/policy.js";
import { parseSessionExportSettings } from "../src/config/session-exports.js";
import type { Principal } from "../src/db/principals.js";
import { claudeLine, EVIDENCE_SESSION, lines } from "./helpers/evidence-fixture.js";
import {
  admitted,
  ExportsHost,
  MIB,
  opened,
  stateOf,
  refusedCode,
  RESERVED,
  SETTINGS,
  TELEMACHUS,
} from "./helpers/exports-fixture.js";

const PENELOPE = { ...TELEMACHUS, principalId: "penelope" };
const GUESSED = "0".repeat(32);
let host: ExportsHost;
beforeEach(() => {
  host = new ExportsHost();
});
afterEach(() => host.close());

const used = (service: SessionExports) =>
  (service as unknown as { ledger: ExportLedger }).ledger.usedBytes();
const read = async (stream: ReadableStream<Uint8Array>) => new Response(stream).text();

describe("one preparation at a time", () => {
  test("a second request is refused before it reads, reserves or creates anything", async () => {
    const service = host.service();
    host.source.hold();
    const first = admitted(service.start(TELEMACHUS));
    expect(first.state).toBe("preparing");
    // Both surfaces share the slot.
    const second = service.start({ ...PENELOPE, surface: "bridge" });
    expect(second).toEqual({ refused: { code: "preparation-busy", retry: true } });
    await until(() => host.source.opened > 0, "the first preparation to read");
    expect(host.source.opened).toBe(1);
    expect(host.files()).toEqual([`${first.id}.part`]);
    expect(used(service)).toBe(RESERVED);
    host.source.release();
    expect((await host.settled(service, first.id)).state).toBe("ready");
    expect(host.source.opened).toBe(1);
    expect((await host.finish(service, PENELOPE)).state).toBe("ready");
  });

  test("a cancelled preparation keeps the slot until it has really stopped", async () => {
    const service = host.service();
    host.source.hold();
    const { id } = admitted(service.start(TELEMACHUS));
    const stopped = service.cancel(TELEMACHUS, id);
    expect(stateOf(service, TELEMACHUS, id)!.state).toBe("cancelled");
    expect(refusedCode(service.start(TELEMACHUS))).toBe("preparation-busy");
    await stopped;
    host.source.release();
    expect((await host.finish(service)).state).toBe("ready");
  });

  test("a second server process on the same database shares the slot", async () => {
    const one = host.service(),
      two = host.service();
    host.source.hold();
    const first = admitted(one.start(TELEMACHUS));
    expect(refusedCode(two.start(PENELOPE))).toBe("preparation-busy");
    host.source.release();
    await host.settled(one, first.id);
    expect((await host.finish(two, PENELOPE)).state).toBe("ready");
  });

  /** Holds the close of the file a preparation wrote, which the store does last. */
  async function holdClose() {
    const probe = await open(host.host.dbPath, "r");
    const handles = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const close = handles.close;
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const held = { closing: false, release, restore: () => void (handles.close = close) };
    handles.close = async function (this: FileHandle) {
      const { ino } = await this.stat();
      const ours = host.files().some((name) => statSync(join(host.store, name)).ino === ino);
      if (ours) {
        held.closing = true;
        await gate;
      }
      return close.call(this);
    };
    return held;
  }

  test("an export is ready only once the slot it held is free, for every server process", async () => {
    const one = host.service(),
      two = host.service();
    const held = await holdClose();
    try {
      const { id } = admitted(one.start(TELEMACHUS));
      await until(() => held.closing, "the finished file to be closed");
      for (const service of [one, two])
        expect([
          stateOf(service, TELEMACHUS, id)!.state,
          refusedCode(service.start(PENELOPE)),
        ]).toEqual(["preparing", "preparation-busy"]);
      held.release();
      expect((await host.settled(two, id)).state).toBe("ready");
    } finally {
      held.release();
      held.restore();
    }
    expect((await host.finish(two, PENELOPE)).state).toBe("ready");
    expect((await host.finish(one)).state).toBe("ready");
  });

  for (const [end, method] of [
    ["ready", "ready"],
    ["refused", "end"],
  ] as const)
    test(`nothing runs between the ${end} commit and the slot being free`, async () => {
      const service = host.service();
      if (end === "refused") host.source.missing = true;
      const { ledger } = service as unknown as { ledger: ExportLedger };
      const commit = ledger[method] as (...input: unknown[]) => boolean;
      let next: ReturnType<SessionExports["start"]> | undefined;
      (ledger as unknown as Record<string, unknown>)[method] = (...input: unknown[]) => {
        const committed = commit.apply(ledger, input);
        // The first moment at which any reader could see the new state.
        if (!next) queueMicrotask(() => (next ??= service.start(PENELOPE)));
        return committed;
      };
      const first = admitted(service.start(TELEMACHUS));
      await until(() => next !== undefined, "the commit");
      expect(stateOf(service, TELEMACHUS, first.id)!.state).toBe(end);
      expect(admitted(next!).state).toBe("preparing");
      await host.settled(service, admitted(next!).id, PENELOPE);
    });

  test("a preparation another process cancelled keeps the slot until its own has stopped", async () => {
    const one = host.service(),
      two = host.service();
    host.source.hold();
    const { id } = admitted(one.start(TELEMACHUS));
    await until(() => host.source.opened === 1, "the first preparation to read");
    expect(await two.cancel(TELEMACHUS, id)).toMatchObject({ state: "cancelled" });
    // The first process has not noticed: it still reads, and still has its file.
    for (const service of [one, two])
      expect(refusedCode(service.start(PENELOPE))).toBe("preparation-busy");
    expect(host.files()).toEqual([`${id}.part`]);
    host.source.release();
    await until(() => host.files().length === 0, "the first process to stop");
    expect(host.source.opened).toBe(1);
    expect((await host.finish(two, PENELOPE)).state).toBe("ready");
  });

  test("a file that cannot be removed holds its disk, not the slot", async () => {
    const one = host.service(),
      two = host.service();
    host.source.hold();
    const { id } = admitted(one.start(TELEMACHUS));
    await until(() => host.files().length === 1, "the file");
    const part = join(host.store, `${id}.part`);
    rmSync(part);
    mkdirSync(part);
    await one.cancel(TELEMACHUS, id);
    host.source.release();
    expect(used(two)).toBe(RESERVED);
    expect((await host.finish(two, PENELOPE)).state).toBe("ready");
    rmSync(part, { recursive: true });
  });

  const ENDINGS: readonly [
    string,
    (service: SessionExports, id: string) => unknown,
    { state: string; code: string },
  ][] = [
    [
      "is cancelled",
      (service, id) => service.cancel(TELEMACHUS, id),
      { state: "cancelled", code: "cancelled" },
    ],
    [
      "loses its caller",
      (service) => service.revoke(["telemachus"]),
      { state: "refused", code: "revoked" },
    ],
    [
      "belongs to a deleted chat",
      (service) => service.discardSession(EVIDENCE_SESSION),
      { state: "cancelled", code: "cancelled" },
    ],
    [
      "finds its caller's rights gone when it checks",
      () => {
        host.refused.add("telemachus");
        host.source.release();
      },
      { state: "refused", code: "revoked" },
    ],
  ];
  for (const [ending, act, outcome] of ENDINGS)
    test(`the slot, the disk and the files are free after a preparation ${ending}`, async () => {
      const service = host.service();
      host.source.hold();
      const { id } = admitted(service.start(TELEMACHUS));
      await until(() => host.source.opened > 0, "the preparation to read");
      expect(host.source.opened).toBe(1);
      expect(host.files()).toEqual([`${id}.part`]);
      await act(service, id);
      const status = await host.settled(service, id, PENELOPE);
      expect({ state: status.state, code: status.outcome?.code }).toEqual(outcome as never);
      expect(status.artifact).toBeUndefined();
      expect(host.files()).toEqual([]);
      expect(used(service)).toBe(0);
      host.source.release();
      expect((await host.finish(service, PENELOPE)).state).toBe("ready");
    });

  const REFUSALS: readonly [string, () => SessionExports, SessionExportRefusalCode][] = [
    [
      "source",
      () => {
        host.source.text = `${"x".repeat(300 * 1024)}\n`;
        return host.service();
      },
      "record-too-large",
    ],
    [
      "output",
      () => {
        host.source.text = lines(
          Array.from({ length: 8 }, (_, at) =>
            claudeLine("user", `u${at}`, null, at, "oar".repeat(50 * 1024)),
          ),
        );
        return host.service();
      },
      "output-too-large",
    ],
    [
      "backend",
      () => host.service({}, { backend: async () => ({ id: "none" }) }),
      "source-unsupported",
    ],
    [
      "unexpected",
      () =>
        host.service(
          {},
          {
            backend: async () => {
              throw new Error("the registry is gone");
            },
          },
        ),
      "preparation-failed",
    ],
  ];
  for (const [name, setup, code] of REFUSALS)
    test(`the slot, the disk and the files are free after a ${name} refusal`, async () => {
      const service = setup();
      const status = await host.finish(service);
      expect([status.state, status.outcome?.code]).toEqual(["refused", code]);
      expect(host.files()).toEqual([]);
      expect(used(service)).toBe(0);
      expect(refusedCode(service.start(TELEMACHUS))).toBeUndefined();
    });

  test("a file that does not validate is never published", async () => {
    const service = host.service(
      {},
      {
        prepare: async ({ sink }) => {
          sink.write(new TextEncoder().encode("not evidence\n"));
          return { bytes: 13, records: 0 } as never;
        },
      },
    );
    const status = await host.finish(service);
    expect([status.state, status.outcome?.code]).toEqual(["refused", "preparation-failed"]);
    expect(host.files()).toEqual([]);
  });
});

describe("the disk pool", () => {
  test("a finished export holds what its file uses, not what was reserved", async () => {
    const service = host.service();
    const { id, artifact } = await host.finish(service);
    const file = join(host.store, `${id}.jsonl`);
    expect(statSync(file).size).toBe(artifact!.bytes);
    expect(new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex")).toBe(
      artifact!.sha256,
    );
    expect(artifact!.filename).toBe(`session-11111111-${artifact!.sha256.slice(0, 8)}.jsonl`);
    expect(used(service)).toBe(statSync(file).blocks * 512 + EXPORT_METADATA_BYTES);
    expect(used(service)).toBeLessThan(RESERVED);
    // Private to the server's own account.
    expect(statSync(host.store).mode & 0o777).toBe(0o700);
    for (const name of readdirSync(host.store))
      expect([name, statSync(join(host.store, name)).mode & 0o077]).toEqual([name, 0]);
  });

  for (const outputBytes of [MIB, 2 * MIB])
    test(`admits at the exact boundary and refuses one byte below it, with a ${outputBytes / MIB} MiB output cap`, async () => {
      const policy = { ...SETTINGS.policy, outputBytes };
      const first = host.service({ policy });
      await host.finish(first);
      const exact = used(first) + outputBytes + EXPORT_METADATA_BYTES;
      const opened = host.source.opened;
      expect(host.service({ policy, poolBytes: exact - 1 }).start(TELEMACHUS)).toMatchObject({
        refused: { code: "artifact-capacity", limitBytes: exact - 1, observedBytes: used(first) },
      });
      expect(host.source.opened).toBe(opened);
      // Exactly enough to be admitted. The lookup has no call to record, but its cursor needs a page.
      const { id } = admitted(host.service({ policy, poolBytes: exact }).start(TELEMACHUS));
      expect((await host.settled(first, id)).outcome?.code).toBe("artifact-capacity");
      expect(host.files()).toHaveLength(1);
    });

  test("expired exports make room before a refusal; unexpired ones never do", async () => {
    const service = host.service();
    const first = await host.finish(service);
    const tight = host.service({ poolBytes: used(service) + RESERVED - 1 });
    expect(tight.start(TELEMACHUS)).toMatchObject({
      refused: { code: "artifact-capacity", retry: true, freesAt: first.artifact!.expiresAt },
    });
    expect(stateOf(service, TELEMACHUS, first.id)!.state).toBe("ready");
    expect(host.files()).toEqual([`${first.id}.jsonl`]);
    host.clock.advance(SETTINGS.ttlMs - 1);
    expect(refusedCode(tight.start(TELEMACHUS))).toBe("artifact-capacity");
    host.clock.advance(1);
    const next = admitted(tight.start(TELEMACHUS));
    expect(host.files()).not.toContain(`${first.id}.jsonl`);
    expect(stateOf(service, TELEMACHUS, first.id)!.state).toBe("expired");
    await host.settled(service, next.id);
  });

  test("a file that cannot be removed stays counted, and is retried", async () => {
    const service = host.service();
    const { id } = await host.finish(service);
    const held = used(service),
      file = join(host.store, `${id}.jsonl`);
    // A directory in the file's place: unlink fails, whoever runs the test.
    rmSync(file);
    mkdirSync(file);
    await service.cancel(TELEMACHUS, id);
    expect(stateOf(service, TELEMACHUS, id)!.state).toBe("cancelled");
    expect(used(service)).toBe(held);
    expect(refusedCode(host.service({ poolBytes: held + RESERVED - 1 }).start(TELEMACHUS))).toBe(
      "artifact-capacity",
    );
    rmSync(file, { recursive: true });
    host.clock.advance(60_000);
    expect(used(service)).toBe(0);
  });

  test("a file no export accounts for is removed, or counted while it cannot be", async () => {
    const service = host.service();
    await host.finish(service);
    const before = used(service);
    const stray = join(host.store, `${"ab".repeat(16)}.part`),
      foreign = join(host.store, "a-note-by-mentor.txt");
    writeFileSync(stray, new Uint8Array(3 * MIB));
    writeFileSync(foreign, "not ours to delete");
    expect(used(service)).toBeGreaterThanOrEqual(before + 3 * MIB);
    host.clock.advance(60_000);
    expect(existsSync(stray)).toBe(false);
    // One that cannot be removed takes its room from the next export.
    mkdirSync(stray);
    writeFileSync(join(stray, "anchor"), "");
    expect(
      host.service({ poolBytes: used(service) + RESERVED - 1 }).start(TELEMACHUS),
    ).toMatchObject({
      refused: { code: "artifact-capacity", observedBytes: used(service) },
    });
    expect(existsSync(foreign)).toBe(true);
  });

  test("the lookup's disk is granted from the same pool", async () => {
    const service = host.service();
    host.source.text = lines([
      claudeLine("assistant", "a1", null, 1, [
        { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/srv/ithaca/fleet.md" } },
      ]),
    ]);
    let during = 0;
    const watched = host.service(
      {},
      {
        prepare: (job) =>
          prepareEvidence(job, { onCheckpoint: () => (during = Math.max(during, used(service))) }),
      },
    );
    expect((await host.finish(watched)).state).toBe("ready");
    expect(during).toBe(RESERVED + MIB);
    expect(used(service)).toBeLessThan(RESERVED);
  });
});

describe("the SQLite result the limits show", () => {
  const STARTED = "2026-07-12T07:00:00.000Z";
  const none = { version: null, sourceId: null };
  const old = { version: "3.41.0", sourceId: "ithaca" };
  /** A service whose exports meet the given capability, or a database that does not open. */
  function meeting(startup: SessionExportSqlite, next: { found?: SqliteCapability | "closed" }) {
    return host.service(
      {},
      {
        sqlite: () => startup,
        prepare: (job) =>
          prepareEvidence(job, {
            openActivity(path, observer) {
              const { found } = next;
              if (found === "closed") throw new Error("unable to open database file");
              const activity = new ActivityEvidence(path, observer);
              if (found) activity.probe = () => found;
              return activity;
            },
          }),
      },
    );
  }

  test("is the startup's until an export asks, and then the export's", async () => {
    const startup = { ...none, octetLength: "unknown", checkedAt: STARTED } as const;
    const service = meeting(startup, {});
    expect(service.limits().sqlite).toEqual(startup);
    host.source.hold();
    const { id } = admitted(service.start(TELEMACHUS));
    // It is the admission's answer: known before the transcript is read.
    await until(() => host.source.opened === 1, "the transcript to be asked for");
    const { version, sourceId } = new Database(":memory:")
      .query("SELECT sqlite_version() AS version, sqlite_source_id() AS sourceId")
      .get() as { version: string; sourceId: string };
    const found = {
      version,
      sourceId,
      octetLength: "supported",
      checkedAt: new Date(host.clock.now()).toISOString(),
    } as const;
    expect(service.limits().sqlite).toEqual(found);
    host.clock.advance(5_000);
    host.source.release();
    expect((await host.settled(service, id)).state).toBe("ready");
    expect(service.limits().sqlite).toEqual(found);
  });

  test("follows every later export, also one it refuses", async () => {
    const next: { found?: SqliteCapability | "closed" } = {};
    const startup = { ...old, octetLength: "supported", checkedAt: STARTED } as const;
    const service = meeting(startup, next);
    for (const [found, shown] of [
      [
        { ...old, octetLength: "unsupported", reason: "sqlite-version", retry: false },
        { ...old, octetLength: "unsupported" },
      ],
      [
        { ...old, octetLength: "unknown", reason: "probe-error", retry: true },
        { ...old, octetLength: "unknown" },
      ],
      [
        { ...old, octetLength: "supported" },
        { ...old, octetLength: "supported" },
      ],
      ["closed", { ...none, octetLength: "unknown" }],
    ] as const) {
      next.found = found;
      host.clock.advance(1_000);
      const checkedAt = new Date(host.clock.now()).toISOString();
      const { outcome } = await host.finish(service);
      expect(outcome?.code).toBe(
        shown.octetLength === "supported" ? undefined : "activity-size-unenforceable",
      );
      expect(service.limits().sqlite).toEqual({ ...shown, checkedAt });
    }
  });

  test("does not change for a request that starts no export", async () => {
    const startup = { ...none, octetLength: "unknown", checkedAt: STARTED } as const;
    const service = meeting(startup, {});
    host.refused.add("telemachus");
    expect(refusedCode(service.start(TELEMACHUS))).toBe("not-permitted");
    expect(service.limits().sqlite).toEqual(startup);
  });
});

describe("a full disk", () => {
  /** The databases closed since, by file, and SQLite's own refusal of a statement it has no page for. */
  function fullDisk(statement: string) {
    const { query, close, exec } = Database.prototype;
    const closed: string[] = [];
    let refused = 0;
    const pages = (db: Database, limit: string) => {
      const [name] = Object.values(query.call(db, "PRAGMA page_count").get() as object);
      query.call(db, `PRAGMA max_page_count = ${limit || name}`).get();
    };
    Database.prototype.query = function (this: Database, sql: string) {
      if (sql.startsWith(statement)) {
        refused++;
        pages(this, "");
      }
      return query.call(this, sql);
    } as never;
    Database.prototype.exec = function (this: Database, sql: string) {
      if (sql === statement) {
        refused++;
        throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
      }
      return exec.call(this, sql);
    } as never;
    Database.prototype.close = function (this: Database, ...how: []) {
      closed.push(basename(this.filename));
      return close.call(this, ...how);
    };
    return {
      closed,
      refused: () => refused,
      restore: () => Object.assign(Database.prototype, { query, close, exec }),
    };
  }

  for (const [when, statement] of [
    ["takes no more calls", "INSERT INTO calls"],
    ["cannot be committed", "COMMIT"],
  ] as const)
    test(`a lookup that ${when} refuses as storage-full and leaves nothing open`, async () => {
      host.source.text = lines(
        Array.from({ length: 2_000 }, (_, at) =>
          claudeLine("assistant", `a${at}`, null, 1, [
            { type: "tool_use", id: `ship-${at}`, name: "Bash", input: {} },
          ]),
        ),
      );
      const service = host.service();
      const disk = fullDisk(statement);
      try {
        const { id, state, outcome } = await host.finish(service);
        expect(disk.refused()).toBeGreaterThan(0);
        expect([state, outcome]).toEqual(["refused", { code: "storage-full", retry: true }]);
        for (const name of [`${id}.work`, basename(host.host.dbPath)])
          expect([name, disk.closed.filter((file) => file === name).length]).toEqual([name, 1]);
      } finally {
        disk.restore();
      }
      expect(host.log).toEqual([]);
      expect([host.files(), used(service)]).toEqual([[], 0]);
      expect((await host.finish(service)).state).toBe("ready");
    });

  test("a ledger that cannot grow says that the disk is full, not that its folder is at fault", () => {
    const service = host.service();
    expect(service.list(TELEMACHUS)).toMatchObject({ exports: [] });
    expect(used(service)).toBe(0);
    const disk = fullDisk("INSERT INTO exports");
    const sessionId = "ithaca".repeat(20_000);
    try {
      expect(service.start({ ...TELEMACHUS, sessionId })).toEqual({
        refused: { code: "storage-full", retry: true },
      });
      expect(disk.refused()).toBe(1);
    } finally {
      disk.restore();
    }
  });
});

describe("interruption and restart", () => {
  const ledgerOf = (instance: string) =>
    new ExportLedger(
      host.store,
      instance.repeat(32),
      () => true,
      () => host.clock.now(),
    );
  const input = {
    sessionId: EVIDENCE_SESSION,
    surface: "api",
    principalId: "telemachus",
    reservation: RESERVED,
    poolBytes: SETTINGS.poolBytes,
    ttlMs: SETTINGS.ttlMs,
    sourceLimit: 1,
  } as const;

  for (const [step, kinds] of [
    ["while the file is written", ["part", "work"]],
    ["after the publishing commit", ["part"]],
    ["after the rename", ["jsonl"]],
  ] as const)
    test(`a crash ${step} leaves nothing ready`, async () => {
      const dead = ledgerOf("d"),
        id = "e".repeat(32);
      dead.admit({ ...input, id });
      if (step !== "while the file is written")
        dead.publishing(id, 1, { bytes: 5, sha256: "f".repeat(64) });
      for (const kind of kinds) writeFileSync(dead.path(id, kind), "ship\n");
      dead.close();
      const service = host.service();
      expect(service.status(TELEMACHUS, id)).toMatchObject({
        state: "refused",
        outcome: { code: "interrupted", retry: true },
      });
      expect(host.files()).toEqual([]);
      expect(used(service)).toBe(0);
      expect(refusedCode(await service.open(TELEMACHUS, id))).toBe("interrupted");
    });

  test("a finished export survives a restart with its lifetime unchanged", async () => {
    const first = host.service();
    const ready = await host.finish(first);
    await first.close();
    host.clock.advance(SETTINGS.ttlMs - 1);
    const next = host.service();
    expect(next.status(TELEMACHUS, ready.id)).toEqual(ready);
    await read((await opened(next.open(TELEMACHUS, ready.id))).stream);
    host.clock.advance(1);
    expect(stateOf(next, TELEMACHUS, ready.id)!.state).toBe("expired");
  });

  test("a stopped process keeps its export; only its death gives it up", async () => {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "helpers/exports-owner-child.ts"), host.host.dbPath],
      { stdout: "pipe", stderr: "inherit" },
    );
    try {
      const reader = child.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("holding\n");
      child.kill("SIGSTOP");
      const service = host.service();
      // However long it is stopped: a clock never decides that an owner is dead.
      host.clock.advance(7 * 24 * 60 * 60 * 1_000);
      expect(refusedCode(service.start(TELEMACHUS))).toBe("preparation-busy");
      expect(used(service)).toBe(RESERVED);
      child.kill("SIGKILL");
      await child.exited;
      expect((await host.finish(service)).state).toBe("ready");
      expect(host.files()).toHaveLength(1);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });

  test("an owner whose row was taken over cannot publish", async () => {
    const service = host.service();
    host.source.hold();
    const { id } = admitted(service.start(TELEMACHUS));
    await until(() => host.source.opened > 0, "the preparation to read");
    // What another process does once it has seen this one's lock free.
    const other = ledgerOf("b");
    other.end(id, "refused", { code: "interrupted", retry: true });
    other.close();
    host.source.release();
    // The old owner cleans up after itself when it notices.
    await until(() => host.files().length === 0 && used(service) === 0, "the old owner to stop");
    const status = stateOf(service, TELEMACHUS, id)!;
    expect([status.state, status.outcome?.code]).toEqual(["refused", "interrupted"]);
  });

  test("a damaged ledger is replaced once no live process trusts it", async () => {
    const first = host.service();
    await host.finish(first);
    await first.close();
    for (const suffix of ["-wal", "-shm"])
      rmSync(join(host.store, `ledger.sqlite${suffix}`), { force: true });
    writeFileSync(join(host.store, "ledger.sqlite"), "the sirens wrote this".repeat(400));
    const service = host.service();
    expect(host.files()).toEqual([]);
    expect((await host.finish(service)).state).toBe("ready");
  });

  test("shutdown ends a preparation and its downloads, and says so", async () => {
    const service = host.service();
    const ready = await host.finish(service);
    const transfer = await opened(service.open(TELEMACHUS, ready.id));
    host.source.hold();
    const running = admitted(service.start(TELEMACHUS));
    await until(() => host.source.opened === 2, "the preparation to read");
    await service.close();
    await expect(read(transfer.stream)).rejects.toThrow("interrupted");
    expect(refusedCode(service.start(TELEMACHUS))).toBe("store-unavailable");
    const next = host.service();
    expect(stateOf(next, TELEMACHUS, running.id)!.outcome?.code).toBe("interrupted");
    expect(stateOf(next, TELEMACHUS, ready.id)!.transfer?.state).toBe("incomplete");
    expect(readdirSync(host.store).filter((name) => name.endsWith(".owner"))).toEqual([]);
  });

  test("a store that is not a private directory refuses, and an open one is closed", async () => {
    const elsewhere = join(host.host.directory, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, host.store);
    const service = host.service();
    expect(service.start(TELEMACHUS)).toEqual({
      refused: { code: "store-unavailable", retry: true, reason: "unsafe-directory" },
    });
    expect(readdirSync(elsewhere)).toEqual([]);
    rmSync(host.store);
    mkdirSync(host.store);
    chmodSync(host.store, 0o755);
    expect((await host.finish(service)).state).toBe("ready");
    expect(statSync(host.store).mode & 0o777).toBe(0o700);
  });

  test("a store that stops answering is named to whoever asks about one export or ends it", async () => {
    const service = host.service();
    host.source.hold();
    const { id } = admitted(service.start(TELEMACHUS));
    await until(() => host.source.opened === 1, "the preparation to read");
    const refused = {
      refused: { code: "store-unavailable", retry: true, reason: "busy" },
    } as const;
    const waiting = service.prepare(PENELOPE, new AbortController().signal);
    expect(refusedCode(await waiting)).toBe("preparation-busy");
    for (const method of ["get", "latestTransfer"] as const) {
      const broken = spyOn(ExportLedger.prototype, method).mockImplementation(() => {
        throw new ExportStoreUnavailable("busy");
      });
      try {
        expect(service.status(TELEMACHUS, id), method).toEqual(refused);
      } finally {
        broken.mockRestore();
      }
    }
    // The preparation stops although its end could not be recorded yet.
    const broken = spyOn(ExportLedger.prototype, "end").mockImplementationOnce(() => {
      throw new ExportStoreUnavailable("busy");
    });
    try {
      expect(await service.cancel(TELEMACHUS, id)).toEqual(refused);
    } finally {
      broken.mockRestore();
    }
    expect((await host.settled(service, id)).outcome?.code).toBe("cancelled");
  });

  test("a waiting caller is told that the store stopped answering, or that the server is closing", async () => {
    for (const reason of ["busy", "closing"] as const) {
      const service = host.service();
      host.source.opened = 0;
      host.source.hold();
      const waiting = service.prepare(TELEMACHUS, new AbortController().signal);
      await until(() => host.source.opened === 1, "the preparation to read");
      const broken = spyOn(ExportLedger.prototype, "get");
      try {
        if (reason === "closing") await service.close();
        else
          broken.mockImplementation(() => {
            throw new ExportStoreUnavailable("busy");
          });
        host.source.release();
        expect(await waiting).toEqual({
          refused: { code: "store-unavailable", retry: true, reason },
        });
      } finally {
        broken.mockRestore();
      }
    }
  });

  test("a database that is not a file has no store", () => {
    expect(host.service({}, { dbPath: ":memory:" }).start(TELEMACHUS)).toEqual({
      refused: { code: "store-unavailable", retry: false, reason: "no-database-file" },
    });
  });
});

describe("downloads", () => {
  test("sends the validated file and says that it did", async () => {
    const service = host.service();
    const { id, artifact } = await host.finish(service);
    const transfer = await opened(service.open(TELEMACHUS, id));
    expect(stateOf(service, TELEMACHUS, id)!.transfer).toMatchObject({ state: "active" });
    const text = await read(transfer.stream);
    expect(text).toBe(readFileSync(join(host.store, `${id}.jsonl`), "utf8"));
    expect(stateOf(service, TELEMACHUS, id)!.transfer).toMatchObject({
      state: "sent",
      bytesSent: artifact!.bytes,
    });
  });

  test("a third at once is refused, and two of one export take two slots", async () => {
    const service = host.service();
    const { id } = await host.finish(service);
    const first = await opened(service.open(TELEMACHUS, id));
    await opened(service.open(PENELOPE, id));
    expect(await service.open(TELEMACHUS, id)).toEqual({
      refused: { code: "transfer-busy", retry: true },
    });
    // Another process on this store has no slots of its own.
    expect(refusedCode(await host.service().open(TELEMACHUS, id))).toBe("transfer-busy");
    await first.stream.cancel();
    await read((await opened(service.open(TELEMACHUS, id))).stream);
  });

  test("access ends at expiry, and does not move it", async () => {
    const service = host.service();
    const { id, artifact } = await host.finish(service);
    host.clock.advance(SETTINGS.ttlMs - 1);
    const before = await opened(service.open(TELEMACHUS, id));
    host.clock.advance(1);
    for (const _ of ["at", "after"]) {
      expect(await service.open(TELEMACHUS, id)).toEqual({
        refused: { code: "expired", retry: false },
      });
      host.clock.advance(1);
    }
    expect(service.status(TELEMACHUS, id)).toMatchObject({
      state: "expired",
      artifact: { expiresAt: artifact!.expiresAt },
    });
    // The download admitted in time still finishes; its file goes afterwards.
    expect(used(service)).toBeGreaterThan(0);
    expect(host.files()).toEqual([`${id}.jsonl`]);
    expect((await read(before.stream)).length).toBe(artifact!.bytes);
    expect(host.files()).toEqual([]);
    expect(used(service)).toBe(0);
  });

  test("the deadline ends a download as incomplete", async () => {
    const service = host.service({ transferMs: 10_000 });
    host.source.text = lines(
      Array.from({ length: 4 }, (_, at) =>
        claudeLine("user", `u${at}`, null, at, "oar".repeat(20 * 1024)),
      ),
    );
    const { id } = await host.finish(service);
    const { stream } = await opened(service.open(TELEMACHUS, id));
    const reader = stream.getReader();
    expect((await reader.read()).value).toHaveLength(64 * 1024);
    host.clock.advance(9_999);
    expect((await reader.read()).value).toHaveLength(64 * 1024);
    host.clock.advance(1);
    await expect(reader.read()).rejects.toThrow("deadline");
    await until(
      () => stateOf(service, TELEMACHUS, id)!.transfer?.state !== "active",
      "the download to be recorded",
    );
    expect(service.status(TELEMACHUS, id)).toMatchObject({
      state: "ready",
      transfer: { state: "incomplete", bytesSent: 128 * 1024 },
    });
    await opened(service.open(TELEMACHUS, id));
    await opened(service.open(TELEMACHUS, id));
  });

  const STOPS: readonly [
    string,
    (service: SessionExports, id: string, abort: AbortController) => unknown,
  ][] = [
    ["a disconnect", (_service, _id, abort) => abort.abort()],
    ["a discard", (service, id) => service.cancel(PENELOPE, id)],
    ["a revocation", (service) => service.revoke(["telemachus"])],
    ["rights that ended", () => void host.refused.add("telemachus")],
  ];
  for (const [name, act] of STOPS)
    test(`${name} stops a download and frees its slot and file handle`, async () => {
      const service = host.service({ transfers: 1 });
      const { id } = await host.finish(service);
      const abort = new AbortController();
      const { stream } = await opened(service.open(TELEMACHUS, id, abort.signal));
      const handles = () =>
        readdirSync("/proc/self/fd").filter((fd) => {
          try {
            return readlinkSync(`/proc/self/fd/${fd}`).includes(id);
          } catch {
            return false;
          }
        }).length;
      if (process.platform === "linux") expect(handles()).toBe(1);
      await act(service, id, abort);
      await expect(read(stream)).rejects.toThrow();
      await until(
        () => stateOf(service, PENELOPE, id)!.transfer?.state !== "active",
        "the download to be recorded",
      );
      expect(stateOf(service, PENELOPE, id)!.transfer).toMatchObject({
        state: "incomplete",
        bytesSent: 0,
      });
      if (process.platform === "linux") expect(handles()).toBe(0);
      if (name !== "a discard") await opened(service.open(PENELOPE, id));
      else expect(host.files()).toEqual([]);
    });

  test("a stored file that changed is never sent whole", async () => {
    const service = host.service();
    const { id } = await host.finish(service);
    const file = join(host.store, `${id}.jsonl`);
    const changed = readFileSync(file);
    changed[changed.length - 10]! ^= 1;
    writeFileSync(file, changed);
    const { stream } = await opened(service.open(TELEMACHUS, id));
    await expect(read(stream)).rejects.toThrow("artifact-lost");
    await until(
      () => stateOf(service, TELEMACHUS, id)!.state !== "ready",
      "the loss to be recorded",
    );
    expect(stateOf(service, TELEMACHUS, id)!.outcome?.code).toBe("artifact-lost");
    expect(host.files()).toEqual([]);
    const next = await host.finish(service);
    truncateSync(join(host.store, `${next.id}.jsonl`), 5);
    expect(refusedCode(await service.open(TELEMACHUS, next.id))).toBe("artifact-lost");
  });

  for (const [step, code] of [
    ["opened", "EACCES"],
    ["opened", "EMFILE"],
    ["opened", "EIO"],
    ["measured", "EIO"],
  ] as const)
    test(`a stored file that cannot be ${step} for now (${code}) is kept`, async () => {
      const service = host.service({ transfers: 1 });
      const { id } = await host.finish(service);
      const file = join(host.store, `${id}.jsonl`);
      const real = open,
        fault = Object.assign(new Error(`${code}: the harbour is closed`), { code });
      let closed = 0;
      const broken = spyOn(fsPromises, "open").mockImplementation(async (...args) => {
        if (args[0] !== file) return real(...args);
        if (step === "opened") throw fault;
        const handle = await real(...args);
        const close = handle.close.bind(handle);
        return Object.assign(handle, {
          stat: () => Promise.reject(fault),
          close: () => (closed++, close()),
        });
      });
      try {
        expect(await service.open(TELEMACHUS, id)).toEqual({
          refused: { code: "store-unavailable", retry: true, reason: "io" },
        });
      } finally {
        broken.mockRestore();
      }
      expect(closed).toBe(step === "opened" ? 0 : 1);
      expect(host.log.join()).toContain(fault.message);
      expect(stateOf(service, TELEMACHUS, id)).toMatchObject({
        state: "ready",
        transfer: { state: "incomplete", bytesSent: 0 },
      });
      // The only slot is free again, and the same export is still there to send.
      const { stream, bytes } = await opened(service.open(TELEMACHUS, id));
      expect((await read(stream)).length).toBe(bytes);
    });

  const LOSSES: readonly [string, (file: string) => void][] = [
    ["was deleted", (file) => rmSync(file)],
    [
      "became a link",
      (file) => (renameSync(file, `${file}.moved`), symlinkSync(`${file}.moved`, file)),
    ],
    ["has a second name", (file) => linkSync(file, `${file}.second`)],
    ["became a directory", (file) => (rmSync(file), mkdirSync(file))],
  ];
  for (const [what, change] of LOSSES)
    test(`a stored file that ${what} is lost`, async () => {
      const service = host.service();
      const { id } = await host.finish(service);
      change(join(host.store, `${id}.jsonl`));
      expect(refusedCode(await service.open(TELEMACHUS, id))).toBe("artifact-lost");
      expect(stateOf(service, TELEMACHUS, id)!.outcome?.code).toBe("artifact-lost");
    });

  test("a client that stops reading over HTTP holds one bounded chunk, and leaving frees the slot", async () => {
    const service = host.service({
      transfers: 1,
      policy: { ...SETTINGS.policy, outputBytes: 12 * MIB, sourceBytes: 16 * MIB },
      poolBytes: 64 * MIB,
    });
    host.source.text = lines(
      Array.from({ length: 60 }, (_, at) =>
        claudeLine("user", `u${at}`, null, at, "oar".repeat(60 * 1024)),
      ),
    );
    const { id, artifact } = await host.finish(service);
    expect(artifact!.bytes).toBeGreaterThan(10 * MIB);
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) =>
        new Response((await opened(service.open(TELEMACHUS, id, request.signal))).stream),
    });
    let data = 0;
    const socket = await Bun.connect({
      hostname: "127.0.0.1",
      port: server.port!,
      socket: {
        open: (socket) => void socket.write("GET / HTTP/1.1\r\nHost: ithaca\r\n\r\n"),
        data(socket) {
          data++;
          socket.pause();
        },
      },
    });
    await until(() => data > 0, "the first bytes");
    await Bun.sleep(100);
    expect(stateOf(service, TELEMACHUS, id)!.transfer?.state).toBe("active");
    socket.terminate();
    await until(
      () => stateOf(service, TELEMACHUS, id)!.transfer?.state === "incomplete",
      "the disconnect",
    );
    expect(stateOf(service, TELEMACHUS, id)!.transfer!.bytesSent).toBeLessThan(artifact!.bytes);
    expect((await (await fetch(server.url)).arrayBuffer()).byteLength).toBe(artifact!.bytes);
  });
});

describe("who may export", () => {
  test("another session, a guessed id and a stranger get the answer for no export", async () => {
    const service = host.service();
    const { id } = await host.finish(service);
    for (const [requester, candidate] of [
      [{ ...TELEMACHUS, sessionId: "33333333-3333-4333-8333-333333333333" }, id],
      [TELEMACHUS, GUESSED],
      [TELEMACHUS, "../ledger"],
    ] as const) {
      expect(service.status(requester, candidate)).toBeNull();
      expect(await service.open(requester, candidate)).toBeNull();
      expect(await service.cancel(requester, candidate)).toBeNull();
    }
    host.refused.add("melanthius");
    const stranger = { ...TELEMACHUS, principalId: "melanthius" };
    expect(refusedCode(service.start(stranger))).toBe("not-permitted");
    expect(service.status(stranger, id)).toBeNull();
    expect(await service.open(stranger, id)).toBeNull();
    expect(stateOf(service, TELEMACHUS, id)!.state).toBe("ready");
  });

  test("HTTP admits the owner in person; the bridge, whoever its session is bound to", () => {
    const people: Record<string, Partial<Principal>> = {
      owner: { kind: "owner", authMethod: "passkey" },
      ambient: { kind: "ambient", authMethod: "ambient" },
      agent: { kind: "agent", authMethod: "delegated" },
      delegatedOwner: { kind: "owner", authMethod: "delegated" },
      system: { kind: "system", authMethod: "ambient" },
    };
    const authority: ExportAuthority = {
      principal: (id) => (people[id] as Principal | undefined) ?? null,
      retired: (sessionId) => sessionId === "retired",
      ownsHeldChat: (sessionId) => sessionId !== "unknown",
      mayActOnSession: (sessionId) => sessionId !== "unknown",
    };
    const allowed = (surface: "api" | "bridge", sessionId: string) =>
      [...Object.keys(people), "revoked"].filter((principalId) =>
        mayExport({ surface, principalId, sessionId }, authority),
      );
    expect(allowed("api", "held")).toEqual(["owner", "ambient"]);
    expect(allowed("bridge", "held")).toEqual(Object.keys(people));
    for (const sessionId of ["retired", "unknown"])
      expect([allowed("api", sessionId), allowed("bridge", sessionId)]).toEqual([[], []]);
  });
});

describe("the host's limits", () => {
  test("defaults, and what they really hold", () => {
    const settings = parseSessionExportSettings(undefined);
    expect(settings).toEqual({
      policy: {
        outputBytes: 128 * MIB,
        sourceBytes: 256 * MIB,
        recordBytes: 16 * MIB,
        indexEntries: 200_000,
      },
      poolBytes: 512 * MIB,
      ttlMs: 3_600_000,
      transfers: 2,
      transferMs: 3_600_000,
    });
    expect(host.service(settings).limits()).toMatchObject({
      effectiveMaxSizeAllowances: 3,
      ttlSeconds: 3_600,
      transfers: 2,
    });
  });

  for (const [value, problem] of [
    ["{", "must be a JSON object"],
    ["[]", "the value"],
    ['{"pool":1}', "pool"],
    ['{"ttlSeconds":0}', "ttlSeconds"],
    ['{"transfers":1.5}', "transfers"],
    ['{"outputBytes":"128"}', "outputBytes"],
    ['{"poolBytes":134217728}', "poolBytes: must hold one export"],
  ] as const)
    test(`refuses ${value}`, () => {
      expect(() => parseSessionExportSettings(value)).toThrow(problem);
    });

  test("a lifetime is fixed when the export is admitted", async () => {
    const ready = await host.finish(host.service({ ttlMs: 120_000 }));
    const later = host.service({ ttlMs: 60_000 });
    expect(Date.parse(ready.artifact!.expiresAt) - Date.parse(ready.artifact!.readyAt)).toBe(
      120_000,
    );
    host.clock.advance(119_999);
    expect(stateOf(later, TELEMACHUS, ready.id)!.state).toBe("ready");
  });
});
