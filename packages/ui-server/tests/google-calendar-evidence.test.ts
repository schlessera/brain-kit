/**
 * What the journal proves about one Calendar event, found without reading the
 * rest of the brain's records (#6947): the lookup of migration 147 always holds
 * what its view derives from the records, every answer is the one a read of the
 * whole journal gives, and neither a Calendar change nor its undo works harder
 * for records about other events. The change and the undo run through the real
 * host, engine and state writes against the fake MCP server.
 *
 * Keyless and offline.
 */
import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveGovernancePolicy } from "@schlessera/brain-common/internal/governance-policy";
import { openGoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import { calendarCatalog, fakeMcp } from "../../common/tests/support/google-mcp.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { createGoogleAllowances } from "../src/google/allowances.js";
import { calendarTargetDigest } from "../src/google/calendar-evidence.js";
import { calendarWriteFactories } from "../src/google/calendar-writes.js";
import type { GoogleAvailabilityStatus } from "../src/google/credential.js";
import { createGoogleDisconnectStore } from "../src/google/disconnect-store.js";
import { createGoogleToolsHost, type GoogleToolsTurn } from "../src/google/host.js";
import { createGoogleReadGrants } from "../src/google/read-grants.js";
import { createGoogleStateWrites } from "../src/google/state-writes.js";
import { createGoogleInverseReader } from "../src/google/undo.js";
import { TRAINING_CONFIRMED } from "./fixtures/google-host-fixture.js";
import { GOOGLE_SAFETY } from "./helpers/google-write-fixture.js";
import { recordStatements } from "./helpers/statement-recorder.js";
import { vmSteps } from "./helpers/vm-steps.js";

const MIGRATION = "147_google_inverse_keys.sql";
const ACCOUNT = "odysseus@example.com";
const BINDING = "c".repeat(64);
const AT = Date.parse("2026-07-12T08:00:00Z");
const DAY = 86_400_000;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const digest = (letter: string) => letter.repeat(64);
const schema = (db: Database) =>
  db.query("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();

interface Row {
  id: string;
  session?: string;
  brain?: string;
  account?: string;
  operation?: string;
  state?: string;
  decision?: number;
  inverse: string;
  precondition: string;
  createdAt?: number;
}
function insert(db: Database, row: Row) {
  const session = row.session ?? "ithaca",
    createdAt = row.createdAt ?? AT;
  db.query("INSERT OR IGNORE INTO sessions (id, created_at, last_active_at) VALUES (?, 1, 1)").run(
    session,
  );
  db.query(`INSERT INTO google_inverses (session_id,inverse_id,call_id,turn_id,principal_id,brain_id,account_identity,
      operation,decision_event_id,state,inverse_json,precondition_json,snapshot,created_at,expires_at)
    VALUES (?,?,?,?,'odysseus',?,?,?,?,?,?,?,NULL,?,?)`).run(
    session,
    row.id,
    `call-${row.id}`,
    `turn-${row.id}`,
    row.brain ?? "brain",
    row.account ?? ACCOUNT,
    row.operation ?? "calendar.event.update",
    row.decision ?? 1,
    row.state ?? "confirmed",
    row.inverse,
    row.precondition,
    createdAt,
    createdAt + 7 * DAY,
  );
}
/** A record that a change to `event` was confirmed: complete unless a test changes it. */
function change(
  event: string,
  options: { calendar?: string; account?: string; create?: boolean; after?: string } = {},
) {
  const { calendar = "primary", account = ACCOUNT, create = false, after = "a" } = options;
  return {
    inverse: {
      kind: create ? "calendar.remove" : "calendar.restore",
      calendar,
      eventId: create ? null : event,
      binding: BINDING,
      result: {
        id: event,
        fingerprint: digest(after),
        calendarSelfAttendee: false,
        calendarNamedZone: false,
      },
    } as Record<string, unknown>,
    precondition: {
      snapshot: create ? null : digest("d"),
      binding: BINDING,
      target: calendarTargetDigest(account, calendar, create ? null : event),
      returnedTarget: calendarTargetDigest(account, calendar, event),
    } as Record<string, unknown>,
  };
}
const undone = (decision: number, extra: object = {}) => ({
  call_id: "undo",
  started_at: 1,
  dispatching: true,
  outcome: "done",
  at: 2,
  restored: [],
  unchanged: [],
  unknown: [],
  partial: false,
  calendarDecisionId: decision,
  ...extra,
});
/** Records of other changes in the same brain, half of them never settled. */
function unrelated(db: Database, count: number, from = 0) {
  db.transaction(() => {
    for (let i = from; i < from + count; i++) {
      if (i % 2)
        insert(db, {
          id: `mail-${i}`,
          session: `voyage-${i % 7}`,
          operation: "gmail.modify",
          state: "unknown",
          decision: 1000 + i,
          inverse: JSON.stringify({
            kind: "gmail.modify",
            changes: [{ message_id: `mail-${i}`, add_label_ids: ["INBOX"], remove_label_ids: [] }],
          }),
          precondition: JSON.stringify({ before: [{ message_id: `mail-${i}`, label_ids: [] }] }),
        });
      else {
        const other = change(`council-${i}`, { after: "e" });
        other.precondition.snapshot = i.toString(16).padStart(64, "0");
        (other.inverse.result as { fingerprint: string }).fingerprint = i
          .toString(16)
          .padStart(64, "1");
        insert(db, {
          id: `council-${i}`,
          session: `voyage-${i % 7}`,
          state: i % 4 ? "confirmed" : "unknown",
          decision: 1000 + i,
          inverse: JSON.stringify(other.inverse),
          precondition: JSON.stringify(other.precondition),
        });
      }
    }
  })();
}
/** The lookup and what the records say it should be. */
function lookup(db: Database) {
  const columns = "session_id, inverse_id, brain_id, key";
  const read = (from: string) =>
    db.query(`SELECT ${columns} FROM ${from} ORDER BY ${columns}`).all() as Array<{
      session_id: string;
      inverse_id: string;
      key: string;
    }>;
  const held = read("google_inverse_keys");
  expect(held, "LOOKUP_IS_DERIVED").toEqual(read("google_inverse_key_values"));
  return held;
}
/** A database whose reader reads every record of the brain, as the reader did before the lookup. */
function wholeJournal(): Database {
  const db = createUiDb(":memory:");
  cleanups.push(() => db.close());
  for (const name of ["add", "move", "remove"]) db.run(`DROP TRIGGER google_inverse_keys_${name}`);
  db.run("DROP VIEW google_inverse_key_values; DROP TABLE google_inverse_keys;");
  db.run(
    "CREATE VIEW google_inverse_keys AS SELECT session_id, inverse_id, brain_id, '' AS key FROM google_inverses",
  );
  return db;
}

test("the journal proves the same about an event as a read of every record, damaged records included (#6947)", () => {
  const db = createUiDb(":memory:");
  cleanups.push(() => db.close());
  const whole = wholeJournal();
  for (const each of [db, whole]) each.run("PRAGMA ignore_check_constraints = ON");
  // A repeatable sequence: the same records in every run.
  let seed = 712;
  const pick = <T>(of: readonly T[]): T => {
    seed = (seed * 48271) % 2147483647;
    return of[seed % of.length]!;
  };
  const other = "ship@example.com";
  const record = (at: number): Row => {
    const calendar = pick([
      "primary",
      "primary",
      "primary",
      "fleet@example.com",
      "FLEET@example.com",
    ]);
    const account = pick([ACCOUNT, ACCOUNT, ACCOUNT, ACCOUNT, other]);
    const create = pick([true, false, false]);
    const event = pick(["raft", "raft", "raft", "loom"]);
    const { inverse, precondition } = change(event, {
      calendar,
      account,
      create,
      after: pick(["a", "b", "e"]),
    });
    const decision = pick([at + 1, at + 1, at + 1, 2, 9]);
    let state = pick(["confirmed", "confirmed", "confirmed", "undone", "unknown", "prepared"]);
    let operation = create ? "calendar.event.create" : "calendar.event.update";
    if (state === "undone")
      inverse.undo = undone(
        decision + pick([1, 1, 20]),
        create ? {} : { calendarFingerprint: digest(pick(["a", "b"])) },
      );
    const damage = pick([0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
    const result = inverse.result as Record<string, unknown>;
    let text: string | null = null,
      before: string | null = null;
    if (damage === 1) delete inverse.result;
    if (damage === 2) result.id = "loom";
    if (damage === 3) inverse.eventId = "loom";
    if (damage === 4)
      precondition.unsettledTarget = calendarTargetDigest(ACCOUNT, "primary", "raft");
    if (damage === 5) inverse.calendar = pick([undefined, " ", 7]);
    if (damage === 6) {
      state = pick(["unknown", "undoing", "confirmed"]);
      inverse.undo = {
        dispatching: true,
        ...pick([
          { calendarEventId: "raft" },
          { calendarTarget: calendarTargetDigest(ACCOUNT, "primary", "raft") },
          { calendarFingerprint: digest("b") },
        ]),
      };
    }
    if (damage === 7) text = "{not a record";
    if (damage === 8) before = "{not a record";
    if (damage === 9) {
      inverse.kind = "calendar.receipt";
      operation = pick(["calendar.event.respond", "calendar.event.delete"]);
      inverse.operation = operation;
      inverse.eventId = event;
    }
    if (damage === 10) operation = "weave";
    // A repeated key: SQLite's own extraction sees only one of the two.
    if (damage === 11) text = JSON.stringify(inverse).replace("{", '{"eventId":"raft",');
    if (damage === 12)
      text = JSON.stringify(inverse).replace('"result":{', '"result":{"id":"raft",');
    if (damage === 13)
      before = JSON.stringify(precondition).replace(
        "{",
        `{"target":"${calendarTargetDigest(ACCOUNT, "primary", "raft")}",`,
      );
    if (damage === 14) result.id = pick([["raft"], { id: "raft" }, 7, "raft".padEnd(9000, "t")]);
    if (damage === 15) inverse.eventId = ["raft"];
    if (damage === 16) precondition.snapshot = digest("b");
    if (damage === 17)
      text = JSON.stringify(inverse).replace("{", '{"undo":{"calendarEventId":"raft"},');
    return {
      id: `record-${at}`,
      session: pick(["ithaca", "pylos", "ogygia"]),
      brain: pick(["brain", "brain", "brain", "brain", "other-brain"]),
      account,
      operation,
      state,
      decision,
      inverse: text ?? JSON.stringify(inverse),
      precondition: before ?? JSON.stringify(precondition),
    };
  };
  const seen = { blocked: 0, unwritten: 0, known: 0 };
  const events = ["raft", "loom", '["raft"]', '{"id":"raft"}', "raft".padEnd(9000, "t")];
  for (let round = 0; round < 700; round++) {
    const rows = Array.from({ length: pick([1, 1, 2, 3, 4]) }, (_, at) => record(at));
    for (const each of [db, whole]) {
      each.run("DELETE FROM google_inverses");
      for (const row of rows) insert(each, row);
    }
    lookup(db);
    for (const event of events)
      for (const calendar of ["primary", "fleet@example.com"])
        for (const fingerprint of ["a", "b", "f"]) {
          const ask = (from: Database) =>
            createGoogleInverseReader(from).calendarEvidence(
              "brain",
              ACCOUNT,
              calendar,
              event,
              digest(fingerprint),
            );
          const answer = ask(db);
          expect(
            { rows, event, calendar, fingerprint, answer },
            "SAME_ANSWER_AS_THE_WHOLE_JOURNAL",
          ).toEqual({ rows, event, calendar, fingerprint, answer: ask(whole) });
          seen[answer === null ? "blocked" : answer.decision ? "known" : "unwritten"]++;
        }
  }
  // None of the three answers is compared only in passing.
  for (const count of Object.values(seen)) expect(count).toBeGreaterThan(200);
});

/** What the lookup's reader and a read of every record prove from these records, stored in this order. */
function weigh(records: ReadonlyArray<readonly [id: string, decision: number]>) {
  const db = createUiDb(":memory:");
  const whole = wholeJournal();
  cleanups.push(() => db.close());
  for (const [id, decision] of records) {
    const saved = change("raft", { after: id });
    for (const each of [db, whole])
      insert(each, {
        id,
        decision,
        inverse: JSON.stringify(saved.inverse),
        precondition: JSON.stringify(saved.precondition),
      });
  }
  return [db, whole].map((each) =>
    createGoogleInverseReader(each).calendarEvidence(
      "brain",
      ACCOUNT,
      "primary",
      "raft",
      digest("f"),
    ),
  );
}

test("records that repeat a decision are weighed in the order they were recorded (#6947)", () => {
  // By id the two fives meet and block; as recorded, the seven between them is the latest.
  const [answer, before] = weigh([
    ["a", 5],
    ["c", 7],
    ["b", 5],
  ]);
  expect(answer, "RECORDED_ORDER").toEqual({ decision: 7, fingerprint: digest("c") });
  expect(answer).toEqual(before!);
});

test("records that repeat a decision are weighed from the first recorded to the last (#6947)", () => {
  // The sequence above reads the same from either end; this one does not. The
  // two fives meet before the seven and block. From the last record, or by id,
  // the seven comes first and would answer. The answers are spelled out, since
  // both reads share the statement that orders them.
  const forward = [
    ["b", 5],
    ["c", 5],
    ["a", 7],
  ] as const;
  const [answer, before] = weigh(forward);
  expect(answer, "FIRST_RECORDED_FIRST").toBeNull();
  expect(before, "FIRST_RECORDED_FIRST_WHOLE_JOURNAL").toBeNull();
  const seven = { decision: 7, fingerprint: digest("a") };
  expect(weigh([...forward].reverse()), "SEVEN_RECORDED_FIRST").toEqual([seven, seven]);
});

for (const kind of ["fresh", "upgraded"] as const)
  test(`the lookup of a ${kind} store follows every way its records change, and a reopened one holds the same (#6947)`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "odysseus-inverse-keys-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "ui.db");
    const fill = (db: Database) => {
      unrelated(db, 40);
      for (const id of ["raft", "loom"]) {
        const saved = change(id);
        insert(db, {
          id,
          decision: 5,
          inverse: JSON.stringify(saved.inverse),
          precondition: JSON.stringify(saved.precondition),
        });
      }
    };
    let db = createUiDb(path);
    if (kind === "upgraded") {
      for (const name of ["add", "move", "remove"])
        db.run(`DROP TRIGGER google_inverse_keys_${name}`);
      db.run("DROP VIEW google_inverse_key_values; DROP TABLE google_inverse_keys;");
      db.query("DELETE FROM _migrations WHERE filename = ?").run(MIGRATION);
      fill(db);
      // A damaged record from before the lookup must not stop the upgrade.
      db.run("PRAGMA ignore_check_constraints = ON");
      insert(db, { id: "damaged", state: "unknown", inverse: "{", precondition: "{" });
      db.close();
      db = createUiDb(path);
    } else fill(db);
    cleanups.push(() => db.close());
    const fresh = createUiDb(":memory:");
    cleanups.push(() => fresh.close());
    expect(schema(db), "UPGRADE_MATCHES_A_FRESH_SCHEMA").toEqual(schema(fresh));
    const keysOf = (id: string) => lookup(db).filter((row) => row.inverse_id === id).length;
    // Its event, its target, its snapshot and its result.
    expect(keysOf("raft"), "LOOKUP_FILLED").toBe(4);

    const state = createGoogleStateWrites(db);
    const evidence = () =>
      createGoogleInverseReader(db).calendarEvidence(
        "brain",
        ACCOUNT,
        "primary",
        "raft",
        digest("a"),
      );
    expect(evidence(), "KNOWN_ACROSS_CHATS").toEqual({ decision: 5, fingerprint: digest("a") });

    // An undo claims, releases and settles exactly one record, whatever the lookup writes with it.
    db.query(
      "UPDATE google_inverses SET created_at = ?, expires_at = ? WHERE inverse_id = 'raft'",
    ).run(Date.now() - DAY, Date.now() + DAY);
    expect(await state.claimInverseUndo("ithaca", "raft", "undo-1"), "ONE_CLAIM").toBe(true);
    expect(evidence(), "A_RUNNING_UNDO_BLOCKS").toBeNull();
    expect(await state.releaseInverseUndo("ithaca", "raft", "undo-1"), "ONE_RELEASE").toBe(
      1 as never,
    );
    expect(evidence()).toEqual({ decision: 5, fingerprint: digest("a") });
    await state.claimInverseUndo("ithaca", "raft", "undo-2");
    await state.settleInverseUndo("ithaca", "raft", "undo-2", {
      outcome: "unknown",
      restored: [],
      unchanged: [],
      unknown: [],
      partial: false,
      calendarEventId: "mast",
      calendarTarget: calendarTargetDigest(ACCOUNT, "primary", "mast"),
      calendarFingerprint: digest("b"),
    });
    expect(keysOf("raft"), "AN_UNDO_ADDS_WHAT_IT_NAMED").toBe(7);
    // The reply named another event, so that event is in doubt too.
    expect(
      createGoogleInverseReader(db).calendarEvidence(
        "brain",
        ACCOUNT,
        "primary",
        "mast",
        digest("f"),
      ),
      "AN_UNSETTLED_UNDO_BLOCKS_WHAT_IT_NAMED",
    ).toBeNull();

    // Another process, and the store opened again.
    db.close();
    db = createUiDb(path);
    cleanups.push(() => db.close());
    expect(evidence(), "BLOCKED_AFTER_REOPENING").toBeNull();
    expect(keysOf("raft"), "KEPT_AFTER_REOPENING").toBe(7);

    // Expiry drops settled records and keeps the ones never settled.
    const kept = createGoogleStateWrites(db);
    const settled = db
      .query("SELECT COUNT(*) AS n FROM google_inverses WHERE state = 'confirmed'")
      .get() as { n: number };
    db.query("UPDATE google_inverses SET created_at = ?, expires_at = ?").run(
      Date.now() - 8 * DAY,
      Date.now() - DAY,
    );
    expect(await kept.pruneExpiredInverses(Date.now()), "EXPIRY_COUNTS_RECORDS").toBe(settled.n);
    expect(keysOf("loom"), "EXPIRED_WITH_ITS_RECORD").toBe(0);
    expect(keysOf("raft"), "NEVER_SETTLED_NEVER_EXPIRES").toBe(7);

    // A deleted chat and a disconnected account take their records' keys with them.
    db.query("DELETE FROM sessions WHERE id = 'ithaca'").run();
    expect(keysOf("raft"), "DELETED_WITH_ITS_CHAT").toBe(0);
    expect(lookup(db).length).toBeGreaterThan(0);
    await createGoogleDisconnectStore(db).purgeWrites("google_inverses", ACCOUNT);
    expect(lookup(db), "PURGED_WITH_ITS_ACCOUNT").toEqual([]);
    expect(evidence(), "NO_RECORD_LEFT").toEqual({ decision: 0, fingerprint: null });
  });

test("a lookup of a record holds only ids and digests, never what an event says (#6947)", () => {
  const db = createUiDb(":memory:");
  cleanups.push(() => db.close());
  const saved = change("raft");
  insert(db, {
    id: "raft",
    inverse: JSON.stringify({
      ...saved.inverse,
      note: "The raft sails at dawn",
      detailsHash: digest("9"),
    }),
    precondition: JSON.stringify({
      ...saved.precondition,
      snapshot: { summary: "The raft sails at dawn" },
    }),
  });
  expect(
    lookup(db).map((row) => row.key),
    "ONLY_WHAT_IDENTIFIES_AN_EVENT",
  ).toEqual(["", saved.precondition.target as string, digest("a"), "raft"].sort());
});

const WINDOW = { start: "2026-07-12T08:00:00Z", end: "2026-07-12T09:00:00Z" };
const ASSEMBLY = {
  id: "assembly-event-id",
  summary: "Ithaca assembly",
  start: { dateTime: WINDOW.start },
  end: { dateTime: WINDOW.end },
  updated: "2026-07-12T07:00:00Z",
  organizer: { email: ACCOUNT },
  attendees: [],
  eventType: "DEFAULT",
  status: "confirmed",
  visibility: "default",
};
const IN_THE_HALL = { ...ASSEMBLY, location: "Hall" };

/**
 * The Google host as the app builds it for Calendar, over a store that also
 * holds `others` records about other events: creates an event, moves it to the
 * hall and undoes the move. Answers what the journal reads took on the way.
 */
async function changeAndUndo(others: number) {
  const db = createUiDb(":memory:");
  cleanups.push(() => db.close());
  const owner = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  db.query("INSERT INTO sessions (id, created_at, last_active_at) VALUES ('ithaca', 1, 1)").run();
  unrelated(db, others);
  // tmp-path: the approval ledger refuses a home inside os.tmpdir(); removed after the test.
  mkdirSync(resolve("tmp"), { recursive: true });
  const root = mkdtempSync(resolve("tmp/odysseus-calendar-evidence-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const ledger = openGoogleLedger(join(root, "approvals.db"));
  cleanups.push(() => ledger.close());

  let event: object = ASSEMBLY;
  const fake = fakeMcp({
    tools: calendarCatalog(),
    respond: (name) => {
      if (name === "update_event") event = event === ASSEMBLY ? IN_THE_HALL : ASSEMBLY;
      return { data: event };
    },
  });
  cleanups.push(() => void fake.stop());
  const policy = resolveGovernancePolicy({
    schema_version: 1,
    google: {
      enabled: true,
      account: ACCOUNT,
      services: ["calendar"],
      operations: { "calendar.event.create": "allow", "calendar.event.update": "allow" },
    },
  }).google!;
  const controller = new AbortController();
  const state = createGoogleStateWrites(db);
  const recorder = recordStatements(db);
  const status = {
    state: "available",
    reason: null,
    detail: null,
    home: { path: root, check: "ok" },
    token: { present: true, opens: true },
    account: { email: ACCOUNT, subject: null },
    scopes: [
      "calendar.calendarlist.readonly",
      "calendar.events.readonly",
      "calendar.events.freebusy",
      "calendar.events",
    ].map((scope) => `https://www.googleapis.com/auth/${scope}`),
    connectedAt: "2026-07-12T07:00:00Z",
    revoked: false,
  } as unknown as GoogleAvailabilityStatus;
  const host = createGoogleToolsHost({
    fetch: fake.fetch,
    principal: () => "owner",
    untrusted: async () => {},
    audit: () => {},
    training: TRAINING_CONFIRMED,
    credential: {
      status: async () => structuredClone(status),
      accessToken: async (_signal, _account, issued) => {
        issued?.({ account: structuredClone(status.account!), connectedAt: status.connectedAt });
        return "loom";
      },
      onInvalidToken: async () => true,
    },
    readApprovals: {
      store: createGoogleReadGrants(db),
      brainId: "brain",
      hostEpoch: "ithaca-epoch",
      policyHash: () => "policy",
      answered: () => {},
    },
    inverses: createGoogleInverseReader(recorder.db),
    writes: {
      brainId: "brain",
      hostEpoch: "ithaca-epoch",
      ledger: () => ledger,
      allowances: createGoogleAllowances(db),
      state,
      ready: () => true,
      resolveAccount: async () => ({ ok: true, value: ACCOUNT }),
      currentPolicyHash: () => "policy",
      currentPolicy: () => policy,
      sessionTainted: () => false,
      isDraftLocked: () => false,
      preparedWrites: calendarWriteFactories,
    },
  });
  cleanups.push(() => host.close?.());
  const turn: GoogleToolsTurn = {
    turnId: "turn-ithaca",
    principalId: owner.id,
    sessionId: () => "ithaca",
    posture: "interactive",
    policy: () => policy,
    policyHash: () => "policy",
    routing: async () => null,
    tainted: () => false,
    signal: controller.signal,
    isCurrent: () => true,
    write: {
      signal: controller.signal,
      toolName: (name) => name,
      isCurrent: () => true,
      safety: () => ({ ...GOOGLE_SAFETY, policyHash: "policy" }),
      routingNow: () => "allowed",
      record: (...args) => state.commitGoogleDecision(...args),
      // The owner approves the card exactly as shown.
      requestPermission: async (card) => ({ behavior: "allow", updatedInput: card.input }),
    },
  };
  /** The journal reads for evidence since the last call, and what they took. */
  let from = 0;
  const evidenceWork = () => {
    const reads = recorder.statements
      .slice(from)
      .filter(({ sql }) => sql.includes("candidates") && sql.includes("google_inverses"));
    from = recorder.statements.length;
    expect(reads.length, "THE_JOURNAL_IS_READ").toBeGreaterThan(0);
    return Math.max(...vmSteps(db, reads).map(({ steps }) => steps));
  };

  const created = await host.call(turn, {
    tool: "brain_google_calendar_event",
    input: { calendar: "primary", action: "create", title: ASSEMBLY.summary, ...WINDOW },
  });
  expect(created, "EVENT_CREATED").toMatchObject({ ok: true });
  const handle = (created as unknown as { result: { event: string } }).result.event;
  const moved = await host.call(turn, {
    tool: "brain_google_calendar_event",
    input: {
      calendar: "primary",
      action: "update",
      event: handle,
      scope: "instance",
      location: "Hall",
    },
  });
  expect(moved, "EVENT_CHANGED").toMatchObject({ ok: true });
  const changing = evidenceWork();

  const { inverse_id: inverseId } = db
    .query(
      "SELECT inverse_id FROM google_inverses WHERE session_id = 'ithaca' AND operation = 'calendar.event.update'",
    )
    .get() as { inverse_id: string };
  const compensate = host.undo!.compensate!;
  const preview = await compensate(owner.id, "ithaca", { inverseId }, () => true);
  if (!preview.ok || !("card" in preview)) throw new Error(JSON.stringify(preview));
  expect(
    await compensate(
      owner.id,
      "ithaca",
      { inverseId, approvalId: preview.approvalId, channel: "card", card: preview.card },
      () => true,
    ),
    "CHANGE_UNDONE",
  ).toMatchObject({ ok: true });
  expect(event, "EVENT_RESTORED").toBe(ASSEMBLY);
  const undoing = evidenceWork();
  expect(db.query("SELECT state FROM google_inverses WHERE inverse_id = ?").get(inverseId)).toEqual(
    {
      state: "undone",
    },
  );
  lookup(db);
  return { changing, undoing };
}

test("a Calendar change and its undo read no record of another event, however many the brain keeps (#6947)", async () => {
  const few = await changeAndUndo(10);
  const many = await changeAndUndo(1500);
  // Ids are random, so where a seek lands can differ by a step or two.
  for (const path of ["changing", "undoing"] as const)
    expect(Math.abs(many[path] - few[path]), `OTHER_EVENTS_ADD_NO_WORK_${path}`).toBeLessThan(50);
});

test("an answer takes the same work with no match, or a match in another chat, however many other records there are (#6947)", () => {
  const steps = (others: number) => {
    const db = createUiDb(":memory:");
    cleanups.push(() => db.close());
    unrelated(db, others);
    const saved = change("raft");
    insert(db, {
      id: "raft",
      session: "ogygia",
      decision: 5,
      inverse: JSON.stringify(saved.inverse),
      precondition: JSON.stringify(saved.precondition),
    });
    const recorder = recordStatements(db);
    const reader = createGoogleInverseReader(recorder.db);
    const ask = (event: string) =>
      reader.calendarEvidence("brain", ACCOUNT, "primary", event, digest("a"));
    expect(ask("raft")).toEqual({ decision: 5, fingerprint: digest("a") });
    expect(reader.calendarEvidence("brain", ACCOUNT, "primary", "mast", digest("f"))).toEqual({
      decision: 0,
      fingerprint: null,
    });
    return vmSteps(db, recorder.statements).map((statement) => statement.steps);
  };
  const few = steps(10);
  expect(few).toHaveLength(2);
  const many = steps(4000);
  few.forEach((work, at) =>
    expect(Math.abs(many[at]! - work), "OTHER_RECORDS_ADD_NO_WORK").toBeLessThan(50),
  );
});
