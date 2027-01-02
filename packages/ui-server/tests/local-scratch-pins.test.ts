/**
 * What keeps a scratch file that a chat links to (#3138, #3140): two trusted
 * local servers with a state directory and an agent each work on one
 * repository, whose pin file they share. A prune the person runs by hand must
 * keep what either one's chats link to. Real servers, the real `brain`
 * command, Odysseus fixtures only.
 */
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatSession, SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";

import { cleanup, makeTempBrain, runCli } from "../../core/tests/cli-harness";
import { until } from "../../../tests/helpers/until";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createScratchPins } from "../src/cron/scratch-pins";
import { createApp, type BrainUiApp } from "../src/app";
import { makeFakeBackend } from "./helpers/fake-backend";
import { testServerConfig } from "./helpers/test-config";

const HOUR = 60 * 60 * 1000;
let scratch: string;
const savedEnv = new Map<string, string | undefined>();
const cleanups: (() => unknown)[] = [];
beforeAll(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-pins-")));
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

/** A brain, room for state directories outside it, and scratch files too old for a prune to keep unlinked. */
function repository() {
  const brain = makeTempBrain(),
    states = mkdtempSync(join(scratch, "states-"));
  cleanups.push(() => cleanup(brain));
  const file = (name: string) => join(brain, ".brain/scratch", name);
  return {
    brain,
    states,
    state(name: string) {
      mkdirSync(join(states, name), { recursive: true });
      return join(states, name, "ui.db");
    },
    old(name: string) {
      mkdirSync(join(brain, ".brain/scratch"), { recursive: true });
      writeFileSync(file(name), "12345");
      const time = (Date.now() - 10 * 24 * HOUR) / 1000;
      utimesSync(file(name), time, time);
      return file(name);
    },
    pins: () =>
      JSON.parse(readFileSync(join(brain, ".brain/scratch-pins/pins.json"), "utf8")) as {
        ready: boolean;
        sessions: Record<string, string[]>;
      },
    async prune() {
      const result = await runCli(brain, ["scratch", "prune", "--json"]);
      return JSON.parse(result.stdout) as {
        pinError?: string;
        removed: { path: string }[];
      };
    },
  };
}
type Repository = ReturnType<typeof repository>;

/** One agent's own chats: an answer that links to a scratch file, per chat. */
function agent() {
  const sessions: ChatSession[] = [],
    histories: Record<string, SessionHistoryMessage[]> = {};
  return {
    backend: makeFakeBackend({ id: "fake", sessions, histories }),
    link(id: string, name: string) {
      sessions.push({
        id,
        title: "Voyage",
        createdAt: 0,
        lastActiveAt: 0,
        totalCostUsd: 0,
        numTurns: 1,
      });
      histories[id] = [
        { role: "assistant", content: `[It](.brain/scratch/${name})`, toolCalls: [] },
      ];
    },
    forget(id: string) {
      sessions.splice(
        sessions.findIndex((entry) => entry.id === id),
        1,
      );
      delete histories[id];
    },
  };
}
type Agent = ReturnType<typeof agent>;

/** Start a trusted local server; `scan` is its hourly look through its own chats. */
async function start(repo: Repository, db: string, { backend }: Agent, settle = true) {
  const interval = spyOn(globalThis, "setInterval"),
    hourly: (() => void)[] = [];
  let app: BrainUiApp;
  try {
    app = await createApp({
      config: testServerConfig(
        { brain: repo.brain, db },
        { BRAIN_UI_MODE: "local", BRAIN_UI_LOCAL_TRUST: repo.brain },
      ),
      registry: createStaticBackendRegistry([backend]),
    });
    for (const [callback, ms] of interval.mock.calls)
      if (ms === HOUR) hourly.push(callback as () => void);
  } finally {
    interval.mockRestore();
  }
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= app.close());
  cleanups.push(close);
  const listed = spyOn(backend, "listSessions");
  const scan = async () => {
    const before = listed.mock.calls.length;
    for (const run of hourly) run();
    await until(() => listed.mock.calls.length > before, "the scan to start");
    await until(() => repo.pins().ready, "the scan to end");
  };
  if (settle) await until(() => repo.pins().ready, "the boot scan to end");
  return { scan, close };
}

test("a prune keeps what another server's chats link to, whichever server looked last", async () => {
  const repo = repository(),
    ithaca = agent(),
    pylos = agent(),
    chart = repo.old("chart.pdf"),
    draft = repo.old("draft.pdf");
  ithaca.link("odysseus", "chart.pdf");
  const first = await start(repo, repo.state("ithaca"), ithaca);
  const second = await start(repo, repo.state("pylos"), pylos);
  await second.scan();

  expect((await repo.prune()).pinError).toBeUndefined();
  expect(existsSync(draft), "UNLINKED_STILL_PRUNED").toBe(false);
  expect(existsSync(chart), "ANOTHER_SERVERS_LINK").toBe(true);

  // A chat the first server learns of only now.
  const letter = repo.old("letter.pdf");
  ithaca.link("telemachus", "letter.pdf");
  await first.scan();
  await second.scan();
  await repo.prune();
  expect(existsSync(letter), "ANOTHER_SERVERS_LATER_LINK").toBe(true);

  // The other one stopped: its state and chats are still there.
  await first.close();
  await second.close();
  const again = await start(repo, repo.state("pylos"), pylos);
  await again.scan();
  await repo.prune();
  expect(existsSync(letter), "STOPPED_SERVERS_LINK").toBe(true);
  expect(existsSync(chart), "STOPPED_SERVERS_LINK").toBe(true);
});

test("a chat deleted from a server's own agent still gives its file up", async () => {
  const repo = repository(),
    ithaca = agent(),
    pylos = agent(),
    chart = repo.old("chart.pdf");
  ithaca.link("odysseus", "chart.pdf");
  await (await start(repo, repo.state("ithaca"), ithaca)).close();
  const other = await start(repo, repo.state("pylos"), pylos);
  const first = await start(repo, repo.state("ithaca"), ithaca);
  ithaca.forget("odysseus");
  await first.scan();
  await other.scan();
  await repo.prune();
  expect(existsSync(chart), "OWN_DELETED_CHAT_RELEASES").toBe(false);
});

test("a copied state directory gives up nothing the original's chats link to", async () => {
  const repo = repository(),
    ithaca = agent(),
    chart = repo.old("chart.pdf");
  ithaca.link("odysseus", "chart.pdf");
  await (await start(repo, repo.state("ithaca"), ithaca)).close();
  cpSync(join(repo.states, "ithaca"), join(repo.states, "copy"), { recursive: true });
  await (await start(repo, join(repo.states, "copy", "ui.db"), agent())).scan();
  await repo.prune();
  expect(existsSync(chart), "COPIED_STATE").toBe(true);
});

test("a prune waits while another running server has not read its chats", async () => {
  const repo = repository(),
    ithaca = agent(),
    pylos = agent(),
    chart = repo.old("chart.pdf");
  const first = await start(repo, repo.state("ithaca"), ithaca);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  pylos.link("nestor", "chart.pdf");
  const list = pylos.backend.listSessions.bind(pylos.backend);
  pylos.backend.listSessions = async () => (await held, list());
  await start(repo, repo.state("pylos"), pylos, false);
  // The first server's scan has ended once a chat it learned of only then is in the file.
  ithaca.link("telemachus", "letter.pdf");
  void first.scan().catch(() => {});
  await until(
    () => Object.values(repo.pins().sessions).flat().includes(".brain/scratch/letter.pdf"),
    "the first server's scan",
  );

  expect((await repo.prune()).pinError, "PRUNE_WAITS").toBeDefined();
  expect(existsSync(chart), "UNREAD_CHATS_LINK").toBe(true);
  release();
  await until(() => repo.pins().ready, "both to be done");
  expect((await repo.prune()).pinError).toBeUndefined();
  expect(existsSync(chart)).toBe(true);
}, 60_000);

/** Pin stores as two servers hold them, without the servers. */
function store(repo: Repository, name: string, { backend }: Agent, alive: boolean | null = true) {
  const pins = createScratchPins(repo.brain, createStaticBackendRegistry([backend]), {
    instanceId: name,
    origin: `state-${name}`,
    alive: (instance) => (instance === name ? true : alive),
  });
  cleanups.push(() => pins.close());
  return pins;
}
const never = () => new AbortController().signal;
const linkTo = (name: string): SessionHistoryMessage[] => [
  { role: "assistant", content: `.brain/scratch/${name}`, toolCalls: [] },
];
const linked = (repo: Repository) => Object.values(repo.pins().sessions).flat().sort();

test("a turn that ends on one server keeps the links the other recorded since it started", async () => {
  const repo = repository(),
    first = store(repo, "ithaca", agent()),
    second = store(repo, "pylos", agent());
  await first.refresh(never());
  await second.refresh(never());
  first.record("odysseus", "fake", linkTo("chart.pdf"));
  second.record("nestor", "fake", linkTo("letter.pdf"));
  expect(linked(repo), "BOTH_TURNS_LINKS").toEqual([
    ".brain/scratch/chart.pdf",
    ".brain/scratch/letter.pdf",
  ]);
});

test("a chat its own server released during another's scan is not put back", async () => {
  const repo = repository(),
    ithaca = agent(),
    pylos = agent();
  ithaca.link("odysseus", "chart.pdf");
  const first = store(repo, "ithaca", ithaca),
    second = store(repo, "pylos", pylos);
  await first.refresh(never());
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve)),
    inside = new Promise<void>((resolve) => (entered = resolve));
  pylos.backend.listSessions = async () => (entered(), await held, []);
  const scan = second.refresh(never());
  await inside;
  ithaca.forget("odysseus");
  await first.refresh(never());
  release();
  await scan;
  expect(linked(repo), "RELEASED_STAYS_RELEASED").toEqual([]);
});

test("a chat two servers share goes only when neither has it", async () => {
  const repo = repository(),
    ithaca = agent(),
    pylos = agent();
  for (const each of [ithaca, pylos]) each.link("odysseus", "chart.pdf");
  const first = store(repo, "ithaca", ithaca),
    second = store(repo, "pylos", pylos);
  await first.refresh(never());
  await second.refresh(never());
  ithaca.forget("odysseus");
  await first.refresh(never());
  expect(linked(repo), "STILL_THE_OTHERS").toContain(".brain/scratch/chart.pdf");
  pylos.forget("odysseus");
  await second.refresh(never());
  expect(linked(repo), "NOBODYS").toEqual([]);
});

test("a pin of an earlier hosted server, or one nobody signed, is never released", async () => {
  const repo = repository(),
    hosted = createScratchPins(repo.brain, createStaticBackendRegistry([agent().backend]));
  hosted.record("penelope", "fake", linkTo("loom.pdf"));
  hosted.close();
  expect(Object.keys(repo.pins()), "HOSTED_FILE_UNCHANGED").toEqual([
    "version",
    "ready",
    "sessions",
  ]);
  expect(existsSync(join(repo.brain, ".brain/scratch-pins/lock.db"))).toBe(false);
  await store(repo, "ithaca", agent()).refresh(never());
  expect(linked(repo), "UNSIGNED_PIN").toEqual([".brain/scratch/loom.pdf"]);
  expect(repo.pins().ready).toBe(true);
});

test("a server that died before reading its chats stops suspending the prune", async () => {
  const repo = repository();
  store(repo, "pylos", agent()).close();
  const running = store(repo, "running", agent(), true);
  await running.refresh(never());
  expect(repo.pins().ready, "LIVE_READER_SUSPENDS").toBe(false);
  running.close();

  // Its process can't be told: it gets two hours, twice the time between its scans.
  const unsure = store(repo, "running", agent(), null);
  await unsure.refresh(never());
  expect(repo.pins().ready, "UNKNOWN_READER_SUSPENDS").toBe(false);
  const now = spyOn(Date, "now").mockReturnValue(Date.now() + 2 * HOUR + 1);
  try {
    await unsure.refresh(never());
  } finally {
    now.mockRestore();
  }
  expect(repo.pins().ready, "UNKNOWN_READER_EXPIRES").toBe(true);
  unsure.close();

  store(repo, "pylos", agent()).close();
  await store(repo, "last", agent(), false).refresh(never());
  expect(repo.pins().ready, "DEAD_READER_DROPPED").toBe(true);
});

test("two processes that record at the same time lose none of each other's links", async () => {
  const repo = repository(),
    count = 150;
  const writers = ["ithaca", "pylos"].map((name) =>
    Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "fixtures/scratch-pin-writer.ts"),
        repo.brain,
        name,
        String(count),
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
    ),
  );
  for (const writer of writers) cleanups.push(() => writer.kill("SIGKILL"));
  for (const writer of writers) {
    const reader = writer.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n");
    reader.releaseLock();
  }
  for (const writer of writers) writer.stdin.end();
  expect(await Promise.all(writers.map((writer) => writer.exited))).toEqual([0, 0]);
  expect(linked(repo).length, "EVERY_LINK").toBe(2 * count);
}, 60_000);
