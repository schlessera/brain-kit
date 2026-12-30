/**
 * Typed chat owner bindings (#3337) through the real host, run loop, bridge,
 * dispatch and file-backed SQLite write worker, then `POST /api/chat-deletions`.
 * A typed request that creates a session binds its authenticated owner, so
 * that owner can delete it; a chat whose session existed before the binding is
 * the owner's account's (#5940, ruling A), a binding outweighs another
 * account's earlier voice epoch (ruling M1), a resume binds nothing, and other
 * principals learn nothing about whether the chat exists. A scripted backend
 * and synthetic Odysseus text only: no model, key or network.
 */
import { afterEach, expect } from "bun:test";
import { until } from "../../../tests/helpers/until";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { ClientMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import type { AppEnv } from "../src/app-env.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createUiDb } from "../src/db/client.js";
import {
  createPrincipal,
  isUsablePrincipal,
  resolveAmbientPrincipal,
  resolvePrincipal,
} from "../src/db/principals.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import { createOffloopActivityStore } from "../src/activity/store-writes.js";
import type { WSContext } from "../src/ws/clients.js";
import { handleClientMessage as dispatch } from "../src/ws/dispatch.js";
import { WsHost } from "../src/ws/host.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { createChatDeletion } from "../src/ws/chat-deletion.js";
import { createChatDeletionRoutes } from "../src/routes/chat-deletions.js";
import { makeFakeBackend, resultFrame } from "./helpers/fake-backend.js";
import { testAuthorization } from "./helpers/principal.js";
import { hostBrain } from "./helpers/host-brain.js";
import { installSettledCases } from "../../../tests/helpers/settled-cases";

const MARKER = "Odysseus hid the oar under the olive root";
const test = installSettledCases();
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function world() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-chat-owner-"));
  const db = createUiDb(join(root, "ui.db")),
    writer = openSqliteWriter(db);
  const catalog = createSessionCatalog(() => db, undefined, undefined, {
    writer,
    pricing: { resolve: () => null },
    store: createOffloopActivityStore(db, writer),
  });
  // Each new typed request opens the next named session; a resume keeps its own.
  const fresh = ["voyage", "scylla"];
  let finished = 0;
  const backend = {
    ...makeFakeBackend({
      id: "fixture",
      capabilities: { historyRemoval: true },
      startTurn: async (req: StartTurnRequest) => {
        const sessionId = req.sessionId ?? fresh.shift()!;
        req.bridge.emit({ type: "session_info", sessionId, isNew: !req.sessionId });
        req.bridge.emit(resultFrame(sessionId, { costUsd: undefined }));
        finished++;
      },
    }),
    async removeSessionHistory() {
      return { outcome: "removed" as const };
    },
  };
  const host = new WsHost({
    brainPath: hostBrain(),
    registry: createStaticBackendRegistry([backend], backend.id),
    catalog,
    isPrincipalValid: () => true,
    isPrincipalAuthorized: (id) => {
      const current = resolvePrincipal(db, id);
      return !!current && isUsablePrincipal(current, Date.now());
    },
  });
  const owner = resolvePrincipal(
    db,
    createPrincipal(db, { authMethod: "password", label: "Odysseus phone", ttlSeconds: 86_400 }).id,
  )!;
  // Every owner sign-in is the one owner account (#4138); another person is another account.
  const second = createPrincipal(db, {
    authMethod: "passkey",
    label: "Odysseus tablet",
    ttlSeconds: 86_400,
  }).id;
  const other = resolveAmbientPrincipal(db, "proxy", "penelope", "Penelope").id;
  const agent = createPrincipal(db, {
    authMethod: "delegated",
    label: "Mentor agent",
    createdBy: owner.id,
    ttlSeconds: 86_400,
  }).id;
  host.chatDeletion = createChatDeletion({
    catalog,
    backends: async () => [backend],
    busy: (identities) => host.chatBusy(identities),
    retired: (principalId, retirement) => host.chatRetired(principalId, retirement),
  });
  const ws: WSContext = { send: () => {} };
  host.clients.add(ws, owner.id);
  const connection = { principal: owner, authorization: testAuthorization(owner.id) };
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    const id = c.req.header("x-odysseus-principal");
    const p = id ? resolvePrincipal(db, id) : null;
    if (p) c.set("principal", p);
    await next();
  });
  app.route(
    "/api",
    createChatDeletionRoutes({
      deletion: host.chatDeletion,
      principalValid: (p) => {
        const current = resolvePrincipal(db, p.id);
        return !!current && isUsablePrincipal(current, Date.now());
      },
    }),
  );
  cleanups.push(async () => {
    await host.close();
    await catalog.settled!();
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    db,
    catalog,
    owner,
    second,
    other,
    agent,
    /** One typed request, through dispatch and the run loop, settled on the writer. */
    async type(text: string, sessionId?: string) {
      const before = finished;
      await dispatch(
        host,
        ws,
        {
          type: "chat_message",
          text,
          attachments: [],
          ...(sessionId ? { sessionId } : {}),
        } as ClientMessage,
        connection,
      );
      await until(
        () =>
          finished > before &&
          !host.coordinator.isTurnActive() &&
          host.coordinator.bySession.size === 0,
        "turn completion",
        3_000,
      );
      await catalog.settled!();
    },
    remove: (
      principalId: string,
      sessionId: string,
      operationId = `delete-${sessionId}-${principalId}`,
    ) =>
      app.request("/api/chat-deletions", {
        method: "POST",
        headers: { "content-type": "application/json", "x-odysseus-principal": principalId },
        body: JSON.stringify({
          operationId,
          target: { sessionId },
          expected: { backendId: "fixture", generation: 1 },
        }),
      }),
  };
}
const bindings = (db: Database) =>
  db
    .query(
      "SELECT session_id AS sessionId, principal_id AS principalId FROM chat_session_owners ORDER BY session_id",
    )
    .all();

test("a typed chat created now, and one created before the binding, are deletable by the owner's account; no owner is written for the older one", async () => {
  const w = world();
  // A chat a host recorded before #3337: the same row, with no binding.
  w.db
    .prepare(
      "INSERT INTO sessions (id, title, created_at, last_active_at, total_cost_usd, num_turns, provider_id, backend_id) VALUES (?,?,?,?,0,1,NULL,?)",
    )
    .run("aeaea", "Ask Circe the way", 1, 1, "fixture");

  await w.type(`Plan the voyage home. ${MARKER}`);
  // Resuming a legacy chat by typing is not creating it: no owner is guessed,
  // whether the host recorded its row before (aeaea) or only the backend
  // holds it (ogygia, a native-only session the host first sees on resume).
  await w.type("Ask Circe again", "aeaea");
  await w.type("Ask Calypso for a raft", "ogygia");
  // Nor does a creator offered for an existing row bind it.
  w.catalog.persistSessionStub("aeaea", "Ask Circe the way", null, "fixture", w.owner.id);
  await w.catalog.settled!();
  // A follow-up on the new chat keeps its single, unchanged owner.
  await w.type("And past the Sirens?", "voyage");
  expect(bindings(w.db), "ONLY_CREATED_SESSIONS_BIND").toEqual([
    { sessionId: "voyage", principalId: w.owner.id },
  ]);
  // The binding is content-free and adds no dialogue owner: paging and retention are untouched.
  expect(
    JSON.stringify(w.db.query("SELECT * FROM chat_session_owners").all()),
    "BINDING_IS_CONTENT_FREE",
  ).not.toContain("voyage home");
  expect(
    w.db.query("SELECT COUNT(*) AS n FROM dialogue_owners").get(),
    "NO_DIALOGUE_OWNER_CREATED",
  ).toEqual({ n: 0 });
  expect(
    await w.catalog.dialogueRead!(w.owner.id, { sessionId: "voyage" }),
    "DIALOGUE_PAGING_UNCHANGED",
  ).toEqual(await w.catalog.dialogueRead!(w.owner.id, { sessionId: "aeaea" }));

  // A chat no record names is the owner's account's (#5940, ruling A). Every other caller holds no owner authority,
  // and is answered as for a chat that does not exist.
  for (const [label, principal] of [
    ["OTHER_ACCOUNT", w.other],
    ["AGENT", w.agent],
  ] as const) {
    const refused = await w.remove(principal, "aeaea"),
      unknown = await w.remove(principal, "nowhere");
    expect(
      [refused.status, await refused.json()],
      `LEGACY_CHAT_${label}_REFUSED_AS_UNKNOWN`,
    ).toEqual([unknown.status, await unknown.json()]);
  }
  expect(
    w.db.query("SELECT COUNT(*) AS n FROM chat_lifecycles").get(),
    "NOTHING_RETIRED_BY_OTHERS",
  ).toEqual({ n: 0 });
  for (const [sessionId, principal] of [
    ["aeaea", w.owner.id],
    ["ogygia", w.second],
  ] as const) {
    const legacy = await w.remove(principal, sessionId);
    expect(legacy.status, "LEGACY_TYPED_CHAT_DELETABLE_BY_OWNER_ACCOUNT").toBe(200);
    expect(await legacy.json()).toMatchObject({
      generation: 2,
      status: "removed",
      stores: { native: "removed", dialogue: "removed" },
    });
  }

  const deleted = await w.remove(w.owner.id, "voyage");
  expect(deleted.status, "NEW_TYPED_CHAT_DELETABLE_BY_OWNER").toBe(200);
  expect(await deleted.json()).toMatchObject({
    generation: 2,
    status: "removed",
    stores: { native: "removed", dialogue: "removed" },
  });
  expect(
    w.db
      .query("SELECT kind, principal_id AS principalId FROM chat_lifecycles WHERE id='voyage'")
      .get(),
  ).toEqual({ kind: "session", principalId: w.owner.id });
  expect(
    w.db.query("SELECT id FROM chat_lifecycles ORDER BY id").all(),
    "LEGACY_CHATS_RETIRED",
  ).toEqual([{ id: "aeaea" }, { id: "ogygia" }, { id: "voyage" }]);
  // Deleting a legacy chat writes no ownership record for it.
  expect(bindings(w.db), "NO_OWNER_GUESSED_FOR_LEGACY_CHATS").toEqual([
    { sessionId: "voyage", principalId: w.owner.id },
  ]);
});

test("other accounts refuse a bound typed chat, and a chat they share refuses exactly as one that does not exist", async () => {
  const w = world();
  await w.type(`Plan the voyage home. ${MARKER}`);
  await w.type("Steer between Scylla and Charybdis");
  expect(bindings(w.db)).toEqual([
    { sessionId: "scylla", principalId: w.owner.id },
    { sessionId: "voyage", principalId: w.owner.id },
  ]);

  // Another person is another account, with no owner authority at all.
  const foreign = await w.remove(w.other, "voyage");
  expect([foreign.status, (await foreign.json()).reason], "ANOTHER_ACCOUNT_CANNOT_DELETE").toEqual([
    403,
    "unauthorized",
  ]);
  // An agent the owner created holds no owner authority over its chats.
  const agent = await w.remove(w.agent, "voyage");
  expect([agent.status, (await agent.json()).reason], "AGENT_CANNOT_DELETE").toEqual([
    403,
    "unauthorized",
  ]);
  expect(
    w.db.query("SELECT COUNT(*) AS n FROM chat_lifecycles").get(),
    "NOTHING_RETIRED_BY_OTHERS",
  ).toEqual({ n: 0 });

  // Voice epochs of two accounts with no creator binding are unknown ownership for every owner login.
  w.db
    .prepare(
      "INSERT INTO sessions (id, title, created_at, last_active_at, total_cost_usd, num_turns, provider_id, backend_id) VALUES (?,?,?,?,0,1,NULL,?)",
    )
    .run("aeolia", "Open the bag of winds", 1, 1, "fixture");
  for (const [id, principalId] of [
    ["winds", w.owner.id],
    ["sirens-song", w.other],
  ] as const)
    await w.catalog.saveConversationEpoch!({ id, principalId, epoch: 1, sessionId: "aeolia" });
  await w.catalog.settled!();
  const missing = await w.remove(w.owner.id, "nowhere"),
    missingBody = await missing.json();
  expect([missing.status, missingBody.reason]).toEqual([404, "unavailable"]);
  for (const principal of [w.owner.id, w.second]) {
    const conflict = await w.remove(principal, "aeolia"),
      body = await conflict.json();
    expect([conflict.status, body.reason], "CONFLICTING_ACCOUNTS_UNAVAILABLE").toEqual([
      404,
      "unavailable",
    ]);
    expect(body, "FOREIGN_REFUSAL_LEAKS_NOTHING").toEqual(missingBody);
  }

  // A binding beside another account's voice epoch from before #5939 is its creator's account's (#5940, ruling M1):
  // the epoch stops counting, stays stored until the chat is deleted, and its account still deletes nothing.
  await w.catalog.saveConversationEpoch!({
    id: "sirens",
    principalId: w.other,
    epoch: 1,
    sessionId: "scylla",
  });
  await w.catalog.settled!();
  expect(
    [(await w.remove(w.other, "scylla")).status, (await w.remove(w.other, "nowhere")).status],
    "MIXED_CHAT_OTHER_ACCOUNT_REFUSED_AS_UNKNOWN",
  ).toEqual([403, 403]);
  expect(
    w.db
      .query("SELECT principal_id AS principalId FROM conversation_epochs WHERE id='sirens'")
      .get(),
    "MIXED_CHAT_VOICE_EPOCH_KEPT",
  ).toEqual({ principalId: w.other });
  expect(
    (await w.remove(w.second, "scylla")).status,
    "MIXED_CHAT_DELETABLE_BY_CREATOR_ACCOUNT",
  ).toBe(200);

  // Another login of the owner account deletes the owner's typed chat; the record keeps its creator.
  expect((await w.remove(w.second, "voyage")).status, "ACCOUNTS_OTHER_LOGIN_DELETES").toBe(200);
  expect(bindings(w.db), "CREATOR_ATTRIBUTION_KEPT").toEqual([
    { sessionId: "scylla", principalId: w.owner.id },
    { sessionId: "voyage", principalId: w.owner.id },
  ]);
  expect(
    w.db.query("SELECT principal_id AS principalId FROM chat_lifecycles WHERE id='voyage'").get(),
    "OPERATION_IS_THE_DELETERS",
  ).toEqual({ principalId: w.second });
});
