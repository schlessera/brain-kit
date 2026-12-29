/**
 * `TurnJournalSummary.codeChangesAllowed` and `workspacesWritable` (#6762):
 * what the chat had asked for when a turn was admitted, and what its worker
 * got. They are two facts, they never move, and a turn recorded without them
 * is unknown. Odysseus fixtures only.
 */
import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ServerSessionHistory,
  SessionHistoryMessage,
  TurnJournalSummary,
} from "@schlessera/brain-ui-sdk/protocol";
import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createJournalAccounting } from "../src/brain/journal-accounting.js";
import { createTurnJournal } from "../src/brain/turn-journal.js";
import { createUiDb } from "../src/db/client.js";
import { sendSessionHistory } from "../src/ws/history.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { WsHost } from "../src/ws/host.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";

const MIGRATION = "140_turn_repository_access.journal.sql";
const facts = ({ codeChangesAllowed, workspacesWritable }: Partial<TurnJournalSummary>) => ({
  codeChangesAllowed,
  workspacesWritable,
});
const UNKNOWN = { codeChangesAllowed: undefined, workspacesWritable: undefined };

const ANSWER = "The loom is mended, and the shroud can wait another night.";

/** What a client that holds `sinceIndex` rows under `headDigest` is sent, and reads. */
function replay(rows: SessionHistoryMessage[], resume: object = {}) {
  const sent: string[] = [];
  sendSessionHistory(
    { send: (data) => void sent.push(data) },
    "ithaca",
    rows,
    undefined,
    undefined,
    undefined,
    null,
    { resume, compact: true },
  );
  expect(sent).toHaveLength(1);
  const parsed = parseServerMessage(sent[0]!);
  if (!parsed.ok) throw new Error(parsed.error);
  return { raw: sent[0]!, frame: parsed.message as ServerSessionHistory };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-turn-access-")),
    brain = join(root, "brain"),
    path = join(root, "ui.db");
  mkdirSync(brain);
  const native = createNativeJournalFixture(brain, root);
  const open = async () => {
    const db = createUiDb(path);
    const journal = createTurnJournal(db, {
      nativeManager: native.manager,
      brainPath: brain,
      dbPath: path,
      objectsRoot: join(root, "objects"),
    });
    await journal.ready;
    const host = new WsHost({
      catalog: createSessionCatalog(() => db),
      registry: createStaticBackendRegistry([makeFakeBackend({ id: "claude" })], "claude"),
      journal,
    });
    const rows = (ids: readonly string[]) =>
      host.prepareHistory(
        "ithaca",
        ids.map((turnId) => ({
          role: "assistant" as const,
          content: ANSWER,
          toolCalls: [],
          parts: [{ kind: "text" as const, text: ANSWER }],
          turnId,
        })),
      );
    return {
      db,
      journal,
      /** The rows a page gets with the chat's stored history. */
      rows,
      replayed: (ids: readonly string[]) => rows(ids).map((message) => facts(message.journal!)),
      async close() {
        host.close();
        await journal.close();
        db.close();
      },
    };
  };
  return {
    path,
    open,
    async close() {
      await native.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
const metadata = {
  sessionId: "ithaca",
  actor: "interactive",
  model: null,
  profile: "governed",
  policyHash: null,
  workspaceReadOnly: true,
} as const;
const insertOld = (db: Database, path: string, id: string) =>
  createJournalAccounting(db, path).write(() =>
    db
      .query(
        "INSERT INTO turn_journal_turns (turn_id,session_id,actor,profile,started_at,ended_at,state) VALUES (?,'ithaca','interactive','governed',1,2,'complete')",
      )
      .run(id),
  );

test("a turn's choice and access are recorded apart and survive its end, a restart and expiry", async () => {
  const f = fixture();
  const admitted = {
    inspect: { codeChangesAllowed: false, workspacesWritable: false },
    edit: { codeChangesAllowed: true, workspacesWritable: true },
    withheld: { codeChangesAllowed: true, workspacesWritable: false },
    "choice-only": { codeChangesAllowed: false },
    "access-only": { workspacesWritable: false },
    neither: {},
  };
  const ids = Object.keys(admitted);
  const expected = Object.values(admitted).map(facts);
  let open = await f.open();
  try {
    for (const [id, access] of Object.entries(admitted)) {
      await open.journal.begin(id, { ...metadata, ...access }, (error) => {
        throw error;
      });
      expect(facts(open.journal.summary(id)), `RUNNING_TURN_NAMES_ITS_ACCESS ${id}`).toEqual(
        facts(access),
      );
      await open.journal.finish(id);
    }
    expect(open.replayed(ids), "REPLAY_NAMES_EACH_TURN_S_ACCESS").toEqual(expected);
    expect(
      ids.map((id) => facts(open.journal.details("ithaca", id)!.summary)),
      "DETAILS_NAME_EACH_TURN_S_ACCESS",
    ).toEqual(expected);
    for (const [name, turn] of [
      ["codeChangesAllowed", "access-only"],
      ["workspacesWritable", "choice-only"],
    ] as const)
      expect(open.journal.summary(turn), "AN_UNRECORDED_FACT_IS_ABSENT").not.toHaveProperty(name);
    await open.close();

    open = await f.open();
    expect(open.replayed(ids), "RESTART_KEEPS_EACH_TURN_S_ACCESS").toEqual(expected);
    createJournalAccounting(open.db, f.path).write(() =>
      open.db.query("UPDATE turn_journal_turns SET state='expired', summary='{}'").run(),
    );
    expect(open.journal.summary("inspect").state).toBe("expired");
    expect(open.replayed(ids), "EXPIRY_KEEPS_EACH_TURN_S_ACCESS").toEqual(expected);
  } finally {
    await open.close();
    await f.close();
  }
});

test("a turn from before the record, or written by an older server after it, is unknown", async () => {
  const f = fixture();
  let db = createUiDb(f.path);
  // The journal as the release before the migration left it.
  for (const column of ["code_changes_allowed", "workspaces_writable"])
    db.exec(`ALTER TABLE journal.turn_journal_turns DROP COLUMN ${column}`);
  expect(
    db.query("DELETE FROM journal.turn_journal_migrations WHERE filename=?").run(MIGRATION).changes,
    "THE_MIGRATION_WAS_APPLIED",
  ).toBe(1);
  insertOld(db, f.path, "before-upgrade");
  db.close();
  db = createUiDb(f.path);
  // A server that does not know the columns writes its rows without them.
  insertOld(db, f.path, "older-server");
  db.close();
  const open = await f.open();
  try {
    expect(open.replayed(["before-upgrade", "older-server"]), "OLDER_TURNS_ARE_UNKNOWN").toEqual([
      UNKNOWN,
      UNKNOWN,
    ]);
    for (const id of ["before-upgrade", "older-server", "never-recorded"])
      for (const name of Object.keys(UNKNOWN))
        expect(open.journal.summary(id), "UNKNOWN_IS_ABSENT_NEVER_FALSE").not.toHaveProperty(name);
  } finally {
    await open.close();
    await f.close();
  }
});

test("a compact or incremental replay names each turn's access, and proves the rows that did", async () => {
  const f = fixture();
  const open = await f.open();
  try {
    const admitted = {
      inspect: { codeChangesAllowed: false, workspacesWritable: false },
      older: {},
      withheld: { codeChangesAllowed: true, workspacesWritable: false },
    };
    for (const [id, access] of Object.entries(admitted)) {
      await open.journal.begin(id, { ...metadata, ...access }, (error) => {
        throw error;
      });
      await open.journal.finish(id);
    }
    const rows = open.rows(Object.keys(admitted));
    const expected = Object.values(admitted).map(facts);
    const read = (frame: ServerSessionHistory) => frame.messages.map((row) => facts(row.journal!));

    const whole = replay(rows);
    expect(whole.raw, "THE_ANSWERS_ARE_ELIDED").toContain('"elided":{"content":"concat"}');
    expect(read(whole.frame), "COMPACT_ROWS_NAME_EACH_TURN_S_ACCESS").toEqual(expected);
    expect(whole.frame.messages[1]!.journal, "UNKNOWN_IS_NOT_FILLED_IN").not.toContainAnyKeys(
      Object.keys(UNKNOWN),
    );

    const held = { sinceIndex: 1, headDigest: replay(rows.slice(0, 1)).frame.headDigest! };
    const suffix = replay(rows, held).frame;
    expect(suffix).toMatchObject({ incremental: true, startIndex: 1 });
    expect(read(suffix), "A_SUFFIX_NAMES_EACH_TURN_S_ACCESS").toEqual(expected.slice(1));

    // A page whose row says something else about the turn is not told that it is current.
    const other = structuredClone(rows.slice(0, 1));
    other[0]!.journal!.codeChangesAllowed = true;
    const wrong = { sinceIndex: 1, headDigest: replay(other).frame.headDigest! };
    const replaced = replay(rows, wrong).frame;
    expect(replaced, "ANOTHER_ACCESS_IS_NOT_PROVEN").not.toHaveProperty("incremental");
    expect(read(replaced)).toEqual(expected);
  } finally {
    await open.close();
    await f.close();
  }
});
