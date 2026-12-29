import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { AppEnv } from "../src/app-env.js";
import { createUiDb } from "../src/db/client.js";
import { openSqliteWriter, type SqliteWriter, type WriteModule } from "../src/db/write-worker.js";
import { createPrincipal, resolvePrincipal } from "../src/db/principals.js";
import {
  createGoogleReadGrants,
  GOOGLE_READ_ITEM_LIMITS,
  type GoogleReadGrantContext,
} from "../src/google/read-grants.js";
import { createGoogleDisconnectStore } from "../src/google/disconnect-store.js";
import { createGoogleReadGrantRoutes } from "../src/routes/google-read-grants.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { createChatDeletion } from "../src/ws/chat-deletion.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { WsHost } from "../src/ws/host.js";
import { readSessionRecovery } from "../src/ws/recovery.js";
import { until } from "../../../tests/helpers/until";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import type { GoogleReadAnswered } from "@schlessera/brain-ui-sdk/tool-contracts";
import { hostBrain } from "./helpers/host-brain.js";

const dispose: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of dispose.splice(0).reverse()) await close();
});
const AT = Date.parse("2026-07-12T09:00:00Z");
function fixture() {
  const db = createUiDb(":memory:");
  dispose.push(() => db.close());
  const owner = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 86400 * 365,
  });
  const store = createGoogleReadGrants(db),
    catalog = createSessionCatalog(() => db);
  const context: GoogleReadGrantContext = {
    sessionId: "voyage",
    principalId: owner.id,
    brainId: "ithaca",
    accountIdentity: "loom-account",
    hostEpoch: "loom-host",
    policyHash: "loom-policy",
    now: AT,
    authorized: true,
  };
  const answer: GoogleReadAnswered = {
    id: "answered-loom",
    sessionId: "voyage",
    turnId: "turn-voyage",
    at: AT,
    operation: "gmail.search",
    tool: "search_threads",
    choice: "ALLOW_ONCE",
    answeredBy: { kind: "grant", id: "grant-loom" },
    approval: {
      request: "read",
      operation: "gmail.search",
      tool: "search_threads",
      arguments: { query: "from:penelope" },
      choices: ["ALLOW_ONCE"],
      message: "Penelope waits at the loom",
      sessionGrant: false,
    },
  };
  return { db, owner, store, catalog, context, answer };
}
/** An answer as an approval that passed its last check leaves it: recorded, selected and served (#5388). */
async function answered(store: ReturnType<typeof fixture>["store"], answer: GoogleReadAnswered) {
  await store.recordAnswer(answer);
  await store.selectAnswer(answer.sessionId, answer.id);
  store.serveAnswer(answer.id);
}
/** What one chat's Gmail result named (#5268). */
const LOOM_ITEM = {
  kind: "thread" as const,
  id: "19a0c3d2e4f50601",
  item: {
    known: true as const,
    subject: "The loom, again",
    sender: "Penelope",
    date: "2026-07-12T08:00:00.000Z",
  },
};
const items = (db: ReturnType<typeof createUiDb>) =>
  db.query("SELECT session_id FROM google_read_items ORDER BY session_id").all();

test("google read grant HTTP list and end are owner-only, session-owned and never grant authority", async () => {
  const h = fixture();
  await h.store.grant(h.context, "gmail.search", "grant-loom");
  let who = h.owner;
  const app = new Hono<AppEnv>()
    .use("*", async (c, next) => {
      c.set("principal", who);
      await next();
    })
    .route(
      "/api",
      createGoogleReadGrantRoutes({
        brainId: "ithaca",
        store: h.store,
        authorized: (id) => id === h.owner.id && resolvePrincipal(h.db, id)?.revokedAt === null,
        owns: (_id, session) => session === "voyage",
        context: async () => h.context,
      }),
    );
  const response = await app.request("/api/sessions/voyage/google/read-grants");
  expect(response.status, "GOOGLE_GRANTS_HTTP_OK").toBe(200);
  expect(await response.json(), "GOOGLE_GRANTS_HTTP_FIELDS").toEqual({
    grants: [
      {
        id: "grant-loom",
        operation: "gmail.search",
        grantedAt: AT,
        expiresAt: AT + 86_400_000,
        answeredCount: 0,
        limit: 100,
      },
    ],
  });
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  const end = (session = "voyage") =>
    app.request(`/api/sessions/${session}/google/read-grants/end`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "grant-loom" }),
    });
  expect((await end("aeaea")).status, "GOOGLE_GRANTS_OTHER_SESSION").toBe(404);
  who = createPrincipal(h.db, {
    authMethod: "delegated",
    label: "Eurylochus",
    ttlSeconds: 86400,
    createdBy: h.owner.id,
  });
  expect(
    (await app.request("/api/sessions/voyage/google/read-grants")).status,
    "GOOGLE_GRANTS_NONOWNER_LIST",
  ).toBe(403);
  expect((await end()).status, "GOOGLE_GRANTS_NONOWNER_END").toBe(403);
  who = h.owner;
  expect(await (await end()).json(), "GOOGLE_GRANTS_END").toEqual({ ended: true });
  expect(h.store.list(h.context), "GOOGLE_GRANTS_ENDED").toEqual([]);
  expect(
    (await app.request("/api/sessions/voyage/google/read-grants", { method: "POST" })).status,
    "GOOGLE_GRANTS_NO_HTTP_CREATE",
  ).toBe(404);
});

test("Calendar pending display updates follow live aliases in one scope and retire on failure", async () => {
  const h = fixture();
  const { sessionId, principalId, brainId, accountIdentity } = h.context;
  h.catalog.persistSessionStub(sessionId, "Voyage", null, "fake", principalId);
  await h.catalog.settled!();
  const owner = { sessionId, principalId, brainId, accountIdentity };
  const other = { ...owner, accountIdentity: "island-account" };
  const reports: string[] = [];
  const store = createGoogleReadGrants(h.db, undefined, (message) => reports.push(message));
  const entry = {
    handle: "ev_" + "a".repeat(22),
    calendarId: "primary",
    eventId: "assembly",
    item: null,
  };
  const previous = { ...LOOM_ITEM.item, sender: null, subject: "Ithaca assembly" };
  const alias = { ...entry, handle: "ev_" + "b".repeat(22), item: previous };
  const island = { ...alias, handle: "ev_" + "c".repeat(22) };
  const unrelated = { ...alias, handle: "ev_" + "d".repeat(22), eventId: "council" };
  await store.saveCalendarHandles(owner, [entry, alias, unrelated], AT);
  await store.saveCalendarHandles(other, [island], AT);
  h.db.run(
    "CREATE TRIGGER refused BEFORE UPDATE ON google_calendar_handles BEGIN SELECT RAISE(ABORT,'Full'); END",
  );
  const item = { ...LOOM_ITEM.item, sender: null };
  store.publishCalendarItems(owner, [{ ...entry, item }], AT + 1);
  expect(store.calendarHandle(owner, alias.handle)?.item, "CALENDAR_PENDING_ALIAS").toEqual(item);
  expect(store.calendarHandle(other, island.handle)).toEqual(island);
  h.db.query("DELETE FROM google_calendar_handles WHERE handle=?").run(entry.handle);
  expect(store.calendarHandle(owner, entry.handle)).toBeNull();
  await until(() => reports.length === 2);
  expect(reports[1]).toContain("A restart may show older details");
  expect(
    store.calendarHandle(owner, alias.handle)?.item,
    "CALENDAR_FAILED_REFRESH_UNKNOWN",
  ).toBeNull();
  expect(store.calendarHandle(other, island.handle)).toEqual(island);
  expect(store.calendarHandle(owner, unrelated.handle)).toEqual(unrelated);
  expect(reports[0]).toContain("Calendar approval details could not be refreshed");
  expect(reports[0]).not.toContain(item.subject);
  h.db.run("DROP TRIGGER refused");
  store.publishCalendarItems(owner, [{ ...alias, item }], AT + 2);
  const persisted = createGoogleReadGrants(h.db);
  await until(() => {
    const saved = persisted.calendarHandle(owner, alias.handle)?.item;
    return saved?.known === true && saved.subject === item.subject;
  });
  expect(store.calendarHandle(owner, alias.handle)?.item, "CALENDAR_REFRESH_RECOVERS").toEqual(
    item,
  );

  h.db.run(
    "CREATE TRIGGER refused BEFORE UPDATE ON google_calendar_handles WHEN NEW.item_json IS NOT NULL BEGIN SELECT RAISE(ABORT,'Full'); END",
  );
  store.publishCalendarItems(owner, [alias], AT + 3);
  await until(() => persisted.calendarHandle(owner, alias.handle)?.item === null);
  expect(
    store.calendarHandle(owner, alias.handle)?.item,
    "CALENDAR_STALE_DISPLAY_CLEARED",
  ).toBeNull();

  // The rejection handler runs after the newer write was submitted.
  store.publishCalendarItems(owner, [alias], AT + 4);
  h.db.run("DROP TRIGGER refused");
  store.publishCalendarItems(owner, [{ ...alias, item }], AT + 5);
  await until(() => reports.length === 4);
  expect(
    persisted.calendarHandle(owner, alias.handle)?.item,
    "CALENDAR_NEWER_REFRESH_WINS",
  ).toEqual(item);
  expect(store.calendarHandle(owner, alias.handle)?.item).toEqual(item);
  expect(store.calendarHandle(owner, entry.handle)).toBeNull();
});

test("Calendar confirmations stay separate from read grants and follow kept chats on disconnect", async () => {
  const h = fixture();
  const receipt = {
    id: "calendar-write:assembly",
    sessionId: "voyage",
    turnId: "turn-voyage",
    at: AT,
    tool: "create_event" as const,
    choice: "ALLOW_ONCE" as const,
    choices: ["ALLOW_ONCE" as const],
    separate: false,
  };
  await answered(h.store, h.answer);
  await h.store.recordCalendarAnswer(receipt);
  expect(h.store.calendarAnswers("voyage"), "CALENDAR_DIALOG_PENDING").toEqual([]);
  await h.store.selectAnswer(receipt.sessionId, receipt.id);
  h.store.serveAnswer(receipt.id);
  expect(h.store.answers("voyage")).toEqual([h.answer]);
  expect(h.store.list(h.context)).toEqual([]);
  expect(h.store.calendarAnswers("aeaea")).toEqual([]);
  const other = { ...receipt, id: "calendar-write:other", sessionId: "aeaea" };
  await h.store.recordCalendarAnswer(other);
  await h.store.selectAnswer(other.sessionId, other.id);
  h.store.serveAnswer(other.id);
  const disconnect = createGoogleDisconnectStore(h.db);
  await disconnect.purge("google_read_answers", ["voyage"]);
  expect(h.store.calendarAnswers("aeaea")).toEqual([]);
  expect(h.store.calendarAnswers("voyage")).toEqual([receipt]);
  await disconnect.purge("google_read_answers", []);
  expect(h.store.calendarAnswers("voyage")).toEqual([]);
});

test("google read grants, Calendar handles and answered dialog are scrubbed by chat deletion, preserving other chats", async () => {
  const h = fixture();
  for (const session of ["voyage", "aeaea"])
    h.catalog.persistSessionStub(session, "Penelope waits", null, "fake", h.owner.id);
  await h.catalog.settled!();
  await h.store.grant(h.context, "gmail.search", "grant-loom");
  await h.store.recordAnswer(h.answer);
  await h.store.recordCalendarAnswer({
    id: "calendar-write:assembly",
    sessionId: "voyage",
    turnId: "turn-voyage",
    at: AT,
    tool: "create_event",
    choice: "ALLOW_ONCE",
    choices: ["ALLOW_ONCE"],
    separate: false,
  });
  await h.store.grant({ ...h.context, sessionId: "aeaea" }, "gmail.search", "grant-island");
  await h.store.recordAnswer({ ...h.answer, id: "answered-island", sessionId: "aeaea" });
  const { sessionId, principalId, brainId, accountIdentity } = h.context;
  const binding = { sessionId, principalId, brainId, accountIdentity };
  const handle = "ev_" + "a".repeat(22);
  const entry = {
    handle,
    calendarId: "primary",
    eventId: "assembly",
    item: { ...LOOM_ITEM.item, sender: null },
  };
  await h.store.saveCalendarHandles(binding, [entry], AT);
  expect(createGoogleReadGrants(h.db).calendarHandle(binding, handle)).toEqual(entry);
  for (const key of Object.keys(binding))
    expect(
      h.store.calendarHandle({ ...binding, [key]: "aeaea" }, handle),
      `CALENDAR_ISOLATION_${key}`,
    ).toBeNull();
  const other = { ...binding, sessionId: "aeaea" };
  await h.store.saveCalendarHandles(other, [entry], AT);
  const updated = { ...entry.item, subject: "The assembly at Ithaca" };
  await h.store.saveCalendarHandles(binding, [{ ...entry, item: updated, refresh: true }], AT + 1);
  expect(h.store.calendarHandle(binding, handle)?.item).toEqual(updated);
  expect(h.store.calendarHandle(other, handle)).toEqual(entry);
  await h.store.recordItems("voyage", [LOOM_ITEM], AT);
  await h.store.recordItems("aeaea", [LOOM_ITEM], AT);
  await h.store.markItemGap("voyage", AT, "record_failed", "SQLiteError");
  await h.store.markItemGap("aeaea", AT, "record_failed", null);
  const backend = {
    ...makeFakeBackend({ id: "fake", capabilities: { historyRemoval: true } }),
    removeSessionHistory: async () => ({ outcome: "removed" as const }),
  };
  const deletion = createChatDeletion({
    catalog: h.catalog,
    backends: async () => [backend],
    busy: () => false,
    retired: () => {},
  });
  const result = await deletion.delete({
    operationId: "delete-voyage",
    principalId: h.owner.id,
    target: { sessionId: "voyage" },
    expected: { backendId: "fake", generation: 1 },
  });
  expect(result, "GOOGLE_DELETE_COMPLETE").toMatchObject({
    status: "retired",
    receipt: { status: "removed" },
  });
  expect(
    h.db.query("SELECT session_id FROM google_read_grants").all(),
    "GOOGLE_GRANT_SCRUBBED",
  ).toEqual([{ session_id: "aeaea" }]);
  expect(
    h.db.query("SELECT session_id FROM google_read_answers").all(),
    "GOOGLE_DIALOG_SCRUBBED",
  ).toEqual([{ session_id: "aeaea" }]);
  expect(h.db.query("SELECT session_id FROM google_calendar_handles").all()).toEqual([
    { session_id: "aeaea" },
  ]);
  expect(() => h.store.calendarHandle(binding, handle)).toThrow();
  await expect(h.store.saveCalendarHandles(binding, [entry], AT + 1)).rejects.toThrow();
  await createGoogleDisconnectStore(h.db).purge("google_calendar_handles", ["aeaea"]);
  await h.store.saveCalendarHandles(other, [{ ...entry, item: updated, refresh: true }], AT + 2);
  expect(h.store.calendarHandle(other, handle)).toBeNull();
  expect(items(h.db), "GOOGLE_ITEMS_SCRUBBED").toEqual([{ session_id: "aeaea" }]);
  expect(
    h.db.query("SELECT session_id FROM google_read_item_gaps").all(),
    "GOOGLE_ITEM_GAPS_SCRUBBED",
  ).toEqual([{ session_id: "aeaea" }]);
  await expect(
    h.store.recordAnswer({ ...h.answer, id: "late-loom" }),
    "GOOGLE_DELETE_FENCES_LATE_DIALOG",
  ).rejects.toThrow();
  await expect(
    h.store.recordItems("voyage", [LOOM_ITEM], AT + 1),
    "GOOGLE_DELETE_FENCES_LATE_ITEMS",
  ).rejects.toThrow();
  expect(
    () => h.store.item("voyage", "thread", LOOM_ITEM.id),
    "a deleted chat names nothing",
  ).toThrow();
  await expect(
    h.store.grant(h.context, "gmail.search", "late-grant"),
    "GOOGLE_DELETE_FENCES_LATE_GRANT",
  ).rejects.toThrow();
});

test("google handoff carries neither a read grant nor an answered dialog", async () => {
  const h = fixture();
  for (const session of ["voyage", "handoff-voyage"])
    h.catalog.persistSessionStub(session, "Penelope waits", null, "fake", h.owner.id);
  await h.catalog.settled!();
  await h.store.grant(h.context, "gmail.search", "grant-loom");
  await answered(h.store, h.answer);
  await h.store.recordItems("voyage", [LOOM_ITEM], AT);
  expect(
    await h.catalog.recordHandoff!(
      "handoff-voyage",
      "handoff-loom",
      "voyage",
      1,
      h.catalog.handoffProvenance!("voyage"),
    ),
    "GOOGLE_HANDOFF_RECORDED",
  ).toBe(true);
  expect(items(h.db), "GOOGLE_HANDOFF_NO_ITEMS").toEqual([{ session_id: "voyage" }]);
  expect(
    h.store.item("handoff-voyage", "thread", LOOM_ITEM.id),
    "the new chat's results named nothing",
  ).toEqual({ known: false, reason: "not_returned" });
  // Nothing is copied under any key: the tables still hold only the source chat's rows.
  expect(
    h.db.query("SELECT session_id FROM google_read_grants").all(),
    "GOOGLE_HANDOFF_NO_GRANT",
  ).toEqual([{ session_id: "voyage" }]);
  expect(
    h.db.query("SELECT session_id FROM google_read_answers").all(),
    "GOOGLE_HANDOFF_NO_DIALOG",
  ).toEqual([{ session_id: "voyage" }]);
  expect(h.store.list(h.context)).toHaveLength(1);
  expect(h.store.answers("voyage")).toEqual([h.answer]);
});

// Native forks and imports are both discovered as unknown catalog identities by
// readSessionRecovery; this host has no separate fork/import write endpoint.
for (const path of ["fork", "import"] as const)
  test(`google native ${path} discovery carries no read authority or dialog`, async () => {
    const h = fixture();
    const session = `${path}-voyage`;
    await h.store.grant(h.context, "gmail.search", "grant-loom");
    await h.store.recordAnswer(h.answer);
    const backend = makeFakeBackend({
      id: "fake",
      getHistory: async (id) =>
        id === session
          ? [{ role: "assistant", content: "Odysseus repairs the raft.", toolCalls: [] }]
          : [],
    });
    const host = new WsHost({
      brainPath: hostBrain(),
      registry: createStaticBackendRegistry([backend], "fake"),
      catalog: h.catalog,
    });
    dispose.push(() => host.close());
    expect(
      await readSessionRecovery(host, session, h.owner),
      "GOOGLE_NATIVE_HISTORY_DISCOVERED",
    ).toMatchObject({ kind: "ok", recovery: { sessionId: session } });
    expect(h.catalog.hasSession!(session), "GOOGLE_DISCOVERY_DOES_NOT_CREATE_AUTHORITY").toBe(
      false,
    );
    expect(
      h.db.query("SELECT session_id FROM google_read_grants").all(),
      "GOOGLE_NATIVE_NO_GRANT",
    ).toEqual([{ session_id: "voyage" }]);
    expect(
      h.db.query("SELECT session_id FROM google_read_answers").all(),
      "GOOGLE_NATIVE_NO_DIALOG",
    ).toEqual([{ session_id: "voyage" }]);
    expect(h.store.list(h.context)).toHaveLength(1);
  });

test("an answer is recorded pending and served only once selected and served; a select needs that chat's pending answer (#5388)", async () => {
  const h = fixture();
  await h.store.recordAnswer(h.answer);
  expect(h.store.answers("voyage"), "GOOGLE_PENDING_NOT_SERVED").toEqual([]);
  // Without a writer the select commits as it is called. The owner is not shown it before its reply is read.
  const selecting = h.store.selectAnswer("voyage", h.answer.id);
  expect(
    h.db.query("SELECT selected FROM google_read_answers").all(),
    "GOOGLE_SELECT_COMMITTED",
  ).toEqual([{ selected: 1 }]);
  expect(h.store.answers("voyage"), "GOOGLE_SELECTED_WITHHELD_BEFORE_ITS_REPLY").toEqual([]);
  await selecting;
  expect(h.store.answers("voyage"), "GOOGLE_SELECTED_WITHHELD_UNTIL_SERVED").toEqual([]);
  h.store.serveAnswer(h.answer.id);
  expect(h.store.answers("voyage"), "GOOGLE_SELECTED_AND_SERVED").toEqual([h.answer]);
  // A select needs that chat's own row, still pending.
  const pending = { ...h.answer, id: "answered-pending" };
  await h.store.recordAnswer(pending);
  await expect(
    h.store.selectAnswer("voyage", "answered-elsewhere"),
    "GOOGLE_SELECT_NEEDS_ITS_ROW",
  ).rejects.toThrow();
  await expect(
    h.store.selectAnswer("aeaea", pending.id),
    "GOOGLE_SELECT_NEEDS_ITS_CHAT",
  ).rejects.toThrow();
  await expect(
    h.store.selectAnswer("voyage", h.answer.id),
    "GOOGLE_SELECT_ONLY_A_PENDING_ANSWER",
  ).rejects.toThrow();
  // Host start keeps every selected answer and removes only pending ones.
  await h.store.clearOldEpochs("loom-host-next");
  expect(
    h.db.query("SELECT id, selected FROM google_read_answers").all(),
    "GOOGLE_HOST_START_KEEPS_SELECTED",
  ).toEqual([{ id: "answered-loom", selected: 1 }]);
});

// A select the store refuses (nothing pending) writes nothing, so it leaves the withheld answers as they were.
// Only a failure that may follow a commit keeps an answer withheld (#5388).
test("a refused select leaves a served answer served and a withheld one withheld (#5388)", async () => {
  const h = fixture();
  await answered(h.store, h.answer);
  await expect(
    h.store.selectAnswer("voyage", h.answer.id),
    "GOOGLE_RESELECT_REFUSED",
  ).rejects.toThrow();
  await expect(
    h.store.selectAnswer("aeaea", h.answer.id),
    "GOOGLE_OTHER_CHAT_SELECT_REFUSED",
  ).rejects.toThrow();
  expect(h.store.answers("voyage"), "GOOGLE_REFUSED_SELECT_KEEPS_SERVED").toEqual([h.answer]);
  // Selected and never served: its read was declined after the select, and its delete failed.
  const withheld = { ...h.answer, id: "answered-withheld", at: AT + 1 };
  await h.store.recordAnswer(withheld);
  await h.store.selectAnswer("voyage", withheld.id);
  await expect(
    h.store.selectAnswer("voyage", withheld.id),
    "GOOGLE_RESELECT_OF_WITHHELD_REFUSED",
  ).rejects.toThrow();
  expect(h.store.answers("voyage"), "GOOGLE_REFUSED_SELECT_KEEPS_WITHHELD").toEqual([h.answer]);
});

test("a refused select never releases a select of the same answer that started after it (#5388)", async () => {
  const h = fixture();
  await h.store.recordAnswer(h.answer);
  // The wrong chat's select is refused while the right chat's, started after it, commits and is never served.
  const refused = h.store.selectAnswer("aeaea", h.answer.id).then(
    () => null,
    (error: unknown) => error,
  );
  const selected = h.store.selectAnswer("voyage", h.answer.id).then(
    () => null,
    (error: unknown) => error,
  );
  expect(await refused, "GOOGLE_OVERLAPPING_WRONG_CHAT_SELECT_REFUSED").toBeInstanceOf(Error);
  expect(await selected, "GOOGLE_OVERLAPPING_SELECT_COMMITS").toBeNull();
  expect(
    h.db.query("SELECT selected FROM google_read_answers").all(),
    "GOOGLE_OVERLAPPING_SELECT_SELECTED",
  ).toEqual([{ selected: 1 }]);
  expect(h.store.answers("voyage"), "GOOGLE_OVERLAPPING_SELECT_STAYS_WITHHELD").toEqual([]);
  h.store.serveAnswer(h.answer.id);
  expect(h.store.answers("voyage"), "GOOGLE_OVERLAPPING_SELECT_SERVED").toEqual([h.answer]);
});

test("through the write worker, a refused select still leaves a served answer served (#5388)", async () => {
  const { answer } = fixture();
  const dir = mkdtempSync(join(tmpdir(), "odysseus-read-answers-worker-"));
  dispose.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = createUiDb(join(dir, "ui.db"));
  dispose.push(() => db.close());
  const writer = openSqliteWriter(db);
  dispose.push(() => writer.close());
  const store = createGoogleReadGrants(db, writer);
  expect(writer.offloop, "GOOGLE_WORKER_WRITES_OFF_LOOP").toBe(true);
  await answered(store, answer);
  // Settled without `expect(...).rejects`, which can starve the worker's replies.
  const settle = (pending: Promise<unknown>) =>
    pending.then(
      () => null,
      (error: unknown) => error,
    );
  expect(
    await settle(store.selectAnswer("voyage", answer.id)),
    "GOOGLE_WORKER_RESELECT_REFUSED",
  ).toBeInstanceOf(Error);
  expect(
    await settle(store.selectAnswer("aeaea", answer.id)),
    "GOOGLE_WORKER_OTHER_CHAT_SELECT_REFUSED",
  ).toBeInstanceOf(Error);
  expect(store.answers("voyage"), "GOOGLE_WORKER_REFUSED_SELECT_KEEPS_SERVED").toEqual([answer]);
});

test("a select whose reply is lost after it commits keeps its answer withheld (#5388)", async () => {
  const { db, answer } = fixture();
  // A write transport that commits a select and then loses its reply, as a write worker can.
  const losing: SqliteWriter = {
    offloop: true,
    idle: async () => {},
    close: async () => {},
    channel: ((module: WriteModule<unknown>, options: unknown) => {
      const procedures = module.setup(db, options) as unknown as Record<
        string,
        (...args: unknown[]) => unknown
      >;
      return {
        ready: Promise.resolve(),
        close: async () => {},
        call: async (name: string, ...args: unknown[]) => {
          const value = procedures[name]!(...args);
          if (name === "selectAnswer") throw new Error("The loom ledger reply was lost");
          return value;
        },
      };
    }) as unknown as SqliteWriter["channel"],
  };
  const store = createGoogleReadGrants(db, losing);
  await store.recordAnswer(answer);
  expect(
    await store.selectAnswer("voyage", answer.id).then(
      () => null,
      (error: unknown) => error,
    ),
    "GOOGLE_LOST_SELECT_REPLY_REJECTS",
  ).toBeInstanceOf(Error);
  expect(
    db.query("SELECT selected FROM google_read_answers").all(),
    "GOOGLE_LOST_SELECT_REPLY_COMMITTED",
  ).toEqual([{ selected: 1 }]);
  expect(store.answers("voyage"), "GOOGLE_LOST_SELECT_REPLY_WITHHELD").toEqual([]);
});

test("a served answer whose request never left is marked withheld on its row and replays withheld; the first mark stands (#5576)", async () => {
  const h = fixture();
  await answered(h.store, h.answer);
  await h.store.withholdAnswer("voyage", h.answer.id, { reason: "recipient_restricted" });
  const marked = { ...h.answer, withheld: { reason: "recipient_restricted" } };
  const row = () =>
    JSON.parse(
      (
        h.db.query("SELECT answer_json FROM google_read_answers WHERE id=?").get(h.answer.id) as {
          answer_json: string;
        }
      ).answer_json,
    );
  expect(row(), "GOOGLE_WITHHELD_ROW_MARKED").toEqual(marked);
  expect(h.store.answers("voyage"), "GOOGLE_WITHHELD_REPLAYED").toEqual([marked]);
  await h.store.withholdAnswer("voyage", h.answer.id, { reason: "cancelled" });
  expect([row(), h.store.answers("voyage")], "GOOGLE_WITHHELD_FIRST_MARK_STANDS").toEqual([
    marked,
    [marked],
  ]);
  // Another chat's id, and a row still pending, are not marked.
  await h.store.recordAnswer({ ...h.answer, id: "answered-pending" });
  await h.store.withholdAnswer("aeaea", h.answer.id, { reason: "cancelled" });
  await h.store.withholdAnswer("voyage", "answered-pending", { reason: "cancelled" });
  expect(
    h.db
      .query(
        "SELECT id, json_extract(answer_json,'$.withheld.reason') AS reason FROM google_read_answers ORDER BY id",
      )
      .all(),
    "GOOGLE_WITHHELD_ONLY_ITS_ROW",
  ).toEqual([
    { id: "answered-loom", reason: "recipient_restricted" },
    { id: "answered-pending", reason: null },
  ]);
});

test("a withheld mark whose row write fails is reported and still replays withheld, from memory (#5576)", async () => {
  const { db, answer } = fixture();
  const reports: string[] = [];
  // A write transport that refuses the mark as a full disk does, and runs everything else.
  const failing: SqliteWriter = {
    offloop: true,
    idle: async () => {},
    close: async () => {},
    channel: ((module: WriteModule<unknown>, options: unknown) => {
      const procedures = module.setup(db, options) as unknown as Record<
        string,
        (...args: unknown[]) => unknown
      >;
      return {
        ready: Promise.resolve(),
        close: async () => {},
        call: async (name: string, ...args: unknown[]) => {
          if (name === "withholdAnswer")
            throw Object.assign(new Error("Disk full while marking Penelope's answer"), {
              name: "SQLiteError",
              code: "SQLITE_FULL",
            });
          return procedures[name]!(...args);
        },
      };
    }) as unknown as SqliteWriter["channel"],
  };
  const store = createGoogleReadGrants(db, failing, (message) => reports.push(message));
  dispose.push(() => store.close?.());
  await answered(store, answer);
  expect(
    await store.withholdAnswer("voyage", answer.id, { reason: "credential" }).then(
      () => null,
      (error: unknown) => error,
    ),
    "GOOGLE_WITHHELD_WRITE_REJECTS",
  ).toBeInstanceOf(Error);
  expect(
    db
      .query("SELECT json_extract(answer_json,'$.withheld') AS withheld FROM google_read_answers")
      .all(),
    "GOOGLE_WITHHELD_ROW_UNMARKED",
  ).toEqual([{ withheld: null }]);
  expect(store.answers("voyage"), "GOOGLE_WITHHELD_REPLAYED_FROM_MEMORY").toEqual([
    { ...answer, withheld: { reason: "credential" } },
  ]);
  expect(reports, "GOOGLE_WITHHELD_FAILURE_REPORTED").toEqual([
    "A Google read answer that never left could not be marked withheld on its row (SQLiteError:SQLITE_FULL); it shows as withheld from memory, and the host writes the mark again until it lands. A restart before then replays it as answered.",
  ]);
});

/**
 * A write transport that refuses the withheld mark as a full disk does while `full()` says so, counting each attempt,
 * and runs everything else.
 */
function fullDisk(db: ReturnType<typeof createUiDb>, full: () => boolean) {
  const attempts = { withhold: 0 };
  const writer: SqliteWriter = {
    offloop: true,
    idle: async () => {},
    close: async () => {},
    channel: ((module: WriteModule<unknown>, options: unknown) => {
      const procedures = module.setup(db, options) as unknown as Record<
        string,
        (...args: unknown[]) => unknown
      >;
      return {
        ready: Promise.resolve(),
        close: async () => {},
        call: async (name: string, ...args: unknown[]) => {
          if (name === "withholdAnswer") {
            attempts.withhold++;
            if (full())
              throw Object.assign(new Error("Disk full while marking Penelope's answer"), {
                name: "SQLiteError",
                code: "SQLITE_FULL",
              });
          }
          return procedures[name]!(...args);
        },
      };
    }) as unknown as SqliteWriter["channel"],
  };
  return { writer, attempts };
}
/** The withheld mark on the answer's row, or null. */
const rowMark = (db: ReturnType<typeof createUiDb>, answerId: string) =>
  (
    db
      .query(
        "SELECT json_extract(answer_json,'$.withheld') AS withheld FROM google_read_answers WHERE id=?",
      )
      .get(answerId) as { withheld: string | null }
  ).withheld;

test("a withheld mark whose row write fails is written again at each later replay of its item, lands once the store recovers, and then outlives a restart (#5604 item 10)", async () => {
  const { db, answer } = fixture();
  const reports: string[] = [];
  let full = true;
  const disk = fullDisk(db, () => full);
  // The timer is far off, so only the replays write the mark again here.
  const store = createGoogleReadGrants(db, disk.writer, (message) => reports.push(message), {
    withheldRetryMs: 60_000,
  });
  dispose.push(() => store.close?.());
  await answered(store, answer);
  expect(
    await store.withholdAnswer("voyage", answer.id, { reason: "credential" }).then(
      () => null,
      (error: unknown) => error,
    ),
    "GOOGLE_WITHHELD_FIRST_WRITE_REJECTS",
  ).toBeInstanceOf(Error);
  const marked = { ...answer, withheld: { reason: "credential" } };
  // A replay while the disk is still full: drawn withheld from memory, and the row write tried again.
  expect(store.answers("voyage"), "GOOGLE_WITHHELD_REPLAY_WHILE_FULL").toEqual([marked]);
  await until(() => disk.attempts.withhold >= 2, "the replay's write of the mark", 1_000).catch(
    () => undefined,
  );
  expect(disk.attempts.withhold, "GOOGLE_WITHHELD_RETRIED_ON_REPLAY").toBe(2);
  expect(rowMark(db, answer.id), "GOOGLE_WITHHELD_ROW_UNMARKED_WHILE_FULL").toBeNull();
  // The store recovers: the next replay's write lands on the row.
  full = false;
  expect(store.answers("voyage"), "GOOGLE_WITHHELD_REPLAY_AFTER_RECOVERY").toEqual([marked]);
  await until(() => rowMark(db, answer.id) !== null, "the mark on its row", 1_000).catch(
    () => undefined,
  );
  expect(
    JSON.parse(rowMark(db, answer.id) ?? "null"),
    "GOOGLE_WITHHELD_MARK_LANDS_ON_REPLAY",
  ).toEqual({
    reason: "credential",
  });
  // A restart from here draws it withheld from its row alone.
  expect(
    createGoogleReadGrants(db).answers("voyage"),
    "GOOGLE_WITHHELD_MARK_OUTLIVES_RESTART",
  ).toEqual([marked]);
  // Once landed, a replay writes nothing more.
  const landed = disk.attempts.withhold;
  store.answers("voyage");
  await Bun.sleep(5);
  expect(disk.attempts.withhold, "GOOGLE_WITHHELD_LANDED_NOT_WRITTEN_AGAIN").toBe(landed);
  expect(reports, "GOOGLE_WITHHELD_FAILURE_REPORTED_ONCE").toEqual([
    "A Google read answer that never left could not be marked withheld on its row (SQLiteError:SQLITE_FULL); it shows as withheld from memory, and the host writes the mark again until it lands. A restart before then replays it as answered.",
    "A Google read answer's withheld mark landed on its row after 2 failed writes.",
  ]);
});

test("a withheld mark whose row write fails is written again on a short timer with no replay, until it lands (#5604 item 10)", async () => {
  const { db, answer } = fixture();
  let full = true;
  const disk = fullDisk(db, () => full);
  const store = createGoogleReadGrants(db, disk.writer, () => {}, { withheldRetryMs: 5 });
  dispose.push(() => store.close?.());
  await answered(store, answer);
  await store.withholdAnswer("voyage", answer.id, { reason: "cancelled" }).catch(() => undefined);
  await until(() => disk.attempts.withhold >= 3, "the timer's writes of the mark", 2_000).catch(
    () => undefined,
  );
  expect(disk.attempts.withhold >= 3, "GOOGLE_WITHHELD_RETRIED_ON_TIMER").toBe(true);
  expect(rowMark(db, answer.id), "GOOGLE_WITHHELD_TIMER_ROW_UNMARKED_WHILE_FULL").toBeNull();
  full = false;
  await until(() => rowMark(db, answer.id) !== null, "the mark on its row", 2_000).catch(
    () => undefined,
  );
  expect(
    JSON.parse(rowMark(db, answer.id) ?? "null"),
    "GOOGLE_WITHHELD_MARK_LANDS_ON_TIMER",
  ).toEqual({
    reason: "cancelled",
  });
  // Landed: the timer stops writing it.
  const landed = disk.attempts.withhold;
  await Bun.sleep(40);
  expect(disk.attempts.withhold, "GOOGLE_WITHHELD_TIMER_STOPS_ONCE_LANDED").toBe(landed);
});

test("through the write worker, a withheld mark lands on its row (#5576)", async () => {
  const { answer } = fixture();
  const dir = mkdtempSync(join(tmpdir(), "odysseus-read-withheld-worker-"));
  dispose.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = createUiDb(join(dir, "ui.db"));
  dispose.push(() => db.close());
  const writer = openSqliteWriter(db);
  dispose.push(() => writer.close());
  const store = createGoogleReadGrants(db, writer);
  await answered(store, answer);
  await store.withholdAnswer("voyage", answer.id, { reason: "policy_changed" });
  expect(
    db
      .query(
        "SELECT json_extract(answer_json,'$.withheld.reason') AS reason FROM google_read_answers",
      )
      .all(),
    "GOOGLE_WORKER_WITHHELD_ROW",
  ).toEqual([{ reason: "policy_changed" }]);
  expect(store.answers("voyage"), "GOOGLE_WORKER_WITHHELD_REPLAY").toEqual([
    { ...answer, withheld: { reason: "policy_changed" } },
  ]);
});

test("google grant store checks current durable principal authority at reservation", async () => {
  const h = fixture();
  await h.store.grant(h.context, "gmail.search", "grant-loom");
  h.db.query("UPDATE principals SET revoked_at=? WHERE id=?").run(AT, h.owner.id);
  expect(await h.store.reserve(h.context, "gmail.search"), "GOOGLE_DURABLE_REVOCATION").toBeNull();
  h.db.query("UPDATE principals SET revoked_at=NULL WHERE id=?").run(h.owner.id);
  expect(h.store.list(h.context), "GOOGLE_REVOCATION_NO_RESURRECTION").toEqual([]);
});

test("google read items are one chat's own, bounded per chat with the oldest going first, and unreadable rows name nothing (#5268)", async () => {
  const h = fixture();
  await h.store.recordItems(
    "voyage",
    [LOOM_ITEM, { ...LOOM_ITEM, kind: "message", id: "19a0c3d2e4f50602" }],
    AT,
  );
  expect(h.store.item("voyage", "thread", LOOM_ITEM.id), "GOOGLE_ITEM_RECORDED").toEqual(
    LOOM_ITEM.item,
  );
  expect(h.store.item("voyage", "message", LOOM_ITEM.id), "a thread id is no message id").toEqual({
    known: false,
    reason: "not_returned",
  });
  expect(h.store.item("aeaea", "thread", LOOM_ITEM.id), "GOOGLE_ITEM_OTHER_CHAT").toEqual({
    known: false,
    reason: "not_returned",
  });
  // A newer result names the same thread again: its newer names win.
  await h.store.recordItems(
    "voyage",
    [{ ...LOOM_ITEM, item: { ...LOOM_ITEM.item, subject: "Re: The loom, again" } }],
    AT + 1,
  );
  expect(h.store.item("voyage", "thread", LOOM_ITEM.id)).toEqual({
    ...LOOM_ITEM.item,
    subject: "Re: The loom, again",
  });
  const many = Array.from({ length: GOOGLE_READ_ITEM_LIMITS.perSession }, (_, i) => ({
    ...LOOM_ITEM,
    id: `19a0c3d2e4f5${(0x1000 + i).toString(16)}`,
  }));
  await h.store.recordItems("voyage", many, AT + 2);
  const count = (
    h.db.query("SELECT COUNT(*) AS n FROM google_read_items WHERE session_id='voyage'").get() as {
      n: number;
    }
  ).n;
  expect(count, "GOOGLE_ITEMS_BOUNDED").toBe(GOOGLE_READ_ITEM_LIMITS.perSession);
  expect(
    h.store.item("voyage", "thread", LOOM_ITEM.id),
    "GOOGLE_ITEMS_OLDEST_FIRST: dropped, and no longer claimed absent",
  ).toEqual({ known: false, reason: "unavailable" });
  expect(
    h.db.query("SELECT cause FROM google_read_item_gaps WHERE session_id='voyage'").all(),
    "GOOGLE_EVICTION_RECORDS_A_GAP",
  ).toEqual([{ cause: "evicted" }]);
  expect(
    h.store.item("voyage", "message", "19a0c3d2e4f5ffff"),
    "an id never recorded in a chat with a gap is unavailable too",
  ).toEqual({ known: false, reason: "unavailable" });
  expect(h.store.item("aeaea", "thread", LOOM_ITEM.id), "another chat is untouched").toEqual({
    known: false,
    reason: "not_returned",
  });
  expect(h.store.item("voyage", "thread", many.at(-1)!.id)).toEqual(LOOM_ITEM.item);
  await expect(
    h.store.recordItems(
      "voyage",
      [{ ...LOOM_ITEM, item: { ...LOOM_ITEM.item, subject: "x".repeat(513) } }],
      AT + 3,
    ),
    "an unbounded name is refused",
  ).rejects.toThrow();
  h.db
    .query(
      "UPDATE google_read_items SET item_json='{\"known\":true}' WHERE session_id='voyage' AND item_id=?",
    )
    .run(many.at(-1)!.id);
  expect(
    () => h.store.item("voyage", "thread", many.at(-1)!.id),
    "GOOGLE_ITEM_UNREADABLE: neither named nor unknown",
  ).toThrow();
});

test("a gap keeps the time it began and its first cause, and stays with its chat (#5268 review F1)", async () => {
  const h = fixture();
  await h.store.markItemGap("voyage", AT, "record_failed", "SQLiteError:SQLITE_FULL");
  await h.store.markItemGap("voyage", AT + 5, "evicted", null);
  expect(
    h.db.query("SELECT session_id, since, cause, detail FROM google_read_item_gaps").all(),
    "GOOGLE_GAP_FIRST_WINS",
  ).toEqual([
    { session_id: "voyage", since: AT, cause: "record_failed", detail: "SQLiteError:SQLITE_FULL" },
  ]);
  await expect(
    h.store.markItemGap("voyage", AT, "forgotten" as never, null),
    "a cause the record does not know is refused",
  ).rejects.toThrow();
});

test("a chat that already existed when the record began is marked incomplete, a later chat is not (#5268 review F1)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-ui-item-gaps-"));
  dispose.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ui.db");
  const before = createUiDb(path);
  const owner = createPrincipal(before, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 86400,
  });
  const catalog = createSessionCatalog(() => before);
  catalog.persistSessionStub("voyage", "Penelope waits", null, "fake", owner.id);
  await catalog.settled!();
  // The database as it stood before migration 108.
  before.exec(
    "DROP TABLE google_read_items; DROP TABLE google_read_item_gaps; DELETE FROM _migrations WHERE filename='108_google_read_items.sql'",
  );
  before.close();
  const after = createUiDb(path);
  dispose.push(() => after.close());
  const store = createGoogleReadGrants(after);
  expect(
    after.query("SELECT session_id, cause FROM google_read_item_gaps").all(),
    "GOOGLE_PREDATES_RECORD_MARKED",
  ).toEqual([{ session_id: "voyage", cause: "predates_record" }]);
  expect(
    store.item("voyage", "thread", LOOM_ITEM.id),
    "GOOGLE_PREDATES_RECORD_UNAVAILABLE",
  ).toEqual({ known: false, reason: "unavailable" });
  const later = createSessionCatalog(() => after);
  later.persistSessionStub("ogygia", "Calypso waits", null, "fake", owner.id);
  await later.settled!();
  expect(
    store.item("ogygia", "thread", LOOM_ITEM.id),
    "a chat begun under the record can say not returned",
  ).toEqual({ known: false, reason: "not_returned" });
});

// ── #5450: grants the host voided stay void when the delete fails, until a delete succeeds or the host restarts ──

/** The database refuses every delete of a grant row before it removes anything. Returns the end of the fault. */
function refuseGrantDeletes(db: ReturnType<typeof createUiDb>) {
  db.run(
    "CREATE TRIGGER refuse_grant_delete BEFORE DELETE ON google_read_grants BEGIN SELECT RAISE(ABORT, 'The loom ledger refused the delete'); END",
  );
  return () => {
    db.run("DROP TRIGGER refuse_grant_delete");
  };
}
/** Settled without `expect(...).rejects`, which can starve the write worker's replies. */
const settle = (pending: Promise<unknown>) =>
  pending.then(
    () => null,
    (error: unknown) => error,
  );
const grantIds = (db: ReturnType<typeof createUiDb>) =>
  (db.query("SELECT id FROM google_read_grants ORDER BY id").all() as { id: string }[]).map(
    (row) => row.id,
  );

test("a void whose delete fails hides only that brain's grants; another brain's grant is still listed and used (#5450)", async () => {
  const h = fixture();
  const ogygia: GoogleReadGrantContext = { ...h.context, brainId: "ogygia" };
  await h.store.grant(h.context, "gmail.search", "grant-loom");
  await h.store.grant(ogygia, "gmail.search", "grant-ogygia");
  const allow = refuseGrantDeletes(h.db);
  expect(await settle(h.store.invalidate("ithaca")), "GOOGLE_5450_VOID_REFUSED").toBeInstanceOf(
    Error,
  );
  expect(grantIds(h.db), "GOOGLE_5450_ROWS_LEFT").toEqual(["grant-loom", "grant-ogygia"]);
  expect(h.store.list(h.context), "GOOGLE_5450_VOIDED_BRAIN_NOT_LISTED").toEqual([]);
  expect(
    await h.store.reserve(h.context, "gmail.search"),
    "GOOGLE_5450_VOIDED_BRAIN_UNUSED",
  ).toBeNull();
  expect(
    h.store.list(ogygia).map((grant) => grant.id),
    "GOOGLE_5450_OTHER_BRAIN_LISTED",
  ).toEqual(["grant-ogygia"]);
  expect((await h.store.reserve(ogygia, "gmail.search"))?.id, "GOOGLE_5450_OTHER_BRAIN_USED").toBe(
    "grant-ogygia",
  );
  // Once deletes work again, the next check deletes the voided brain's grants and leaves the other brain's.
  allow();
  await h.store.reconcile(h.context);
  expect(grantIds(h.db), "GOOGLE_5450_ONLY_THE_VOIDED_BRAIN_DELETED").toEqual(["grant-ogygia"]);
});

test("through the write worker, a grant sent before a failed void is hidden by it, and one sent after it is listed and used (#5450)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-read-grants-worker-"));
  dispose.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = createUiDb(join(dir, "ui.db"));
  dispose.push(() => db.close());
  const writer = openSqliteWriter(db);
  dispose.push(() => writer.close());
  const owner = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 86400 * 365,
  });
  const store = createGoogleReadGrants(db, writer);
  const context: GoogleReadGrantContext = { ...fixture().context, principalId: owner.id };
  expect(writer.offloop, "GOOGLE_5450_WORKER_WRITES_OFF_LOOP").toBe(true);
  refuseGrantDeletes(db);
  // Sent in this order, none awaited: the first grant is still on its way when the void starts.
  const before = settle(store.grant(context, "gmail.thread.get", "grant-before"));
  const voided = settle(store.invalidate("ithaca"));
  const after = settle(store.grant(context, "gmail.search", "grant-after"));
  expect(await before, "GOOGLE_5450_GRANT_BEFORE_WRITTEN").toBeNull();
  expect(await voided, "GOOGLE_5450_WORKER_VOID_REFUSED").toBeInstanceOf(Error);
  expect(await after, "GOOGLE_5450_GRANT_AFTER_WRITTEN").toBeNull();
  expect(grantIds(db), "GOOGLE_5450_WORKER_ROWS_LEFT").toEqual(["grant-after", "grant-before"]);
  expect(
    store.list(context).map((grant) => grant.id),
    "GOOGLE_5450_ONLY_THE_GRANT_SENT_AFTER_LISTED",
  ).toEqual(["grant-after"]);
  expect(
    await store.reserve(context, "gmail.thread.get"),
    "GOOGLE_5450_GRANT_SENT_BEFORE_UNUSED",
  ).toBeNull();
  expect(
    (await store.reserve(context, "gmail.search"))?.id,
    "GOOGLE_5450_GRANT_SENT_AFTER_USED",
  ).toBe("grant-after");
});

test("a failed void is sent again by the next reconcile, and no longer once a delete succeeds (#5450)", async () => {
  const h = fixture();
  // A write transport that runs each procedure at once and records its name.
  const sent: string[] = [];
  const recording: SqliteWriter = {
    offloop: false,
    idle: async () => {},
    close: async () => {},
    channel: ((module: WriteModule<unknown>, options: unknown) => {
      const procedures = module.setup(h.db, options) as unknown as Record<
        string,
        (...args: unknown[]) => unknown
      >;
      return {
        ready: Promise.resolve(),
        close: async () => {},
        call: async (name: string, ...args: unknown[]) => {
          sent.push(name);
          return procedures[name]!(...args);
        },
      };
    }) as unknown as SqliteWriter["channel"],
  };
  const store = createGoogleReadGrants(h.db, recording);
  await store.grant(h.context, "gmail.search", "grant-loom");
  const allow = refuseGrantDeletes(h.db);
  expect(await settle(store.invalidate("ithaca")), "GOOGLE_5450_VOID_REFUSED").toBeInstanceOf(
    Error,
  );
  sent.length = 0;
  await store.reconcile(h.context);
  expect(sent, "GOOGLE_5450_RETRIED_BY_THE_NEXT_CHECK").toEqual(["invalidate", "reconcile"]);
  expect(grantIds(h.db), "GOOGLE_5450_RETRY_REFUSED_TOO").toEqual(["grant-loom"]);
  allow();
  sent.length = 0;
  await store.reconcile(h.context);
  expect(sent, "GOOGLE_5450_RETRIED_AGAIN").toEqual(["invalidate", "reconcile"]);
  expect(grantIds(h.db), "GOOGLE_5450_RETRY_DELETED").toEqual([]);
  sent.length = 0;
  await store.reconcile(h.context);
  expect(sent, "GOOGLE_5450_NOT_SENT_AGAIN_ONCE_DELETED").toEqual(["reconcile"]);
  // A void whose own delete succeeds is not sent again either.
  await store.grant(h.context, "gmail.search", "grant-loom-again");
  await store.invalidate("ithaca");
  sent.length = 0;
  await store.reconcile(h.context);
  expect(sent, "GOOGLE_5450_SUCCESSFUL_VOID_NOT_SENT_AGAIN").toEqual(["reconcile"]);
});

test("a void whose delete fails says so in the host's report, and its first failed retry once more, never in the error's own words (#5450)", async () => {
  const h = fixture();
  const told: string[] = [];
  const store = createGoogleReadGrants(h.db, undefined, (message) => {
    told.push(message);
  });
  await store.grant(h.context, "gmail.search", "grant-loom");
  const allow = refuseGrantDeletes(h.db);
  expect(await settle(store.invalidate("ithaca")), "GOOGLE_5450_VOID_REFUSED").toBeInstanceOf(
    Error,
  );
  expect(told, "GOOGLE_5450_FAILED_VOID_REPORTED").toEqual([
    "Google read grants the host voided could not be deleted (SQLiteError:SQLITE_CONSTRAINT_TRIGGER); they stay hidden, and the next check deletes them again.",
  ]);
  await store.reconcile(h.context);
  await store.reconcile(h.context);
  expect(told.slice(1), "GOOGLE_5450_FAILED_RETRY_REPORTED_ONCE").toEqual([
    "Google read grants the host voided still could not be deleted (SQLiteError:SQLITE_CONSTRAINT_TRIGGER); they stay hidden, and each check tries again.",
  ]);
  expect(store.list(h.context), "GOOGLE_5450_STILL_HIDDEN_AFTER_THE_REPORTS").toEqual([]);
  // A report that throws changes nothing: the void still fails with its own error, and the grants stay hidden.
  const throwing = createGoogleReadGrants(h.db, undefined, () => {
    throw new Error("The herald has lost his voice");
  });
  const refused = await settle(throwing.invalidate("ithaca"));
  expect(
    refused instanceof Error && refused.message,
    "GOOGLE_5450_THROWING_REPORT_KEEPS_THE_VOID_ERROR",
  ).toContain("The loom ledger refused the delete");
  expect(throwing.list(h.context), "GOOGLE_5450_THROWING_REPORT_KEEPS_THEM_HIDDEN").toEqual([]);
  await throwing.reconcile(h.context);
  // Once a delete succeeds, nothing more is said.
  allow();
  await store.reconcile(h.context);
  expect(grantIds(h.db), "GOOGLE_5450_DELETED_ONCE_ALLOWED").toEqual([]);
  expect(told.length, "GOOGLE_5450_NOTHING_SAID_ONCE_DELETED").toBe(2);
});

test("a later void hides every grant written before it, and an earlier void that succeeds does not end it (#5450)", async () => {
  const h = fixture();
  await h.store.grant(h.context, "gmail.thread.get", "grant-earlier");
  refuseGrantDeletes(h.db);
  expect(
    await settle(h.store.invalidate("ithaca")),
    "GOOGLE_5450_FIRST_VOID_REFUSED",
  ).toBeInstanceOf(Error);
  await h.store.grant(h.context, "gmail.search", "grant-between");
  expect(
    h.store.list(h.context).map((grant) => grant.id),
    "GOOGLE_5450_GRANT_AFTER_THE_FIRST_VOID_LISTED",
  ).toEqual(["grant-between"]);
  expect(
    await settle(h.store.invalidate("ithaca")),
    "GOOGLE_5450_SECOND_VOID_REFUSED",
  ).toBeInstanceOf(Error);
  expect(h.store.list(h.context), "GOOGLE_5450_SECOND_VOID_HIDES_IT").toEqual([]);
  // Two voids on their way at once. In-process procedures run in the order they are sent, as the write worker
  // runs them: the first void's delete succeeds, the grant is written after it, and the second void's delete
  // is refused. The first void's success must not end the second one.
  const g = fixture();
  const first = settle(g.store.invalidate("ithaca"));
  const later = settle(g.store.grant(g.context, "gmail.thread.get", "grant-later"));
  refuseGrantDeletes(g.db);
  const second = settle(g.store.invalidate("ithaca"));
  expect(await first, "GOOGLE_5450_FIRST_OF_TWO_VOIDS_SUCCEEDS").toBeNull();
  expect(await later, "GOOGLE_5450_GRANT_BETWEEN_TWO_VOIDS_WRITTEN").toBeNull();
  expect(await second, "GOOGLE_5450_SECOND_OF_TWO_VOIDS_REFUSED").toBeInstanceOf(Error);
  expect(grantIds(g.db), "GOOGLE_5450_GRANT_BETWEEN_TWO_VOIDS_LEFT").toEqual(["grant-later"]);
  expect(g.store.list(g.context), "GOOGLE_5450_SECOND_VOID_STILL_HIDES_IT").toEqual([]);
  expect(
    await g.store.reserve(g.context, "gmail.thread.get"),
    "GOOGLE_5450_SECOND_VOID_STILL_UNUSED",
  ).toBeNull();
});

test("read grants a policy change voids are logged on the host with the cause, the brain and how many; a first look and an unchanged policy log nothing (#5604 item 66)", async () => {
  const h = fixture();
  const reports: string[] = [];
  const store = createGoogleReadGrants(h.db, undefined, (message) => reports.push(message), {
    hostEpoch: "loom-host",
  });
  await store.grant(h.context, "gmail.search", "grant-loom");
  await store.grant(h.context, "gmail.thread.get", "grant-bow");
  expect(reports, "READ_GRANT_FIRST_LOOK_LOGS_NOTHING").toEqual([]);
  const changed: GoogleReadGrantContext = { ...h.context, policyHash: "newer-policy" };
  await store.reconcile(changed);
  expect(store.list(changed), "READ_GRANT_POLICY_CHANGE_VOIDS").toEqual([]);
  expect(reports, "READ_GRANT_POLICY_VOID_LOGGED").toEqual([
    "Google read grants voided: a policy change was seen for brain ithaca; 2 grants issued before it no longer serve.",
  ]);
  // The same policy again changes nothing, and a change with no grant left voids none: neither is logged.
  await store.reconcile(changed);
  await store.reconcile({ ...h.context, policyHash: "newest-policy" });
  expect(reports, "READ_GRANT_NOTHING_VOIDED_NOTHING_LOGGED").toHaveLength(1);
});

test("read grants a policy change voids are never logged when the check that saw it fails to commit, and the commit that voids them logs them once (#5604 item 73)", async () => {
  const h = fixture();
  const reports: string[] = [];
  const store = createGoogleReadGrants(h.db, undefined, (message) => reports.push(message), {
    hostEpoch: "loom-host",
  });
  await store.grant(h.context, "gmail.search", "grant-loom");
  await store.grant(h.context, "gmail.thread.get", "grant-bow");
  const changed: GoogleReadGrantContext = { ...h.context, policyHash: "newer-policy" };
  // A grant under the changed policy whose owner authority was lost: its transaction, the void in it, rolls back.
  const failed = await store
    .grant({ ...changed, authorized: false }, "gmail.message.get", "grant-oar")
    .then(
      () => null,
      (error: unknown) => error,
    );
  expect(failed, "READ_GRANT_VOIDING_CHECK_FAILED").toBeInstanceOf(Error);
  expect(
    [store.list(h.context).map((grant) => grant.id), reports],
    "READ_GRANT_FAILED_CHECK_VOIDS_NOTHING_LOGS_NOTHING",
  ).toEqual([["grant-bow", "grant-loom"], []]);
  // The check whose commit voids them logs them, once.
  await store.reconcile(changed);
  await store.reconcile(changed);
  expect([store.list(h.context), reports], "READ_GRANT_COMMITTED_VOID_LOGGED_ONCE").toEqual([
    [],
    [
      "Google read grants voided: a policy change was seen for brain ithaca; 2 grants issued before it no longer serve.",
    ],
  ]);
});
