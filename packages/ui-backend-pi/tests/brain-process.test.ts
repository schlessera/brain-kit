/**
 * The children behind pi's brain reads (#1398), through the real tools, the
 * real `brain` CLI and the real `brain mcp`: what each read starts and with
 * which environment, how a refused index, a failure, an abort and a close end,
 * and that no read tool ever creates or changes an index. Keyless.
 */
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

import { indexDbPath } from "@schlessera/brain-common/internal/index-location";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";

import { until } from "../../../tests/helpers/until";
import { createBrainAccess, type BrainAccess } from "../src/brain-access";
import { createBrainTools, toolLockFromKeyed } from "../src/tools";
import { createTurnContext, type TurnContext } from "../src/turn-context";
import { makeIndexedBrain, resultText, type TempBrain } from "./helpers";

const RAFT =
  '---\ntype: note\ntitle: "Raft"\ncreated: 2026-07-01\nupdated: 2026-07-12\ntags: [voyage]\nstatus: active\nrelevance: primary\n---\n\n## Build\n\nTimber from Calypso\'s grove, see [[notes/scheria]].\n\n## Launch\n\nSeventeen days to Scheria.\n';
const SCHERIA =
  '---\ntype: note\ntitle: "Scheria"\ncreated: 2026-07-01\nupdated: 2026-07-10\ntags: [voyage]\nstatus: active\nrelevance: primary\n---\n\nThe Phaeacians lend a ship.\n';

let brain: TempBrain;
const opened: BrainAccess[] = [];
const temps: string[] = [];

beforeAll(async () => {
  brain = await makeIndexedBrain({ "notes/raft.md": RAFT, "notes/scheria.md": SCHERIA });
});
afterAll(() => brain.cleanup());
afterEach(async () => {
  await Promise.all(opened.splice(0).map((access) => access.close()));
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-brain-process-"));
  temps.push(dir);
  return dir;
}

/**
 * Records each child's pid, program, command and environment, then runs `body`
 * (by default the child itself). `"$@"` in it is the command the backend sent.
 */
function recorder(body = 'exec "$@"') {
  const dir = temp();
  const wrapper = join(dir, "wrapper.sh");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nenv > '${dir}/env'\nbun=$1 cli=$2\nshift 2\n` +
      `printf '%s\\n' "$bun $cli" >> '${dir}/programs'\n` +
      `printf '%s %s\\n' "$$" "$*" >> '${dir}/log'\n` +
      body.replace('"$@"', '"$bun" "$cli" "$@"') +
      "\n",
  );
  chmodSync(wrapper, 0o755);
  const lines = () =>
    existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf-8").trim().split("\n") : [];
  return {
    wrapper,
    commands: () => lines().map((line) => line.slice(line.indexOf(" ") + 1)),
    pids: () => lines().map((line) => Number(line.split(" ")[0])),
    programs: () => readFileSync(join(dir, "programs"), "utf-8").trim().split("\n"),
    env: () => readFileSync(join(dir, "env"), "utf-8"),
  };
}

function roster(
  options: { root?: string; wrapper?: string; admittedEnv?: string[]; turn?: TurnContext } = {},
): Record<string, (params: Record<string, unknown>, signal?: AbortSignal) => Promise<string>> {
  const access = createBrainAccess(options.root ?? brain.root, {
    exec: options.wrapper ? { wrapper: options.wrapper } : {},
    admittedEnv: options.admittedEnv,
  });
  opened.push(access);
  const tools = createBrainTools({
    brain: access,
    turn: options.turn ?? createTurnContext(),
    lock: toolLockFromKeyed(createKeyedLock()),
  });
  return Object.fromEntries(
    tools.map((tool) => [
      tool.name,
      async (params, signal) =>
        resultText(await tool.execute("odysseus", params as never, signal, undefined, {} as never)),
    ]),
  );
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
describe("what each read starts", () => {
  test("search and document parts are one command each; listing and graph start none", async () => {
    const seen = recorder();
    const tools = roster(seen);
    const found = await tools.brain_search!({ query: "Calypso", tag: "voyage", limit: 3 });
    expect(found).toContain("- notes/raft.md — Raft [note]");
    expect(found, "KEYLESS_SEARCH_SAYS_SO").toContain("> vector search unavailable");
    expect(await tools.brain_search!({ query: "days", mode: "grep" })).toContain(
      "notes/raft.md:17:Seventeen days to Scheria.",
    );
    expect(await tools.brain_read!({ path: "notes/raft.md", section: "Launch" })).toBe(
      "## Launch\n\nSeventeen days to Scheria.\n",
    );
    expect(
      JSON.parse(await tools.brain_read_many!({ requests: [{ path: "notes/raft.md" }] })).items[0]
        .content,
    ).toBe(RAFT);
    const commands = [
      "search --json --limit 3 --tag voyage -- Calypso",
      "search --json --limit 10 --mode grep -- days",
      "read --human --section Launch -- notes/raft.md",
      "read-many --stdin --json",
    ];
    expect(seen.commands()).toEqual(commands);

    expect(await tools.brain_read!({ path: "notes/raft.md" })).toBe(RAFT);
    expect(JSON.parse(await tools.brain_list!({ tag: "voyage" })).documents).toHaveLength(2);
    expect(JSON.parse(await tools.brain_graph!({ path: "notes/raft.md" })).edges).toEqual([
      { source: "notes/raft.md", target: "notes/scheria.md", resolved: true },
    ]);
    expect(seen.commands(), "PUBLIC_QUERIES_START_NO_CHILD").toEqual(commands);
  });

  test("context calls share one MCP server, concurrent ones included", async () => {
    const seen = recorder();
    const { brain_context } = roster(seen);
    const [first, second] = await Promise.all([
      brain_context!({ query: "Calypso" }),
      brain_context!({ query: "Phaeacians" }),
    ]);
    expect(first).toContain("(notes/raft.md)");
    expect(second).toContain("(notes/scheria.md)");
    expect(await brain_context!({ query: "Scheria" })).toContain("(notes/scheria.md)");
    expect(seen.commands(), "ONE_SERVER_PER_ACCESS").toEqual(["mcp"]);
  });

  test("a child runs core from its source, built or not", async () => {
    const seen = recorder();
    const tools = roster(seen);
    await tools.brain_search!({ query: "Calypso" });
    await tools.brain_context!({ query: "Calypso" });
    // The build may be missing here, or older than the source this process loaded.
    const source = resolve(import.meta.dir, "../../core/src/cli/brain.ts");
    expect(seen.programs(), "CHILD_AND_PARENT_RUN_ONE_CORE").toEqual(
      Array(2).fill(`${process.execPath} ${source}`),
    );
  });

  test("a child gets the tool environment, not this process's", async () => {
    const seen = recorder();
    process.env.POLYPHEMUS_SECRET = "nobody";
    process.env.BRAIN_WORKER_CONFIG_ROOT = "/nonexistent/config";
    try {
      await roster(seen).brain_search!({ query: "Calypso" });
    } finally {
      delete process.env.POLYPHEMUS_SECRET;
      delete process.env.BRAIN_WORKER_CONFIG_ROOT;
    }
    expect(seen.env()).toContain(`BRAIN_ROOT=${brain.root}\n`);
    // A strict turn's data tree finds its frozen configuration through this one.
    expect(seen.env()).toContain("BRAIN_WORKER_CONFIG_ROOT=/nonexistent/config\n");
    expect(seen.env(), "UNLISTED_NAMES_STAY_HERE").not.toContain("POLYPHEMUS");
  });

  test("a child gets the names its worker's launcher admitted, except a host-only one", async () => {
    const seen = recorder();
    process.env.ODYSSEY_EMBED_KEY = "moly";
    process.env.APIFY_TOKEN = "host-only";
    try {
      const tools = roster({ ...seen, admittedEnv: ["ODYSSEY_EMBED_KEY", "APIFY_TOKEN"] });
      await tools.brain_search!({ query: "Calypso" });
      expect(seen.env(), "ADMITTED_NAME_REACHES_COMMAND").toContain("ODYSSEY_EMBED_KEY=moly\n");
      expect(seen.env(), "HOST_ONLY_NAME_IS_NOT_ADMISSIBLE").not.toContain("APIFY_TOKEN");
      await tools.brain_context!({ query: "Calypso" });
      expect(seen.env(), "ADMITTED_NAME_REACHES_SERVER").toContain("ODYSSEY_EMBED_KEY=moly\n");
    } finally {
      delete process.env.ODYSSEY_EMBED_KEY;
      delete process.env.APIFY_TOKEN;
    }
  });

  test("the brain's own configuration runs in the child, never in this process", async () => {
    const own = await makeIndexedBrain({ "notes/raft.md": RAFT });
    try {
      writeFileSync(
        join(own.root, "brain.config.ts"),
        `await Bun.write(${JSON.stringify(join(own.root, "evaluated-by"))}, String(process.pid));\nexport default {};\n`,
      );
      await roster({ root: own.root }).brain_search!({ query: "Calypso" });
      const pid = readFileSync(join(own.root, "evaluated-by"), "utf-8");
      expect(pid).toMatch(/^\d+$/);
      expect(Number(pid), "CONFIG_EVALUATED_IN_A_CHILD").not.toBe(process.pid);
    } finally {
      own.cleanup();
    }
  });
});

describe("a refused read", () => {
  test("a missing index is named, and no read creates one", async () => {
    const root = temp();
    writeFileSync(join(root, "note.md"), RAFT);
    const tools = roster({ root });
    for (const [name, params] of [
      ["brain_search", { query: "Calypso" }],
      ["brain_search", { query: "Calypso", mode: "grep" }],
      ["brain_context", { query: "Calypso" }],
      ["brain_list", {}],
      ["brain_graph", { path: "note.md" }],
    ] as const)
      await expect(tools[name]!(params), name).rejects.toThrow(
        "Brain database not found — run `brain index` first.",
      );
    expect(existsSync(indexDbPath(root)), "READS_CREATE_NO_INDEX").toBe(false);
  });

  test("an index from another schema is refused by context, and stays as it was", async () => {
    const own = await makeIndexedBrain({ "notes/raft.md": RAFT });
    const version = (write?: string) => {
      const db = new Database(indexDbPath(own.root));
      try {
        if (write)
          db.run("UPDATE index_metadata SET value = ? WHERE key = 'schema_version'", [write]);
        return db.query("SELECT value FROM index_metadata WHERE key = 'schema_version'").get();
      } finally {
        db.close();
      }
    };
    try {
      for (const other of ["9", "99"]) {
        expect(version(other)).toEqual({ value: other });
        await expect(
          roster({ root: own.root }).brain_context!({ query: "Calypso" }),
        ).rejects.toThrow("Brain index is incompatible — rebuild it with `brain index --force`.");
        expect(version(), "A_READ_NEVER_MIGRATES").toEqual({ value: other });
      }
    } finally {
      own.cleanup();
    }
  });

  test("a failing operation is an error in the model's own terms", async () => {
    const tools = roster();
    await expect(tools.brain_search!({ query: "x", updated_since: "12 July" })).rejects.toThrow(
      'updated_since must be a date written YYYY-MM-DD, got "12 July"',
    );
    await expect(tools.brain_search!({ query: "[", mode: "grep", regex: true })).rejects.toThrow(
      /regular expression/i,
    );
    await expect(tools.brain_search!({ query: "x", tag: "--help" })).rejects.toThrow(
      'tag cannot be "--help"',
    );
    await expect(tools.brain_read!({ path: "notes/raft.md", section: "Cyclops" })).rejects.toThrow(
      'available headings: "Build", "Launch"',
    );
    // A query that looks like a flag is still a query.
    expect(await tools.brain_search!({ query: "--help" })).toContain("No results found.");
  });

  test("an invalid configuration is named, and the next call reads the repaired one", async () => {
    const own = await makeIndexedBrain({ "notes/raft.md": RAFT });
    try {
      const { brain_search } = roster({ root: own.root });
      writeFileSync(join(own.root, "brain.config.json"), '{ "profile": "nobody" }');
      await expect(brain_search!({ query: "Calypso" })).rejects.toThrow(/profile/);
      writeFileSync(join(own.root, "brain.config.json"), "{}");
      expect(await brain_search!({ query: "Calypso" })).toContain("notes/raft.md");
    } finally {
      own.cleanup();
    }
  });

  test("a server that dies is an error for its call, and the next call starts another", async () => {
    const flag = join(temp(), "sunk");
    const seen = recorder(`[ -e '${flag}' ] || { touch '${flag}'; exit 1; }\nexec "$@"`);
    const { brain_context } = roster(seen);
    await expect(brain_context!({ query: "Calypso" })).rejects.toThrow();
    expect(await brain_context!({ query: "Calypso" })).toContain("(notes/raft.md)");
    expect(seen.commands()).toEqual(["mcp", "mcp"]);
  });
});

test("a replaced index is read on the next context call", async () => {
  const own = await makeIndexedBrain({ "notes/raft.md": RAFT });
  const next = await makeIndexedBrain({ "notes/scheria.md": SCHERIA });
  try {
    const { brain_context } = roster({ root: own.root });
    expect(await brain_context!({ query: "Scheria" })).toContain("(notes/raft.md)");
    copyFileSync(join(next.root, "notes/scheria.md"), join(own.root, "notes/scheria.md"));
    rmSync(`${indexDbPath(own.root)}-wal`, { force: true });
    rmSync(`${indexDbPath(own.root)}-shm`, { force: true });
    renameSync(indexDbPath(next.root), indexDbPath(own.root));
    const text = await brain_context!({ query: "Scheria" });
    expect(text, "REPLACED_INDEX_READ").toContain("(notes/scheria.md)");
    expect(text).not.toContain("(notes/raft.md)");
  } finally {
    own.cleanup();
    next.cleanup();
  }
});

describe("cancellation and shutdown", () => {
  /** A child that ignores the polite signal and never answers. */
  const STUBBORN = "trap '' TERM\nwhile :; do sleep 0.05; done";
  const READS = [
    ["brain_search", { query: "Calypso" }],
    ["brain_read", { path: "notes/raft.md", section: "Launch" }],
    ["brain_read_many", { requests: [{ path: "notes/raft.md" }] }],
    ["brain_context", { query: "Calypso" }],
  ] as const;

  for (const [name, params] of READS)
    test(`${name}: a turn abort ends the call with its reason, and close leaves no child`, async () => {
      const seen = recorder(STUBBORN);
      const turn = createTurnContext();
      const abort = new AbortController();
      turn.signal = abort.signal;
      const call = roster({ wrapper: seen.wrapper, turn })[name]!(params);
      call.catch(() => {});
      await until(() => seen.pids().length === 1, "the child starts", 15_000);
      abort.abort(new Error("Odysseus stopped the turn"));
      await expect(call).rejects.toThrow("Odysseus stopped the turn");
      await opened.at(-1)!.close();
      expect(seen.pids().filter(alive), "NO_CHILD_OUTLIVES_ITS_OWNER").toEqual([]);
    }, 30_000);

  test("an already aborted call starts nothing", async () => {
    const tools = roster(recorder());
    // A child stopped at once may leave no trace of its own, so count the starts.
    const spawn = spyOn(Bun, "spawn");
    try {
      for (const [name, params] of READS)
        await expect(
          tools[name]!(params, AbortSignal.abort(new Error("too late"))),
          name,
        ).rejects.toThrow("too late");
      expect(spawn, "ABORT_PRECEDES_SPAWN").not.toHaveBeenCalled();
    } finally {
      spawn.mockRestore();
    }
  });

  test("close ends a running call and the idle server, and refuses later calls", async () => {
    const seen = recorder('[ "$1" = search ] && while :; do sleep 0.05; done\nexec "$@"');
    const tools = roster(seen);
    await tools.brain_context!({ query: "Calypso" });
    const running = tools.brain_search!({ query: "Calypso" });
    running.catch(() => {});
    await until(() => seen.pids().length === 2, "both children run", 15_000);
    expect(seen.pids().filter(alive)).toHaveLength(2);
    await opened.at(-1)!.close();
    await expect(running).rejects.toThrow("The brain connection is closed.");
    expect(seen.pids().filter(alive), "CLOSE_ENDS_EVERY_CHILD").toEqual([]);
    await expect(tools.brain_search!({ query: "Calypso" })).rejects.toThrow("closed");
    await expect(tools.brain_context!({ query: "Calypso" })).rejects.toThrow("closed");
    expect(seen.commands()).toHaveLength(2);
  }, 30_000);
});
