/**
 * `brain google writes` (#5604 item 51): the standalone writes `BRAIN_GOOGLE_LEDGER` keeps for this brain, read
 * only, through the real CLI. Keyless and offline: no credential home, no Google request.
 */
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { googleBrainId, openGoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import { cleanup, makeTempBrain, runCli } from "./cli-harness.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});

function setup() {
  const brain = makeTempBrain();
  cleanups.push(() => cleanup(brain));
  mkdirSync(resolve("tmp"), { recursive: true });
  const home = mkdtempSync(resolve("tmp/google-writes-cli-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const path = resolve(home, "ledger.db");
  return { brain, path, env: { HOME: process.env.HOME!, BRAIN_GOOGLE_LEDGER: path } };
}

test("brain google writes lists this brain's standalone writes, their state and a set-aside row's cause and time, an unreadable one included", async () => {
  const { brain, path, env } = setup();
  // A missing ledger lists nothing, and is not created.
  const empty = await runCli(brain, ["google", "writes", "--json"], env);
  expect(
    [empty.code, JSON.parse(empty.stdout || "null"), existsSync(path)],
    "CLI_WRITES_MISSING_LEDGER",
  ).toEqual([0, { ok: true, operation: "writes", data: { writes: [] } }, false]);
  const ledger = openGoogleLedger(path);
  cleanups.push(() => ledger.close());
  const at = Date.now();
  const write = (id: string, offset: number, brainId = googleBrainId(brain)) =>
    ledger.prepareStandalone({
      id,
      brain_id: brainId,
      account_identity: "odysseus@example.com",
      operation: "gmail.modify",
      inverse: { kind: "gmail.modify", changes: [] },
      precondition: {},
      created_at: at + offset,
      expires_at: at + 60_000,
    });
  // One the next write set aside, its record unreadable; one confirmed; another brain's.
  write("scylla", 0);
  const db = new Database(path);
  try {
    db.query("UPDATE standalone_inverses SET inverse_json='{\"kind\":' WHERE id='scylla'").run();
  } finally {
    db.close();
  }
  expect(ledger.settleInterruptedStandalone(3_000_000).unreadable).toEqual(["scylla"]);
  write("archive", 1);
  ledger.settleStandalone("archive", "confirmed");
  write("aeaea", 2, "another-brain");
  const listed = await runCli(brain, ["google", "writes", "--json"], env);
  const entry = (id: string, offset: number, state: string, readable: boolean) => ({
    id,
    operation: "gmail.modify",
    account_identity: "odysseus@example.com",
    state,
    created_at: at + offset,
    expires_at: at + 60_000,
    set_aside: readable ? null : { reason: "write_record_unreadable", at: 3_000_000 },
    readable,
  });
  expect([listed.code, JSON.parse(listed.stdout || "null")], "CLI_WRITES_ENVELOPE").toEqual([
    0,
    {
      ok: true,
      operation: "writes",
      data: {
        writes: [entry("scylla", 0, "unknown", false), entry("archive", 1, "confirmed", true)],
      },
    },
  ]);
  // Human output prints the same data.
  const human = await runCli(brain, ["google", "writes", "--human"], env);
  expect([human.code, JSON.parse(human.stdout || "null")], "CLI_WRITES_HUMAN").toEqual([
    0,
    { writes: [entry("scylla", 0, "unknown", false), entry("archive", 1, "confirmed", true)] },
  ]);
});

test("brain google writes refuses without BRAIN_GOOGLE_LEDGER or with a ledger it cannot open, and takes no argument", async () => {
  const { brain, env } = setup();
  const unset = await runCli(brain, ["google", "writes", "--json"], {
    ...env,
    BRAIN_GOOGLE_LEDGER: "",
  });
  expect([unset.code, JSON.parse(unset.stdout || "null")], "CLI_WRITES_LEDGER_UNSET").toEqual([
    1,
    {
      ok: false,
      operation: "writes",
      error: {
        code: "unavailable",
        reason: "ledger_unset",
        message: expect.any(String),
      },
    },
  ]);
  // A ledger inside the brain is refused, as every ledger path is.
  const unavailable = await runCli(brain, ["google", "writes", "--json"], {
    ...env,
    BRAIN_GOOGLE_LEDGER: brain,
  });
  expect(
    [unavailable.code, JSON.parse(unavailable.stdout || "null")],
    "CLI_WRITES_LEDGER_UNAVAILABLE",
  ).toEqual([
    1,
    {
      ok: false,
      operation: "writes",
      error: { code: "unavailable", reason: "ledger_unavailable", message: expect.any(String) },
    },
  ]);
  const extra = await runCli(brain, ["google", "writes", "scylla", "--json"], env);
  expect([extra.code, extra.stdout], "CLI_WRITES_NO_ARGUMENTS").toEqual([1, ""]);
});

test("brain google writes and brain google approvals open the ledger read-only: a log a stopped writer left is read and kept, the ledger byte for byte (#5599 item 55)", async () => {
  const { brain, path, env } = setup();
  const elsewhere = mkdtempSync(resolve("tmp/google-writes-source-"));
  cleanups.push(() => rmSync(elsewhere, { recursive: true, force: true }));
  const source = resolve(elsewhere, "ledger.db"),
    ledger = openGoogleLedger(source);
  cleanups.push(() => ledger.close());
  const brainId = googleBrainId(brain),
    at = Date.now();
  ledger.remember(
    { brain_id: brainId, principal_id: "odysseus", account_identity: "odysseus@example.com" },
    "gmail.modify",
    ["archive"],
    1,
  );
  ledger.prepareStandalone({
    id: "archive",
    brain_id: brainId,
    account_identity: "odysseus@example.com",
    operation: "gmail.modify",
    inverse: { kind: "gmail.modify", changes: [] },
    precondition: {},
    created_at: at,
    expires_at: at + 60_000,
  });
  // A writer that stopped before it closed: its last transaction committed to the log, not yet into the ledger.
  const writer = new Database(source);
  try {
    writer.exec("PRAGMA wal_autocheckpoint=0");
    writer
      .query(
        "INSERT INTO standalone_inverses (id,brain_id,account_identity,operation,state,inverse_json,precondition_json,created_at,expires_at) VALUES('loom',?,'odysseus@example.com','gmail.modify','confirmed','{\"kind\":\"gmail.modify\",\"changes\":[]}','{}',?,?)",
      )
      .run(brainId, at + 1, at + 60_000);
    writer
      .query(
        "INSERT INTO remembered_approvals VALUES('starred','odysseus',?,'odysseus@example.com','gmail.modify','label:STARRED',2)",
      )
      .run(brainId);
    copyFileSync(source, path);
    copyFileSync(`${source}-wal`, `${path}-wal`);
  } finally {
    writer.close();
  }
  chmodSync(path, 0o600);
  chmodSync(`${path}-wal`, 0o600);
  const digests = () =>
    [path, `${path}-wal`].map((file) =>
      existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : null,
    );
  const before = digests();
  const writes = await runCli(brain, ["google", "writes", "--json"], env);
  const approvals = await runCli(brain, ["google", "approvals", "--json"], env);
  const listed = (stdout: string, key: string) =>
    (JSON.parse(stdout || "null") as { data?: Record<string, Record<string, unknown>[]> } | null)
      ?.data?.[key] ?? [];
  expect(
    [
      writes.code,
      listed(writes.stdout, "writes").map((write) => [write.id, write.state]),
      approvals.code,
      listed(approvals.stdout, "approvals").map((approval) => approval.entity),
    ],
    "CLI_LISTINGS_READ_STOPPED_WRITERS_LOG",
  ).toEqual([
    0,
    [
      ["archive", "prepared"],
      ["loom", "confirmed"],
    ],
    0,
    ["archive", "label:STARRED"],
  ]);
  // A read-write close would copy the log into the ledger and delete it.
  expect(digests(), "CLI_LISTINGS_KEEP_LEDGER_BYTE_FOR_BYTE").toEqual(before);
});
