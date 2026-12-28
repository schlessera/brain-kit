/**
 * The account rule's last edges (#5948):
 *
 * - `GET /api/attachments/:fileId` (and an original's track, and a photo set's photos, #6581) reads only to its uploader's account or one that may act
 *   on a chat whose sent message names it; anyone else is told what an unknown id is told. The file routes read an
 *   original by its path under the same rule, by any spelling or link, and answer anyone else as a missing file. An
 *   owner login's original stays the owner's account's after that login is pruned.
 * - The GitHub and Google chat routes' `owns` callbacks in `createApp` read a chat's ownership records only, so a
 *   failing task-inventory read answers another account's chat as an unknown one.
 * - A `steering_change` event and its journal entry, served to an account, name only that account's overlapping turns
 *   and count the rest in `otherAccountOverlaps` (ruling K3); the stored record is unchanged.
 *
 * The cast is #4594's: Odysseus (on the ship and at Ithaca), Penelope as a proxy user, Mentor as a delegated agent,
 * Telemachus as a third proxy user. Every refusal is compared, field for field, with an unknown id's.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Hono } from "hono";
import { generateSignedCookie } from "hono/cookie";
import type { AppEnv } from "../src/app-env";
import { createActivityStore } from "../src/activity/store";
import { overlapReader, servedOverlaps } from "../src/brain/journal-overlaps";
import { createTurnJournal } from "../src/brain/turn-journal";
import { createUiDb } from "../src/db/client";
import { attachmentReadableBy, insertAttachment } from "../src/attachments/store";
import {
  createPrincipal,
  PRINCIPAL_RETENTION_MS,
  prunePrincipals,
  resolvePrincipal,
  revokePrincipal,
  type Principal,
} from "../src/db/principals";
import { queryGovernanceEvents } from "../src/governance/events";
import { principalAccount } from "../src/middleware/account-partition";
import { createGovernanceRoutes } from "../src/routes/governance";
import { createJournalRoutes } from "../src/routes/journal";
import { hostActivityViewer } from "../src/ws/activity-viewer";
import { mayActOnSession } from "../src/ws/session-recovery";
import { createRecordingLoggerProvider } from "../src/observability";
import { httpContractApp, type HttpContractApp } from "./helpers/http-contract-app";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture";
import { jpeg, sheetJpeg } from "./helpers/photo-set-fixture";
import { seedServingDb } from "./helpers/serving-seed.js";
import {
  ownershipFixture,
  SESSION,
  UNKNOWN,
  type OwnershipFixture,
} from "./helpers/session-ownership-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Penelope's chat. */
const LOOM = "loom-of-penelope";
/** An original id no host has stored. */
const NO_FILE = "00000000-0000-4000-8000-000000000000";

/**
 * Everything an HTTP answer says: its status, its headers and its body, with every mention of `from` read as `to`.
 * `content-length` is dropped: it follows the id's own length, not what the answer says of it.
 */
async function said(response: Response, from = "", to = "") {
  const headers = Object.fromEntries(
    [...response.headers.entries()].filter(([name]) => name !== "content-length"),
  );
  const body = await response.text();
  return { status: response.status, headers, body: from ? body.replaceAll(from, to) : body };
}

/** A `createApp` under proxy auth, where each user names itself by header; a request as `user`. */
async function proxyApp() {
  const t = await httpContractApp({
    env: {
      AUTH_MODE: "proxy",
      TRUST_PROXY: "1",
      PROXY_AUTH_HEADER: "x-forwarded-user",
      BRAIN_UI_ALLOW_LOOPBACK_ORIGIN: "1",
    },
  });
  cleanups.push(() => t.close());
  const as =
    (user: string) =>
    (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set("x-forwarded-user", user);
      headers.set("origin", "http://localhost");
      headers.set("host", "localhost");
      return t.fetch(path, { ...init, headers });
    };
  return { t, as };
}

/** `user` uploads `body` as `name` into its draft; the stored original's id. */
async function upload(
  request: ReturnType<Awaited<ReturnType<typeof proxyApp>>["as"]>,
  draftId: string,
  name: string,
  body: string,
) {
  const response = await request(`/api/drafts/${draftId}/files`, {
    method: "POST",
    headers: {
      "idempotency-key": `${draftId}-${name}`,
      "content-type": "application/octet-stream",
      "x-file-name": encodeURIComponent(name),
    },
    body,
  });
  expect(response.status, `UPLOAD_${name}`).toBe(201);
  return ((await response.json()) as { fileId: string; path: string }).fileId;
}

/** The chats each proxy user's typed request stored, and which of them `fileId` is named by. */
function seedChats(t: HttpContractApp, chats: [string, string][]) {
  seedServingDb(t.app.db, (db) => {
    for (const [id, user] of chats) {
      const principal = db
        .query("SELECT id FROM principals WHERE kind='ambient' AND label=?")
        .get(user) as { id: string };
      db.run(
        "INSERT INTO sessions(id,title,created_at,last_active_at,backend_id) VALUES (?,?,1,1,'fixture')",
        [id, `The ${id}`],
      );
      db.run(
        "INSERT INTO chat_session_owners(session_id,principal_id,principal_account,created_at) VALUES (?,?,?,1)",
        [id, principal.id, principalAccount(db, principal.id)],
      );
    }
  });
}

/** `fileId` as a sent message in `sessionId` names it, or as a draft revision of `draftId` does. */
function reference(t: HttpContractApp, fileId: string, owner: "message" | "draft", id: string) {
  seedServingDb(t.app.db, (db) => {
    db.run("INSERT INTO attachment_refs(file_id,owner,owner_id,created_at) VALUES (?,?,?,1)", [
      fileId,
      owner,
      id,
    ]);
    db.run("UPDATE attachment_files SET ever_referenced=1 WHERE file_id=?", [fileId]);
  });
}

test("an original reads back only to its uploader's account or one that may act on a chat naming it; anyone else is told it is unknown", async () => {
  const { t, as } = await proxyApp();
  const [odysseus, penelope, telemachus] = ["odysseus", "penelope", "telemachus"].map(as);
  // Each user's first request stores its principal.
  for (const user of [odysseus, penelope, telemachus])
    expect((await user!("/api/sessions")).status, "PROXY_USER_SIGNED_IN").toBe(200);
  seedChats(t, [
    [SESSION, "odysseus"],
    [LOOM, "penelope"],
  ]);
  const chart = await upload(odysseus!, "voyage-draft", "star-chart.txt", "Steer by the Pleiades");
  const shroud = await upload(penelope!, "loom-draft", "shroud.txt", "Woven by day");
  const unsent = await upload(odysseus!, "council-draft", "council.txt", "Not sent yet");
  reference(t, chart, "message", SESSION);
  reference(t, shroud, "message", LOOM);
  // Penelope's original reached Odysseus's chat too: its account reads it through that chat.
  reference(t, shroud, "message", SESSION);
  reference(t, unsent, "draft", "council-draft");
  const original = (user: typeof odysseus, fileId: string) => user!(`/api/attachments/${fileId}`);

  expect(await (await original(odysseus, chart)).text(), "UPLOADER_READS_ITS_ORIGINAL").toBe(
    "Steer by the Pleiades",
  );
  expect(await (await original(odysseus, unsent)).text(), "UPLOADER_READS_A_DRAFT_ORIGINAL").toBe(
    "Not sent yet",
  );
  expect(
    await (await original(odysseus, shroud)).text(),
    "A_CHAT_NAMING_IT_READS_ANOTHER_ACCOUNTS_ORIGINAL",
  ).toBe("Woven by day");
  expect(await (await original(penelope, shroud)).text(), "OWN_ORIGINAL_STILL_READS").toBe(
    "Woven by day",
  );
  for (const [label, user, fileId] of [
    ["PROXY_USER_OTHER_ACCOUNTS_ORIGINAL", penelope, chart],
    ["PROXY_USER_OTHER_ACCOUNTS_DRAFT_ORIGINAL", penelope, unsent],
    ["THIRD_USER_ORIGINAL", telemachus, shroud],
  ] as const)
    expect(
      await said(await original(user, fileId), fileId, NO_FILE),
      `${label}_AS_UNKNOWN`,
    ).toEqual(await said(await original(user, NO_FILE)));
});

test("a photo set and its photos answer only its uploader's account and one that may act on a chat naming it", async () => {
  const { t, as } = await proxyApp();
  const [odysseus, penelope, telemachus] = ["odysseus", "penelope", "telemachus"].map(as) as [
    ReturnType<typeof as>,
    ReturnType<typeof as>,
    ReturnType<typeof as>,
  ];
  for (const user of [odysseus, penelope, telemachus])
    expect((await user("/api/sessions")).status, "PROXY_USER_SIGNED_IN").toBe(200);
  seedChats(t, [
    [SESSION, "odysseus"],
    [LOOM, "penelope"],
  ]);
  const created = await odysseus("/api/drafts/hull-draft/photo-set", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: null }),
  });
  expect(created.status, "SET_CREATED").toBe(201);
  const { fileId } = ((await created.json()) as { file: { fileId: string } }).file;
  const put = (user: typeof odysseus, id: string, number: number) =>
    user(`/api/attachments/${id}/photos/${number}`, {
      method: "PUT",
      headers: { "idempotency-key": `hull-${number}`, "content-type": "image/jpeg" },
      body: jpeg(`hull ${number}`),
    });
  expect((await put(odysseus, fileId, 1)).status, "PHOTO_STORED").toBe(201);
  const putSheet = (user: typeof odysseus, id: string) =>
    user(`/api/attachments/${id}/sheets/1?photos=1`, { method: "PUT", body: sheetJpeg([1]) });
  expect((await putSheet(odysseus, fileId)).status, "SHEET_STORED").toBe(201);
  // The finished set reached Penelope's chat, as a handoff carries it.
  reference(t, fileId, "message", LOOM);

  const reads = {
    LIST: (id: string) => `/api/attachments/${id}/photos`,
    PHOTO: (id: string) => `/api/attachments/${id}/photos/1`,
    SHEET: (id: string) => `/api/attachments/${id}/sheets/1`,
    PATH: (id: string) => FILE_READS.RAW(`.brain-ui/attachments/${id}/photo-001.jpg`),
  };
  for (const [read, url] of Object.entries(reads)) {
    for (const [who, user] of [
      ["UPLOADER", odysseus],
      ["CHAT_NAMING_IT", penelope],
    ] as const)
      expect((await user(url(fileId))).status, `${who}_READS_${read}`).toBe(200);
    expect(
      await said(await telemachus(url(fileId)), fileId, NO_FILE),
      `THIRD_USER_${read}_AS_UNKNOWN`,
    ).toEqual(await said(await telemachus(url(NO_FILE))));
  }

  const writes = {
    PUT: (user: typeof odysseus, id: string) => put(user, id, 2),
    PUT_SHEET: putSheet,
    DELETE: (user: typeof odysseus, id: string) =>
      user(`/api/attachments/${id}/photos/1`, { method: "DELETE" }),
    FINISH: (user: typeof odysseus, id: string) =>
      user(`/api/attachments/${id}/finish`, { method: "POST" }),
    REOPEN: (user: typeof odysseus, id: string) =>
      user(`/api/attachments/${id}/reopen`, { method: "POST" }),
  };
  // Reading a set through a chat is no right to change it.
  for (const [who, user] of [
    ["CHAT_NAMING_IT", penelope],
    ["THIRD_USER", telemachus],
  ] as const)
    for (const [write, request] of Object.entries(writes))
      expect(
        await said(await request(user, fileId), fileId, NO_FILE),
        `${who}_${write}_AS_UNKNOWN`,
      ).toEqual(await said(await request(user, NO_FILE)));
});

test("an original's track reads only for whom the original does, and anyone else is told the path holds none", async () => {
  const { t, as } = await proxyApp();
  const [odysseus, penelope] = ["odysseus", "penelope"].map(as);
  for (const user of [odysseus, penelope])
    expect((await user!("/api/sessions")).status, "PROXY_USER_SIGNED_IN").toBe(200);
  seedChats(t, [[SESSION, "odysseus"]]);
  const gpx =
    '<gpx version="1.1"><trk><trkseg><trkpt lat="38.2" lon="20.7"/><trkpt lat="38.2" lon="20.701"/></trkseg></trk></gpx>';
  const course = await upload(odysseus!, "voyage-draft", "ithaca.gpx", gpx);
  reference(t, course, "message", SESSION);
  const path = (
    t.app.db.query("SELECT stored_name FROM attachment_files WHERE file_id=?").get(course) as {
      stored_name: string;
    }
  ).stored_name;
  const track = (user: typeof odysseus, fileId: string) =>
    user!(`/api/tracks?path=${encodeURIComponent(`.brain-ui/attachments/${fileId}/${path}`)}`);
  expect((await track(odysseus, course)).status, "UPLOADER_READS_THE_TRACK").toBe(200);
  expect(await said(await track(penelope, course)), "OTHER_ACCOUNT_TRACK_AS_NONE").toEqual(
    await said(await track(penelope, NO_FILE)),
  );
});

test("an original whose ownership cannot be read is refused as unknown and logged by class, and another original still reads", async () => {
  const { t, as } = await proxyApp();
  const odysseus = as("odysseus");
  expect((await odysseus("/api/sessions")).status, "PROXY_USER_SIGNED_IN").toBe(200);
  seedChats(t, [[SESSION, "odysseus"]]);
  const chart = await upload(odysseus, "voyage-draft", "star-chart.txt", "Steer by the Pleiades");
  const oar = await upload(odysseus, "voyage-draft", "oar.txt", "Plant it where they ask");
  reference(t, chart, "message", SESSION);
  reference(t, oar, "message", SESSION);
  const query = t.app.db.query.bind(t.app.db);
  const failing = spyOn(t.app.db, "query").mockImplementation(((sql: string) => {
    const statement = query(sql);
    if (
      !sql.startsWith("SELECT created_by") ||
      !sql.includes("FROM attachment_files WHERE file_id")
    )
      return statement;
    return new Proxy(statement, {
      get(target, property) {
        if (property === "get")
          return (fileId: string) => {
            if (fileId === chart) throw new RangeError("the attachment record is unreadable");
            return target.get(fileId);
          };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }) as never);
  cleanups.push(() => failing.mockRestore());
  expect(
    await said(await odysseus(`/api/attachments/${chart}`), chart, NO_FILE),
    "UNREADABLE_OWNERSHIP_AS_UNKNOWN",
  ).toEqual(await said(await odysseus(`/api/attachments/${NO_FILE}`)));
  expect(await (await odysseus(`/api/attachments/${oar}`)).text(), "ANOTHER_ORIGINAL_READS").toBe(
    "Plant it where they ask",
  );
  const warned = t.observability.logs
    .find({ scope: "brain", severity: "WARN" })
    .filter((record) => String(record.body).startsWith("attachment ownership unreadable"));
  expect(
    warned.map((record) => record.attributes),
    "UNREADABLE_OWNERSHIP_LOGGED_BY_CLASS",
  ).toEqual([{ "error.class": "RangeError" }]);
});

/** Odysseus's owner login and Mentor's agent login, on a `createApp` under password auth. */
async function passwordApp() {
  const SECRET = "account-rule-edges-secret-0123456789";
  const t = await httpContractApp({
    env: {
      AUTH_MODE: "password",
      BRAIN_UI_PASSWORD_HASH: "unused-fixture-hash",
      COOKIE_SECRET: SECRET,
      BRAIN_UI_ALLOW_LOOPBACK_ORIGIN: "1",
    },
  });
  cleanups.push(() => t.close());
  const [ship, mentor] = seedServingDb(t.app.db, (db) => {
    const login = createPrincipal(db, {
      authMethod: "password",
      label: "Odysseus",
      ttlSeconds: 3600,
    });
    return [
      login,
      createPrincipal(db, {
        authMethod: "delegated",
        createdBy: login.id,
        label: "Mentor",
        ttlSeconds: 3600,
      }),
    ];
  });
  const as = (principal: Principal) => async (path: string) =>
    t.fetch(`/api${path}`, {
      headers: {
        cookie: (await generateSignedCookie("brain_ui_session", principal.id, SECRET)).split(
          ";",
        )[0]!,
      },
    });
  /** A request as `principal` to a full path, from the app's own origin, so it may also write. */
  const send =
    (principal: Principal) =>
    async (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set(
        "cookie",
        (await generateSignedCookie("brain_ui_session", principal.id, SECRET)).split(";")[0]!,
      );
      headers.set("origin", "http://localhost");
      headers.set("host", "localhost");
      return t.fetch(path, { ...init, headers });
    };
  return { t, ship: ship!, mentor: mentor!, as, send };
}

test("each GitHub and Google chat route reads only a chat's ownership records: a failing task read answers another account's chat as an unknown one", async () => {
  const { t, ship, mentor, as } = await passwordApp();
  // Mentor's chat, with a voice epoch whose task inventory the read would otherwise list.
  seedServingDb(t.app.db, (db) => {
    db.run(
      "INSERT INTO sessions(id,title,created_at,last_active_at,backend_id) VALUES (?,'Counsel for Telemachus',1,1,'fixture')",
      [LOOM],
    );
    db.run(
      "INSERT INTO chat_session_owners(session_id,principal_id,principal_account,created_at) VALUES (?,?,?,1)",
      [LOOM, mentor.id, principalAccount(db, mentor.id)],
    );
    db.run(
      "INSERT INTO conversation_epochs(id,principal_id,principal_account,epoch,session_id,updated_at) VALUES ('counsel-epoch',?,?,1,?,1)",
      [mentor.id, principalAccount(db, mentor.id), LOOM],
    );
  });
  const query = t.app.db.query.bind(t.app.db);
  let taskReads = 0;
  const failing = spyOn(t.app.db, "query").mockImplementation(((sql: string) => {
    if (sql.includes("FROM conversation_tasks")) {
      taskReads++;
      throw new RangeError("the task inventory is unreadable");
    }
    return query(sql);
  }) as never);
  cleanups.push(() => failing.mockRestore());
  const odysseus = as(ship);
  for (const [label, route] of [
    ["GITHUB_DETAILS", (id: string) => `/sessions/${id}/github/odysseus/ithaca/12/comments`],
    ["GOOGLE_DETAILS", (id: string) => `/sessions/${id}/google/gmail/messages/18c2f0a1/body`],
    ["GOOGLE_ALLOWANCES", (id: string) => `/sessions/${id}/google/allowances`],
    ["GOOGLE_UNDO", (id: string) => `/sessions/${id}/google/inverses`],
    ["GOOGLE_READ_GRANTS", (id: string) => `/sessions/${id}/google/read-grants`],
  ] as const)
    expect(
      await said(await odysseus(route(LOOM)), LOOM, UNKNOWN),
      `${label}_FOREIGN_CHAT_AS_UNKNOWN_DESPITE_THE_TASK_READ`,
    ).toEqual(await said(await odysseus(route(UNKNOWN))));
  // Nothing beyond the ownership records was read, so no read could fail.
  expect(taskReads, "TASK_INVENTORY_NEVER_READ").toBe(0);
});

test("a chat route whose ownership read fails answers that chat as an unknown one, logs the cause's class, and still reads another chat", async () => {
  const { t, ship, as } = await passwordApp();
  seedServingDb(t.app.db, (db) => {
    for (const id of [SESSION, LOOM]) {
      db.run(
        "INSERT INTO sessions(id,title,created_at,last_active_at,backend_id) VALUES (?,'The voyage',1,1,'fixture')",
        [id],
      );
      db.run(
        "INSERT INTO chat_session_owners(session_id,principal_id,principal_account,created_at) VALUES (?,?,?,1)",
        [id, ship.id, principalAccount(db, ship.id)],
      );
    }
  });
  const query = t.app.db.query.bind(t.app.db);
  const failing = spyOn(t.app.db, "query").mockImplementation(((sql: string) => {
    const statement = query(sql);
    if (!sql.startsWith("SELECT principal_id,principal_account FROM chat_session_owners"))
      return statement;
    return new Proxy(statement, {
      get(target, property) {
        if (property === "get")
          return (sessionId: string) => {
            if (sessionId === SESSION) throw new RangeError("the binding is unreadable");
            return target.get(sessionId);
          };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }) as never);
  cleanups.push(() => failing.mockRestore());
  const odysseus = as(ship);
  const grants = (id: string) => `/sessions/${id}/google/read-grants`;
  expect(
    await said(await odysseus(grants(SESSION)), SESSION, UNKNOWN),
    "UNREADABLE_CHAT_ANSWERED_AS_UNKNOWN",
  ).toEqual(await said(await odysseus(grants(UNKNOWN))));
  expect((await odysseus(grants(LOOM))).status, "ANOTHER_CHAT_STILL_READS").toBe(200);
  const warned = t.observability.logs
    .find({ scope: "brain", severity: "WARN" })
    .filter((record) => String(record.body).startsWith("chat ownership unreadable"));
  expect(
    warned.map((record) => record.attributes),
    "UNREADABLE_CHAT_LOGGED_BY_CLASS",
  ).toEqual([{ "session.id": SESSION, "error.class": "RangeError" }]);
});

/**
 * Three turns write `AGENTS.md` in one shared window: Odysseus's voyage on the ship, his council at Ithaca in another
 * chat of his account, and Penelope's loom in her own chat. The journal and the governance events are real; the
 * routes are mounted over them as `createApp` mounts them, with the account rule over the fixture's catalog.
 */
async function sharedWindow(f: OwnershipFixture) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-steering-overlaps-"));
  const brain = join(root, "brain"),
    path = join(root, "ui.db");
  mkdirSync(brain);
  writeFileSync(join(brain, "AGENTS.md"), "Sail west.\n");
  const native = createNativeJournalFixture(brain, root);
  const db = createUiDb(path);
  const journal = createTurnJournal(db, {
    nativeManager: native.manager,
    brainPath: brain,
    dbPath: path,
    objectsRoot: join(root, "objects"),
  });
  cleanups.push(async () => {
    await journal.close();
    await native.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const chats: [string, string, Principal][] = [
    ["voyage-turn", SESSION, f.ship],
    ["council-turn", "hall-of-ithaca", f.home],
    ["loom-turn", LOOM, f.penelope],
  ];
  for (const [, chat, owner] of chats) {
    // The catalog's row, in the host's database and in the journal's, which binds a chat's events to it.
    for (const database of [f.db, db])
      database.run(
        "INSERT INTO sessions(id,title,created_at,last_active_at,backend_id) VALUES (?,?,1,1,'fake')",
        [chat, `The ${chat}`],
      );
    f.db.run(
      "INSERT INTO chat_session_owners(session_id,principal_id,principal_account,created_at) VALUES (?,?,?,1)",
      [chat, owner.id, principalAccount(f.db, owner.id)],
    );
  }
  for (const [turnId, sessionId, principal] of chats)
    await journal.begin(
      turnId,
      {
        sessionId,
        actor: "interactive",
        principalId: principal.id,
        model: null,
        profile: "governed",
        policyHash: null,
      },
      (error) => {
        throw error;
      },
    );
  writeFileSync(join(brain, "AGENTS.md"), "Sail west, past the Sirens.\n");
  for (const [turnId] of chats) await journal.finish(turnId);

  const owns = (sessionId: string, principalId: string) =>
    mayActOnSession(f.host, sessionId, principalId);
  const http = new Hono<AppEnv>();
  http.use("*", async (c, next) => {
    const id = c.req.header("x-odysseus-principal");
    const principal = id ? resolvePrincipal(f.db, id) : null;
    if (principal) c.set("principal", principal);
    await next();
  });
  http.route("/api", createJournalRoutes({ journal, owns }));
  http.route(
    "/api",
    createGovernanceRoutes({
      db,
      owns,
      hostOwner: (principal) => f.host.googleOwner?.(principal) === true,
      viewer: (principal) => hostActivityViewer(f.host, principal),
      store: createActivityStore(db, { writer: "steering-overlaps" }),
      log: createRecordingLoggerProvider().getLogger("governance"),
      turnChat: (turnId) => journal.turnChat(turnId),
    }),
  );
  const get = async (principal: Principal, route: string) =>
    (
      await http.request(`/api${route}`, {
        headers: { "x-odysseus-principal": principal.id },
      })
    ).json();
  return { db, journal, get };
}

type Change = { path: string; overlappingTurnIds: string[]; otherAccountOverlaps?: number };
type Events = { events: { turnId: string; payload: Change }[] };

test("a steering change and its journal entry, served to an account, name only its overlapping turns and count the others", async () => {
  const f = await ownershipFixture(cleanups, { authMode: "proxy" });
  const { db, journal, get } = await sharedWindow(f);
  const steering = (changes: Change[]) => changes.find((change) => change.path === "AGENTS.md")!;
  const stored = steering(journal.details(SESSION, "voyage-turn")!.changes as Change[]);
  expect(
    [...stored.overlappingTurnIds].sort(),
    "STORED_ENTRY_NAMES_EVERY_OVERLAPPING_TURN",
  ).toEqual(["council-turn", "loom-turn"]);

  // Odysseus's second login reads the voyage: its council is named, Penelope's loom only counted.
  const entry = steering(
    ((await get(f.home, `/sessions/${SESSION}/turns/voyage-turn/journal`)) as { changes: Change[] })
      .changes,
  );
  expect(
    { ids: entry.overlappingTurnIds, others: entry.otherAccountOverlaps },
    "ENTRY_NAMES_ONLY_THE_ACCOUNTS_TURNS",
  ).toEqual({ ids: ["council-turn"], others: 1 });
  const event = (
    (await get(f.home, `/governance/events?session=${SESSION}&kind=steering_change`)) as Events
  ).events[0]!.payload;
  expect(
    { ids: event.overlappingTurnIds, others: event.otherAccountOverlaps },
    "EVENT_NAMES_ONLY_THE_ACCOUNTS_TURNS",
  ).toEqual({ ids: ["council-turn"], others: 1 });

  // Penelope reads her loom: both of Odysseus's turns are counted, neither named.
  const loom = steering(
    ((await get(f.penelope, `/sessions/${LOOM}/turns/loom-turn/journal`)) as { changes: Change[] })
      .changes,
  );
  expect(
    { ids: loom.overlappingTurnIds, others: loom.otherAccountOverlaps },
    "OTHER_ACCOUNT_ENTRY_NAMES_NONE_OF_ODYSSEUS",
  ).toEqual({ ids: [], others: 2 });
  const loomEvent = (
    (await get(f.penelope, `/governance/events?session=${LOOM}&kind=steering_change`)) as Events
  ).events[0]!.payload;
  expect(
    { ids: loomEvent.overlappingTurnIds, others: loomEvent.otherAccountOverlaps },
    "OTHER_ACCOUNT_EVENT_NAMES_NONE_OF_ODYSSEUS",
  ).toEqual({ ids: [], others: 2 });

  // The stored event and entry are unchanged.
  const raw = queryGovernanceEvents(db, {
    sessionId: SESSION,
    kinds: ["steering_change"],
    limit: 10,
  });
  expect(
    [...(raw[0]!.payload.overlappingTurnIds as string[])].sort(),
    "STORED_EVENT_UNCHANGED",
  ).toEqual(["council-turn", "loom-turn"]);
  expect(raw[0]!.payload, "STORED_EVENT_HAS_NO_COUNT").not.toHaveProperty("otherAccountOverlaps");
  expect(
    steering(journal.details(SESSION, "voyage-turn")!.changes as Change[]),
    "STORED_ENTRY_UNCHANGED",
  ).toEqual(stored);
});

test("an overlapping turn whose chat is unknown, unreadable or another account's is counted and never named", () => {
  const chats: Record<string, string | null> = {
    mine: "voyage",
    theirs: "loom",
    chatless: null,
  };
  const mine = overlapReader(
    "odysseus",
    (turnId) => {
      if (turnId === "unreadable") throw new Error("the journal is unreadable");
      return chats[turnId] ?? null;
    },
    (sessionId) => {
      if (sessionId === "loom") return false;
      return sessionId === "voyage";
    },
  );
  expect(
    servedOverlaps(["mine", "theirs", "chatless", "unreadable", "unjournaled"], mine),
    "UNATTRIBUTABLE_TURNS_COUNTED",
  ).toEqual({ overlappingTurnIds: ["mine"], otherAccountOverlaps: 4 });
  expect(servedOverlaps(["mine"], mine), "NO_COUNT_WHEN_NONE_ARE_OTHERS").toEqual({
    overlappingTurnIds: ["mine"],
  });
  const throwing = overlapReader(
    "odysseus",
    () => "voyage",
    () => {
      throw new Error("ownership is unreadable");
    },
  );
  expect(servedOverlaps(["mine"], throwing), "UNREADABLE_OWNERSHIP_COUNTED").toEqual({
    overlappingTurnIds: [],
    otherAccountOverlaps: 1,
  });
});

/** A small page of the voyage, uploaded as an original. */
const HARBOUR =
  "<!doctype html><title>Harbour of Phorcys</title><p>Land at dawn, below the olive tree.</p>";

/** Where the file routes find original `fileId`. */
function originalPath(t: HttpContractApp, fileId: string) {
  const { stored_name } = t.app.db
    .query("SELECT stored_name FROM attachment_files WHERE file_id=?")
    .get(fileId) as { stored_name: string };
  return `.brain-ui/attachments/${fileId}/${stored_name}`;
}

/** Each file route that reads one path's bytes or text. */
const FILE_READS = {
  RAW: (path: string) => `/api/files/content?raw=1&path=${encodeURIComponent(path)}`,
  CONTENT: (path: string) => `/api/files/content?path=${encodeURIComponent(path)}`,
  PREVIEW: (path: string) => `/api/files/html?path=${encodeURIComponent(path)}`,
} as const;

test("the file routes read an original by its path only for whom the attachment route reads it, and answer anyone else as a missing file", async () => {
  const { t, as } = await proxyApp();
  const [odysseus, penelope] = ["odysseus", "penelope"].map(as) as [
    ReturnType<typeof as>,
    ReturnType<typeof as>,
  ];
  for (const user of [odysseus, penelope])
    expect((await user("/api/sessions")).status, "PROXY_USER_SIGNED_IN").toBe(200);
  seedChats(t, [[SESSION, "odysseus"]]);
  const chart = await upload(odysseus, "voyage-draft", "harbour-chart.html", HARBOUR);
  reference(t, chart, "message", SESSION);
  const path = originalPath(t, chart);
  const missing = path.replace(chart, NO_FILE);

  for (const [read, url] of Object.entries(FILE_READS)) {
    expect((await odysseus(url(path))).status, `UPLOADER_${read}_READS_ITS_ORIGINAL_BY_PATH`).toBe(
      200,
    );
    expect(
      await said(await penelope(url(path)), chart, NO_FILE),
      `PROXY_USER_${read}_OTHER_ACCOUNTS_ORIGINAL_AS_MISSING`,
    ).toEqual(await said(await penelope(url(missing))));
  }
  expect(await (await odysseus(FILE_READS.RAW(path))).text(), "UPLOADER_READS_THE_BYTES").toBe(
    HARBOUR,
  );
  const resolve = (user: typeof odysseus, p: string) =>
    user(`/api/files/resolve?path=${encodeURIComponent(p)}`);
  expect(
    ((await (await resolve(odysseus, path)).json()) as { exists: boolean }).exists,
    "UPLOADER_RESOLVES_ITS_ORIGINAL",
  ).toBe(true);
  expect(
    await said(await resolve(penelope, path), chart, NO_FILE),
    "PROXY_USER_RESOLVES_OTHER_ACCOUNTS_ORIGINAL_AS_MISSING",
  ).toEqual(await said(await resolve(penelope, missing)));
  const mark = (user: typeof odysseus, p: string, method: "GET" | "PUT") =>
    method === "GET"
      ? user(`/api/files/untrusted?path=${encodeURIComponent(p)}`)
      : user("/api/files/untrusted", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: p }),
        });
  for (const method of ["GET", "PUT"] as const)
    expect(
      await said(await mark(penelope, path, method), chart, NO_FILE),
      `PROXY_USER_${method}_MARK_OF_OTHER_ACCOUNTS_ORIGINAL_AS_MISSING`,
    ).toEqual(await said(await mark(penelope, missing, method)));
  expect((await mark(odysseus, path, "PUT")).status, "UPLOADER_MARKS_ITS_ORIGINAL").toBe(200);
  // Every proxy user may administer marks (`isHumanOwner`), so the record still lists: as a missing file's does.
  const marked = async (user: typeof odysseus) => {
    const listed = await user("/api/files/untrusted/list");
    expect(listed.status, "MARK_LIST_READS").toBe(200);
    return ((await listed.json()) as { marks: { path: string; missing: boolean }[] }).marks.map(
      ({ path, missing }) => ({ path, missing }),
    );
  };
  expect(await marked(odysseus), "UPLOADER_MARK_LIST_SHOWS_ITS_ORIGINAL").toEqual([
    { path, missing: false },
  ]);
  expect(
    await marked(penelope),
    "PROXY_USER_MARK_LIST_SHOWS_OTHER_ACCOUNTS_ORIGINAL_AS_MISSING",
  ).toEqual([{ path, missing: true }]);
});

test("another spelling of an original's path, or a link to it, reads only for whom the path does; the area is listed to no one", async () => {
  const { t, as } = await proxyApp();
  const [odysseus, penelope] = ["odysseus", "penelope"].map(as) as [
    ReturnType<typeof as>,
    ReturnType<typeof as>,
  ];
  for (const user of [odysseus, penelope])
    expect((await user("/api/sessions")).status, "PROXY_USER_SIGNED_IN").toBe(200);
  seedChats(t, [[SESSION, "odysseus"]]);
  const chart = await upload(odysseus, "voyage-draft", "harbour-chart.html", HARBOUR);
  const log = await upload(odysseus, "voyage-draft", "voyage-log.md", "# Days at sea\n");
  reference(t, chart, "message", SESSION);
  reference(t, log, "message", SESSION);
  const path = originalPath(t, chart);
  const name = path.slice(path.lastIndexOf("/") + 1);
  const missing = path.replace(chart, NO_FILE);
  const brain = t.brainPath;
  mkdirSync(join(brain, "logbook"), { recursive: true });
  writeFileSync(join(brain, "logbook/voyage.md"), "# The voyage\n");
  symlinkSync("../.brain-ui/attachments", join(brain, "logbook/area"));
  symlinkSync("../.brain-ui", join(brain, "logbook/ui"));
  symlinkSync(`../.brain-ui/attachments/${chart}`, join(brain, "logbook/harbour"));
  symlinkSync(`../${path}`, join(brain, "logbook/harbour-chart.html"));
  // On a case-insensitive filesystem another case names the same directory; here a copy stands in for it.
  const otherCase = `.Brain-UI/Attachments/${chart}/${name}`;
  mkdirSync(join(brain, dirname(otherCase)), { recursive: true });
  writeFileSync(join(brain, otherCase), HARBOUR);

  for (const [alias, aliasPath] of Object.entries({
    DOT_SEGMENT: `./${path}`,
    DOUBLE_SLASH: path.replace("/attachments/", "//attachments/"),
    INNER_DOT: path.replace("/attachments/", "/./attachments/"),
    OTHER_CASE: otherCase,
    LINKED_AREA: `logbook/area/${chart}/${name}`,
    LINKED_PARENT: `logbook/ui/attachments/${chart}/${name}`,
    LINKED_DIRECTORY: `logbook/harbour/${name}`,
    LINKED_FILE: "logbook/harbour-chart.html",
  })) {
    for (const [read, url] of Object.entries(FILE_READS))
      expect(
        await said(await penelope(url(aliasPath))),
        `ALIAS_${alias}_${read}_AS_MISSING`,
      ).toEqual(await said(await penelope(url(missing))));
    expect(
      await (await odysseus(FILE_READS.RAW(aliasPath))).text(),
      `ALIAS_${alias}_STILL_READS_TO_ITS_UPLOADER`,
    ).toBe(HARBOUR);
  }

  const tree = (user: typeof odysseus, p: string) =>
    user(`/api/files/tree?path=${encodeURIComponent(p)}`);
  const NOWHERE = ".brain-ui/no-such-directory";
  for (const [label, listed] of [
    ["AREA", ".brain-ui/attachments"],
    ["AREA_OTHER_SPELLING", "./.brain-ui//attachments/"],
    ["ORIGINALS_DIRECTORY", `.brain-ui/attachments/${chart}`],
    ["LINKED_AREA", "logbook/area"],
    ["AREA_BELOW_A_LINKED_PARENT", "logbook/ui/attachments"],
    ["LINKED_ORIGINALS_DIRECTORY", "logbook/harbour"],
  ] as const)
    for (const [who, user] of [
      ["UPLOADER", odysseus],
      ["PROXY_USER", penelope],
    ] as const)
      expect(
        await said(await tree(user, listed), listed, NOWHERE),
        `${who}_LISTS_NO_${label}`,
      ).toEqual(await said(await tree(user, NOWHERE)));
  for (const [who, user] of [
    ["UPLOADER", odysseus],
    ["PROXY_USER", penelope],
  ] as const) {
    const entries = (
      (await (await tree(user, "logbook")).json()) as { entries: { name: string }[] }
    ).entries;
    expect(
      entries.map((entry) => entry.name),
      `${who}_TREE_LEAVES_OUT_LINKS_INTO_THE_AREA`,
    ).toEqual(["ui", "voyage.md"]);
    const { slugs } = (await (await user("/api/files/wikilinks?refresh=1")).json()) as {
      slugs: Record<string, string>;
    };
    expect(
      Object.values(slugs).filter((linked) => linked.startsWith("logbook/")),
      `${who}_WIKILINKS_NAME_NO_ORIGINAL`,
    ).toEqual(["logbook/voyage.md"]);
  }
});

test("a delegated agent asking for an owner's original by its path is answered as for a missing file", async () => {
  const { t, ship, mentor, send } = await passwordApp();
  const chart = await upload(send(ship), "voyage-draft", "harbour-chart.html", HARBOUR);
  reference(t, chart, "draft", "voyage-draft");
  const path = originalPath(t, chart);
  const missing = path.replace(chart, NO_FILE);
  for (const [read, url] of Object.entries(FILE_READS)) {
    expect((await send(ship)(url(path))).status, `OWNER_${read}_READS_ITS_ORIGINAL_BY_PATH`).toBe(
      200,
    );
    expect(
      await said(await send(mentor)(url(path)), chart, NO_FILE),
      `AGENT_${read}_OWNERS_ORIGINAL_AS_MISSING`,
    ).toEqual(await said(await send(mentor)(url(missing))));
  }
});

test("an owner login's original stays the owner's after that login is pruned: another owner login reads its draft's file", async () => {
  const { t, ship, send } = await passwordApp();
  const council = await upload(send(ship), "council-draft", "council.txt", "Not sent yet");
  reference(t, council, "draft", "council-draft");
  const [home, counsel] = seedServingDb(t.app.db, (db) => {
    revokePrincipal(db, ship.id, Date.now());
    prunePrincipals(db, Date.now() + PRINCIPAL_RETENTION_MS + 1);
    const login = createPrincipal(db, {
      authMethod: "password",
      label: "Odysseus at Ithaca",
      ttlSeconds: 3600,
    });
    return [
      login,
      createPrincipal(db, {
        authMethod: "delegated",
        createdBy: login.id,
        label: "Mentor",
        ttlSeconds: 3600,
      }),
    ];
  });
  expect(resolvePrincipal(t.app.db, ship.id), "UPLOADER_LOGIN_PRUNED").toBeNull();
  expect(
    await (await send(home!)(`/api/attachments/${council}`)).text(),
    "ANOTHER_OWNER_LOGIN_READS_A_PRUNED_LOGINS_DRAFT_ORIGINAL",
  ).toBe("Not sent yet");
  expect(
    await (await send(home!)(FILE_READS.RAW(originalPath(t, council)))).text(),
    "ANOTHER_OWNER_LOGIN_READS_IT_BY_PATH",
  ).toBe("Not sent yet");
  // The stored account admits the owner's logins only.
  expect(
    await said(await send(counsel!)(`/api/attachments/${council}`), council, NO_FILE),
    "AGENT_STILL_TOLD_UNKNOWN",
  ).toEqual(await said(await send(counsel!)(`/api/attachments/${NO_FILE}`)));
});

test("upgrading gives an existing original its uploader's account only where a live owner login proves it", () => {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-attachment-account-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let db = createUiDb(join(dir, "ui.db"));
  const ship = createPrincipal(db, { authMethod: "password", label: "Odysseus", ttlSeconds: 3600 });
  const raft = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus on the raft",
    ttlSeconds: 3600,
  });
  const mentor = createPrincipal(db, {
    authMethod: "delegated",
    createdBy: ship.id,
    label: "Mentor",
    ttlSeconds: 3600,
  });
  const files = {
    ship: "00000000-0000-4000-8000-00000000000a",
    raft: "00000000-0000-4000-8000-00000000000b",
    mentor: "00000000-0000-4000-8000-00000000000c",
  };
  for (const [who, uploader] of [
    ["ship", ship],
    ["raft", raft],
    ["mentor", mentor],
  ] as const)
    insertAttachment(
      db,
      "council-draft",
      {
        fileId: files[who],
        sha256: "a".repeat(64),
        bytes: 12,
        storedName: `${who}.txt`,
        incomingName: null,
        mediaType: "text/plain",
        kind: "text",
        reader: "text",
        trackRejected: false,
        track: null,
      },
      uploader.id,
      1,
    );
  // The table as it stood before 122, with the raft's login pruned before the upgrade.
  db.exec(`ALTER TABLE attachment_files DROP COLUMN created_by_account;
    DELETE FROM _migrations WHERE filename='122_attachment_uploader_account.sql'`);
  revokePrincipal(db, raft.id, Date.now());
  prunePrincipals(db, Date.now() + PRINCIPAL_RETENTION_MS + 1);
  db.close();
  db = createUiDb(join(dir, "ui.db"));
  cleanups.push(() => db.close());
  expect(
    db.query("SELECT created_by_account FROM attachment_files ORDER BY file_id").all(),
    "UPGRADE_UPLOADER_ACCOUNTS",
  ).toEqual([
    { created_by_account: "owner" },
    { created_by_account: null },
    { created_by_account: null },
  ]);
  const home = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus at Ithaca",
    ttlSeconds: 3600,
  });
  const noChat = () => false;
  expect(
    attachmentReadableBy(db, files.ship, home.id, noChat),
    "UPGRADE_PROVEN_OWNER_ORIGINAL_READS",
  ).toBe(true);
  expect(
    attachmentReadableBy(db, files.raft, home.id, noChat),
    "UPGRADE_UNPROVEN_ORIGINAL_REFUSES",
  ).toBe(false);
  expect(
    attachmentReadableBy(db, files.mentor, home.id, noChat),
    "UPGRADE_AGENT_ORIGINAL_STAYS_ITS_OWN",
  ).toBe(false);
});
