/**
 * The stored web results' life (#2766): the broker over the real store and a
 * real fixture executor process, with a controlled clock. The restart, resume
 * and credential cases on the pinned executor are in `web-pi-executor.test.ts`.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebToolCall } from "@schlessera/brain-ui-sdk/tool-contracts";
import { createUiDb } from "../src/db/client.js";
import { createWebBroker, type WebBroker } from "../src/web-tools/broker.js";
import { createChildWebExecutor } from "../src/web-tools/child-executor.js";
import { createWebResultStore, type WebResultLimits } from "../src/web-tools/result-store.js";
import { until } from "../../../tests/helpers/until";

let dir: string, db: Database, broker: WebBroker, opened: number, clock: number, revision: string;
let failures: unknown[];
/** The conversation whose store reads fail, if any. */
let unreadable: string | undefined;
const MINUTE = 60_000;

async function serve(limits: Partial<WebResultLimits> = {}) {
  await broker?.close();
  const store = createWebResultStore(db, { limits, now: () => clock });
  broker = createWebBroker({
    executor: createChildWebExecutor({
      launch: (_owner, results) => {
        opened++;
        return {
          command: [process.execPath, join(import.meta.dir, "fixtures/web-executor.ts")],
          env: {
            PATH: process.env.PATH!,
            WEB_FIXTURE_DIR: dir,
            WEB_FIXTURE_RECORDS: "1",
            WEB_FIXTURE_RESTORE: JSON.stringify(results.map((result) => result.data)),
          },
        };
      },
      graceMs: 300,
    }),
    admittedProviders: () => ["exa"],
    results: {
      ...store,
      state: (owner, handle, made) => {
        if (owner.sessionId === unreadable) throw new Error("the store is unreadable");
        return store.state(owner, handle, made);
      },
    },
    revision: () => revision,
    onResultsError: (error) => failures.push(error),
  });
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "odysseus-web-results-"));
  db = createUiDb(join(dir, "ui.db"));
  opened = 0;
  clock = Date.now();
  revision = "rev-1";
  failures = [];
  unreadable = undefined;
  await serve();
});
afterEach(async () => {
  await broker.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

let ids = 0;
function call(
  tool: WebToolCall["tool"],
  input: Record<string, unknown>,
  sessionId = "s-ithaca",
  principalId = "p-penelope",
) {
  const toolCallId = `call-${++ids}`;
  return broker.call(
    {
      principalId,
      sessionId,
      turnId: "t-voyage",
      toolCallId,
      profile: "governed",
      policyRevision: null,
    },
    { tool, input, toolCallId },
    new AbortController().signal,
    () => true,
  );
}
async function search(query: string, sessionId?: string) {
  const found = await call("web_search", { query }, sessionId);
  if (!found.ok || !found.responseId) throw new Error(JSON.stringify(found));
  return found.responseId;
}
const read = async (responseId: string, sessionId?: string, principalId?: string) => {
  const page = await call("get_search_content", { responseId }, sessionId, principalId);
  return page.ok ? page.text : page.error.code;
};
const states = () =>
  Object.fromEntries(
    (db.query("SELECT handle, state FROM web_results").all() as any[]).map((row) => [
      row.handle,
      row.state,
    ]),
  );
const objects = () =>
  (db.query("SELECT COUNT(*) AS n FROM web_result_objects").get() as { n: number }).n;

test("a restarted broker returns a result to its own principal and session only", async () => {
  const handle = await search("Odysseus mast");
  await serve();
  const before = opened;
  expect(await read(handle, "s-troy"), "WEB_STORE_FOREIGN_SESSION").toBe("unknown_handle");
  expect(await read(handle, "s-ithaca", "p-antinous"), "WEB_STORE_FOREIGN_PRINCIPAL").toBe(
    "unknown_handle",
  );
  expect(await read("wr_AAAAAAAAAAAAAAAAAAAAAAAA")).toBe("unknown_handle");
  expect(opened, "WEB_STORE_REFUSAL_STARTS_NOTHING").toBe(before);
  expect(await read(handle), "WEB_STORE_OWN_RESULT_RESTORED").toContain("Odysseus mast");
  // The same handle keeps working beside new results of the restored executor.
  const next = await search("Odysseus oar");
  expect(await read(handle)).toContain("Odysseus mast");
  expect(await read(next)).toContain("Odysseus oar");
});

test("a result past its retention is answered as expired without an executor, and is removed", async () => {
  await serve({ retentionMs: 10 * MINUTE });
  const handle = await search("Odysseus mast");
  clock += 9 * MINUTE;
  expect(await read(handle)).toContain("Odysseus mast");
  clock += 2 * MINUTE;
  expect(await read(handle), "WEB_STORE_EXPIRED_IN_LIVE_EXECUTOR").toBe("result_expired");
  await serve({ retentionMs: 10 * MINUTE });
  const before = opened;
  expect(await read(handle), "WEB_STORE_EXPIRED_AFTER_RESTART").toBe("result_expired");
  expect(await read(handle, "s-troy"), "WEB_STORE_EXPIRY_IS_THE_OWNERS_TO_KNOW").toBe(
    "unknown_handle",
  );
  expect(opened, "WEB_STORE_EXPIRED_STARTS_NOTHING").toBe(before);
  expect(states()).toEqual({ [handle]: "expired" });
  expect(objects(), "WEB_STORE_EXPIRED_BYTES_REMOVED").toBe(0);
  clock += 25 * 60 * MINUTE;
  await createWebResultStore(db, { now: () => clock }).sweep();
  expect(states(), "WEB_STORE_ROWS_ARE_FINITE").toEqual({});
});

test("quotas drop the oldest result, of the session and then of the host, and say so", async () => {
  const size = Buffer.byteLength(
    JSON.stringify({ id: "upstream-1234567-1", content: "aaaa: the raft reaches Ithaca at dawn." }),
  );
  await serve({ sessionBytes: Math.floor(size * 2.5), totalBytes: Math.floor(size * 3.5) });
  const [first, second, third] = [await search("aaaa"), await search("bbbb"), await search("cccc")];
  expect(states(), "WEB_STORE_SESSION_QUOTA").toEqual({
    [first!]: "evicted",
    [second!]: "kept",
    [third!]: "kept",
  });
  expect(await read(first!), "WEB_STORE_EVICTED_IN_LIVE_EXECUTOR").toBe("result_unavailable");
  const troy = [await search("dddd", "s-troy"), await search("eeee", "s-troy")];
  expect(states(), "WEB_STORE_HOST_QUOTA").toMatchObject({
    [second!]: "evicted",
    [third!]: "kept",
    [troy[0]!]: "kept",
    [troy[1]!]: "kept",
  });
  expect(objects()).toBe(3);
  await serve({ handles: 1 });
  const last = await search("ffff");
  expect(states(), "WEB_STORE_HANDLE_LIMIT").toMatchObject({ [third!]: "evicted", [last]: "kept" });
  const before = opened;
  expect(await read(third!)).toBe("result_unavailable");
  expect(opened).toBe(before);
});

test("a result of another configuration is unavailable, and its executor is replaced once idle", async () => {
  const handle = await search("Odysseus mast");
  revision = "rev-2";
  expect(await read(handle), "WEB_STORE_REVISION_CHANGED").toBe("result_unavailable");
  const next = await search("Odysseus oar");
  expect(opened, "WEB_STORE_REVISION_RESTARTS_EXECUTOR").toBe(2);
  expect(await read(next)).toContain("Odysseus oar");
  revision = "rev-1";
  expect(await read(handle), "WEB_STORE_REVISION_RESTORED").toContain("Odysseus mast");
});

test("a result reported after its call is kept; one never reported whole is honest after a restart", async () => {
  const late = await search("background Odysseus mast");
  const oversized = await search("oversized Odysseus sail");
  await until(() => states()[late] === "kept", "WEB_STORE_LATE_RECORD_KEPT", 2_000);
  expect(states()[oversized]).toBe("live");
  expect(await read(oversized), "WEB_STORE_LIVE_ONLY_READABLE").toContain("Odysseus sail");
  await serve();
  expect(await read(late)).toContain("Odysseus mast");
  expect(await read(oversized), "WEB_STORE_LIVE_ONLY_ENDS").toBe("result_unavailable");
});

test("a deleted chat's executor ends and stores nothing more", async () => {
  await search("Odysseus mast");
  broker.forget("s-ithaca");
  await until(() => broker.stats().sessions === 0, "WEB_STORE_DELETED_CHAT_EXECUTOR_ENDS", 2_000);
  db.query("DELETE FROM web_results WHERE session_id = 's-ithaca'").run();
  expect(objects(), "WEB_STORE_LAST_REFERENCE_FREES_BYTES").toBe(0);
  db.exec("PRAGMA foreign_keys = OFF");
  db.query(
    "INSERT INTO chat_retired_identities (kind, id, lifecycle_id) VALUES ('session', 's-ithaca', 'l')",
  ).run();
  await search("Odysseus oar");
  expect(states(), "WEB_STORE_RETIRED_CHAT_REFUSED").toEqual({});
  expect(failures).toHaveLength(1);
});

test("an unreadable store refuses that conversation's stored reads only, and recovers by itself", async () => {
  const handle = await search("Odysseus mast");
  const other = await search("Odysseus oar", "s-troy");
  unreadable = "s-ithaca";
  expect(await read(handle), "WEB_STORE_UNREADABLE_REFUSES_THE_READ").toBe("unavailable");
  expect(failures).toHaveLength(1);
  expect(await read(other, "s-troy"), "WEB_STORE_UNREADABLE_ELSEWHERE").toContain("Odysseus oar");
  expect(await search("Odysseus sail"), "WEB_STORE_UNREADABLE_SEARCHES_GO_ON").toStartWith("wr_");
  unreadable = undefined;
  expect(await read(handle), "WEB_STORE_READABLE_AGAIN").toContain("Odysseus mast");
});
