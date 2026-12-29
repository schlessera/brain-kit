import { expect, test } from "bun:test";
import { git } from "../../core/tests/git-fixture";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { generateSignedCookie } from "hono/cookie";
import { watchdogMs } from "../../../scripts/test-deadlines.ts";
import { httpContractApp } from "./helpers/http-contract-app.js";
import { createPrincipal } from "../src/db/principals.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { createUiDb } from "../src/db/client.js";
import { createWriterGate } from "../src/brain/writer-gate.js";
import { seedServingDb } from "./helpers/serving-seed.js";

const SECRET = "odysseus-code-history-cookie-secret-0123456789";
/** The default per-command maintenance allowance; this test's budget holds two. */
const MAINTENANCE_ALLOWANCE = 256 * 1024 * 1024;
const APP = {
  env: {
    AUTH_MODE: "password",
    BRAIN_UI_PASSWORD_HASH: "fixture-unused",
    COOKIE_SECRET: SECRET,
    // Room for one background maintenance command beside the journal's: the
    // boot renderer warm-up's `brain module list` can still hold its
    // allowance when the turn begins on a loaded host, and the budget's busy
    // refusal is not what this test is about (#6472).
    BRAIN_UI_MAINTENANCE_TEMP_BYTES: String(MAINTENANCE_ALLOWANCE),
    BRAIN_UI_MAINTENANCE_TEMP_BUDGET_BYTES: String(2 * MAINTENANCE_ALLOWANCE),
  },
};
type App = Awaited<ReturnType<typeof httpContractApp>>;
/** A signed-in owner and one completed turn, "sail", that changed the argo checkout. */
async function sailed(f: App) {
  const owner = seedServingDb(f.app.db, (seeding) =>
    createPrincipal(seeding, { authMethod: "password", label: "Odysseus", ttlSeconds: 3600 }),
  );
  const cookie = (await generateSignedCookie("brain_ui_session", owner.id, SECRET)).split(";")[0]!;
  // Inline on the app connection (no writer), so the stub commits within the seed.
  seedServingDb(f.app.db, (db) => {
    void createSessionCatalog(() => db).persistSessionStub(
      "fixture-session",
      "Ithaca",
      "fixture",
      "fixture",
      owner.id,
    );
  });
  expect(
    f.app.db.query("SELECT id FROM sessions WHERE id = 'fixture-session'").get(),
    "FIXTURE_SESSION_SEEDED",
  ).toEqual({ id: "fixture-session" });
  const checkout = join(f.brainPath, "workspaces", "argo");
  mkdirSync(checkout, { recursive: true });
  git(checkout, "init", "-q", "-b", "main");
  writeFileSync(join(checkout, "chart.md"), "Ithaca\n");
  git(checkout, "add", ".");
  git(checkout, "commit", "-qm", "Set sail");
  const journal = f.app.wsHost.journal!;
  await journal.begin(
    "sail",
    {
      sessionId: "fixture-session",
      actor: "interactive",
      profile: "governed",
      model: null,
      policyHash: null,
      workspaceReadOnly: false,
      workspacesWritable: true,
    },
    () => {},
  );
  writeFileSync(join(checkout, "chart.md"), "Scheria\n");
  writeFileSync(join(checkout, "raft.md"), "The raft\n");
  await journal.finish("sail");
  const base = "/api/sessions/fixture-session/turns/sail/journal/code";
  const post = (id: string) =>
    f.fetch(`${base}/revert`, {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/json",
        host: "localhost",
        origin: "http://localhost",
      },
      body: JSON.stringify({ id, checkout: "workspaces/argo" }),
    });
  return { base, checkout, cookie, post };
}

test("mounted owner code revert restores files, preserves later work on retry and shows fresh conflicts", async () => {
  const f = await httpContractApp(APP);
  try {
    const { base, checkout, cookie, post } = await sailed(f);
    const id = crypto.randomUUID(),
      response = await post(id);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json(), "MOUNTED_CODE_REVERT_EXECUTES_REAL_STAGE").toMatchObject({
      id,
      status: "restored",
    });
    expect(readFileSync(join(checkout, "chart.md"), "utf8")).toBe("Ithaca\n");
    expect(existsSync(join(checkout, "raft.md"))).toBe(false);
    writeFileSync(join(checkout, "chart.md"), "Later owner edit\n");
    expect(await (await post(id)).json(), "REPEATED_CODE_ID_READS_ORIGINAL_RESULT").toMatchObject({
      id,
      status: "restored",
    });
    expect(
      readFileSync(join(checkout, "chart.md"), "utf8"),
      "RETRY_NEVER_REPLAYS_FILESYSTEM_EFFECT",
    ).toBe("Later owner edit\n");
    const conflict = await post(crypto.randomUUID());
    expect(conflict.status).toBe(200);
    expect(await conflict.json(), "FRESH_CONFLICT_INCLUDES_CURRENT_DIFF").toMatchObject({
      status: "conflict",
      currentPreview: { inline: true, diff: expect.stringContaining("Later owner edit") },
    });
    const read = await f.fetch(`${base}/revert/${id}`, { headers: { cookie } });
    expect(await read.json()).toMatchObject({ id, status: "restored" });
    const unauthenticated = await f.fetch(`${base}/revert`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: crypto.randomUUID(), checkout: "workspaces/argo" }),
    });
    expect(unauthenticated.status, "CODE_REVERT_REQUIRES_AUTHENTICATED_OWNER").toBe(401);
  } finally {
    await f.close();
  }
});

test("closing the app ends a code revert that waits for another process's turn", async () => {
  const f = await httpContractApp(APP),
    // The peer's own database connection, as a second server process has.
    peer = createUiDb(join(f.brainPath, "..", "ui.db")),
    gate = createWriterGate(peer, f.brainPath);
  let closed = false;
  const turn = await gate.acquire("shared", "a peer's running turn");
  try {
    const { base, checkout, cookie, post } = await sailed(f),
      id = crypto.randomUUID(),
      answer = Promise.resolve(post(id)).then((response) => response.status);
    const read = async () =>
      (await f.fetch(`${base}/revert/${id}`, { headers: { cookie } })).json();
    const until = Date.now() + watchdogMs(10_000);
    while (!JSON.stringify(await read()).includes("waiting to start") && Date.now() < until)
      await Bun.sleep(5);
    expect(await read(), "THE_REVERT_WAITS_FOR_THE_PEER").toMatchObject({ id, status: "unknown" });
    // The peer keeps its turn: only the close itself can end this wait.
    const closing = f.app.close().then(() => {
      closed = true;
    });
    await Promise.race([closing, Bun.sleep(watchdogMs(15_000))]);
    expect(closed, "CLOSE_NEVER_WAITS_FOR_A_PEERS_TURN").toBe(true);
    expect(await answer, "THE_WAITING_REQUEST_IS_REFUSED").toBeGreaterThanOrEqual(400);
    expect(readFileSync(join(checkout, "chart.md"), "utf8"), "NOTHING_WAS_RESTORED").toBe(
      "Scheria\n",
    );
  } finally {
    await turn.release();
    await gate.settled();
    peer.close();
    await f.close();
  }
});
