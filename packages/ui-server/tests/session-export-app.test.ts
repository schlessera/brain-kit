/**
 * Session exports through the real composition root (#2778): cookie
 * authentication, ownership, the HTTP routes and the agent's bridge on one
 * store. Both surfaces hand over the same bytes and the same refusals, and
 * only the owner in person gets anything over HTTP. A scripted backend and
 * written Odysseus records; no model, key or network.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type {
  SessionExportList,
  SessionExportRefusal,
  SessionExportStatus,
} from "@schlessera/brain-ui-sdk/protocol";
import { until } from "../../../tests/helpers/until";
import { createSessionExportRoutes } from "../src/routes/session-exports.js";
import { claudeLine, EVIDENCE_SESSION, lines } from "./helpers/evidence-fixture.js";
import { claudeHistory, SECRETS } from "./helpers/evidence-histories.js";
import { HeldSource } from "./helpers/exports-fixture.js";
import { EXPORTS_PATH as PATH, json, SessionExportApp } from "./helpers/session-export-app.js";

const NOT_PERMITTED = { refused: { code: "not-permitted", retry: false } };
let app: SessionExportApp, source: HeldSource;
beforeEach(async () => {
  source = new HeldSource();
  source.text = lines(claudeHistory());
  app = await SessionExportApp.start(source.backend);
});
afterEach(async () => {
  source.release();
  await app.close();
});

test("the owner's download, the agent's copy and either one's export are the same bytes", async () => {
  const send = await app.as(app.owner);
  const { limits, exports } = await json<SessionExportList>(await send(PATH));
  expect(exports).toEqual([]);
  expect(limits).toMatchObject({ transfers: 2, ttlSeconds: 3600, effectiveMaxSizeAllowances: 3 });

  const own = await app.prepared(send);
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
  await until(() => app.stored(own.id)?.transfer?.state === "sent", "the download to be recorded");

  for (const [principal, backendId] of [
    [app.owner, "claude"],
    [app.tablet, "pi"],
  ] as const) {
    const turn = await app.bridgeOf(principal, { backendId });
    const answer = await turn.prepare();
    if (answer.status !== "ready") throw new Error(JSON.stringify(answer));
    expect(answer).toMatchObject({ sessionId: EVIDENCE_SESSION, bytes, sha256, filename });
    expect(answer.exportId).not.toBe(own.id);
    // Either surface's export can be fetched from the other: they are one store.
    for (const id of [answer.exportId, own.id]) {
      const copy = await turn.fetch(id);
      if (copy.status !== "complete") throw new Error(JSON.stringify(copy));
      expect(copy).toMatchObject({ bytes, sha256 });
      expect(readFileSync(join(app.tmp, copy.path.slice("/tmp/".length)), "utf8")).toBe(text);
    }
    expect(await (await send(`${PATH}/${answer.exportId}/file`)).text()).toBe(text);
  }
  const listed = await json<SessionExportList>(await send(PATH));
  expect(listed.exports.map(({ surface }) => surface)).toEqual(["bridge", "bridge", "api"]);
});

test("a refused export is refused by the same name and sizes on both surfaces", async () => {
  const send = await app.as(app.owner);
  const turn = await app.bridgeOf(app.owner);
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
    const own = await app.prepared(send);
    const answer = await turn.prepare();
    expect(own).toMatchObject({ state: "refused", outcome: { code } });
    expect(answer).toMatchObject({ status: "refused", refusal: own.outcome! });
    expect((answer as { message: string }).message).toMatch(/No file was made/);
    const file = await send(`${PATH}/${own.id}/file`);
    expect([file.status, await file.json()]).toEqual([409, { refused: own.outcome }]);
  }
});

test("a store that cannot be used is refused by name on every route and by the agent's tools", async () => {
  const elsewhere = join(app.t.root, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(app.t.root, "ui.db.exports"));
  const send = await app.as(app.owner);
  const refused = {
    refused: { code: "store-unavailable", retry: true, reason: "unsafe-directory" },
  };
  const one = `${PATH}/${"0".repeat(32)}`;
  for (const [route, method] of [
    [PATH, "GET"],
    [PATH, "POST"],
    [one, "GET"],
    [one, "DELETE"],
    [`${one}/file`, "GET"],
  ] as const) {
    const response = await send(route, method);
    expect([response.status, await response.text()], `${method} ${route}`).toEqual([
      409,
      JSON.stringify(refused),
    ]);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  }
  expect((await send(`${one}/file`, "HEAD")).status).toBe(409);
  const turn = await app.bridgeOf(app.owner);
  const refusal = refused.refused;
  expect(await turn.prepare()).toMatchObject({ status: "refused", refusal });
  expect(await turn.fetch("0".repeat(32))).toMatchObject({ status: "refused", refusal });
  expect(readdirSync(elsewhere)).toEqual([]);
});

test("both surfaces share the one preparation and the two transfers", async () => {
  const send = await app.as(app.owner);
  const turn = await app.bridgeOf(app.owner);
  const ready = await app.prepared(send);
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
  expect(await (await app.bridgeOf(app.owner)).fetch(ready.id)).toMatchObject({
    status: "refused",
    refusal: third.refused,
  });
  for (const download of downloads) await download.body!.cancel();
  await until(() => app.stored(ready.id)?.transfer?.state !== "active", "the slots");
  expect((await send(`${PATH}/${ready.id}/file`, "HEAD")).status).toBe(200);
});

test("only the owner in person exports over HTTP, and only a chat this host holds", async () => {
  const send = await app.as(app.owner);
  const { id } = await app.prepared(send);
  const routes = (path: string, exportId: string) =>
    [
      [path, "GET"],
      [path, "POST"],
      [`${path}/${exportId}`, "GET"],
      [`${path}/${exportId}/file`, "GET"],
      [`${path}/${exportId}`, "DELETE"],
    ] as const;
  for (const [who, path] of [
    [await app.as(app.agent), PATH],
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
  const forged = await app.t.fetch(PATH, {
    method: "POST",
    headers: {
      cookie: await app.cookie(app.owner),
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
  const [phone, other] = [await app.as(app.owner), await app.as(app.tablet)];
  source.hold();
  const { id } = await json<SessionExportStatus>(await phone(PATH, "POST"));
  await until(() => source.opened === 1, "the preparation");
  expect((await other(`/api/auth/principals/${app.owner}`, "DELETE")).status).toBe(200);
  // The account's other login: the one that asked may read nothing any more.
  await until(() => app.stored(id, app.tablet)?.state !== "preparing", "the revocation");
  expect(await json<SessionExportStatus>(await other(`${PATH}/${id}`))).toMatchObject({
    state: "refused",
    outcome: { code: "revoked", retry: false },
  });
  expect((await phone(`${PATH}/${id}`)).status).toBe(401);
});

test("deleting the chat removes its exports", async () => {
  const send = await app.as(app.owner);
  const { id } = await app.prepared(send);
  const response = await app.t.fetch("/api/chat-deletions", {
    method: "POST",
    headers: {
      cookie: await app.cookie(app.owner),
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
  const store = join(app.t.root, "ui.db.exports");
  await until(
    () => !Array.from(new Bun.Glob("*.jsonl").scanSync(store)).length,
    "the file to be removed",
  );
});

test("the agent's tools export only their own conversation, never in voice and never after authority ends", async () => {
  const send = await app.as(app.owner);
  const { id } = await app.prepared(send);
  // A delegated agent's turn does not reach the owner's chat; its own chat it exports, by the bridge alone.
  const delegated = await app.bridgeOf(app.agent);
  const refusal = { code: "not-permitted", retry: false };
  expect(await delegated.prepare()).toMatchObject({ status: "refused", refusal });
  expect(await delegated.fetch(id)).toMatchObject({ status: "refused", refusal });
  const own = "22222222-2222-4222-8222-222222222222";
  app.t.app.wsHost.catalog.persistSessionStub(own, "Mentor's errand", null, "claude", app.agent);
  await app.t.app.wsHost.catalog.settled!();
  const errand = await app.bridgeOf(app.agent, { sessionId: own });
  const answer = await errand.prepare();
  expect(answer).toMatchObject({ status: "ready", sessionId: own });
  expect((await (await app.as(app.agent))(`/api/sessions/${own}/exports`)).status).toBe(403);
  const elsewhere = await app.bridgeOf(app.owner, {
    sessionId: "33333333-3333-4333-8333-333333333333",
  });
  expect(await elsewhere.fetch(id)).toMatchObject({
    status: "refused",
    refusal: { code: "unknown-export", retry: false },
  });
  await expect((await app.bridgeOf(app.owner, { sessionId: null })).prepare()).rejects.toThrow(
    "no stored record to export yet",
  );
  const voice = await app.bridgeOf(app.owner, { voice: true });
  await expect(voice.prepare()).rejects.toThrow("voice");
  await expect(voice.fetch(id)).rejects.toThrow("voice");
  const other = await app.bridgeOf(app.owner, { backendId: "ithaca" });
  expect([other.bridge.exportSession, other.bridge.fetchSessionExport]).toEqual([
    undefined,
    undefined,
  ]);
  const revoked = await app.bridgeOf(app.owner);
  await (
    await app.as(app.tablet)
  )(`/api/auth/principals/${app.owner}`, "DELETE");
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
