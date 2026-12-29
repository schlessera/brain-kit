/**
 * Session exports through the real composition root (#2778): cookie
 * authentication, ownership, the HTTP routes and the agent's bridge on one
 * store. Both surfaces hand over the same bytes and the same refusals, and
 * only the owner in person gets anything over HTTP. A scripted backend and
 * written Odysseus records; no model, key or network.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { generateSignedCookie } from "hono/cookie";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  SessionExportList,
  SessionExportRefusal,
  SessionExportStatus,
} from "@schlessera/brain-ui-sdk/protocol";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";
import type {
  SessionExportFetchPayload,
  SessionExportPayload,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { until } from "../../../tests/helpers/until";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createPrincipal } from "../src/db/principals.js";
import { principalAccount } from "../src/middleware/account-partition.js";
import { createSessionExportRoutes } from "../src/routes/session-exports.js";
import { makeBridge } from "../src/ws/bridge.js";
import type { RunningTurn } from "../src/ws/turns.js";
import { claudeLine, EVIDENCE_SESSION, lines } from "./helpers/evidence-fixture.js";
import { claudeHistory, SECRETS } from "./helpers/evidence-histories.js";
import { HeldSource } from "./helpers/exports-fixture.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { httpContractApp, type HttpContractApp } from "./helpers/http-contract-app.js";
import { seedServingDb } from "./helpers/serving-seed.js";

const SECRET = "session-export-app-fixture-secret-0123456789";
const PATH = `/api/sessions/${EVIDENCE_SESSION}/exports`;
const NOT_PERMITTED = { refused: { code: "not-permitted", retry: false } };
type Send = (path: string, method?: string) => Promise<Response>;

let t: HttpContractApp, source: HeldSource, tmp: string;
let owner: string, tablet: string, agent: string;
const cleanups: Array<() => void> = [];

beforeEach(async () => {
  source = new HeldSource();
  source.text = lines(claudeHistory());
  tmp = mkdtempSync(join(tmpdir(), "session-export-app-"));
  const backend = {
    ...makeFakeBackend({
      id: "claude",
      capabilities: { historyRemoval: true },
      sessions: [
        {
          id: EVIDENCE_SESSION,
          title: null,
          createdAt: 1,
          lastActiveAt: 2,
          totalCostUsd: 0,
          numTurns: 1,
        },
      ],
    }),
    openEvidence: source.backend.openEvidence,
    removeSessionHistory: async () => ({ outcome: "removed" as const }),
  };
  t = await httpContractApp({
    registry: createStaticBackendRegistry([backend], backend.id),
    env: {
      AUTH_MODE: "password",
      BRAIN_UI_PASSWORD_HASH: "unused-fixture-hash",
      COOKIE_SECRET: SECRET,
      BRAIN_UI_ALLOW_LOOPBACK_ORIGIN: "1",
    },
  });
  [owner, tablet, agent] = seedServingDb(t.app.db, (db) => {
    const ttlSeconds = 3600;
    const phone = createPrincipal(db, { authMethod: "password", label: "Odysseus", ttlSeconds });
    return [
      phone.id,
      createPrincipal(db, { authMethod: "password", label: "Odysseus's tablet", ttlSeconds }).id,
      createPrincipal(db, {
        authMethod: "delegated",
        label: "Mentor",
        createdBy: phone.id,
        ttlSeconds,
      }).id,
    ];
  }) as [string, string, string];
  const { catalog } = t.app.wsHost;
  catalog.persistSessionStub(EVIDENCE_SESSION, "The fleet at Ithaca", null, "claude");
  await catalog.settled!();
  seedServingDb(t.app.db, (db) =>
    db.run(
      "INSERT INTO chat_session_owners(session_id,principal_id,principal_account,created_at) VALUES (?,?,?,1)",
      [EVIDENCE_SESSION, owner, principalAccount(db, owner)],
    ),
  );
});
afterEach(async () => {
  source.release();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  await t.close();
  rmSync(tmp, { recursive: true, force: true });
});

const as = async (principalId: string): Promise<Send> => {
  const cookie = (await generateSignedCookie("brain_ui_session", principalId, SECRET)).split(
    ";",
  )[0]!;
  return async (path, method = "GET") =>
    t.fetch(path, { method, headers: { cookie, origin: "http://localhost", host: "localhost" } });
};
const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;
/** The store's own row, which only the waits below read: what is asserted comes over HTTP or the bridge. */
const stored = (id: string, principalId = owner) =>
  t.app.wsHost.sessionExports!.status(
    { surface: "api", principalId, sessionId: EVIDENCE_SESSION },
    id,
  );
/** Prepares over HTTP and waits for the end, as a client polls. */
async function prepared(send: Send): Promise<SessionExportStatus> {
  const started = await send(PATH, "POST");
  expect(started.status, await started.clone().text()).toBe(202);
  const { id } = await json<SessionExportStatus>(started);
  await until(() => stored(id)?.state !== "preparing", "the export to end", 10_000);
  return json<SessionExportStatus>(await send(`${PATH}/${id}`));
}
/** The bridge the host composes for a running turn of this session. */
async function bridgeOf(
  principalId: string,
  options: { sessionId?: string | null; voice?: boolean; backendId?: string } = {},
) {
  const host = t.app.wsHost;
  const authorization = host.coordinator.openAuthorization({
    principalId,
    valid: true,
    expiresAt: Number.MAX_SAFE_INTEGER,
  });
  const turn = {
    turnId: crypto.randomUUID(),
    principalId,
    authorization,
    startedAt: 1,
    sessionId: options.sessionId === undefined ? EVIDENCE_SESSION : options.sessionId,
    abortController: new AbortController(),
    queue: [],
    pendingCancellationPrincipalIds: [],
    ...(options.voice ? { work: { posture: "voice" } } : {}),
  } as unknown as RunningTurn;
  cleanups.push(() => authorization.release());
  const bridge = (await makeBridge(host, turn, {
    promptText: "Export what we said.",
    backendId: options.backendId ?? "claude",
  })) as BackendBridge;
  const turnTemp = {
    root: () => tmp,
    allowanceBytes: 1 << 26,
    scratch: "/tmp/brain-worker-scratch",
    exclude: [],
    keep: [],
    linkedText: () => "",
  };
  return {
    abort: turn.abortController,
    prepare: () => bridge.exportSession!() as Promise<SessionExportPayload>,
    fetch: (id: string) =>
      bridge.fetchSessionExport!(id, turnTemp) as Promise<SessionExportFetchPayload>,
    bridge,
  };
}

test("the owner's download, the agent's copy and either one's export are the same bytes", async () => {
  const send = await as(owner);
  const { limits, exports } = await json<SessionExportList>(await send(PATH));
  expect(exports).toEqual([]);
  expect(limits).toMatchObject({ transfers: 2, ttlSeconds: 3600, effectiveMaxSizeAllowances: 3 });

  const own = await prepared(send);
  expect(own).toMatchObject({ state: "ready", surface: "api", sessionId: EVIDENCE_SESSION });
  const { sha256, bytes, filename } = own.artifact!;
  const file = `${PATH}/${own.id}/file`;
  // Asking whether a download would start takes no slot and leaves no transfer.
  const head = await send(file, "HEAD");
  expect([head.status, await head.text()]).toEqual([200, ""]);
  expect((await json<SessionExportStatus>(await send(`${PATH}/${own.id}`))).transfer).toBe(
    undefined,
  );
  const download = await send(file);
  expect(download.status).toBe(200);
  expect(Object.fromEntries(download.headers)).toMatchObject({
    "content-type": "application/x-ndjson",
    "content-disposition": `attachment; filename="${filename}"`,
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    digest: `sha-256=${Buffer.from(sha256, "hex").toString("base64")}`,
  });
  const text = await download.text();
  expect(Buffer.byteLength(text)).toBe(bytes);
  expect(new Bun.CryptoHasher("sha256").update(text).digest("hex")).toBe(sha256);
  for (const secret of SECRETS) expect(text).not.toContain(secret);
  await until(() => stored(own.id)?.transfer?.state === "sent", "the download to be recorded");

  for (const [principal, backendId] of [
    [owner, "claude"],
    [tablet, "pi"],
  ] as const) {
    const turn = await bridgeOf(principal, { backendId });
    const answer = await turn.prepare();
    if (answer.status !== "ready") throw new Error(JSON.stringify(answer));
    expect(answer).toMatchObject({ sessionId: EVIDENCE_SESSION, bytes, sha256, filename });
    expect(answer.exportId).not.toBe(own.id);
    // Either surface's export can be fetched from the other: they are one store.
    for (const id of [answer.exportId, own.id]) {
      const copy = await turn.fetch(id);
      if (copy.status !== "complete") throw new Error(JSON.stringify(copy));
      expect(copy).toMatchObject({ bytes, sha256 });
      expect(readFileSync(join(tmp, copy.path.slice("/tmp/".length)), "utf8")).toBe(text);
    }
    expect(await (await send(`${PATH}/${answer.exportId}/file`)).text()).toBe(text);
  }
  const listed = await json<SessionExportList>(await send(PATH));
  expect(listed.exports.map(({ surface }) => surface)).toEqual(["bridge", "bridge", "api"]);
});

test("a refused export is refused by the same name and sizes on both surfaces", async () => {
  const send = await as(owner);
  const turn = await bridgeOf(owner);
  for (const [code, arrange] of [
    ["source-unsupported", () => void (source.missing = true)],
    [
      "record-too-large",
      () => {
        source.missing = false;
        source.text = lines([claudeLine("user", "u1", null, 1, "o".repeat(16 * 1024 * 1024))]);
      },
    ],
  ] as const) {
    arrange();
    const own = await prepared(send);
    const answer = await turn.prepare();
    expect(own).toMatchObject({ state: "refused", outcome: { code } });
    expect(answer).toMatchObject({ status: "refused", refusal: own.outcome! });
    expect((answer as { message: string }).message).toMatch(/No file was made/);
    const file = await send(`${PATH}/${own.id}/file`);
    expect([file.status, await file.json()]).toEqual([409, { refused: own.outcome }]);
  }
});

test("both surfaces share the one preparation and the two transfers", async () => {
  const send = await as(owner);
  const turn = await bridgeOf(owner);
  const ready = await prepared(send);
  source.hold();
  const held = turn.prepare();
  await until(() => source.opened === 2, "the agent's preparation");
  const busy = { code: "preparation-busy", retry: true };
  const second = await send(PATH, "POST");
  expect([second.status, await second.json()]).toEqual([409, { refused: busy }]);
  // Ending the turn ends its preparation and frees the slot.
  turn.abort.abort();
  expect(await held).toMatchObject({ status: "refused", refusal: { code: "cancelled" } });
  source.release();

  const downloads = [
    await send(`${PATH}/${ready.id}/file`),
    await send(`${PATH}/${ready.id}/file`),
  ];
  const third = { refused: { code: "transfer-busy", retry: true } };
  expect((await send(`${PATH}/${ready.id}/file`, "HEAD")).status).toBe(409);
  expect(await (await send(`${PATH}/${ready.id}/file`)).json()).toEqual(third);
  expect(await (await bridgeOf(owner)).fetch(ready.id)).toMatchObject({
    status: "refused",
    refusal: third.refused,
  });
  for (const download of downloads) await download.body!.cancel();
  await until(() => stored(ready.id)?.transfer?.state !== "active", "the slots");
  expect((await send(`${PATH}/${ready.id}/file`, "HEAD")).status).toBe(200);
});

test("only the owner in person exports over HTTP, and only a chat this host holds", async () => {
  const send = await as(owner);
  const { id } = await prepared(send);
  const routes = (path: string, exportId: string) =>
    [
      [path, "GET"],
      [path, "POST"],
      [`${path}/${exportId}`, "GET"],
      [`${path}/${exportId}/file`, "GET"],
      [`${path}/${exportId}`, "DELETE"],
    ] as const;
  for (const [who, path] of [
    [await as(agent), PATH],
    [send, "/api/sessions/33333333-3333-4333-8333-333333333333/exports"],
  ] as const)
    for (const [route, method] of routes(path, id)) {
      const response = await who(route, method);
      expect([response.status, await response.json()], `${method} ${route}`).toEqual([
        403,
        NOT_PERMITTED,
      ]);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
  for (const [route, method] of routes(PATH, "0".repeat(32)).slice(2)) {
    const response = await send(route, method);
    expect([response.status, await response.json()], `${method} ${route}`).toEqual([
      404,
      { error: "No such export." },
    ]);
  }
  // A cross-site page cannot start one: the host's Origin rule covers these writes.
  const forged = await t.fetch(PATH, {
    method: "POST",
    headers: {
      cookie: (await generateSignedCookie("brain_ui_session", owner, SECRET)).split(";")[0]!,
      origin: "https://polyphemus.example",
      host: "localhost",
    },
  });
  expect(forged.status).toBe(403);
  expect((await json<SessionExportList>(await send(PATH))).exports).toHaveLength(1);

  const discarded = await send(`${PATH}/${id}`, "DELETE");
  expect(await json<SessionExportStatus>(discarded)).toMatchObject({ state: "cancelled" });
  expect((await send(`${PATH}/${id}/file`)).status).toBe(409);
});

test("revoking the login that asked ends its preparation; the account's other login sees why", async () => {
  const [phone, other] = [await as(owner), await as(tablet)];
  source.hold();
  const { id } = await json<SessionExportStatus>(await phone(PATH, "POST"));
  await until(() => source.opened === 1, "the preparation");
  expect((await other(`/api/auth/principals/${owner}`, "DELETE")).status).toBe(200);
  // The account's other login: the one that asked may read nothing any more.
  await until(() => stored(id, tablet)?.state !== "preparing", "the revocation");
  expect(await json<SessionExportStatus>(await other(`${PATH}/${id}`))).toMatchObject({
    state: "refused",
    outcome: { code: "revoked", retry: false },
  });
  expect((await phone(`${PATH}/${id}`)).status).toBe(401);
});

test("deleting the chat removes its exports", async () => {
  const send = await as(owner);
  const { id } = await prepared(send);
  const response = await t.fetch("/api/chat-deletions", {
    method: "POST",
    headers: {
      cookie: (await generateSignedCookie("brain_ui_session", owner, SECRET)).split(";")[0]!,
      origin: "http://localhost",
      host: "localhost",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      operationId: "delete-fleet",
      target: { sessionId: EVIDENCE_SESSION },
      expected: { backendId: "claude", generation: 1 },
    }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await (await send(`${PATH}/${id}/file`)).json()).toEqual(NOT_PERMITTED);
  const store = join(t.root, "ui.db.exports");
  await until(
    () => !Array.from(new Bun.Glob("*.jsonl").scanSync(store)).length,
    "the file to be removed",
  );
});

test("the agent's tools export only their own conversation, never in voice and never after authority ends", async () => {
  const send = await as(owner);
  const { id } = await prepared(send);
  // A delegated agent's turn does not reach the owner's chat; its own chat it exports, by the bridge alone.
  const delegated = await bridgeOf(agent);
  const refusal = { code: "not-permitted", retry: false };
  expect(await delegated.prepare()).toMatchObject({ status: "refused", refusal });
  expect(await delegated.fetch(id)).toMatchObject({ status: "refused", refusal });
  const own = "22222222-2222-4222-8222-222222222222";
  t.app.wsHost.catalog.persistSessionStub(own, "Mentor's errand", null, "claude", agent);
  await t.app.wsHost.catalog.settled!();
  const errand = await bridgeOf(agent, { sessionId: own });
  const answer = await errand.prepare();
  expect(answer).toMatchObject({ status: "ready", sessionId: own });
  expect((await (await as(agent))(`/api/sessions/${own}/exports`)).status).toBe(403);
  const elsewhere = await bridgeOf(owner, { sessionId: "33333333-3333-4333-8333-333333333333" });
  expect(await elsewhere.fetch(id)).toMatchObject({
    status: "refused",
    refusal: { code: "unknown-export", retry: false },
  });
  await expect((await bridgeOf(owner, { sessionId: null })).prepare()).rejects.toThrow(
    "no stored record to export yet",
  );
  const voice = await bridgeOf(owner, { voice: true });
  await expect(voice.prepare()).rejects.toThrow("voice");
  await expect(voice.fetch(id)).rejects.toThrow("voice");
  const other = await bridgeOf(owner, { backendId: "ithaca" });
  expect([other.bridge.exportSession, other.bridge.fetchSessionExport]).toEqual([
    undefined,
    undefined,
  ]);
  const revoked = await bridgeOf(owner);
  await (
    await as(tablet)
  )(`/api/auth/principals/${owner}`, "DELETE");
  await expect(revoked.fetch(id)).rejects.toThrow("authority");
});

test("each refusal of a download keeps its name and gets the status its kind has", async () => {
  const statuses: Array<[SessionExportRefusal["code"], number]> = [
    ["expired", 410],
    ["not-permitted", 403],
    ["transfer-busy", 409],
    ["artifact-lost", 409],
    ["revoked", 409],
  ];
  for (const [code, status] of statuses) {
    const refused = { code, retry: false };
    const unused = () => {
      throw new Error("not asked");
    };
    const routes = createSessionExportRoutes({
      permits: () => true,
      list: unused,
      start: unused,
      status: unused,
      cancel: unused,
      open: async () => ({ refused }),
      downloadable: () => refused,
    });
    const file = `/sessions/${EVIDENCE_SESSION}/exports/an-export/file`;
    const answer = await routes.request(file);
    expect([answer.status, await answer.json()], code).toEqual([status, { refused }]);
    expect((await routes.request(file, { method: "HEAD" })).status, code).toBe(status);
  }
});
