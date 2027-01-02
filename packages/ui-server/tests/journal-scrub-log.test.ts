/**
 * #5701: the level a journal scrub pass is logged at. The pass is also recorded
 * as an Activity span with its result, so a routine pass logs only at DEBUG,
 * while a quarantine or an unaccounted object stays visible at INFO and a
 * corrupt or pending object stays a WARN. A failed pass keeps its own line
 * (`journal-scrub-principal.test.ts`).
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiDb } from "../src/db/client.js";
import { JOURNAL_SCHEMA, journalDatabasePath } from "../src/db/journal-database.js";
import { markAppPhase, openSqliteWriter } from "../src/db/write-worker.js";
import { registerPrincipalWrites } from "../src/db/principal-writes.js";
import { scheduledJobsPrincipal } from "../src/cron/activity.js";
import { createTurnJournal, journalScrubSeverity } from "../src/brain/turn-journal.js";
import type { JournalScrubResult } from "../src/brain/journal-scrub.js";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";

const CLEAN: JournalScrubResult = {
  state: "complete",
  reason: null,
  listed: 3,
  unaccounted: 0,
  unaccountedBytes: 0,
  corrupt: 0,
  corruptBytes: 0,
  quarantined: 0,
  quarantinedBytes: 0,
  pending: 0,
  pendingBytes: 0,
};
const BUSY: JournalScrubResult = { ...CLEAN, state: "skipped", reason: "journal_busy", listed: 0 };

describe("journalScrubSeverity", () => {
  const cases: [string, JournalScrubResult, "WARN" | "INFO" | "DEBUG"][] = [
    ["a clean pass", CLEAN, "DEBUG"],
    ["a pass skipped while the journal is busy", BUSY, "DEBUG"],
    ["only quarantined", { ...CLEAN, quarantined: 1, quarantinedBytes: 6 }, "INFO"],
    ["only unaccounted", { ...CLEAN, unaccounted: 1, unaccountedBytes: 6 }, "INFO"],
    ["corrupt", { ...CLEAN, corrupt: 1, corruptBytes: 7 }, "WARN"],
    ["pending", { ...CLEAN, pending: 1, pendingBytes: 7 }, "WARN"],
    ["corrupt beside a quarantine", { ...CLEAN, corrupt: 1, quarantined: 1 }, "WARN"],
    ["a read failure", { ...CLEAN, readFailures: [{ path: "x" } as never] }, "INFO"],
    ["a released charge", { ...CLEAN, releasedAbsent: 1, releasedAbsentBytes: 6 }, "INFO"],
    ["a capacity block", { ...CLEAN, capacityBlocked: 1 }, "INFO"],
    [
      "a pass skipped for an unadmitted quarantine schema",
      {
        ...CLEAN,
        state: "skipped",
        reason: "quarantine_pending",
        schemaSkipReason: "quarantine_schema_not_admitted",
      },
      "INFO",
    ],
    // A pass reads at most a batch of the directory; until the listing ends a
    // clean pass is partial with no reason, and it is still a clean pass.
    ["a clean partial pass whose listing continues", { ...CLEAN, state: "partial" }, "DEBUG"],
    [
      "a partial pass held up by its quarantine",
      { ...CLEAN, state: "partial", reason: "quarantine_pending" },
      "INFO",
    ],
  ];
  for (const [name, result, severity] of cases)
    test(`${name}: ${severity}`, () => {
      expect(journalScrubSeverity(result)).toBe(severity);
    });
});

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** A journal wired the way `createApp` wires it, with its log captured. */
async function hosted() {
  const root = mkdtempSync(join(tmpdir(), "journal-scrub-log-odysseus-")),
    brain = join(root, "brain"),
    path = join(root, "ui.db"),
    objects = join(root, "objects");
  mkdirSync(join(brain, "notes"), { recursive: true });
  writeFileSync(join(brain, "notes", "ithaca.md"), "# Ithaca\n");
  const native = createNativeJournalFixture(brain, root);
  const db = createUiDb(path);
  scheduledJobsPrincipal(db);
  const writer = openSqliteWriter(db, {
    attach: [{ schema: JOURNAL_SCHEMA, path: journalDatabasePath(path) }],
  });
  registerPrincipalWrites(db, writer);
  markAppPhase(db, "boot", { queryOnly: true });
  const logs: { severityText?: string; body?: unknown; attributes?: Record<string, unknown> }[] =
    [];
  const journal = createTurnJournal(db, {
    nativeManager: native.manager,
    brainPath: brain,
    dbPath: path,
    objectsRoot: objects,
    writer,
    log: {
      emit: (record: (typeof logs)[number]) => {
        logs.push(record);
      },
    } as never,
  });
  await journal.ready;
  const scrubLogs = () =>
    logs
      .filter((record) => String(record.body).startsWith("Journal maintenance scrub"))
      .map((record) => {
        const result = JSON.parse(
          String(record.attributes?.["maintenance.journal_scrub"] ?? "{}"),
        ) as Partial<JournalScrubResult>;
        return {
          severity: record.severityText,
          body: record.body,
          state: result.state,
          quarantined: result.quarantined,
          corrupt: result.corrupt,
        };
      });
  return {
    objects,
    journal,
    scrubLogs,
    async close() {
      await journal.close();
      await writer.close();
      await native.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("a clean pass is logged only at DEBUG", async () => {
  const f = await hosted();
  try {
    await f.journal.maintain();
    expect(f.scrubLogs(), "CLEAN_SCRUB_IS_DEBUG").toEqual([
      {
        severity: "DEBUG",
        body: "Journal maintenance scrub",
        state: "complete",
        quarantined: 0,
        corrupt: 0,
      },
    ]);
  } finally {
    await f.close();
  }
});

test("a pass that quarantines an unaccounted object is logged at INFO", async () => {
  const f = await hosted();
  try {
    writeFileSync(join(f.objects, sha("orphan")), "orphan");
    await f.journal.maintain();
    expect(f.scrubLogs(), "QUARANTINE_SCRUB_IS_INFO").toEqual([
      {
        severity: "INFO",
        body: "Journal maintenance scrub",
        state: "complete",
        quarantined: 1,
        corrupt: 0,
      },
    ]);
  } finally {
    await f.close();
  }
});

test("a pass that finds a corrupt object is logged at WARN, as before", async () => {
  const f = await hosted();
  try {
    writeFileSync(join(f.objects, sha("penelope")), "corrupt");
    await f.journal.maintain();
    expect(f.scrubLogs(), "CORRUPT_SCRUB_IS_WARN").toEqual([
      {
        severity: "WARN",
        body: "Journal maintenance scrub",
        state: "complete",
        quarantined: 0,
        corrupt: 1,
      },
    ]);
  } finally {
    await f.close();
  }
});
