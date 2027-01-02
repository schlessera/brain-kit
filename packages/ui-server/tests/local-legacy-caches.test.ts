/**
 * Generated-text caches an earlier release left in the brain root (#3138). Any
 * index moves them into `.brain-cache/` and deletes them, so a trusted local
 * server starts none while they are there: not at boot, not for its owner's
 * requests and not after its own writes. Only a command the developer runs
 * moves them. Real servers, the real `brain` command, Odysseus fixtures only.
 */
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import { PROVIDER_CACHE_FILES } from "@schlessera/brain-host-runtime/internal";

import { BRAIN_BIN, cleanup, makeTempBrain, runCli } from "../../core/tests/cli-harness";
import { until } from "../../../tests/helpers/until";
import { createApp } from "../src/app";
import {
  boundaryPlanner,
  createBrainApplication,
  type BrainApplicationIndexOutcome,
} from "../src/brain/application";
import { createBrainClient } from "../src/brain/client";
import { createHostBoundary, type HostBoundary } from "../src/brain/host-boundary";
import { createIndexBatch } from "../src/brain/index-batch";
import { setCoreModuleLoaderForTesting } from "../src/core-peer";
import { createUiDb } from "../src/db/client";
import { createInboxAction } from "../src/inbox/actions";
import { createInboxStore } from "../src/inbox/store";
import { indexReadBarrier } from "../src/routes/index-barrier";
import { createFixtureApp } from "./helpers/native-app-fixture";
import { installNativeBrainClientFixtures } from "./helpers/native-brain-client-fixture";
import { testServerConfig } from "./helpers/test-config";

const { createFixtureBrainClient } = installNativeBrainClientFixtures();
const CACHES = [".context-cache.jsonl", ".asset-cache.jsonl"];
const HELD =
  "not run, because an index would move .context-cache.jsonl and .asset-cache.jsonl into .brain-cache/; " +
  "run `brain index` in the repository yourself to allow that";

let scratch: string;
const savedEnv = new Map<string, string | undefined>();
const cleanups: (() => unknown)[] = [];
beforeAll(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-caches-")));
  for (const [name, value] of Object.entries({
    CLAUDE_CONFIG_DIR: join(scratch, "claude"),
    PI_CODING_AGENT_DIR: join(scratch, "pi"),
  })) {
    savedEnv.set(name, process.env[name]);
    process.env[name] = value;
  }
});
afterEach(async () => {
  setCoreModuleLoaderForTesting(null);
  for (const clean of cleanups.splice(0).reverse()) await clean();
});
afterAll(() => {
  for (const [name, value] of savedEnv)
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  rmSync(scratch, { recursive: true, force: true });
});

const text = (name: string) => `${JSON.stringify({ k: `ab:${name}`, v: "A raft at sea" })}\n`;

/** An indexed brain with both legacy caches, unless told otherwise. */
async function repository({ caches = true } = {}) {
  const brain = makeTempBrain();
  cleanups.push(() => cleanup(brain));
  Bun.spawnSync(["git", "init", "-q", brain]);
  writeFileSync(join(brain, ".gitignore"), "/.brain/\n/.brain-index/\n/.brain-ui/\n");
  // What the server runs in a brain that has not installed the package.
  mkdirSync(join(brain, "scripts"));
  writeFileSync(join(brain, "scripts/brain-cli.ts"), `import ${JSON.stringify(BRAIN_BIN)};\n`);
  expect((await runCli(brain, ["index"])).code).toBe(0);
  const write = () => {
    for (const name of CACHES) writeFileSync(join(brain, name), text(name));
  };
  if (caches) write();
  return {
    brain,
    db: join(mkdtempSync(join(scratch, "state-")), "ui.db"),
    write,
    /** Each legacy file's text, or null once it is gone. */
    held: () =>
      CACHES.map((name) =>
        existsSync(join(brain, name)) ? readFileSync(join(brain, name), "utf8") : null,
      ),
    migrated: () => existsSync(join(brain, ".brain-cache")),
    async finds(word: string) {
      const { stdout } = await runCli(brain, ["search", word, "--mode", "fts", "--json"]);
      return stdout.includes(word);
    },
  };
}
type Repository = Awaited<ReturnType<typeof repository>>;
const KEPT = CACHES.map(text);

async function start({ brain, db }: Repository, mode: "local" | "hosted" = "local") {
  const lines: string[] = [];
  const spies = (["log", "warn", "error"] as const).map((level) =>
    spyOn(console, level).mockImplementation((...args) => void lines.push(args.join(" "))),
  );
  cleanups.push(() => spies.forEach((spy) => spy.mockRestore()));
  const app =
    mode === "hosted"
      ? await createFixtureApp({ config: testServerConfig({ brain, db }) })
      : await createApp({
          config: testServerConfig(
            { brain, db },
            { BRAIN_UI_MODE: "local", BRAIN_UI_LOCAL_TRUST: brain },
          ),
        });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, bun) => app.fetch(request, { server: bun }),
    websocket: app.websocket,
  });
  let closed: Promise<void> | undefined;
  const close = () => (closed ??= (server.stop(true), app.close()));
  cleanups.push(close);
  return {
    lines,
    /** What indexes an approved change on this server. */
    planner: app.wsHost.applicationPlanner!,
    /** Ends after the boot's own index run, if there was one. */
    close,
    async ask(path: string, body?: unknown) {
      const response = await fetch(new URL(`/api${path}`, server.url), {
        method: body === undefined ? "GET" : "POST",
        headers: { Origin: server.url.origin, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.text() };
    },
  };
}

test("the names here are the ones an index moves", () => {
  expect([...PROVIDER_CACHE_FILES].sort()).toEqual([...CACHES].sort());
});

test("a trusted boot leaves both files as they are, and says so", async () => {
  const repo = await repository(),
    server = await start(repo);
  expect((await server.ask("/brain/search?q=raft")).status, "SEARCH_STAYS").toBe(200);
  await server.close();
  expect(repo.held(), "BOOT_KEEPS_CACHES").toEqual(KEPT);
  expect(repo.migrated(), "BOOT_WRITES_NO_NEW_CACHE").toBe(false);
  expect(server.lines.join("\n"), "BOOT_NAMES_THE_REMEDY").toContain(
    `the search index is not updated: ${HELD}`,
  );
});

test("a hosted boot still starts the index that moves them", async () => {
  const repo = await repository(),
    server = await start(repo, "hosted");
  // The index runs in the server's isolated worker, which publishes both moves together.
  await until(
    () => repo.migrated() && repo.held().every((value) => value === null),
    () => `HOSTED_BOOT_MIGRATES: ${server.lines.join("\n")}`,
    20_000,
  );
  expect(server.lines.join("\n"), "HOSTED_IS_NOT_HELD").not.toContain("not run, because");
}, 60_000);

test("a hosted server's own index command still moves them", async () => {
  const repo = await repository();
  // As a hosted server makes it: with a native manager, so it runs in the isolated worker.
  await createFixtureBrainClient({ brainPath: repo.brain }).index();
  expect(repo.held(), "HOSTED_INDEX_MIGRATES").toEqual([null, null]);
  expect(repo.migrated()).toBe(true);
}, 60_000);

test("the server refuses each of its own commands that would index, until the developer moves them", async () => {
  const repo = await repository(),
    { ask } = await start(repo);
  const refused = async (name: string, path: string, body: unknown) => {
    const answer = await ask(path, body);
    expect(repo.held(), `${name}_KEEPS_CACHES`).toEqual(KEPT);
    expect(repo.migrated(), `${name}_WRITES_NO_NEW_CACHE`).toBe(false);
    return answer;
  };
  const index = await refused("INDEX", "/brain/index", {});
  expect(index.status, "INDEX_REFUSED").toBe(500);
  expect(JSON.parse(index.body).error, "INDEX_NAMES_THE_REMEDY").toBe(HELD);

  const capture = { content: "Elpenor mends the sails", type: "note", title: "Sailmaker" };
  const add = await refused("ADD", "/brain/add", capture);
  expect(JSON.parse(add.body).error, "ADD_NAMES_THE_REMEDY").toBe(HELD);
  expect((await repo.finds("Elpenor")) || false, "ADD_WROTE_NOTHING").toBe(false);

  expect(
    (await refused("HYGIENE", "/hygiene/review", { operation: "start" })).status,
    "HYGIENE_REFUSED",
  ).toBe(500);

  // The developer moves them; the running server works again without a restart.
  expect((await runCli(repo.brain, ["index"])).code).toBe(0);
  expect(repo.held(), "BY_HAND_MOVES").toEqual([null, null]);
  expect(await ask("/brain/index", {}), "INDEX_WORKS_AGAIN").toMatchObject({ status: 200 });
  expect(await ask("/brain/add", capture), "ADD_WORKS_AGAIN").toMatchObject({ status: 200 });
  expect(await repo.finds("Elpenor")).toBe(true);
  expect(await ask("/hygiene/review", { operation: "start" })).toMatchObject({ status: 200 });

  // A file that arrives while the server runs, as a pull brings it, holds it again.
  repo.write();
  expect((await ask("/brain/index", {})).status, "ARRIVED_REFUSED").toBe(500);
  expect(repo.held(), "ARRIVED_KEEPS_CACHES").toEqual(KEPT);
}, 120_000);

test("reading the hygiene list indexes nothing, so it is not refused", async () => {
  const repo = await repository(),
    // As a trusted local server makes it.
    client = createBrainClient({
      brainPath: repo.brain,
      boundary: createHostBoundary({ brainPath: repo.brain, exec: {}, local: { require() {} } }),
      keepLegacyCaches: true,
    });
  expect(await client.hygiene!(["list"]), "LIST_STAYS").toHaveProperty("entries");
  expect(repo.held()).toEqual(KEPT);
});

test("a start with an interrupted hygiene check keeps them and still serves", async () => {
  const repo = await repository({ caches: false });
  writeFileSync(
    join(repo.brain, "notes/argos.md"),
    "---\ntype: note\ntitle: Argos\n---\n\n[Lost](../projects/nowhere.md)\n",
  );
  const { stdout } = await runCli(repo.brain, ["hygiene", "--json", "next"]),
    { finding } = JSON.parse(stdout) as { finding: { id: string; fingerprint: string } };
  expect(finding, stdout).toBeTruthy();
  repo.write();
  const ui = createUiDb(repo.db),
    at = Date.now(),
    effect = {
      kind: "hygiene" as const,
      operation: "check" as const,
      findingId: finding.id,
      fingerprint: finding.fingerprint,
    };
  createInboxStore(ui).openReviewThread("hygiene-review");
  createInboxAction(
    ui,
    {
      id: "hygiene-argos",
      dedupKey: "hygiene-argos",
      threadId: "hygiene-review",
      queue: "actions",
      type: "choose",
      status: "pending",
      version: 1,
      createdAt: at,
      updatedAt: at,
      expiresAt: Number.MAX_SAFE_INTEGER,
      payload: { title: "Look again", detail: "notes/argos.md" },
      hygiene: { findingId: finding.id, fingerprint: finding.fingerprint, finding },
      options: [{ id: "check", label: "Look again", effect }],
    },
    [],
    { now: at, hygiene: true },
  );
  ui.run(
    "INSERT INTO hygiene_effect_attempts (id, item_id, principal_id, request_json, effect_json, status) VALUES ('attempt', 'hygiene-argos', 'p', '{}', ?, 'started')",
    [JSON.stringify(effect)],
  );
  const status = () =>
    ui.query("SELECT status FROM hygiene_effect_attempts").values().flat() as string[];
  cleanups.push(() => ui.close());

  const first = await start(repo);
  expect((await first.ask("/brain/search?q=raft")).status, "STARTS_AND_SERVES").toBe(200);
  expect(first.lines.join("\n"), "SAYS_THE_CHECK_WAITS").toContain(
    `an interrupted hygiene check waits for the next start: ${HELD}`,
  );
  expect(repo.held(), "RECOVERY_KEEPS_CACHES").toEqual(KEPT);
  expect(status(), "CHECK_STAYS_OPEN").toEqual(["started"]);
  await first.close();

  await runCli(repo.brain, ["index"]);
  await start(repo);
  expect(status(), "NEXT_START_FINISHES_IT").toEqual(["finished"]);
}, 120_000);

test("an approved change is still indexed, without touching a cache", async () => {
  const repo = await repository();
  mkdirSync(join(repo.brain, ".brain-cache"));
  // Lines no document reaches: an ordinary index drops them.
  const own = join(repo.brain, ".brain-cache/contexts.jsonl");
  writeFileSync(own, text("contexts"));
  writeFileSync(
    join(repo.brain, "notes/sailmaker.md"),
    "---\ntype: note\ntitle: Sailmaker\n---\n\nPolytropos mends the sails.\n",
  );
  const boundary = { isolated: () => false } as HostBoundary;
  // The one a trusted local server gives its turns.
  const { planner } = await start(repo);
  // Both the changed path alone and the complete run it falls back to.
  for (const paths of [["notes/sailmaker.md"], undefined]) {
    await planner.index(repo.brain, undefined, paths);
    expect(repo.held(), "APPLICATION_KEEPS_CACHES").toEqual(KEPT);
    expect(readFileSync(own, "utf8"), "APPLICATION_KEEPS_OWN_CACHE").toBe(text("contexts"));
  }
  expect(await repo.finds("Polytropos"), "APPLICATION_IS_INDEXED").toBe(true);
  await boundaryPlanner(boundary).index(repo.brain, undefined);
  expect(repo.held(), "HOSTED_APPLICATION_MIGRATES").toEqual([null, null]);
});

/**
 * The installed core as a release without `indexBrainKeepingCaches` offers it.
 * Its `indexBrain` is the real one: called, it would move the files.
 */
function olderCore() {
  const require = createRequire(import.meta.url);
  const { indexBrainKeepingCaches: _, ...entry } =
    require("@schlessera/brain/host") as typeof import("@schlessera/brain/host");
  const ran: string[] = [];
  setCoreModuleLoaderForTesting(() => ({
    resolve: (specifier) => realpathSync(require.resolve(specifier)),
    load: (specifier) =>
      specifier === "@schlessera/brain/host"
        ? {
            ...entry,
            indexBrain: (...args: Parameters<typeof entry.indexBrain>) => {
              ran.push("indexBrain");
              return entry.indexBrain(...args);
            },
          }
        : require(specifier),
  }));
  return ran;
}

test("a core that cannot keep the caches saves an approved change, indexes nothing and says why", async () => {
  const repo = await repository(),
    boundary = { isolated: () => false } as HostBoundary,
    planner = boundaryPlanner(boundary, { keepCaches: true }),
    indexBatch = createIndexBatch({
      index: (paths) => planner.index(repo.brain, undefined, paths),
    }),
    outcomes: BrainApplicationIndexOutcome[] = [],
    path = "notes/sailmaker.md";
  const apply = createBrainApplication({
    root: repo.brain,
    planner,
    indexBatch,
    principalId: "odysseus",
    turnId: "turn-aeaea",
    signal: new AbortController().signal,
    isAuthorized: () => true,
    policy: { autoAllowed: ["write"], available: ["write"], lock: createKeyedLock() },
    approve: async () => true,
    record: () => "record-aeaea",
    recordIndex: (outcome) => outcomes.push(outcome),
  });
  const ran = olderCore();
  const saved = await apply({
    principalId: "odysseus",
    turnId: "turn-aeaea",
    input: {
      operation: "write",
      path,
      content: "---\ntype: note\ntitle: Sailmaker\n---\n\nPolytropos mends the sails.\n",
      expectedBaseHash: null,
    },
  });
  expect(saved.ok, "CHANGE_IS_SAVED").toBe(true);
  expect(readFileSync(join(repo.brain, path), "utf8")).toContain("Polytropos");

  // Every index reader waits for the change, so the owner's search says why it cannot.
  const app = new Hono().use(indexReadBarrier(indexBatch)).get("/", (c) => c.text("stale"));
  const search = await app.request("/");
  expect(search.status, "NO_STALE_SEARCH").toBe(503);
  const { version } = createRequire(import.meta.url)("@schlessera/brain/package.json");
  const cause =
    `index update not run: @schlessera/brain/host >=0.46.0 <1.0.0 unavailable (operation_missing: ${version} is installed); ` +
    "install the matching @schlessera/brain and restart the server";
  expect(((await search.json()) as { error: string }).error, "SEARCH_NAMES_THE_CAUSE").toContain(
    cause,
  );
  expect(outcomes, "RECORD_NAMES_THE_CAUSE").toMatchObject([
    { applicationId: "record-aeaea", indexed: false, indexError: cause },
  ]);
  await expect(planner.index(repo.brain, undefined), "COMPLETE_RUN_REFUSED").rejects.toThrow(
    "operation_missing",
  );
  expect(ran, "NEVER_FALLS_BACK").toEqual([]);
  expect(repo.held(), "OLDER_CORE_KEEPS_CACHES").toEqual(KEPT);
  expect(repo.migrated()).toBe(false);

  // The same core still serves what it has: a plan here, and a hosted server's own index.
  const plan = await planner.planAdd(
    repo.brain,
    { content: "Elpenor counts the oars", type: "note", title: "Oars" },
    () => null,
    new AbortController().signal,
  );
  expect(plan.content, "PLANNING_STAYS").toContain("Elpenor");
  expect(repo.held(), "PLANNING_KEEPS_CACHES").toEqual(KEPT);

  // With a core that has the operation, the waiting change is indexed, and the files stay.
  setCoreModuleLoaderForTesting(null);
  await indexBatch.barrier();
  expect(await repo.finds("Polytropos"), "THEN_IT_IS_INDEXED").toBe(true);
  expect(repo.held(), "THEN_STILL_KEPT").toEqual(KEPT);

  const hosted = olderCore();
  await boundaryPlanner(boundary).index(repo.brain, undefined);
  expect(hosted, "HOSTED_USES_INDEX_BRAIN").toEqual(["indexBrain"]);
  expect(repo.held(), "HOSTED_STILL_MIGRATES").toEqual([null, null]);
});

test("without such a file a trusted local server indexes as before", async () => {
  const repo = await repository({ caches: false }),
    { ask, lines } = await start(repo);
  writeFileSync(
    join(repo.brain, "notes/sailmaker.md"),
    "---\ntype: note\ntitle: Sailmaker\n---\n\nPolytropos mends the sails.\n",
  );
  expect((await ask("/brain/index", {})).status, "ORDINARY_INDEX_RUNS").toBe(200);
  expect(await repo.finds("Polytropos")).toBe(true);
  expect(lines.join("\n")).not.toContain("not run, because");
});
