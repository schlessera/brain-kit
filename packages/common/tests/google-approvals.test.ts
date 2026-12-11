import { Database } from "bun:sqlite";
import { decideGoogleCall } from "../src/google/decision.js";
import { resolveGooglePolicy } from "../src/google/policy.js";
import { afterEach, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  statSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  existsSync,
  renameSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
  openGoogleLedger,
  settledGmailInverse,
  type GoogleLedger,
  type GoogleStandaloneWrite,
} from "../src/google/ledger.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});
function scratch() {
  mkdirSync(resolve("tmp"), { recursive: true });
  const root = mkdtempSync(resolve("tmp/google-common-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
test("Google ledger persists scoped approvals and revokes across connections", () => {
  const path = resolve(scratch(), "approvals.db"),
    first = openGoogleLedger(path),
    second = openGoogleLedger(path);
  cleanups.push(
    () => first.close(),
    () => second.close(),
  );
  const scope = {
    brain_id: "ithaca",
    principal_id: "odysseus",
    account_identity: "odysseus@example.com",
  };
  first.remember(scope, "gmail.modify", ["archive"], 1);
  expect(second.approvals(scope)).toMatchObject([
    { ...scope, operation: "gmail.modify", entity: "archive", approved_at: 1 },
  ]);
  for (const field of ["brain_id", "principal_id", "account_identity"])
    expect(second.approvals({ ...scope, [field]: "aeaea" }), "GOOGLE_LEDGER_SCOPE").toHaveLength(0);
  const id = first.list("ithaca")[0]!.id;
  expect(second.revoke("ithaca", id, "penelope")).toBe(false);
  expect(second.revoke("ithaca", id, "odysseus")).toBe(true);
  expect(first.approvals(scope), "GOOGLE_LEDGER_REVOKED").toHaveLength(0);
});

test("Google ledger deletion and replacement never retain old authority", () => {
  const root = scratch(),
    path = resolve(root, "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const scope = {
    brain_id: "ithaca",
    principal_id: "odysseus",
    account_identity: "odysseus@example.com",
  };
  ledger.remember(scope, "gmail.modify", ["archive"], 1);
  expect(ledger.approvals(scope)).toHaveLength(1);
  rmSync(path);
  expect(ledger.approvals(scope), "GOOGLE_DELETED_LEDGER_EMPTY").toEqual([]);
  expect(existsSync(path)).toBe(false);
  ledger.remember(scope, "gmail.modify", ["label:STARRED"], 2);
  const replacement = resolve(root, "replacement.sqlite"),
    other = openGoogleLedger(replacement);
  other.remember(scope, "gmail.modify", ["label:IMPORTANT"], 3);
  other.close();
  renameSync(replacement, path);
  expect(
    ledger.approvals(scope).map((r) => r.entity),
    "GOOGLE_REPLACED_LEDGER_CURRENT",
  ).toEqual(["label:IMPORTANT"]);
});
test("Google v1 ledger upgrades on remember without losing approvals", () => {
  const path = resolve(scratch(), "ledger.sqlite");
  const scope = {
    brain_id: "ithaca",
    principal_id: "odysseus",
    account_identity: "odysseus@example.com",
  };
  const old = new Database(path);
  try {
    old.exec(`CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT);
      INSERT INTO meta VALUES('schema_version','1');
      CREATE TABLE remembered_approvals(id TEXT PRIMARY KEY,principal_id TEXT,brain_id TEXT,account_identity TEXT,
        operation TEXT,entity TEXT,approved_at INTEGER,UNIQUE(principal_id,brain_id,account_identity,operation,entity));
      INSERT INTO remembered_approvals VALUES('kept','odysseus','ithaca','odysseus@example.com','gmail.modify','archive',1);`);
  } finally {
    old.close();
  }
  chmodSync(path, 0o600);
  const ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  ledger.remember(scope, "gmail.modify", ["label:STARRED"], 2);
  expect(ledger.approvals(scope), "GOOGLE_V1_LEDGER_APPROVALS_KEPT").toEqual(
    expect.arrayContaining([
      { id: "kept", ...scope, operation: "gmail.modify", entity: "archive", approved_at: 1 },
      {
        id: expect.any(String),
        ...scope,
        operation: "gmail.modify",
        entity: "label:STARRED",
        approved_at: 2,
      },
    ]),
  );
  const db = new Database(path, { readonly: true });
  try {
    expect(
      db.query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all(),
      "GOOGLE_V1_LEDGER_NEW_TABLES",
    ).toEqual([
      { name: "meta" },
      { name: "remembered_approvals" },
      { name: "sent_digests" },
      { name: "standalone_inverses" },
    ]);
    expect(db.query("SELECT value FROM meta WHERE key='schema_version'").get()).toEqual({
      value: "1",
    });
  } finally {
    db.close();
  }
});

test("Google ledger refuses incompatible schema versions", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  ledger.remember(
    { brain_id: "ithaca", principal_id: "odysseus", account_identity: "odysseus@example.com" },
    "gmail.modify",
    ["archive"],
    1,
  );
  const db = new Database(path);
  db.query("UPDATE meta SET value='999' WHERE key='schema_version'").run();
  db.close();
  expect(() => ledger.list("ithaca"), "GOOGLE_LEDGER_SCHEMA_GATE").toThrow("schema version");
});
test("Google decision independently ignores remembered grants under taint", () => {
  const decision = decideGoogleCall(
    resolveGooglePolicy({ enabled: true, account: "odysseus@example.com", services: ["gmail"] }),
    {
      operation: "gmail.modify",
      input: { message_ids: ["19a0c3d2e4f50601"], remove_label_ids: ["INBOX"] },
    },
    {
      principal: "owner",
      posture: "voice",
      tainted: true,
      routing: "allowed",
      turn_reversible_items: 0,
      remembered_approvals: [{ operation: "gmail.modify", entity: "archive" }],
    },
  );
  expect(decision, "GOOGLE_DECISION_TAINT_GUARD").toMatchObject({
    outcome: "refused",
    error: { reason: "voice_posture" },
  });
});

test("Google missing ledger reads do not create state", () => {
  const path = resolve(scratch(), "absent/ledger.sqlite"),
    ledger = openGoogleLedger(path);
  expect(ledger.list("ithaca")).toEqual([]);
  expect(existsSync(path), "GOOGLE_READ_NEVER_CREATES").toBe(false);
  ledger.close();
});

test("Google ledger persists in a 0755 directory and refuses writable parents", () => {
  const root = scratch(),
    path = resolve(root, "ledger.sqlite");
  chmodSync(root, 0o755);
  const ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const scope = {
    brain_id: "ithaca",
    principal_id: "odysseus",
    account_identity: "odysseus@example.com",
  };
  expect(
    () => ledger.remember(scope, "gmail.modify", ["archive"], 1),
    "GOOGLE_LEDGER_0755_PERSISTENCE",
  ).not.toThrow();
  expect(ledger.approvals(scope), "GOOGLE_LEDGER_0755_PERSISTENCE").toHaveLength(1);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  chmodSync(root, 0o775);
  expect(() => ledger.approvals(scope), "GOOGLE_LEDGER_WRITABLE_PARENT").toThrow(
    "not writable by others",
  );
});

test("Google send digest is durable, account scoped and atomically reserved", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    first = openGoogleLedger(path),
    second = openGoogleLedger(path),
    digest = "a".repeat(64);
  cleanups.push(
    () => first.close(),
    () => second.close(),
  );
  expect(first.sentDigest("odysseus@example.com", digest)).toBeNull();
  expect(
    first.reserveSentDigest("odysseus@example.com", digest, 1),
    "DIGEST_FIRST_RESERVATION",
  ).toBe(true);
  expect(
    second.reserveSentDigest("odysseus@example.com", digest, 2),
    "DIGEST_ATOMIC_DUPLICATE",
  ).toBe(false);
  expect(second.sentDigest("odysseus@example.com", digest), "DIGEST_PENDING_DURABLE").toBe(
    "pending",
  );
  expect(second.sentDigest("penelope@example.com", digest), "DIGEST_ACCOUNT_SCOPE").toBeNull();
  second.confirmSentDigest("odysseus@example.com", digest);
  expect(first.sentDigest("odysseus@example.com", digest), "DIGEST_CONFIRMED_DURABLE").toBe("sent");
  expect(first.reserveSentDigest("odysseus@example.com", digest, 3), "DIGEST_SENT_NO_REPLAY").toBe(
    false,
  );
  expect(
    () => first.confirmSentDigest("penelope@example.com", digest),
    "DIGEST_CONFIRM_REQUIRES_PENDING",
  ).toThrow();
  const absent = openGoogleLedger(resolve(scratch(), "missing.sqlite"));
  try {
    expect(
      () => absent.confirmSentDigest("odysseus@example.com", digest),
      "DIGEST_CONFIRM_REQUIRES_STORE",
    ).toThrow();
  } finally {
    absent.close();
  }
});

test("Google send digest unreadable state refuses without blocking unrelated approvals", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path),
    digest = "b".repeat(64);
  cleanups.push(() => ledger.close());
  ledger.reserveSentDigest("odysseus@example.com", digest, 1);
  const db = new Database(path);
  try {
    db.exec("PRAGMA ignore_check_constraints=ON");
    db.query("UPDATE sent_digests SET state='unknown-corrupt'").run();
  } finally {
    db.close();
  }
  expect(
    () => ledger.sentDigest("odysseus@example.com", digest),
    "DIGEST_CORRUPT_FAIL_CLOSED",
  ).toThrow("Unreadable");
  expect(
    ledger.sentDigest("penelope@example.com", digest),
    "DIGEST_CORRUPT_OTHER_ACCOUNT",
  ).toBeNull();
  expect(ledger.list("ithaca")).toEqual([]);
});

test("Google send digest retry clears its cause atomically across connections", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path),
    digest = "c".repeat(64);
  cleanups.push(() => ledger.close());
  ledger.reserveSentDigest("odysseus@example.com", digest, 1);
  ledger.failSentDigest("odysseus@example.com", digest, "mcp/not_dispatched");
  expect(ledger.sentDigest("odysseus@example.com", digest)).toBeNull();
  expect(
    ledger.reserveSentDigest("odysseus@example.com", digest, 3),
    "DIGEST_FAILED_REACQUIRED",
  ).toBe(true);
  const second = openGoogleLedger(path);
  try {
    expect(second.reserveSentDigest("odysseus@example.com", digest, 4), "DIGEST_RETRY_ATOMIC").toBe(
      false,
    );
  } finally {
    second.close();
  }
  ledger.failSentDigest("odysseus@example.com", digest, "outcome_unknown/error");
  expect(ledger.sentDigest("odysseus@example.com", digest), "DIGEST_GENERIC_UNKNOWN_RETAINED").toBe(
    "pending",
  );
  expect(ledger.reserveSentDigest("odysseus@example.com", digest, 5)).toBe(false);
  ledger.confirmSentDigest("odysseus@example.com", digest);
  expect(ledger.sentDigest("odysseus@example.com", digest)).toBe("sent");
  expect(ledger.reserveSentDigest("odysseus@example.com", digest, 6)).toBe(false);
});

// Exit 2 is gog's usage class, but a Go panic after the request also exits 2.
test("Google send digest failed with exit 2 stays pending", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path),
    digest = "d".repeat(64);
  cleanups.push(() => ledger.close());
  ledger.reserveSentDigest("odysseus@example.com", digest, 1);
  ledger.failSentDigest("odysseus@example.com", digest, "transport_incompatible/usage");
  expect(ledger.sentDigest("odysseus@example.com", digest), "DIGEST_USAGE_RETAINED").toBe(
    "pending",
  );
  expect(ledger.reserveSentDigest("odysseus@example.com", digest, 2)).toBe(false);
});

test("Google ledger made before sends still reads approvals without a sent_digests table", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const scope = {
    brain_id: "ithaca",
    principal_id: "odysseus",
    account_identity: "odysseus@example.com",
  };
  ledger.remember(scope, "gmail.modify", ["archive"], 1);
  const db = new Database(path);
  try {
    db.exec("DROP TABLE sent_digests");
  } finally {
    db.close();
  }
  expect(ledger.approvals(scope), "PRE_SEND_APPROVALS_READABLE").toMatchObject([
    { ...scope, operation: "gmail.modify", entity: "archive" },
  ]);
  expect(ledger.sentDigest(scope.account_identity, "a".repeat(64))).toBeNull();
  expect(ledger.reserveSentDigest(scope.account_identity, "a".repeat(64), 2)).toBe(true);
  expect(ledger.approvals(scope)).toHaveLength(1);
});

// Re-derived for the MCP transport (#4657): only its proof that nothing was dispatched releases. The retired
// process transport's pre-request pairs no longer do, so a row that carries one stays pending.
for (const cause of [
  "transport_incompatible/spawn_failed",
  "unavailable/config",
  "unavailable/credential",
  "outcome_unknown/connection",
  "mcp/dispatched",
])
  test(`Google send digest pending with ${cause} is never released`, () => {
    const path = resolve(scratch(), "ledger.sqlite"),
      ledger = openGoogleLedger(path),
      digest = "e".repeat(64);
    cleanups.push(() => ledger.close());
    ledger.reserveSentDigest("odysseus@example.com", digest, 1);
    ledger.failSentDigest("odysseus@example.com", digest, cause);
    expect(
      [
        ledger.sentDigest("odysseus@example.com", digest),
        ledger.reserveSentDigest("odysseus@example.com", digest, 2),
      ],
      `DIGEST_ONLY_MCP_PROOF_RELEASES ${cause}`,
    ).toEqual(["pending", false]);
  });

for (const reason of ["spawn_failed", "usage", "config"])
  test(`Google unknown send cannot release on a colliding ${reason} reason`, () => {
    const path = resolve(scratch(), "ledger.sqlite"),
      ledger = openGoogleLedger(path),
      digest = "d".repeat(64);
    cleanups.push(() => ledger.close());
    ledger.reserveSentDigest("odysseus@example.com", digest, 1);
    ledger.failSentDigest("odysseus@example.com", digest, `outcome_unknown/${reason}`);
    expect(ledger.sentDigest("odysseus@example.com", digest), "DIGEST_UNKNOWN_CODE_RETAINED").toBe(
      "pending",
    );
    expect(ledger.reserveSentDigest("odysseus@example.com", digest, 2)).toBe(false);
  });

test("Google ledger records a standalone modify's changes in call order and settles every interrupted one to exactly those, a draft create too (#5520, #5577)", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  // A ledger that never held a standalone write has nothing to settle, and settling creates nothing.
  expect(
    [ledger.settleInterruptedStandalone(), existsSync(path)],
    "STANDALONE_SETTLE_NO_LEDGER",
  ).toEqual([{ settled: 0, unreadable: [] }, false]);
  const scope = {
    brain_id: "ithaca",
    principal_id: "odysseus",
    account_identity: "odysseus@example.com",
  };
  ledger.remember(scope, "gmail.modify", ["archive"], 1);
  const old = new Database(path);
  try {
    old.exec("DROP TABLE standalone_inverses");
  } finally {
    old.close();
  }
  expect(ledger.settleInterruptedStandalone(), "STANDALONE_SETTLE_PRE_STANDALONE_LEDGER").toEqual({
    settled: 0,
    unreadable: [],
  });
  const undo = (id: string) => ({ message_id: id, add_label_ids: ["INBOX"], remove_label_ids: [] });
  const prepare = (id: string, operation: "gmail.modify" | "gmail.draft.save" = "gmail.modify") =>
    ledger.prepareStandalone({
      id,
      brain_id: "ithaca",
      account_identity: "odysseus@example.com",
      operation,
      inverse:
        operation === "gmail.modify"
          ? { kind: "gmail.modify", changes: ["hall", "loom", "swine"].map(undo) }
          : { kind: "gmail.draft.delete", created_by_brain_kit: true },
      precondition: {},
      created_at: Date.now(),
      expires_at: Date.now() + 60_000,
    });
  prepare("interrupted");
  prepare("untouched");
  prepare("draft", "gmail.draft.save");
  prepare("thrown");
  prepare("whole");
  expect(
    () => ledger.recordStandaloneChange("interrupted", "loom"),
    "STANDALONE_RECORD_ONLY_NEXT",
  ).toThrow("A modify records only its next planned message as changed");
  ledger.recordStandaloneChange("interrupted", "hall");
  ledger.recordStandaloneChange("interrupted", "loom");
  expect(
    () => ledger.recordStandaloneChange("draft", "hall"),
    "STANDALONE_RECORD_MODIFY_ONLY",
  ).toThrow("Only a prepared, live modify inverse records a change");
  ledger.recordStandaloneChange("thrown", "hall");
  ledger.settleStandalone("thrown", "unknown");
  for (const id of ["hall", "loom", "swine"]) ledger.recordStandaloneChange("whole", id);
  ledger.settleStandalone("whole", "confirmed");
  // "thrown" already settled unknown in its own run; "interrupted" and "untouched", whose first call may have run, are left prepared,
  // and so is "draft", a create whose id Google may have answered with (#5577).
  expect(ledger.settleInterruptedStandalone(), "STANDALONE_SETTLED_COUNT").toEqual({
    settled: 3,
    unreadable: [],
  });
  expect(ledger.settleInterruptedStandalone(), "STANDALONE_SETTLE_IDEMPOTENT").toEqual({
    settled: 0,
    unreadable: [],
  });
  const db = new Database(path, { readonly: true });
  try {
    const rows = (
      db.query("SELECT id,state,inverse_json FROM standalone_inverses ORDER BY id").all() as {
        id: string;
        state: string;
        inverse_json: string;
      }[]
    ).map((row) => [row.id, row.state, JSON.parse(row.inverse_json)]);
    expect(rows, "STANDALONE_SETTLED_TO_RECORDED").toEqual([
      ["draft", "unknown", { kind: "gmail.draft.delete", created_by_brain_kit: true }],
      [
        "interrupted",
        "unknown",
        {
          kind: "gmail.modify",
          changes: [undo("hall"), undo("loom")],
          unknown_message_ids: ["swine"],
        },
      ],
      [
        "thrown",
        "unknown",
        { kind: "gmail.modify", changes: [undo("hall")], unknown_message_ids: ["loom", "swine"] },
      ],
      [
        "untouched",
        "unknown",
        { kind: "gmail.modify", changes: [], unknown_message_ids: ["hall", "loom", "swine"] },
      ],
      [
        "whole",
        "confirmed",
        { kind: "gmail.modify", changes: ["hall", "loom", "swine"].map(undo) },
      ],
    ]);
  } finally {
    db.close();
  }
  expect(
    () => ledger.recordStandaloneChange("interrupted", "swine"),
    "STANDALONE_SETTLED_RECORDS_NOTHING",
  ).toThrow("Only a prepared, live modify inverse records a change");
});

test("Google ledger settles an interrupted write with an unreadable record unknown as stored, names it, and settles the others (#5592)", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const undo = (id: string) => ({ message_id: id, add_label_ids: ["INBOX"], remove_label_ids: [] });
  ledger.prepareStandalone({
    id: "interrupted",
    brain_id: "ithaca",
    account_identity: "odysseus@example.com",
    operation: "gmail.modify",
    inverse: { kind: "gmail.modify", changes: ["hall", "loom"].map(undo) },
    precondition: {},
    created_at: Date.now(),
    expires_at: Date.now() + 60_000,
  });
  ledger.recordStandaloneChange("interrupted", "hall");
  // One record that is not JSON, one that is not a modify's shape, and a draft create's that is not JSON either.
  const corrupt = '{"kind":"gmail.modify","changes":[',
    misshapen = JSON.stringify({ kind: "gmail.modify", changes: "hall" }),
    draft = '{"kind":"gmail.draft.delete"';
  const db = new Database(path);
  try {
    for (const [id, operation, json] of [
      ["corrupt", "gmail.modify", corrupt],
      ["misshapen", "gmail.modify", misshapen],
      ["draft", "gmail.draft.save", draft],
    ])
      db.query(
        "INSERT INTO standalone_inverses (id,brain_id,account_identity,operation,state,inverse_json,precondition_json,created_at,expires_at) VALUES(?,'ithaca','odysseus@example.com',?,'prepared',?,'{}',?,?)",
      ).run(id, operation, json, Date.now(), Date.now() + 60_000);
  } finally {
    db.close();
  }
  // One unreadable record never stops the settlement: a throw here is the failure this asserts against.
  const T = 1_000_000;
  const settled = (() => {
    try {
      return ledger.settleInterruptedStandalone(T);
    } catch (cause) {
      return String(cause);
    }
  })();
  expect(
    typeof settled === "string" ? settled : [settled.settled, [...settled.unreadable].sort()],
    "STANDALONE_UNREADABLE_NAMED",
  ).toEqual([4, ["corrupt", "draft", "misshapen"]]);
  const read = new Database(path, { readonly: true });
  try {
    expect(
      read.query("SELECT id,state,inverse_json FROM standalone_inverses ORDER BY id").all(),
      "STANDALONE_UNREADABLE_KEPT_AS_STORED",
    ).toEqual([
      { id: "corrupt", state: "unknown", inverse_json: corrupt },
      { id: "draft", state: "unknown", inverse_json: draft },
      {
        id: "interrupted",
        state: "unknown",
        inverse_json: JSON.stringify({
          kind: "gmail.modify",
          changes: [undo("hall")],
          unknown_message_ids: ["loom"],
        }),
      },
      { id: "misshapen", state: "unknown", inverse_json: misshapen },
    ]);
  } finally {
    read.close();
  }
  // Why and when each was set aside stays beside it (#5604), and a later settlement keeps both.
  const causes = () => {
    const db = new Database(path, { readonly: true });
    try {
      return db
        .query("SELECT id,set_aside_reason,set_aside_at FROM standalone_inverses ORDER BY id")
        .all();
    } finally {
      db.close();
    }
  };
  const stored = [
    { id: "corrupt", set_aside_reason: "write_record_unreadable", set_aside_at: T },
    { id: "draft", set_aside_reason: "write_record_unreadable", set_aside_at: T },
    { id: "interrupted", set_aside_reason: null, set_aside_at: null },
    { id: "misshapen", set_aside_reason: "write_record_unreadable", set_aside_at: T },
  ];
  expect(causes(), "STANDALONE_SET_ASIDE_CAUSE_STORED").toEqual(stored);
  expect(
    ledger.settleInterruptedStandalone(T + 60_000),
    "STANDALONE_SET_ASIDE_LATER_SKIPS",
  ).toEqual({ settled: 0, unreadable: [] });
  expect(causes(), "STANDALONE_SET_ASIDE_CAUSE_KEPT").toEqual(stored);
});

test("Google ledger settles an interrupted write whose record names a key twice unknown as stored, sets it aside, and settles the others (#5599 item 39)", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const undo = (id: string) => ({ message_id: id, add_label_ids: ["INBOX"], remove_label_ids: [] });
  ledger.prepareStandalone({
    id: "readable",
    brain_id: "ithaca",
    account_identity: "odysseus@example.com",
    operation: "gmail.modify",
    inverse: { kind: "gmail.modify", changes: ["hall", "loom"].map(undo) },
    precondition: {},
    created_at: Date.now(),
    expires_at: Date.now() + 60_000,
  });
  ledger.recordStandaloneChange("readable", "hall");
  // JSON.parse keeps a key's last value and SQLite's JSON functions its first, so each reads two ways.
  const change = (id: string) => JSON.stringify(undo(id));
  const twice: [string, string, string][] = [
    // Its recorded calls read two ways: settling JSON.parse's reading would rewrite the record and lose the other.
    [
      "twice-recorded",
      "gmail.modify",
      `{"kind":"gmail.modify","changes":[${change("hall")},${change("loom")}],"changed_message_ids":[],"changed_message_ids":["hall"]}`,
    ],
    // A key named twice deeper down, in one planned change.
    [
      "twice-nested",
      "gmail.modify",
      `{"kind":"gmail.modify","changes":[{"message_id":"hall","message_id":"loom","add_label_ids":["INBOX"],"remove_label_ids":[]}]}`,
    ],
    // A draft save's record, which settles as stored anyway: still set aside, as host start does.
    [
      "twice-draft",
      "gmail.draft.save",
      '{"kind":"gmail.draft.delete","kind":"gmail.draft.restore"}',
    ],
  ];
  const db = new Database(path);
  try {
    for (const [id, operation, json] of twice)
      db.query(
        "INSERT INTO standalone_inverses (id,brain_id,account_identity,operation,state,inverse_json,precondition_json,created_at,expires_at) VALUES(?,'ithaca','odysseus@example.com',?,'prepared',?,'{}',?,?)",
      ).run(id, operation, json, Date.now(), Date.now() + 60_000);
  } finally {
    db.close();
  }
  const T = 3_000_000;
  const settled = (() => {
    try {
      return ledger.settleInterruptedStandalone(T);
    } catch (cause) {
      return String(cause);
    }
  })();
  expect(
    typeof settled === "string" ? settled : [settled.settled, [...settled.unreadable].sort()],
    "STANDALONE_TWICE_NAMED",
  ).toEqual([4, ["twice-draft", "twice-nested", "twice-recorded"]]);
  const read = new Database(path, { readonly: true });
  try {
    expect(
      read
        .query(
          "SELECT id,state,inverse_json,set_aside_reason,set_aside_at FROM standalone_inverses ORDER BY id",
        )
        .all(),
      "STANDALONE_TWICE_KEPT_AS_STORED",
    ).toEqual([
      {
        id: "readable",
        state: "unknown",
        inverse_json: JSON.stringify({
          kind: "gmail.modify",
          changes: [undo("hall")],
          unknown_message_ids: ["loom"],
        }),
        set_aside_reason: null,
        set_aside_at: null,
      },
      ...[...twice]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([id, , json]) => ({
          id,
          state: "unknown",
          inverse_json: json,
          set_aside_reason: "write_record_unreadable",
          set_aside_at: T,
        })),
    ]);
  } finally {
    read.close();
  }
});

test("a standalone store made before the set-aside cause takes its columns, and keeps an unreadable row's cause (#5604)", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  ledger.prepareStandalone({
    id: "ready",
    brain_id: "ithaca",
    account_identity: "odysseus@example.com",
    operation: "gmail.modify",
    inverse: { kind: "gmail.modify", changes: [] },
    precondition: {},
    created_at: Date.now(),
    expires_at: Date.now() + 60_000,
  });
  // The store exactly as a ledger made before #5604 holds it, with one unreadable write.
  const db = new Database(path);
  try {
    db.exec(`DROP TABLE standalone_inverses;
      CREATE TABLE standalone_inverses (
        id TEXT PRIMARY KEY, brain_id TEXT NOT NULL, account_identity TEXT NOT NULL, operation TEXT NOT NULL,
        state TEXT NOT NULL, inverse_json TEXT NOT NULL, precondition_json TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);`);
    db.query(
      "INSERT INTO standalone_inverses VALUES('scylla','ithaca','odysseus@example.com','gmail.modify','prepared','{\"kind\":',' {}',?,?)",
    ).run(Date.now(), Date.now() + 60_000);
  } finally {
    db.close();
  }
  const T = 2_000_000;
  const settled = (() => {
    try {
      return ledger.settleInterruptedStandalone(T);
    } catch (cause) {
      return String(cause);
    }
  })();
  expect(settled, "OLD_STORE_UNREADABLE_SETTLED").toEqual({ settled: 1, unreadable: ["scylla"] });
  const read = new Database(path, { readonly: true });
  try {
    expect(
      read.query("SELECT id,state,set_aside_reason,set_aside_at FROM standalone_inverses").all(),
      "OLD_STORE_SET_ASIDE_CAUSE_STORED",
    ).toEqual([
      {
        id: "scylla",
        state: "unknown",
        set_aside_reason: "write_record_unreadable",
        set_aside_at: T,
      },
    ]);
  } finally {
    read.close();
  }
});

test("Google ledger keeps an unknown standalone inverse past its expiry, with its recorded changes, and removes the settled ones (#5577)", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const undo = (id: string) => ({ message_id: id, add_label_ids: ["INBOX"], remove_label_ids: [] });
  const prepare = (id: string, at = Date.now()) =>
    ledger.prepareStandalone({
      id,
      brain_id: "ithaca",
      account_identity: "odysseus@example.com",
      operation: "gmail.modify",
      inverse: { kind: "gmail.modify", changes: ["hall", "loom"].map(undo) },
      precondition: {},
      created_at: at,
      expires_at: at + 60_000,
    });
  // A write that died after its first call, and one that confirmed.
  prepare("orphan");
  prepare("settled");
  ledger.recordStandaloneChange("orphan", "hall");
  ledger.settleStandalone("settled", "confirmed");
  // Both outlive their seven days before the next write.
  const day = 86_400_000,
    now = Date.now();
  const aged = new Database(path);
  try {
    aged
      .query("UPDATE standalone_inverses SET created_at=?, expires_at=?")
      .run(now - 8 * day, now - day);
  } finally {
    aged.close();
  }
  expect(ledger.settleInterruptedStandalone(), "STANDALONE_EXPIRED_ORPHAN_SETTLED").toEqual({
    settled: 1,
    unreadable: [],
  });
  // The next write's preparation removes expired inverses: only the record that a change may have happened stays.
  prepare("next", now);
  const db = new Database(path, { readonly: true });
  try {
    expect(
      (
        db
          .query("SELECT id,state,inverse_json FROM standalone_inverses ORDER BY created_at")
          .all() as { id: string; state: string; inverse_json: string }[]
      ).map((row) => [row.id, row.state, JSON.parse(row.inverse_json)]),
      "STANDALONE_EXPIRY_KEEPS_UNKNOWN",
    ).toEqual([
      [
        "orphan",
        "unknown",
        { kind: "gmail.modify", changes: [undo("hall")], unknown_message_ids: ["loom"] },
      ],
      ["next", "prepared", { kind: "gmail.modify", changes: ["hall", "loom"].map(undo) }],
    ]);
  } finally {
    db.close();
  }
});

test("Google ledger refuses to settle a standalone write as confirmed or unknown once its store is gone, and withdraws without one", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const undo = (id: string) => ({ message_id: id, add_label_ids: ["INBOX"], remove_label_ids: [] });
  for (const id of ["confirmed", "unknown"])
    ledger.prepareStandalone({
      id,
      brain_id: "ithaca",
      account_identity: "odysseus@example.com",
      operation: "gmail.modify",
      inverse: { kind: "gmail.modify", changes: [undo("hall")] },
      precondition: {},
      created_at: Date.now(),
      expires_at: Date.now() + 60_000,
    });
  // A store that went missing after the write dispatched: its undo record is lost, and settling must say so.
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  const outcomes = (["confirmed", "unknown", "withdrawn"] as const).map((state) => {
    try {
      ledger.settleStandalone(state, state);
      return "settled";
    } catch (error) {
      return (error as Error).message;
    }
  });
  expect(outcomes, "STANDALONE_SETTLE_MISSING_STORE_THROWS").toEqual([
    "Standalone inverse store is missing",
    "Standalone inverse store is missing",
    "settled",
  ]);
  expect(existsSync(path), "STANDALONE_SETTLE_CREATES_NOTHING").toBe(false);
});

test("Google ledger reads a standalone record back as confirmed only with the write's own result, and finds nothing without the record or the ledger (#5604 B item 2)", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  expect(ledger.standaloneState("draft"), "STANDALONE_READ_BACK_NO_LEDGER").toBeNull();
  const own = { id: "r-1234567890123456789", fingerprint: "a".repeat(64) };
  for (const [id, operation] of [
    ["draft", "gmail.draft.save"],
    ["modify", "gmail.modify"],
  ] as const)
    ledger.prepareStandalone({
      id,
      brain_id: "ithaca",
      account_identity: "odysseus@example.com",
      operation,
      inverse:
        operation === "gmail.modify"
          ? { kind: "gmail.modify", changes: [] }
          : { kind: "gmail.draft.delete", created_by_brain_kit: true },
      precondition: {},
      created_at: Date.now(),
      expires_at: Date.now() + 60_000,
    });
  expect(ledger.standaloneState("draft", own), "STANDALONE_READ_BACK_PREPARED").toBe("prepared");
  ledger.settleStandalone("draft", "confirmed", own);
  ledger.settleStandalone("modify", "confirmed");
  expect(
    [ledger.standaloneState("draft", own), ledger.standaloneState("modify")],
    "STANDALONE_READ_BACK_OWN_RESULT",
  ).toEqual(["confirmed", "confirmed"]);
  // Another fingerprint or id, or a result where the record keeps none, is no match: never confirmed.
  expect(
    [
      ledger.standaloneState("draft", { ...own, fingerprint: "b".repeat(64) }),
      ledger.standaloneState("draft", { ...own, id: "r-9876543210987654321" }),
      ledger.standaloneState("draft"),
      ledger.standaloneState("modify", own),
    ],
    "STANDALONE_READ_BACK_MISMATCH_UNKNOWN",
  ).toEqual(["unknown", "unknown", "unknown", "unknown"]);
  expect(ledger.standaloneState("gone", own), "STANDALONE_READ_BACK_MISSING").toBeNull();
});

test("Google ledger neither settles nor records a change in a standalone record that names a key twice: kept as stored until the next run sets it aside (#5599 item 47)", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const own = { id: "r-1234567890123456789", fingerprint: "a".repeat(64) };
  const change = (id: string) =>
    JSON.stringify({ message_id: id, add_label_ids: ["INBOX"], remove_label_ids: [] });
  // JSON.parse keeps a key's last value and SQLite's JSON functions its first, so each reads two ways.
  const twice: [string, "gmail.modify" | "gmail.draft.save", string][] = [
    // Each reading plans another message: recording or settling one reading rewrites the record and drops the other.
    [
      "record-change",
      "gmail.modify",
      `{"kind":"gmail.modify","changes":[${change("hall")}],"changes":[${change("loom")}]}`,
    ],
    [
      "settle-unknown",
      "gmail.modify",
      `{"kind":"gmail.modify","changes":[${change("hall")}],"changes":[${change("loom")}]}`,
    ],
    // Its recorded calls read two ways: confirming one keeps the other's inverse executable.
    [
      "settle-confirmed",
      "gmail.modify",
      `{"kind":"gmail.modify","changes":[${change("hall")}],"changed_message_ids":[],"changed_message_ids":["hall"]}`,
    ],
    // A draft create's record whose provenance reads two ways.
    [
      "settle-draft",
      "gmail.draft.save",
      '{"kind":"gmail.draft.delete","created_by_brain_kit":false,"created_by_brain_kit":true}',
    ],
    [
      "settle-unverified",
      "gmail.draft.save",
      '{"kind":"gmail.draft.delete","created_by_brain_kit":false,"created_by_brain_kit":true}',
    ],
  ];
  for (const [id, operation] of twice)
    ledger.prepareStandalone({
      id,
      brain_id: "ithaca",
      account_identity: "odysseus@example.com",
      operation,
      inverse: { kind: operation === "gmail.modify" ? "gmail.modify" : "gmail.draft.delete" },
      precondition: {},
      created_at: Date.now(),
      expires_at: Date.now() + 60_000,
    });
  const write = new Database(path);
  try {
    for (const [id, , json] of twice)
      write.query("UPDATE standalone_inverses SET inverse_json=? WHERE id=?").run(json, id);
  } finally {
    write.close();
  }
  const stored = () => {
    const read = new Database(path, { readonly: true });
    try {
      return read
        .query("SELECT id,state,inverse_json,set_aside_reason FROM standalone_inverses ORDER BY id")
        .all();
    } finally {
      read.close();
    }
  };
  const before = stored();
  const outcome = (work: () => unknown) => {
    try {
      work();
      return "done";
    } catch {
      return "refused";
    }
  };
  expect(
    [
      outcome(() => ledger.recordStandaloneChange("record-change", "loom")),
      outcome(() => ledger.settleStandalone("settle-unknown", "unknown")),
      outcome(() => ledger.settleStandalone("settle-confirmed", "confirmed")),
      outcome(() => ledger.settleStandalone("settle-draft", "confirmed", own)),
      outcome(() =>
        ledger.settleStandalone("settle-unverified", "unknown", { id: own.id, verified: false }),
      ),
    ],
    "STANDALONE_TWICE_REFUSED",
  ).toEqual(["refused", "refused", "refused", "refused", "refused"]);
  expect(stored(), "STANDALONE_TWICE_LEFT_AS_STORED").toEqual(before);
  // The next run's settlement sets each aside as stored (#5599 item 39).
  expect(
    [...ledger.settleInterruptedStandalone(3_000_000).unreadable].sort(),
    "STANDALONE_TWICE_SET_ASIDE_NEXT_RUN",
  ).toEqual(twice.map(([id]) => id).sort());
});

test("Google ledger never reads back as confirmed a standalone record that names a key twice, whatever result it keeps (#5599 item 47)", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const own = { id: "r-1234567890123456789", fingerprint: "a".repeat(64) };
  const change = (id: string) =>
    JSON.stringify({ message_id: id, add_label_ids: ["INBOX"], remove_label_ids: [] });
  // The store, made as a write makes it.
  ledger.prepareStandalone({
    id: "made",
    brain_id: "ithaca",
    account_identity: "odysseus@example.com",
    operation: "gmail.modify",
    inverse: { kind: "gmail.modify", changes: [] },
    precondition: {},
    created_at: Date.now(),
    expires_at: Date.now() + 60_000,
  });
  // A confirmed record whose result is this write's, though the record reads two ways, is never read back confirmed.
  const confirmed: [string, string, { id: string; fingerprint: string } | undefined][] = [
    // SQLite reads the first result, this write's; JSON.parse the last, another.
    [
      "read-back-result",
      `{"kind":"gmail.draft.delete","result":${JSON.stringify(own)},"result":${JSON.stringify({ ...own, fingerprint: "b".repeat(64) })}}`,
      own,
    ],
    // This write's result read one way, beside another key named twice.
    [
      "read-back-draft",
      `{"kind":"gmail.draft.delete","created_by_brain_kit":false,"created_by_brain_kit":true,"result":${JSON.stringify(own)}}`,
      own,
    ],
    // A modify, which keeps no result.
    [
      "read-back-modify",
      `{"kind":"gmail.modify","changes":[${change("hall")}],"changes":[${change("loom")}]}`,
      undefined,
    ],
  ];
  const insert = new Database(path);
  try {
    for (const [id, json] of confirmed)
      insert
        .query(
          "INSERT INTO standalone_inverses (id,brain_id,account_identity,operation,state,inverse_json,precondition_json,created_at,expires_at) VALUES(?,'ithaca','odysseus@example.com',?,'confirmed',?,'{}',?,?)",
        )
        .run(
          id,
          id === "read-back-modify" ? "gmail.modify" : "gmail.draft.save",
          json,
          Date.now(),
          Date.now() + 60_000,
        );
  } finally {
    insert.close();
  }
  expect(
    confirmed.map(([id, , result]) => [id, ledger.standaloneState(id, result)]),
    "STANDALONE_TWICE_READ_BACK_UNKNOWN",
  ).toEqual(confirmed.map(([id]) => [id, "unknown"]));
});

/**
 * Makes closing a ledger connection fail while `on`, as a failed checkpoint would report it: the connection is
 * closed, then the close throws (#5604 item 34). Counts the failures.
 */
function failingLedgerClose() {
  const close = Database.prototype.close;
  let failing = false,
    failed = 0;
  const spy = spyOn(Database.prototype, "close").mockImplementation(function (
    this: Database,
    ...args: Parameters<Database["close"]>
  ) {
    close.apply(this, args);
    if (!failing) return;
    failed++;
    throw new Error("The ledger could not be closed.");
  });
  cleanups.push(() => spy.mockRestore());
  return {
    /** What `work` answered, or the message it threw, with every close in it failing. */
    outcome<T>(work: () => T): { value: T } | { threw: string } {
      failing = true;
      try {
        return { value: work() };
      } catch (error) {
        return { threw: (error as Error).message };
      } finally {
        failing = false;
      }
    },
    failed: () => failed,
  };
}

test("a ledger that fails to close after an operation answers that operation's own result, reports the failure, and a failure before the commit still throws its own (#5604 item 34)", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    reports: string[] = [];
  const ledger = openGoogleLedger(path, (message) => {
    reports.push(message);
  });
  cleanups.push(() => ledger.close());
  const close = failingLedgerClose();
  const account = "odysseus@example.com",
    scope = { brain_id: "ithaca", principal_id: "odysseus", account_identity: account },
    sent = "a".repeat(64),
    pending = "b".repeat(64),
    at = Date.parse("2026-07-12T09:00:00Z");
  const prepare = (id: string, expires = Date.now() + 60_000) =>
    ledger.prepareStandalone({
      id,
      brain_id: "ithaca",
      account_identity: account,
      operation: "gmail.modify",
      inverse: {
        kind: "gmail.modify",
        changes: [{ message_id: "hall", add_label_ids: ["INBOX"], remove_label_ids: [] }],
      },
      precondition: {},
      created_at: Date.now(),
      expires_at: expires,
    });
  // Remembered approvals: a grant, its reads and its revocation each answer as they committed.
  expect(
    close.outcome(() => ledger.remember(scope, "gmail.modify", ["archive"], at)),
    "LEDGER_CLOSE_FAILED_REMEMBER_COMMITTED",
  ).toEqual({ value: undefined });
  const remembered = ledger.approvals(scope);
  expect(remembered, "LEDGER_CLOSE_FAILED_REMEMBER_KEPT").toHaveLength(1);
  expect(
    [close.outcome(() => ledger.approvals(scope)), close.outcome(() => ledger.list("ithaca"))],
    "LEDGER_CLOSE_FAILED_READS_ANSWER",
  ).toEqual([{ value: remembered }, { value: remembered }]);
  expect(
    close.outcome(() => ledger.revoke("ithaca", remembered[0]!.id, "odysseus")),
    "LEDGER_CLOSE_FAILED_REVOKE_COMMITTED",
  ).toEqual({ value: true });
  expect(ledger.approvals(scope), "LEDGER_CLOSE_FAILED_REVOKE_KEPT").toEqual([]);
  // Sent digests: a reservation, its confirmation and a recorded failure each stand.
  expect(
    [
      close.outcome(() => ledger.reserveSentDigest(account, sent, at)),
      close.outcome(() => ledger.sentDigest(account, sent)),
      close.outcome(() => ledger.confirmSentDigest(account, sent)),
      close.outcome(() => ledger.reserveSentDigest(account, pending, at)),
      close.outcome(() => ledger.failSentDigest(account, pending, "outcome_unknown/http_500")),
    ],
    "LEDGER_CLOSE_FAILED_DIGESTS_COMMITTED",
  ).toEqual([
    { value: true },
    { value: "pending" },
    { value: undefined },
    { value: true },
    { value: undefined },
  ]);
  expect(
    [ledger.sentDigest(account, sent), ledger.sentDigest(account, pending)],
    "LEDGER_CLOSE_FAILED_DIGESTS_KEPT",
  ).toEqual(["sent", "pending"]);
  // Standalone inverses: preparation, a recorded change, a settlement and the settlement of an interrupted one.
  expect(
    [
      close.outcome(() => prepare("whole")),
      close.outcome(() => ledger.recordStandaloneChange("whole", "hall")),
      close.outcome(() => ledger.settleStandalone("whole", "confirmed")),
      close.outcome(() => ledger.standaloneState("whole")),
      close.outcome(() => prepare("interrupted")),
      close.outcome(() => ledger.settleInterruptedStandalone()),
    ],
    "LEDGER_CLOSE_FAILED_STANDALONE_COMMITTED",
  ).toEqual([
    { value: undefined },
    { value: undefined },
    { value: undefined },
    { value: "confirmed" },
    { value: undefined },
    { value: { settled: 1, unreadable: [] } },
  ]);
  expect(
    [ledger.standaloneState("whole"), ledger.standaloneState("interrupted")],
    "LEDGER_CLOSE_FAILED_STANDALONE_KEPT",
  ).toEqual(["confirmed", "unknown"]);
  // A purge answers its own read-back.
  expect(
    close.outcome(() => ledger.purge("sent_digests", account)),
    "LEDGER_CLOSE_FAILED_PURGE_COMMITTED",
  ).toEqual({ value: 0 });
  expect(ledger.sentDigest(account, sent), "LEDGER_CLOSE_FAILED_PURGE_KEPT").toBeNull();
  // Work that fails before its commit throws its own failure, never the close's, and keeps nothing.
  expect(
    [
      close.outcome(() => ledger.confirmSentDigest(account, pending)),
      close.outcome(() => prepare("lapsed", Date.now() - 1)),
    ],
    "LEDGER_CLOSE_FAILED_EARLIER_FAILURE_STANDS",
  ).toEqual([
    { threw: "Google send digest is not pending" },
    { threw: "Invalid standalone inverse lifetime" },
  ]);
  expect(ledger.standaloneState("lapsed"), "LEDGER_CLOSE_FAILED_EARLIER_KEPT_NOTHING").toBeNull();
  // Every failed close is reported, and the report names no path.
  expect(close.failed(), "LEDGER_CLOSE_FAILED_SEEN").toBe(18);
  expect(reports, "LEDGER_CLOSE_FAILED_REPORTED").toEqual(
    Array.from(
      { length: 18 },
      () =>
        "The Google ledger could not be closed after its operation (Error); the operation's own outcome stands.",
    ),
  );
});

/** Runs `sql` against the ledger at `path` on a connection of its own, as only a hand edit or a corruption writes some rows. */
function rawLedger(path: string, sql: (db: Database) => void) {
  const db = new Database(path);
  try {
    sql(db);
  } finally {
    db.close();
  }
}

test("Google ledger never replaces a standalone record that names a key twice, or does not parse, with a supplied inverse: kept as stored until the next run sets it aside (#5599 item 50)", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const undo = (id: string) => ({ message_id: id, add_label_ids: ["INBOX"], remove_label_ids: [] });
  const change = (id: string) => JSON.stringify(undo(id));
  // JSON.parse keeps a key's last value and SQLite's JSON functions its first, so the record reads two ways.
  const twice = `{"kind":"gmail.modify","changes":[${change("hall")}],"changes":[${change("loom")}]}`;
  const probes: [string, "confirmed" | "unknown", string | null][] = [
    ["narrow-confirmed", "confirmed", twice],
    ["narrow-unknown", "unknown", twice],
    ["narrow-corrupt", "confirmed", '{"kind":"gmail.modify","changes":['],
    // A record read one way takes the supplied inverse.
    ["narrow-readable", "confirmed", null],
  ];
  for (const [id] of probes)
    ledger.prepareStandalone({
      id,
      brain_id: "ithaca",
      account_identity: "odysseus@example.com",
      operation: "gmail.modify",
      inverse: { kind: "gmail.modify", changes: ["hall", "loom"].map(undo) },
      precondition: {},
      created_at: Date.now(),
      expires_at: Date.now() + 60_000,
    });
  rawLedger(path, (db) => {
    for (const [id, , json] of probes)
      if (json !== null)
        db.query("UPDATE standalone_inverses SET inverse_json=? WHERE id=?").run(json, id);
  });
  const stored = () => {
    const read = new Database(path, { readonly: true });
    try {
      return read
        .query("SELECT id,state,inverse_json FROM standalone_inverses ORDER BY id")
        .all() as { id: string; state: string; inverse_json: string }[];
    } finally {
      read.close();
    }
  };
  const before = stored();
  // The write's own narrowing, what its calls earned, would replace both readings.
  const narrowed = { kind: "gmail.modify", changes: [undo("hall")], unknown_message_ids: ["loom"] };
  const outcome = (work: () => unknown) => {
    try {
      work();
      return "done";
    } catch {
      return "refused";
    }
  };
  expect(
    probes.map(([id, state]) =>
      outcome(() => ledger.settleStandalone(id, state, undefined, narrowed)),
    ),
    "STANDALONE_SUPPLIED_TWICE_REFUSED",
  ).toEqual(["refused", "refused", "refused", "done"]);
  const unreadable = ["narrow-confirmed", "narrow-corrupt", "narrow-unknown"];
  expect(stored(), "STANDALONE_SUPPLIED_TWICE_LEFT_AS_STORED").toEqual(
    before.map((row) =>
      unreadable.includes(row.id)
        ? row
        : { ...row, state: "confirmed", inverse_json: JSON.stringify(narrowed) },
    ),
  );
  // The next run's settlement sets each aside as stored (#5599 item 39).
  expect(
    [...ledger.settleInterruptedStandalone(3_000_000).unreadable].sort(),
    "STANDALONE_SUPPLIED_TWICE_SET_ASIDE_NEXT_RUN",
  ).toEqual(unreadable);
});

test("Google ledger lists a brain's standalone writes with their state and a set-aside row's cause and time, an unreadable row as unreadable, and nothing without a ledger (#5604 item 51)", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  // A missing ledger lists nothing, and the listing never creates one.
  expect(
    [ledger.standaloneWrites("ithaca"), existsSync(path)],
    "WRITES_MISSING_LEDGER_EMPTY",
  ).toEqual([[], false]);
  const at = Date.now();
  const write = (
    id: string,
    operation: "gmail.modify" | "gmail.draft.save",
    offset: number,
    brain = "ithaca",
  ) =>
    ledger.prepareStandalone({
      id,
      brain_id: brain,
      account_identity: "odysseus@example.com",
      operation,
      inverse: {
        kind: operation === "gmail.modify" ? "gmail.modify" : "gmail.draft.delete",
        changes: [],
      },
      precondition: {},
      created_at: at + offset,
      expires_at: at + 60_000,
    });
  // A write the next run set aside, its record unreadable.
  write("scylla", "gmail.modify", 0);
  rawLedger(path, (db) =>
    db.query("UPDATE standalone_inverses SET inverse_json='{\"kind\":' WHERE id='scylla'").run(),
  );
  const T = 3_000_000;
  expect(ledger.settleInterruptedStandalone(T).unreadable).toEqual(["scylla"]);
  write("archive", "gmail.modify", 1);
  ledger.settleStandalone("archive", "confirmed");
  write("draft", "gmail.draft.save", 2);
  // A confirmed record that names a key twice, and a row whose state and operation no ledger writes.
  write("twice", "gmail.modify", 3);
  ledger.settleStandalone("twice", "confirmed");
  write("aeaea", "gmail.modify", 4, "aeaea");
  rawLedger(path, (db) => {
    db.query(
      'UPDATE standalone_inverses SET inverse_json=\'{"kind":"gmail.modify","changes":[],"changes":[]}\' WHERE id=\'twice\'',
    ).run();
    db.query(
      "INSERT INTO standalone_inverses (id,brain_id,account_identity,operation,state,inverse_json,precondition_json,created_at,expires_at) VALUES('charybdis','ithaca','odysseus@example.com','gmail.send','sunk','{}','{}',?,?)",
    ).run(at + 5, at + 60_000);
  });
  const row = (
    id: string,
    operation: GoogleStandaloneWrite["operation"],
    state: GoogleStandaloneWrite["state"],
    offset: number,
    readable: boolean,
    setAside: GoogleStandaloneWrite["set_aside"] = null,
  ): GoogleStandaloneWrite => ({
    id,
    operation,
    account_identity: "odysseus@example.com",
    state,
    created_at: at + offset,
    expires_at: at + 60_000,
    set_aside: setAside,
    readable,
  });
  // Only this brain's, in the order they were written; another brain's is not listed.
  expect(ledger.standaloneWrites("ithaca"), "WRITES_LISTED").toEqual([
    row("scylla", "gmail.modify", "unknown", 0, false, {
      reason: "write_record_unreadable",
      at: T,
    }),
    row("archive", "gmail.modify", "confirmed", 1, true),
    row("draft", "gmail.draft.save", "prepared", 2, true),
    row("twice", "gmail.modify", "confirmed", 3, false),
    row("charybdis", null, null, 5, false),
  ]);
  // A store made before the set-aside cause lists its rows with none; a ledger without the store lists nothing.
  rawLedger(path, (db) =>
    db.exec(`DELETE FROM standalone_inverses WHERE id<>'archive';
      ALTER TABLE standalone_inverses RENAME TO kept;
      CREATE TABLE standalone_inverses (
        id TEXT PRIMARY KEY, brain_id TEXT NOT NULL, account_identity TEXT NOT NULL, operation TEXT NOT NULL,
        state TEXT NOT NULL, inverse_json TEXT NOT NULL, precondition_json TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      INSERT INTO standalone_inverses SELECT id,brain_id,account_identity,operation,state,inverse_json,precondition_json,created_at,expires_at FROM kept;
      DROP TABLE kept;`),
  );
  expect(ledger.standaloneWrites("ithaca"), "WRITES_OLD_STORE").toEqual([
    row("archive", "gmail.modify", "confirmed", 1, true),
  ]);
  rawLedger(path, (db) => db.exec("DROP TABLE standalone_inverses"));
  expect(ledger.standaloneWrites("ithaca"), "WRITES_NO_STORE_EMPTY").toEqual([]);
});

/* ── The last inline readers, read-only listings and what the writer accepts (#5599 items 54, 55 and 56) ── */

/** A standalone write of `brain` prepared at `at`, its record the one `prepareStandalone` writes. */
function prepared(
  ledger: ReturnType<typeof openGoogleLedger>,
  id: string,
  operation: "gmail.modify" | "gmail.draft.save",
  at: number,
  brain = "ithaca",
) {
  ledger.prepareStandalone({
    id,
    brain_id: brain,
    account_identity: "odysseus@example.com",
    operation,
    inverse:
      operation === "gmail.modify"
        ? { kind: "gmail.modify", changes: [] }
        : { action: "delete_created" },
    precondition: {},
    created_at: at,
    expires_at: at + 60_000,
  });
}

test("Google ledger sets aside an interrupted write whose record is JSON but not an object, a draft's included, with its cause and time, and lists it unreadable (#5599 item 54)", () => {
  // Valid JSON that is no object reads no way (`storedRecord`), a draft's as much as a modify's.
  const probes = { scalar: "5", array: "[]", text: '"penelope"', none: "null" };
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const at = Date.now();
  const ids = Object.keys(probes) as (keyof typeof probes)[];
  ids.forEach((id, offset) => prepared(ledger, id, "gmail.draft.save", at + offset));
  prepared(ledger, "modify-array", "gmail.modify", at + ids.length);
  prepared(ledger, "readable", "gmail.draft.save", at + ids.length + 1);
  rawLedger(path, (db) => {
    for (const id of ids)
      db.query("UPDATE standalone_inverses SET inverse_json=? WHERE id=?").run(probes[id], id);
    db.query("UPDATE standalone_inverses SET inverse_json='[]' WHERE id='modify-array'").run();
  });
  const T = 4_000_000;
  const unreadable = [...ids, "modify-array"];
  const settled = ledger.settleInterruptedStandalone(T);
  expect(
    [settled.settled, [...settled.unreadable].sort()],
    "NON_OBJECT_RECORD_SETTLED_AS_UNREADABLE",
  ).toEqual([unreadable.length + 1, [...unreadable].sort()]);
  // Each is set aside like any other unreadable record, its record as stored; the readable draft is not.
  expect(
    ledger
      .standaloneWrites("ithaca")
      .map((write) => [write.id, write.state, write.set_aside, write.readable]),
    "NON_OBJECT_RECORD_SET_ASIDE_AND_LISTED",
  ).toEqual([
    ...unreadable.map((id) => [
      id,
      "unknown",
      { reason: "write_record_unreadable" as const, at: T },
      false,
    ]),
    ["readable", "unknown", null, true],
  ]);
  // Set aside as stored: each record's bytes are the ones it was written with.
  const stored: Record<string, string> = {};
  rawLedger(path, (db) => {
    for (const id of unreadable)
      stored[id] = (
        db.query("SELECT inverse_json FROM standalone_inverses WHERE id=?").get(id) as {
          inverse_json: string;
        }
      ).inverse_json;
  });
  expect(stored, "NON_OBJECT_RECORD_KEPT_AS_STORED").toEqual({ ...probes, "modify-array": "[]" });
  // The host's start reads each so too (`settleInterruptedInversesAtHostStart`).
  expect(
    Object.values(probes).map((json) => settledGmailInverse("gmail.draft.save", json)),
    "SETTLED_NON_OBJECT_DRAFT_UNREADABLE",
  ).toEqual(Object.values(probes).map(() => ({ inverse: null, unreadable: true })));
});

/** The ledger's bytes and its write-ahead log's, as digests: null for a file that does not exist. */
const fileDigests = (path: string) =>
  [path, `${path}-wal`].map((file) =>
    existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : null,
  );
/** Every table, index and column definition the ledger keeps, read on a connection of its own. */
function schemaOf(path: string, readonly = false) {
  const db = readonly ? new Database(path, { readonly: true }) : new Database(path);
  try {
    return db.query("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all();
  } finally {
    db.close();
  }
}
/** A ledger holding one remembered approval and one prepared modify of `ithaca`, both written at `at`. */
function listedLedger(at: number) {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  ledger.remember(
    { brain_id: "ithaca", principal_id: "odysseus", account_identity: "odysseus@example.com" },
    "gmail.modify",
    ["archive"],
    1,
  );
  prepared(ledger, "archive", "gmail.modify", at);
  return { path, ledger };
}

test("Google ledger listings open it read-only: a log a stopped writer left is read and kept, never copied into the ledger (#5599 item 55)", () => {
  const at = Date.now();
  const { path: source } = listedLedger(at);
  // A writer that stopped before it closed: its last transaction committed to the log, not yet into the ledger.
  const path = resolve(scratch(), "ledger.sqlite");
  const writer = new Database(source);
  try {
    writer.exec("PRAGMA wal_autocheckpoint=0");
    writer
      .query(
        "INSERT INTO remembered_approvals VALUES('starred','odysseus','ithaca','odysseus@example.com','gmail.modify','label:STARRED',2)",
      )
      .run();
    writer
      .query(
        "INSERT INTO standalone_inverses (id,brain_id,account_identity,operation,state,inverse_json,precondition_json,created_at,expires_at) VALUES('loom','ithaca','odysseus@example.com','gmail.modify','confirmed','{\"kind\":\"gmail.modify\",\"changes\":[]}','{}',?,?)",
      )
      .run(at + 1, at + 60_000);
    copyFileSync(source, path);
    copyFileSync(`${source}-wal`, `${path}-wal`);
  } finally {
    writer.close();
  }
  chmodSync(path, 0o600);
  chmodSync(`${path}-wal`, 0o600);
  const stopped = openGoogleLedger(path);
  cleanups.push(() => stopped.close());
  const before = fileDigests(path);
  expect(
    before.every((digest) => digest !== null),
    "PROBE_STOPPED_WRITER_LEFT_A_LOG",
  ).toBe(true);
  // The listings read what the log committed, and leave the log to the next write: a read-write close would copy it
  // into the ledger and delete it.
  expect(
    [
      stopped.standaloneWrites("ithaca").map((write) => [write.id, write.state]),
      stopped.list("ithaca").map((approval) => approval.entity),
    ],
    "LISTINGS_READ_STOPPED_WRITERS_LOG",
  ).toEqual([
    [
      ["archive", "prepared"],
      ["loom", "confirmed"],
    ],
    ["archive", "label:STARRED"],
  ]);
  expect(fileDigests(path), "LISTINGS_KEEP_STOPPED_WRITERS_LOG").toEqual(before);
});

test("Google ledger listings leave a store made before the set-aside cause byte for byte: listed as it is, its columns never added (#5599 items 55 and 56)", () => {
  const at = Date.now();
  const { path: source, ledger } = listedLedger(at);
  // The store as a ledger made before the cause holds it, with no live connection and no log.
  rawLedger(source, (db) =>
    db.exec(`ALTER TABLE standalone_inverses RENAME TO kept;
      CREATE TABLE standalone_inverses (
        id TEXT PRIMARY KEY, brain_id TEXT NOT NULL, account_identity TEXT NOT NULL, operation TEXT NOT NULL,
        state TEXT NOT NULL, inverse_json TEXT NOT NULL, precondition_json TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      INSERT INTO standalone_inverses SELECT id,brain_id,account_identity,operation,state,inverse_json,precondition_json,created_at,expires_at FROM kept;
      DROP TABLE kept;`),
  );
  const schema = schemaOf(source);
  const old = fileDigests(source);
  expect(
    [old[1], existsSync(`${source}-shm`), JSON.stringify(schema).includes("set_aside")],
    "PROBE_OLD_STORE_HAS_NO_LOG_AND_NO_CAUSE",
  ).toEqual([null, false, false]);
  expect(
    [ledger.standaloneWrites("ithaca"), ledger.list("ithaca").map((approval) => approval.entity)],
    "OLD_STORE_LISTED",
  ).toEqual([
    [
      {
        id: "archive",
        operation: "gmail.modify",
        account_identity: "odysseus@example.com",
        state: "prepared",
        created_at: at,
        expires_at: at + 60_000,
        set_aside: null,
        readable: true,
      },
    ],
    ["archive"],
  ]);
  // Its schema as it was, read without changing it, and the ledger byte for byte with no frame in a log: a
  // read-only connection may leave an empty one beside it.
  expect(schemaOf(source, true), "OLD_STORE_SCHEMA_KEPT").toEqual(schema);
  expect(
    [fileDigests(source)[0], existsSync(`${source}-wal`) ? statSync(`${source}-wal`).size : 0],
    "OLD_STORE_LEFT_BYTE_FOR_BYTE",
  ).toEqual([old[0], 0]);
});

test("Google ledger lists a standalone write whose id or account no write stores, an empty one included, as unreadable (#5599 item 56)", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const at = Date.now();
  prepared(ledger, "archive", "gmail.modify", at);
  // What `prepareStandalone` refuses (`key`): an empty id or account, or one longer than 2048 characters.
  rawLedger(path, (db) => {
    const insert = db.query(
      "INSERT INTO standalone_inverses (id,brain_id,account_identity,operation,state,inverse_json,precondition_json,created_at,expires_at) VALUES(?,'ithaca',?,'gmail.modify','confirmed','{\"kind\":\"gmail.modify\",\"changes\":[]}','{}',?,?)",
    );
    insert.run("", "odysseus@example.com", at + 1, at + 60_000);
    insert.run("nameless", "", at + 2, at + 60_000);
    insert.run("overlong", "o".repeat(2049), at + 3, at + 60_000);
  });
  expect(
    ledger
      .standaloneWrites("ithaca")
      .map((write) => [write.id, write.account_identity, write.readable]),
    "WRITES_EMPTY_ID_OR_ACCOUNT_UNREADABLE",
  ).toEqual([
    ["archive", "odysseus@example.com", true],
    [null, "odysseus@example.com", false],
    ["nameless", null, false],
    ["overlong", null, false],
  ]);
});

/* ── Every plain read opens the ledger read-only, and what part G's probes left alive (#5599 items 57 and 58) ── */

const DIGEST = "d".repeat(64);
const SCOPE = {
  brain_id: "ithaca",
  principal_id: "odysseus",
  account_identity: "odysseus@example.com",
};
const CONFIRMED_MODIFY = '{"kind":"gmail.modify","changes":[]}';

/**
 * `count` copies of one ledger a writer left when it stopped before it closed: `listedLedger`'s rows in the ledger,
 * and a sent digest, a confirmed modify `loom` and a remembered `label:STARRED` that its last transactions committed
 * to the log only. Each copy is a ledger of its own, so what one read does to its copy changes no other.
 */
function stoppedWriterCopies(count: number) {
  const at = Date.now();
  const { path: source } = listedLedger(at);
  const copies: string[] = [];
  const writer = new Database(source);
  try {
    writer.exec("PRAGMA wal_autocheckpoint=0");
    writer
      .query("INSERT INTO sent_digests VALUES('odysseus@example.com',?,'sent',2,NULL)")
      .run(DIGEST);
    writer
      .query(
        "INSERT INTO standalone_inverses (id,brain_id,account_identity,operation,state,inverse_json,precondition_json,created_at,expires_at) VALUES('loom','ithaca','odysseus@example.com','gmail.modify','confirmed',?,'{}',?,?)",
      )
      .run(CONFIRMED_MODIFY, at + 1, at + 60_000);
    writer
      .query(
        "INSERT INTO remembered_approvals VALUES('starred','odysseus','ithaca','odysseus@example.com','gmail.modify','label:STARRED',2)",
      )
      .run();
    for (let copy = 0; copy < count; copy++) {
      const path = resolve(scratch(), "ledger.sqlite");
      copyFileSync(source, path);
      copyFileSync(`${source}-wal`, `${path}-wal`);
      chmodSync(path, 0o600);
      chmodSync(`${path}-wal`, 0o600);
      copies.push(path);
    }
  } finally {
    writer.close();
  }
  return copies;
}

test("Google ledger's plain reads open it read-only: a sent digest, a standalone write's state and a scope's approvals read a log a stopped writer left and keep it, never copying it into the ledger (#5599 item 58)", () => {
  const reads = {
    sentDigest: (ledger: GoogleLedger) => ledger.sentDigest("odysseus@example.com", DIGEST),
    standaloneState: (ledger: GoogleLedger) => ledger.standaloneState("loom"),
    approvals: (ledger: GoogleLedger) =>
      ledger
        .approvals(SCOPE)
        .map((approval) => approval.entity)
        .sort(),
  };
  const expected: Record<keyof typeof reads, unknown> = {
    sentDigest: "sent",
    standaloneState: "confirmed",
    approvals: ["archive", "label:STARRED"],
  };
  const names = Object.keys(reads) as (keyof typeof reads)[];
  const copies = stoppedWriterCopies(names.length);
  names.forEach((name, copy) => {
    const path = copies[copy]!,
      ledger = openGoogleLedger(path);
    cleanups.push(() => ledger.close());
    const before = fileDigests(path);
    expect(
      before.every((digest) => digest !== null),
      `PROBE_PLAIN_READ_STOPPED_WRITER_LEFT_A_LOG ${name}`,
    ).toBe(true);
    // Each reads what the log committed and leaves the log to the next write: a read-write close would copy it into
    // the ledger and delete it.
    const read: unknown = reads[name](ledger);
    expect([read, fileDigests(path)], `PLAIN_READ_KEEPS_STOPPED_WRITERS_LOG ${name}`).toEqual([
      expected[name],
      before,
    ]);
  });
});

test("Google ledger listings leave a store made before the set-aside cause and a log a stopped writer left byte for byte: the log's rows of this brain listed, another brain's never, no column added (#5599 item 57)", () => {
  const at = Date.now();
  const { path: source } = listedLedger(at);
  // The store as a ledger made before the cause holds it.
  rawLedger(source, (db) =>
    db.exec(`ALTER TABLE standalone_inverses RENAME TO kept;
      CREATE TABLE standalone_inverses (
        id TEXT PRIMARY KEY, brain_id TEXT NOT NULL, account_identity TEXT NOT NULL, operation TEXT NOT NULL,
        state TEXT NOT NULL, inverse_json TEXT NOT NULL, precondition_json TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      INSERT INTO standalone_inverses SELECT id,brain_id,account_identity,operation,state,inverse_json,precondition_json,created_at,expires_at FROM kept;
      DROP TABLE kept;`),
  );
  // A writer of that store that stopped before it closed: its last transactions, this brain's and another's, are in
  // the log only.
  const path = resolve(scratch(), "ledger.sqlite");
  const writer = new Database(source);
  try {
    writer.exec("PRAGMA wal_autocheckpoint=0");
    const write = writer.query(
      "INSERT INTO standalone_inverses VALUES(?,?,'odysseus@example.com','gmail.modify','confirmed',?,'{}',?,?)",
    );
    write.run("loom", "ithaca", CONFIRMED_MODIFY, at + 1, at + 60_000);
    write.run("circe", "aeaea", CONFIRMED_MODIFY, at + 2, at + 60_000);
    const remember = writer.query(
      "INSERT INTO remembered_approvals VALUES(?,'odysseus',?,'odysseus@example.com','gmail.modify',?,2)",
    );
    remember.run("starred", "ithaca", "label:STARRED");
    remember.run("swine", "aeaea", "label:SWINE");
    copyFileSync(source, path);
    copyFileSync(`${source}-wal`, `${path}-wal`);
  } finally {
    writer.close();
  }
  chmodSync(path, 0o600);
  chmodSync(`${path}-wal`, 0o600);
  const schema = schemaOf(path, true);
  const before = fileDigests(path);
  expect(
    [before.every((digest) => digest !== null), JSON.stringify(schema).includes("set_aside")],
    "PROBE_OLD_STORE_WITH_A_STOPPED_WRITERS_LOG",
  ).toEqual([true, false]);
  const ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  expect(
    [
      ledger
        .standaloneWrites("ithaca")
        .map((write) => [write.id, write.state, write.set_aside, write.readable]),
      ledger.list("ithaca").map((approval) => approval.entity),
    ],
    "OLD_STORE_LOG_LISTS_THIS_BRAIN_ONLY",
  ).toEqual([
    [
      ["archive", "prepared", null, true],
      ["loom", "confirmed", null, true],
    ],
    ["archive", "label:STARRED"],
  ]);
  // A read-write close would copy the log into the ledger and delete it.
  expect([fileDigests(path), schemaOf(path, true)], "OLD_STORE_LOG_KEPT_BYTE_FOR_BYTE").toEqual([
    before,
    schema,
  ]);
});

test("Google ledger lists a standalone write by the writer's own bound: a 2048-character id or account is readable, a longer id is not (#5599 item 57)", () => {
  const path = resolve(scratch(), "ledger.sqlite"),
    ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const at = Date.now();
  // The longest id and account the writer takes (`key`).
  ledger.prepareStandalone({
    id: "o".repeat(2048),
    brain_id: "ithaca",
    account_identity: "p".repeat(2048),
    operation: "gmail.modify",
    inverse: { kind: "gmail.modify", changes: [] },
    precondition: {},
    created_at: at,
    expires_at: at + 60_000,
  });
  rawLedger(path, (db) =>
    db
      .query(
        "INSERT INTO standalone_inverses (id,brain_id,account_identity,operation,state,inverse_json,precondition_json,created_at,expires_at) VALUES(?,'ithaca','odysseus@example.com','gmail.modify','confirmed',?,'{}',?,?)",
      )
      .run("o".repeat(2049), CONFIRMED_MODIFY, at + 1, at + 60_000),
  );
  expect(
    ledger
      .standaloneWrites("ithaca")
      .map((write) => [
        write.id?.length ?? null,
        write.account_identity?.length ?? null,
        write.readable,
      ]),
    "WRITES_KEY_LENGTH_BOUND",
  ).toEqual([
    [2048, 2048, true],
    [null, "odysseus@example.com".length, false],
  ]);
});

test("Google ledger opens read-write after its plain reads left an empty log and index beside it: the next writes land and read back (#5599 item 57)", () => {
  const at = Date.now();
  const { path, ledger } = listedLedger(at);
  // Every connection closed; the last read-write close removed its log and index.
  expect(
    [existsSync(`${path}-wal`), existsSync(`${path}-shm`)],
    "PROBE_NO_LOG_BEFORE_PLAIN_READS",
  ).toEqual([false, false]);
  ledger.standaloneWrites("ithaca");
  ledger.list("ithaca");
  ledger.approvals(SCOPE);
  ledger.sentDigest(SCOPE.account_identity, DIGEST);
  ledger.standaloneState("archive");
  expect(
    [existsSync(`${path}-wal`) ? statSync(`${path}-wal`).size : null, existsSync(`${path}-shm`)],
    "PROBE_PLAIN_READS_LEFT_AN_EMPTY_LOG",
  ).toEqual([0, true]);
  const outcome = (work: () => unknown) => {
    try {
      work();
      return "done";
    } catch (cause) {
      return String(cause);
    }
  };
  expect(
    [
      outcome(() => ledger.settleStandalone("archive", "confirmed")),
      outcome(() => ledger.remember(SCOPE, "gmail.modify", ["label:STARRED"], 2)),
      outcome(() => ledger.reserveSentDigest(SCOPE.account_identity, DIGEST, 3)),
      outcome(() => ledger.confirmSentDigest(SCOPE.account_identity, DIGEST)),
    ],
    "WRITES_LAND_AFTER_PLAIN_READS",
  ).toEqual(["done", "done", "done", "done"]);
  let integrity: unknown;
  rawLedger(path, (db) => {
    integrity = db.query("PRAGMA integrity_check").get();
  });
  expect(
    [
      ledger.standaloneState("archive"),
      ledger
        .approvals(SCOPE)
        .map((approval) => approval.entity)
        .sort(),
      ledger.sentDigest(SCOPE.account_identity, DIGEST),
      integrity,
    ],
    "WRITES_AFTER_PLAIN_READS_READ_BACK",
  ).toEqual(["confirmed", ["archive", "label:STARRED"], "sent", { integrity_check: "ok" }]);
});

test("Google ledger opens read-write after its plain reads kept a log a stopped writer left: the reopen reads the log's rows and the next write keeps them, whichever way the reopen opens it (#5599 item 59)", () => {
  // Each way a write opens an existing ledger, on a copy of its own: a revocation opens it to write, a send's
  // reservation to create. Each reopen's answer depends on a row the stopped writer committed to the log only.
  const reopens = {
    revoke: {
      reopen: (ledger: GoogleLedger) => ledger.revoke("ithaca", "starred"),
      answer: true,
      approvals: ["archive"],
    },
    reserve: {
      reopen: (ledger: GoogleLedger) => ledger.reserveSentDigest(SCOPE.account_identity, DIGEST, 3),
      answer: false,
      approvals: ["archive", "label:STARRED"],
    },
  };
  const names = Object.keys(reopens) as (keyof typeof reopens)[];
  const copies = stoppedWriterCopies(names.length);
  names.forEach((name, copy) => {
    const path = copies[copy]!,
      ledger = openGoogleLedger(path);
    cleanups.push(() => ledger.close());
    const before = fileDigests(path);
    ledger.standaloneWrites("ithaca");
    ledger.list("ithaca");
    ledger.approvals(SCOPE);
    ledger.sentDigest(SCOPE.account_identity, DIGEST);
    ledger.standaloneState("loom");
    // The plain reads left the log as the writer did: committed frames, not yet in the ledger.
    expect(
      [before[1] !== null && statSync(`${path}-wal`).size > 0, fileDigests(path)],
      `PROBE_PLAIN_READS_KEPT_STOPPED_WRITERS_LOG ${name}`,
    ).toEqual([true, before]);
    // The revocation finds the approval the log holds; the reservation finds the digest the log recorded as sent.
    const { reopen, answer, approvals } = reopens[name];
    expect(reopen(ledger), `REOPEN_READS_STOPPED_WRITERS_LOG ${name}`).toBe(answer);
    ledger.settleStandalone("archive", "confirmed");
    const read = [
      ledger.sentDigest(SCOPE.account_identity, DIGEST),
      ledger.standaloneState("loom"),
      ledger.standaloneState("archive"),
      ledger
        .approvals(SCOPE)
        .map((approval) => approval.entity)
        .sort(),
    ];
    let integrity: unknown;
    rawLedger(path, (db) => {
      integrity = db.query("PRAGMA integrity_check").get();
    });
    expect([...read, integrity], `NEXT_WRITE_KEEPS_STOPPED_WRITERS_LOG ${name}`).toEqual([
      "sent",
      "confirmed",
      "confirmed",
      approvals,
      { integrity_check: "ok" },
    ]);
  });
});
