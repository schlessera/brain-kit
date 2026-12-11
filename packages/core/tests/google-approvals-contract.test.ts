/** Real CLI envelopes; no gog, account probe, keyring or network. */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { resolve } from "node:path";
import { googleBrainId, openGoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import { makeTempBrain, cleanup, runCli } from "./cli-harness.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});
test("google approvals and revoke retain the CLI JSON envelopes and exit codes", async () => {
  const brain = makeTempBrain();
  cleanups.push(() => cleanup(brain));
  mkdirSync(resolve("tmp"), { recursive: true });
  const home = mkdtempSync(resolve("tmp/google-cli-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const ledger = openGoogleLedger(resolve(home, "approvals.db"));
  cleanups.push(() => ledger.close());
  const scope = {
    brain_id: googleBrainId(brain),
    principal_id: "odysseus",
    account_identity: "odysseus@example.com",
  };
  ledger.remember(scope, "gmail.modify", ["archive"], 1);
  ledger.remember({ ...scope, brain_id: "another-brain" }, "gmail.modify", ["archive"], 1);
  const env = {
    HOME: process.env.HOME!,
    BRAIN_GOOGLE_LEDGER: resolve(home, "approvals.db"),
    BRAIN_UI_GOOGLE_HOME: home,
  };
  const list = await runCli(brain, ["google", "approvals", "--json"], env);
  expect(list.code, list.stderr).toBe(0);
  const body = JSON.parse(list.stdout);
  expect(body).toEqual({
    ok: true,
    operation: "approvals",
    data: {
      approvals: [
        {
          ...scope,
          id: expect.any(String),
          operation: "gmail.modify",
          entity: "archive",
          approved_at: 1,
        },
      ],
    },
  });
  const id = body.data.approvals[0].id;
  for (const revoked of [true, false]) {
    const result = await runCli(brain, ["google", "revoke", id, "--json"], env);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout), "GOOGLE_CLI_REVOKE_ENVELOPE").toEqual({
      ok: true,
      operation: "revoke",
      data: { id, revoked },
    });
  }
  expect(ledger.approvals(scope)).toEqual([]);
  const unset = await runCli(brain, ["google", "approvals", "--json"], {
    ...env,
    BRAIN_GOOGLE_LEDGER: "",
  });
  expect(unset.code, "GOOGLE_CLI_UNSET_EXIT").toBe(1);
  expect(JSON.parse(unset.stdout)).toMatchObject({ ok: false, error: { reason: "ledger_unset" } });
  const unavailable = await runCli(brain, ["google", "approvals", "--json"], {
    ...env,
    BRAIN_GOOGLE_LEDGER: brain,
  });
  expect(unavailable.code, "GOOGLE_CLI_LEDGER_UNAVAILABLE").toBe(1);
  expect(JSON.parse(unavailable.stdout)).toMatchObject({
    ok: false,
    operation: "approvals",
    error: { code: "unavailable", reason: "ledger_unavailable" },
  });
});

test("google approvals opens the ledger read-only: a missing one lists nothing and is not created, and a log a stopped writer left is listed and kept byte for byte (#5599 items 58 and 59)", async () => {
  const brain = makeTempBrain();
  cleanups.push(() => cleanup(brain));
  mkdirSync(resolve("tmp"), { recursive: true });
  const home = mkdtempSync(resolve("tmp/google-cli-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const path = resolve(home, "approvals.db");
  const env = { HOME: process.env.HOME!, BRAIN_GOOGLE_LEDGER: path };
  const list = await runCli(brain, ["google", "approvals", "--json"], env);
  expect(
    [list.code, JSON.parse(list.stdout || "null"), existsSync(path)],
    "GOOGLE_CLI_APPROVALS_MISSING_LEDGER",
  ).toEqual([0, { ok: true, operation: "approvals", data: { approvals: [] } }, false]);
  // The ledger as a writer left it when it stopped before it closed: its last approval committed to the log only.
  const brainId = googleBrainId(brain),
    source = resolve(home, "source.db"),
    ledger = openGoogleLedger(source);
  cleanups.push(() => ledger.close());
  ledger.remember(
    { brain_id: brainId, principal_id: "odysseus", account_identity: "odysseus@example.com" },
    "gmail.modify",
    ["archive"],
    1,
  );
  const writer = new Database(source);
  try {
    writer.exec("PRAGMA wal_autocheckpoint=0");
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
  expect(
    before.every((digest) => digest !== null),
    "PROBE_GOOGLE_CLI_STOPPED_WRITER_LEFT_A_LOG",
  ).toBe(true);
  // The listing reads what the log committed and leaves the log to the next write: a read-write close would copy it
  // into the ledger and delete it.
  const listed = await runCli(brain, ["google", "approvals", "--json"], env);
  expect(
    [
      listed.code,
      (JSON.parse(listed.stdout || "null")?.data?.approvals ?? []).map(
        (approval: { entity: string }) => approval.entity,
      ),
      digests(),
    ],
    "GOOGLE_CLI_APPROVALS_KEEP_STOPPED_WRITERS_LOG",
  ).toEqual([0, ["archive", "label:STARRED"], before]);
});
