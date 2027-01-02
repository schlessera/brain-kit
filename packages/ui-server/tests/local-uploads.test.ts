/**
 * Whose uploads a trusted local server may remove (#3138, #3140): two servers
 * with a state directory each work on one repository. Neither removes, moves
 * or adopts what the other made, or anything it cannot show it made itself,
 * and each still expires its own. Odysseus fixtures only, over real HTTP.
 */
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ATTACHMENT_DIR,
  ATTACHMENT_GRACE_MS,
  type AttachmentFile,
} from "@schlessera/brain-ui-sdk/protocol";

import { until } from "../../../tests/helpers/until";
import { createApp, type BrainUiApp } from "../src/app";
import { ATTACHMENT_SWEEP_INTERVAL_MS } from "../src/attachments/sweep";
import { httpContractApp } from "./helpers/http-contract-app";
import { jpeg, sheetJpeg } from "./helpers/photo-set-fixture";
import { testServerConfig } from "./helpers/test-config";

let scratch: string;
const savedEnv = new Map<string, string | undefined>();
const cleanups: (() => unknown)[] = [];

beforeAll(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-uploads-")));
  for (const [name, value] of Object.entries({
    CLAUDE_CONFIG_DIR: join(scratch, "claude"),
    PI_CODING_AGENT_DIR: join(scratch, "pi"),
  })) {
    savedEnv.set(name, process.env[name]);
    process.env[name] = value;
  }
});
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});
afterAll(() => {
  for (const [name, value] of savedEnv)
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  rmSync(scratch, { recursive: true, force: true });
});

const DRAFT = "draft-ithaca";
const LOG = "The raft needs twenty trees.\n";

/** A brain with a Git repository, and room for state directories beside it. */
function repository(name: string) {
  const root = mkdtempSync(join(scratch, `${name}-`)),
    brain = join(root, "ithaca");
  mkdirSync(join(brain, "projects"), { recursive: true });
  Bun.spawnSync(["git", "init", "-q", brain]);
  writeFileSync(join(brain, "projects/_index.md"), "# Voyage\n");
  mkdirSync(join(brain, "node_modules/.bin"), { recursive: true });
  writeFileSync(join(brain, "node_modules/.bin/brain"), "#!/bin/sh\necho '{\"results\":[]}'\n", {
    mode: 0o755,
  });
  const state = (which: string) => {
    mkdirSync(join(root, which), { recursive: true });
    return join(root, which, "ui.db");
  };
  return { root, brain, state, uploads: join(brain, ATTACHMENT_DIR) };
}

interface Caller {
  url: URL;
  call(path: string, init?: RequestInit): Promise<Response>;
}
const caller = (url: URL): Caller => ({
  url,
  call: (path, init = {}) =>
    fetch(new URL(`/api${path}`, url), {
      ...init,
      headers: { ...(init.headers as Record<string, string>), Origin: url.origin },
    }),
});

async function start(brain: string, db: string, trusted = true) {
  const interval = spyOn(globalThis, "setInterval"),
    sweeps: (() => void)[] = [];
  let app: BrainUiApp;
  try {
    app = await createApp({
      config: testServerConfig(
        { brain, db },
        { BRAIN_UI_MODE: "local", ...(trusted ? { BRAIN_UI_LOCAL_TRUST: brain } : {}) },
      ),
    });
    for (const [callback, ms] of interval.mock.calls)
      if (ms === ATTACHMENT_SWEEP_INTERVAL_MS) sweeps.push(callback as () => void);
  } finally {
    interval.mockRestore();
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, bun) => app.fetch(request, { server: bun }),
    websocket: app.websocket,
  });
  let closing: Promise<void> | undefined;
  /** Closing settles the boot pass and every sweep asked for before it. */
  const close = () =>
    (closing ??= (async () => {
      server.stop(true);
      await app.close();
    })());
  cleanups.push(close);
  return { app, ...caller(server.url), sweep: () => sweeps.forEach((run) => run()), close };
}

async function answer<T>(response: Response, status: number): Promise<T> {
  const text = await response.text();
  expect(response.status, text).toBe(status);
  return JSON.parse(text) as T;
}

const upload = async ({ call }: Caller, name = "log.txt", body = LOG) =>
  answer<AttachmentFile>(
    await call(`/drafts/${DRAFT}/files`, {
      method: "POST",
      headers: {
        "Idempotency-Key": `up-${name}`,
        "X-File-Name": name,
        "Content-Type": "text/plain",
      },
      body,
    }),
    201,
  );

const putPhoto = ({ call }: Caller, set: string, number: number, label = `photo ${number}`) =>
  call(`/attachments/${set}/photos/${number}`, {
    method: "PUT",
    headers: { "Idempotency-Key": `${set}-${label.replaceAll(" ", "-")}` },
    body: jpeg(label),
  });
const putSheet = ({ call }: Caller, set: string, number: number, photos: number[], body?: string) =>
  call(`/attachments/${set}/sheets/${number}?photos=${photos}`, {
    method: "PUT",
    body: body ? jpeg(body, 1568, 1568) : sheetJpeg(photos),
  });

/** A photo set of `numbers` with one contact sheet, through the routes. */
async function photoSet(server: Caller, ...numbers: number[]) {
  const { file } = await answer<{ file: { fileId: string } }>(
    await server.call(`/drafts/${DRAFT}/photo-set`, {
      method: "POST",
      body: JSON.stringify({ sessionId: null }),
    }),
    201,
  );
  for (const number of numbers) await answer(await putPhoto(server, file.fileId, number), 201);
  await answer(await putSheet(server, file.fileId, 1, numbers), 201);
  return file.fileId;
}

/** An upload whose body stops half way until `finish`, over a socket of its own. */
async function halfUpload({ url }: Caller, uploads: string, key: string) {
  const before = new Set(existsSync(uploads) ? readdirSync(uploads) : []);
  const socket = connect(Number(url.port), "127.0.0.1");
  let reply = "";
  socket.on("data", (data) => (reply += data));
  socket.on("error", () => {});
  cleanups.push(() => socket.destroy());
  socket.write(
    `POST /api/drafts/${DRAFT}/files HTTP/1.1\r\nHost: ${url.host}\r\nOrigin: ${url.origin}\r\n` +
      `Idempotency-Key: ${key}\r\nX-File-Name: ${key}.txt\r\nContent-Type: text/plain\r\n` +
      `Content-Length: 10\r\nConnection: close\r\n\r\nhalf-`,
  );
  let name: string | undefined;
  await until(() => {
    name = existsSync(uploads)
      ? readdirSync(uploads).find((each) => each.endsWith(".partial") && !before.has(each))
      : undefined;
    return !!name && existsSync(join(uploads, name, "upload"))
      ? readFileSync(join(uploads, name, "upload"), "utf8") === "half-"
      : false;
  }, "the first half on disk");
  return {
    partial: join(uploads, name!),
    async finish() {
      socket.write("whole");
      await until(() => reply.includes("\r\n\r\n"), "the upload's answer");
      return Number(reply.split(" ")[1]);
    },
  };
}

/** Every path under `root` with its identity and content. */
const treeOf = (root: string): string[] =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return `${path} ${lstatSync(path).ino} ${entry.isFile() ? Bun.hash(readFileSync(path)) : ""}`;
    })
    .sort();

/** Read or change a server's records beside it. */
function records<T>(db: string, use: (db: Database) => T): T {
  const handle = new Database(db);
  try {
    handle.run("PRAGMA busy_timeout = 5000");
    return use(handle);
  } finally {
    handle.close();
  }
}
const rowsOf = (db: string, table = "attachment_files") =>
  records(db, (d) => (d.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
/** No draft lists the uploads any more, for longer than any of them is kept. */
const release = (db: string) =>
  records(db, (d) => {
    const at = Date.now() - ATTACHMENT_GRACE_MS - 60_000;
    d.run("DELETE FROM attachment_refs");
    d.run(
      "UPDATE attachment_files SET ever_referenced = 1, unreferenced_since = ?1, created_at = ?1",
      [at],
    );
  });

/** What nobody recorded: a user's own files, a directory another tool made, an old upload and a half one. */
function unowned(uploads: string) {
  const put = (path: string, body: string | Uint8Array) => {
    mkdirSync(join(uploads, path, ".."), { recursive: true });
    writeFileSync(join(uploads, path), body);
  };
  put("0d1c4b6e-7f1a-4c0b-9c55-3f1f6a1f0001/old-upload.txt", "Penelope's list\n");
  put("0d1c4b6e-7f1a-4c0b-9c55-3f1f6a1f0002/photo-001.jpg", jpeg("old hull"));
  put("0d1c4b6e-7f1a-4c0b-9c55-3f1f6a1f0002/photo-002.jpg", jpeg("old mast"));
  put("0d1c4b6e-7f1a-4c0b-9c55-3f1f6a1f0002/sheet-001.jpg", sheetJpeg([1, 2]));
  put("0d1c4b6e-7f1a-4c0b-9c55-3f1f6a1f0003/a.txt", "one");
  put("0d1c4b6e-7f1a-4c0b-9c55-3f1f6a1f0003/b.txt", "two");
  put(".0d1c4b6e-7f1a-4c0b-9c55-3f1f6a1f0004.partial/upload", "half");
  put("notes.md", "Mine.\n");
}

test("another server's uploads, photo sets and unfinished upload survive its boots and sweeps", async () => {
  const { brain, state, uploads } = repository("two"),
    first = await start(brain, state("first"));
  unowned(uploads);
  const original = await upload(first),
    set = await photoSet(first, 1, 2),
    half = await halfUpload(first, uploads, "half-sail"),
    before = treeOf(uploads);

  let second = await start(brain, state("second"));
  // Its own upload waits for its boot pass, so that pass is over here.
  const own = await upload(second, "second.txt", "Calypso's island\n");
  const others = () => treeOf(uploads).filter((line) => !line.includes(own.fileId));
  expect(others(), "BOOT_KEEPS_ANOTHERS").toEqual(before);
  expect(rowsOf(state("second")), "BOOT_ADOPTS_NOTHING").toBe(1);

  // A week later its own upload is due, and nothing else is.
  release(state("second"));
  second.sweep();
  await second.close();
  expect(treeOf(uploads), "SWEEP_KEEPS_ANOTHERS").toEqual(before);
  expect(rowsOf(state("second")), "OWN_UPLOAD_EXPIRES").toBe(0);

  second = await start(brain, state("second"));
  second.sweep();
  await second.close();
  expect(treeOf(uploads), "RESTART_KEEPS_ANOTHERS").toEqual(before);

  expect(await half.finish(), "UNFINISHED_UPLOAD_FINISHES").toBe(201);
  await answer(await putPhoto(first, set, 3), 201);
  await first.close();
  const again = await start(brain, state("first"));
  const read = await again.call(`/drafts/${DRAFT}`);
  const { files } = await answer<{ files: AttachmentFile[] }>(read, 200);
  expect(files.map((file) => file.fileId)).toContain(set);
  for (const path of [`${set}/photos/1`, `${set}/photos/3`, `${set}/sheets/1`])
    expect((await again.call(`/attachments/${path}`)).status, path).toBe(200);
  expect(readFileSync(join(uploads, original.fileId, "log.txt"), "utf8")).toBe(LOG);
}, 60_000);

test("its own unused uploads still expire and free their space, and anything put beside them stays", async () => {
  const { brain, state, uploads } = repository("own"),
    db = state("only");
  let server = await start(brain, db);
  const original = await upload(server),
    noted = await upload(server, "noted.txt", "Aeolus gave a bag of wind\n"),
    set = await photoSet(server, 1, 2);
  writeFileSync(join(uploads, noted.fileId, "my-note.txt"), "Mine.\n");
  writeFileSync(join(uploads, set, "photo-009.jpg"), jpeg("mine"));
  // Inside the window a restart and a sweep remove nothing.
  await server.close();
  server = await start(brain, db);
  server.sweep();
  await server.close();
  expect(existsSync(join(uploads, original.fileId, "log.txt")), "RETENTION_HOLDS").toBe(true);
  expect(existsSync(join(uploads, set, "photo-009.jpg")), "STRAY_STAYS").toBe(true);

  release(db);
  server = await start(brain, db);
  await server.close();
  expect(existsSync(join(uploads, original.fileId)), "OWN_ORIGINAL_EXPIRES").toBe(false);
  expect(readdirSync(join(uploads, noted.fileId)), "NOTE_STAYS").toEqual(["my-note.txt"]);
  expect(readdirSync(join(uploads, set)), "OWN_PHOTOS_EXPIRE").toEqual(["photo-009.jpg"]);
  expect(rowsOf(db), "SPACE_IS_FREED").toBe(0);
}, 60_000);

test("a copied state directory owns nothing its original made", async () => {
  const { root, brain, state, uploads } = repository("copy"),
    original = state("original");
  const first = await start(brain, original);
  const file = await upload(first),
    set = await photoSet(first, 1, 2);
  await first.close();
  cpSync(join(root, "original"), join(root, "copy"), { recursive: true });
  const before = treeOf(uploads),
    copy = await start(brain, state("copy"));

  // What a person asks of the copy changes its records, never the other's files.
  await answer(await copy.call(`/attachments/${set}/photos/2`, { method: "DELETE" }), 200);
  const replaced = await putSheet(copy, set, 1, [1], "another sheet");
  expect([replaced.status, ((await replaced.json()) as { error: string }).error]).toEqual([
    409,
    "ATTACHMENT_CHANGED",
  ]);
  expect(treeOf(uploads), "REQUESTS_KEEP_THE_ORIGINALS").toEqual(before);
  // Its record calls photo 2 deleted, which the sweep acts on without waiting for the set to expire.
  copy.sweep();
  await copy.close();
  expect(treeOf(uploads), "DELETED_PHOTO_SWEEP_KEEPS_THE_ORIGINALS").toEqual(before);
  release(state("copy"));
  const later = await start(brain, state("copy"));
  later.sweep();
  await later.close();
  expect(treeOf(uploads), "COPY_SWEEP_KEEPS_THE_ORIGINALS").toEqual(before);
  expect(rowsOf(state("copy")), "COPY_FORGETS_THEM").toBe(0);

  // The state that made them still removes them when they are due.
  release(original);
  await (await start(brain, original)).close();
  expect(existsSync(join(uploads, file.fileId))).toBe(false);
  expect(existsSync(join(uploads, set)), "ORIGINAL_STATE_REMOVES").toBe(false);
}, 60_000);

test("a killed server's half upload is removed by its own state's next boot, and a running one's is not", async () => {
  const { brain, state, uploads } = repository("killed"),
    db = state("shared");
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "fixtures/local-upload-server.ts"), brain, db],
    { stdout: "pipe", stderr: "inherit", cwd: import.meta.dir },
  );
  cleanups.push(async () => {
    child.kill("SIGKILL");
    await child.exited;
  });
  let out = "";
  void (async () => {
    for await (const chunk of child.stdout) out += new TextDecoder().decode(chunk);
  })();
  await until(() => /port \d+\n/.test(out), "the child's port", 20_000);
  const running = caller(new URL(`http://127.0.0.1:${/port (\d+)/.exec(out)![1]}`));
  const half = await halfUpload(running, uploads, "half-oar");
  // A crash between publishing the file and recording it leaves a directory without a row.
  const lost = await upload(running, "lost.txt", "Scylla took six\n");

  // A second server on the same state, while the first still receives.
  await (await start(brain, db)).close();
  expect(existsSync(join(half.partial, "upload")), "LIVE_HALF_KEPT").toBe(true);
  expect(rowsOf(db, "attachment_reservations"), "LIVE_RESERVATION_KEPT").toBe(1);

  child.kill("SIGKILL");
  await child.exited;
  for (const table of ["attachment_refs", "attachment_receipts", "attachment_files"])
    records(db, (d) => d.run(`DELETE FROM ${table} WHERE file_id = ?`, [lost.fileId]));
  // Another state's boot leaves both.
  await (await start(brain, state("other"))).close();
  expect(existsSync(join(half.partial, "upload")), "ANOTHER_STATE_KEEPS_HALF").toBe(true);
  expect(rowsOf(state("other"))).toBe(0);

  await (await start(brain, db)).close();
  expect(existsSync(half.partial), "DEAD_HALF_REMOVED").toBe(false);
  expect(rowsOf(db, "attachment_reservations"), "DEAD_RESERVATION_DROPPED").toBe(0);
  expect(existsSync(join(uploads, lost.fileId, "lost.txt"))).toBe(true);
  expect(rowsOf(db), "LOST_UPLOAD_ADOPTED").toBe(1);
  release(db);
  await (await start(brain, db)).close();
  expect(existsSync(join(uploads, lost.fileId)), "LOST_UPLOAD_EXPIRES").toBe(false);
}, 90_000);

test("an untrusted server changes none of it", async () => {
  const { brain, state, uploads } = repository("untrusted");
  unowned(uploads);
  const first = await start(brain, state("first"));
  await upload(first);
  const half = await halfUpload(first, uploads, "half-rope"),
    before = treeOf(brain);
  const visitor = await start(brain, state("visitor"), false);
  visitor.sweep();
  await visitor.close();
  expect(treeOf(brain), "UNTRUSTED_CHANGES_NOTHING").toEqual(before);
  expect(await half.finish()).toBe(201);
}, 60_000);

test("a trusted local boot keeps an old index beside the documents", async () => {
  const { brain, state } = repository("index");
  writeFileSync(join(brain, "brain.db"), "an index the user's own older tool made");
  await (await start(brain, state("first"))).close();
  expect(existsSync(join(brain, "brain.db")), "OLD_INDEX_KEPT").toBe(true);
}, 60_000);

test("hosted control: a hosted boot still adopts an unknown upload and removes a half one", async () => {
  let uploads = "";
  const hosted = await httpContractApp({
    prepareBrain: (brain) => unowned((uploads = join(brain, ATTACHMENT_DIR))),
    env: {
      AUTH_MODE: "password",
      BRAIN_UI_PASSWORD_HASH: "unused-fixture-hash",
      COOKIE_SECRET: "local-uploads-fixture-secret-0123456789",
      BRAIN_UI_ALLOW_LOOPBACK_ORIGIN: "1",
    },
  });
  cleanups.push(() => hosted.close());
  const adopted = () =>
    (
      hosted.app.db.query("SELECT file_id FROM attachment_files ORDER BY file_id").all() as {
        file_id: string;
      }[]
    ).map((row) => row.file_id.slice(-4));
  await until(() => adopted().length === 2, "the hosted boot pass");
  expect(adopted()).toEqual(["0001", "0002"]);
  expect(existsSync(join(uploads, ".0d1c4b6e-7f1a-4c0b-9c55-3f1f6a1f0004.partial"))).toBe(false);
  await until(
    () => !existsSync(join(uploads, "0d1c4b6e-7f1a-4c0b-9c55-3f1f6a1f0002/sheet-001.jpg")),
    "the hosted pass over the photo set",
  );
}, 60_000);
