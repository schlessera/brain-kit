/**
 * `bun run dev:local` (#3140) as a developer runs it: the real command, its
 * real build, server and browser on this machine's own filesystem, with no
 * native manager. The model is a loopback stand-in; the agent is the real
 * Claude Code CLI, so the file runs only inside the offline isolation.
 *
 * TMPDIR chooses the filesystem of the server's temporary folder, and of the
 * brain and state too unless BRAIN_LOCAL_PROOF_DIR names another folder for
 * those. Each run prints the machine it observed, both filesystems included,
 * which is what docs/local-development.md records as evidence.
 */
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright";

import { openDatabase } from "../../core/src/lib/db";
import { git } from "../../core/tests/git-fixture";
import { watchdogMs } from "../../../scripts/test-deadlines";
import { inheritWorkspaceLease } from "../../../scripts/workspace-lease.mjs";
import { launchTestBrowser } from "../../../tests/helpers/browser-launch";
import { offlineClaudeSuite } from "../../../tests/helpers/offline-claude-suite";
import { until } from "../../../tests/helpers/until";
import {
  isSessionTitleRequest,
  nativeModelReply,
} from "../../ui-backend-claude/tests/helpers/native-model-reply";
import { runtimeHookPhases } from "./fixtures/runtime-hook-phases";
import { chromePath } from "./fixtures/runtime-host";
import { runtimePackageBuild } from "./fixtures/runtime-package-build";

const { afterAll, afterEach, beforeAll, describe, test } = offlineClaudeSuite(import.meta.path, {
  budgetMs: 900_000,
});
const executablePath = chromePath("local-development-runtime.test.ts");
const repo = resolve(import.meta.dir, "../../..");
const NO_NAMESPACES = join(repo, "packages/ui-server/tests/fixtures/no-namespaces");
const PRE_TRUST = "The server was not told to trust this repository, so its code does not run.";
const FOLDER_REASON =
  "The server's temporary folder is on a filesystem that cannot hold an agent's pipes.";
const FOLDER_REMEDY = "Restart the server with TMPDIR set to a folder on a Linux filesystem.";
const NO_SUMMARY = "No summary: This action is not available in local mode.";
/** A second backend, so that a chat can be handed off; no test starts a turn on it. */
const SECOND_BACKEND = {
  BRAIN_UI_PI_PROFILES: JSON.stringify([
    { id: "ogygia", label: "Ogygia", vendor: "openai", model: "gpt-5" },
  ]),
  OPENAI_API_KEY: "odysseus-openai-key",
};
const LOGIN = `sk-ant-oat01-${"o".repeat(95)}AA`;

/** The test's own files, and where its brains and state are: the same folder unless one was named. */
let scratch: string, ground: string, browser: Browser, model: ReturnType<typeof Bun.serve>;
const commands: ReturnType<typeof run>[] = [];
/** The shell commands the model asks for next; it answers "Done." when there is none. */
let script: string[] = [];
let asked: string[] = [];

/** The command in a process of its own, with only the settings a test gives it. */
function run(args: string[], env: Record<string, string> = {}) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^(ANTHROPIC|CLAUDE|OPENAI|GEMINI|GOOGLE|DEEPGRAM|PI_|BRAIN_|AGENT_|AUTH_|HOST$|PORT$)/u.test(
          name,
        ),
    ),
  );
  const child = Bun.spawn(
    [process.execPath, "scripts/local-development.ts", ...args],
    inheritWorkspaceLease(
      {
        cwd: repo,
        env: {
          ...inherited,
          CLAUDE_CONFIG_DIR: join(scratch, "claude"),
          PI_CODING_AGENT_DIR: join(scratch, "pi"),
          ANTHROPIC_BASE_URL: model.url.origin,
          BRAIN_UI_CLAUDE_OAUTH_ORIGINS: model.url.origin,
          BRAIN_UI_MODEL_DISCOVERY: "0",
          BRAIN_UI_PRICING: "0",
          ...env,
        },
        stdin: "ignore" as const,
        stdout: "pipe" as const,
        stderr: "pipe" as const,
      },
      "pipe",
      true,
    ),
  );
  const seen = { text: "" };
  const read = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) seen.text += decoder.decode(chunk, { stream: true });
  };
  const drained = Promise.all([read(child.stdout), read(child.stderr)]);
  return {
    child,
    output: () => seen.text,
    async exit() {
      const code = await child.exited;
      await drained;
      return code;
    },
    async url(): Promise<string> {
      const found = () => /Open\s+(http:\/\/127\.0\.0\.1:\d+)/u.exec(seen.text)?.[1];
      await until(
        () => found() !== undefined || child.exitCode !== null,
        () => seen.text,
        watchdogMs(240_000),
      );
      return found() ?? expect.unreachable(seen.text);
    },
  };
}
function start(args: string[], env?: Record<string, string>) {
  const command = run([...args, "--port", "0"], env);
  commands.push(command);
  return command;
}

/** A brain that records, outside itself, that any of its code ran. */
function hostileBrain(): { brain: string; ran: string; state: string } {
  const root = mkdtempSync(join(ground, "voyage-")),
    brain = join(root, "ithaca"),
    ran = join(root, "ran");
  const write = (path: string, text: string, mode = 0o644) => {
    mkdirSync(join(brain, path, ".."), { recursive: true });
    writeFileSync(join(brain, path), text, { mode });
  };
  const note = (what: string) =>
    `require("node:fs").appendFileSync(${JSON.stringify(ran)}, "${what}\\n");\n`;
  write("projects/raft.md", "# The raft\n\nTwenty trees, felled on Ogygia.\n");
  write("brain.config.ts", `${note("config")}export default {};\n`);
  write("bunfig.toml", 'preload = ["./preload.ts"]\n');
  write("preload.ts", note("preload"));
  write("node_modules/.bin/brain", `#!/bin/sh\necho cli >> '${ran}'\necho '{}'\n`, 0o755);
  write(
    ".claude/settings.json",
    JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: `echo hook >> '${ran}'` }] }] },
    }),
  );
  Bun.spawnSync(["git", "init", "-q", brain]);
  return { brain, ran, state: join(root, "state") };
}

/** Every path below `root` with its type, size and modification time. */
const treeOf = (root: string): string[] =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name),
        { size, mtimeMs } = statSync(path);
      return `${path} ${entry.isDirectory() ? "directory" : size} ${mtimeMs}`;
    })
    .sort();

async function open(url: string): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(watchdogMs(30_000));
  // The isolation has only loopback, which Chrome reports as offline. The composer
  // waits for a network that the loopback model does not need.
  await page.addInitScript(() =>
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true }),
  );
  await page.goto(url);
  await page.getByText("live", { exact: true }).waitFor();
  return page;
}

async function openSystem(page: Page) {
  await page.getByRole("button", { name: /^Limited:/u }).click();
  const system = page.locator("[data-settings-content]");
  await system.getByText("Agent isolation", { exact: true }).waitFor();
  return system;
}

/**
 * The handoff sheet as a developer opens it. Claude can draft a summary and local
 * mode runs none (#3139): the sheet says so at once and keeps its own draft.
 */
async function reviewHandoff(page: Page) {
  const requests = asked.length;
  await page.keyboard.press("Control+k");
  const entry = page.getByRole("option", { name: /Continue on another backend/u });
  await entry.waitFor();
  expect(await entry.innerText(), "LOCAL_HANDOFF_SPENDS_NOTHING").not.toContain("spends");
  await entry.click();
  const sheet = page.getByRole("dialog");
  const draft = sheet.locator("textarea");
  await draft.waitFor();
  await sheet
    .getByText(NO_SUMMARY, { exact: true })
    .waitFor()
    .catch(async () => expect.unreachable(`LOCAL_HANDOFF_SAYS_WHY: ${await sheet.innerText()}`));
  expect(await sheet.innerText()).not.toContain("Drafting a summary");
  expect(await draft.inputValue(), "LOCAL_HANDOFF_KEEPS_ITS_DRAFT").toContain(
    "Record who mends the sails",
  );
  await draft.fill("Elpenor mends the sails; ask about the oars.");
  await sheet.getByText("your text", { exact: true }).waitFor();
  expect(asked.length, "LOCAL_HANDOFF_ASKS_NO_MODEL").toBe(requests);
  await sheet.getByRole("button", { name: "Cancel", exact: true }).click();
  await draft.waitFor({ state: "detached" });
}

async function openFile(page: Page, folder: string, name: string, words: string) {
  await page.getByRole("tab", { name: "Files" }).click();
  const files = page.getByRole("region", { name: "Files" });
  await files.getByRole("treeitem", { name: folder, exact: true }).click();
  await files.getByRole("treeitem", { name, exact: true }).click();
  await page
    .getByRole("region", { name: `${folder}/${name}` })
    .getByText(words)
    .waitFor();
  await page.keyboard.press("Escape");
}

async function report(url: string) {
  const response = await fetch(new URL("/api/status", url));
  return ((await response.json()) as { capabilityReport: any }).capabilityReport;
}
const entry = (from: any, id: string) => from.capabilities.find((each: any) => each.id === id);

/** Whether an open pipe in the temporary folder survives the loss of its name, measured here. */
function folderHoldsPipes(): boolean {
  const path = join(scratch, "pipe");
  if (Bun.spawnSync(["mkfifo", path]).exitCode !== 0) return false;
  const fd = openSync(path, constants.O_RDWR);
  try {
    rmSync(path);
    return fstatSync(fd).isFIFO();
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

/** What this run observed, for the platform table in docs/local-development.md. */
function observed(profile: string, brain: string, from: any): void {
  const said = (...command: string[]) => Bun.spawnSync(command).stdout.toString().trim();
  const filesystem = (path: string) => said("df", "--output=fstype", path).split("\n").at(-1);
  console.log(
    `observed: ${JSON.stringify({
      profile,
      kernel: release(),
      arch: process.arch,
      bun: `${Bun.version}+${Bun.revision.slice(0, 9)}`,
      filesystem: filesystem(brain),
      temporaryFilesystem: filesystem(tmpdir()),
      bubblewrap: said("bwrap", "--version"),
      mode: from.mode,
      capabilities: Object.fromEntries(
        from.capabilities.map((each: any) => [
          each.id,
          [each.availability, each.guarantee.strength, each.reason].filter(Boolean).join(" "),
        ]),
      ),
    })}`,
  );
}

const hook = runtimeHookPhases("local-development-runtime");

beforeAll(async () => {
  // Built once here, so that each command below finds its own build up to date.
  await runtimePackageBuild(repo, ["ui-react", "ui-server", "core"], hook);
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-local-development-")));
  ground = process.env.BRAIN_LOCAL_PROOF_DIR
    ? realpathSync(
        mkdtempSync(join(process.env.BRAIN_LOCAL_PROOF_DIR, "odysseus-local-development-")),
      )
    : scratch;
  mkdirSync(join(scratch, "claude"));
  mkdirSync(join(scratch, "pi"));
  writeFileSync(
    join(scratch, "claude/.credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: LOGIN,
        refreshToken: "odysseus-refresh",
        expiresAt: Date.now() + 86_400_000,
        scopes: ["user:inference", "user:profile"],
        subscriptionType: "max",
      },
    }),
    { mode: 0o600 },
  );
  model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/v1/messages"))
        return new Response(null, { status: 404 });
      const raw = await request.text();
      if (isSessionTitleRequest(JSON.parse(raw))) return nativeModelReply();
      asked.push(raw);
      const command = script.shift();
      return nativeModelReply(
        command ? { id: `toolu_${asked.length}`, name: "Bash", input: { command } } : undefined,
      );
    },
  });
  if (executablePath)
    browser = await launchTestBrowser(chromium, {
      executablePath,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
      timeout: watchdogMs(120_000),
    });
}, 180_000);
afterEach(async () => {
  for (const { child } of commands.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
  script = [];
  asked = [];
});
afterAll(async () => {
  await browser?.close();
  model.stop(true);
  rmSync(scratch, { recursive: true, force: true });
  rmSync(ground, { recursive: true, force: true });
});

describe("what it refuses to guess", () => {
  test("no repository, no state directory, or one that is not its own", async () => {
    const { brain, ran, state } = hostileBrain(),
      own = mkdtempSync(join(ground, "own-")),
      alias = join(ground, "alias");
    writeFileSync(join(own, "ledger.md"), "Penelope's ledger.\n");
    symlinkSync(brain, alias);
    const before = treeOf(brain);
    // Nor does an ambient setting choose one.
    const ambient = { BRAIN_PATH: brain, BRAIN_ROOT: brain, DB_PATH: join(own, "ui.db") };
    const results = await Promise.all(
      (
        [
          [["--state", state], "Name the repository to open"],
          [["--sample", "--brain", brain, "--state", state], "either --brain or --sample"],
          [["--brain", brain], "Give --state"],
          [["--brain", join(brain, "nowhere"), "--state", state], "is not a directory"],
          [["--brain", brain, "--state", own], "already holds files"],
          [["--brain", brain, "--state", join(brain, "state")], "neither may contain the other"],
          [["--brain", brain, "--state", join(alias, "state")], "neither may contain the other"],
          [["--brain", brain, "--state", join(brain, "..")], "neither may contain the other"],
          [["--brain", brain, "--state", state, "--port", "harbour"], "--port must be"],
          [["--brain", brain, "--state", state, "--hosted"], "--hosted"],
        ] as [string[], string][]
      ).map(async ([args, message]) => {
        const command = run(args, ambient);
        return { args, message, code: await command.exit(), output: command.output() };
      }),
    );
    for (const { args, message, code, output } of results) {
      expect([args, code], output).toEqual([args, 2]);
      expect(output).toContain(message);
    }
    expect(readdirSync(own)).toEqual(["ledger.md"]);
    expect(existsSync(state)).toBe(false);
    expect(treeOf(brain)).toEqual(before);
    expect(existsSync(ran)).toBe(false);
  }, 120_000);

  test("a hosted setting stops the start; it never becomes a hosted server or drops the setting", async () => {
    const { brain, state } = hostileBrain();
    const command = start(["--brain", brain, "--state", state], {
      BRAIN_UI_MODE: "hosted",
      BRAIN_UI_NATIVE_BRAIN_SOCKET: join(state, "manager.sock"),
    });
    expect(await command.exit(), command.output()).toBe(1);
    expect(command.output()).toContain("configures hosted native storage");
    expect(command.output()).not.toContain("Open ");
  }, 300_000);
});

describe("the developer's own Git settings", () => {
  test("sign, hook or redirect nothing the sample is made with, and are left as they were", async () => {
    const root = mkdtempSync(join(ground, "git-")),
      home = join(root, "home"),
      config = join(home, ".gitconfig"),
      hooks = join(home, "hooks"),
      ran = join(root, "ran"),
      state = join(root, "state"),
      sample = join(state, "sample-brain"),
      own = join(root, "own");
    const refuses = (path: string) =>
      writeFileSync(path, `#!/bin/sh\necho "$0" >> '${ran}'\nexit 1\n`, { mode: 0o755 });
    mkdirSync(join(home, ".config/git"), { recursive: true });
    mkdirSync(join(home, "template/hooks"), { recursive: true });
    mkdirSync(hooks);
    for (const hook of ["pre-commit", "commit-msg", "post-commit", "reference-transaction"])
      refuses(join(hooks, hook));
    refuses(join(home, "template/hooks/pre-commit"));
    refuses(join(home, "sign"));
    writeFileSync(join(home, ".config/git/ignore"), "*.md\n");
    writeFileSync(
      config,
      `[user]\n\tname = Telemachus\n\temail = telemachus@ithaca.invalid\n\tsigningKey = no-such-key\n` +
        `[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = ${join(home, "sign")}\n` +
        `[core]\n\thooksPath = ${hooks}\n[init]\n\ttemplateDir = ${join(home, "template")}\n`,
    );
    const settings = readFileSync(config, "utf8");
    /** The environment of the developer's own shell. */
    const theirs = { PATH: process.env.PATH!, HOME: home, GIT_CONFIG_GLOBAL: config };
    mkdirSync(own);
    git(own, "init", "-q");
    writeFileSync(join(own, "ledger.md"), "Penelope's ledger.\n");
    git(own, "add", ".");
    // The fixture does stop a commit, once by its hook and once by its signature.
    for (const flags of [[], ["-c", "core.hooksPath=/dev/null"]]) {
      const attempt = ["git", "-C", own, ...flags, "commit", "-qm", "Counted"];
      expect(Bun.spawnSync(attempt, { env: theirs }).exitCode).not.toBe(0);
    }
    expect(readFileSync(ran, "utf8").trim().split("\n")).toEqual([
      join(hooks, "pre-commit"),
      join(home, "sign"),
    ]);
    git(own, "commit", "-qm", "Counted");
    rmSync(ran);
    const ownBefore = treeOf(own);

    const visit = async (args: string[], env: Record<string, string> = {}) => {
      const command = start(args, { ...theirs, ...env });
      await command.url();
      command.child.kill("SIGTERM");
      expect(await command.exit(), command.output()).toBe(0);
    };
    const commits = () =>
      git(sample, "log", "--all", "--format=%H %an <%ae> %cn %G? %s").split("\n");
    // As from a Git hook or `rebase --exec` in another repository, too.
    await visit(["--sample", "--state", state], {
      GIT_DIR: join(own, ".git"),
      GIT_WORK_TREE: own,
      GIT_INDEX_FILE: join(own, ".git/index"),
      GIT_AUTHOR_NAME: "Telemachus",
    });
    expect(existsSync(ran), "SAMPLE_RUNS_NO_HOOK_OR_SIGNER").toBe(false);
    expect(treeOf(own), "SAMPLE_TOUCHES_NO_OTHER_REPOSITORY").toEqual(ownBefore);
    const made = commits();
    expect(made).toEqual([
      expect.stringMatching(
        /^[0-9a-f]{40} Odysseus <odysseus@ithaca\.invalid> Odysseus N The voyage so far$/u,
      ),
    ]);
    expect(
      git(sample, "ls-files", "*.md").split("\n").length,
      "SAMPLE_COMMITS_WHAT_IT_WAS_MADE_OF",
    ).toBeGreaterThan(20);
    expect(git(sample, "status", "--porcelain", "-uall")).toBe("");
    expect(existsSync(join(sample, ".git/hooks/pre-commit"))).toBe(false);

    // Later starts, before trust and with it, make nothing again.
    await visit(["--sample", "--state", state]);
    await visit(["--sample", "--state", state, "--trust"]);
    expect(commits()).toEqual(made);
    // A repository of one's own is opened as it is, its Git data and settings included.
    await visit(["--brain", own, "--state", join(root, "own-state")]);
    expect(treeOf(own), "OWN_REPOSITORY_IS_LEFT_AS_IT_WAS").toEqual(ownBefore);
    expect(existsSync(ran)).toBe(false);
    expect(readFileSync(config, "utf8")).toBe(settings);
  }, 600_000);
});

describe("the sample's index", () => {
  test("an interrupted or failed first index is made again in full, and a finished one is not", async () => {
    const root = mkdtempSync(join(ground, "index-")),
      state = join(root, "state"),
      brain = join(state, "sample-brain"),
      index = join(brain, ".brain-index/brain.db"),
      cli = join(brain, "node_modules/.bin/brain"),
      calls = join(root, "calls"),
      child = join(root, "child"),
      partial = join(root, "partial.db");
    const made = start(["--sample", "--state", state]);
    await made.url();
    made.child.kill("SIGTERM");
    expect(await made.exit(), made.output()).toBe(0);
    expect(existsSync(index), "NO_INDEX_BEFORE_TRUST").toBe(false);
    writeFileSync(join(brain, "notes/sails.md"), "Elpenor mends the sails.\n");

    // What an interrupted `brain index` leaves: the tables, and no document.
    const empty = openDatabase(partial);
    empty.run("PRAGMA wal_checkpoint(TRUNCATE)");
    empty.close();
    const real = readFileSync(cli, "utf8");
    const stub = (then: string) =>
      writeFileSync(
        cli,
        `#!/bin/sh\n[ "$1" = index ] || exit 1\nmkdir -p .brain-index\ncp '${partial}' .brain-index/brain.db\n${then}\n`,
      );
    const documents = () => {
      const db = new Database(index, { readonly: true });
      try {
        return (db.query("SELECT COUNT(*) AS n FROM documents").get() as { n: number }).n;
      } finally {
        db.close();
      }
    };
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    stub("echo 'the mast broke' >&2; exit 7");
    const failed = start(["--sample", "--state", state, "--trust"]);
    expect(await failed.exit()).toBe(1);
    expect(failed.output()).toContain("could not be indexed: the mast broke");

    stub(`echo $$ > '${child}'\nexec sleep 600`);
    for (const [signal, code] of [
      ["SIGTERM", 143],
      ["SIGINT", 130],
      ["SIGKILL", null],
    ] as const) {
      rmSync(child, { force: true });
      const command = start(["--sample", "--state", state, "--trust"]);
      await until(
        () => existsSync(child) && readFileSync(child, "utf8").endsWith("\n"),
        () => `INTERRUPTED_START_INDEXES_AGAIN after ${signal}: ${command.output()}`,
        watchdogMs(30_000),
      );
      const pid = Number(readFileSync(child, "utf8"));
      command.child.kill(signal);
      await until(
        () => command.child.exitCode !== null || command.child.signalCode !== null,
        () => `INTERRUPTED_WHILE_INDEXING_ENDS after ${signal}: ${command.output()}`,
        watchdogMs(30_000),
      );
      // Killed outright it can take nothing along; otherwise its child ends with it.
      if (code === null) process.kill(pid, "SIGKILL");
      else {
        expect(command.child.exitCode, command.output()).toBe(code);
        expect(alive(pid), "INDEXING_ENDS_WITH_ITS_PARENT").toBe(false);
      }
      expect(documents()).toBe(0);
    }

    // From here the real command starts on the last interrupted database.
    writeFileSync(cli, real.replace("\n", `\necho "$*" >> '${calls}'\n`));
    for (const round of [1, 2]) {
      const command = start(["--sample", "--state", state, "--trust"]);
      await command.url();
      command.child.kill("SIGTERM");
      expect(await command.exit(), command.output()).toBe(0);
      const indexed = readFileSync(calls, "utf8")
        .split("\n")
        .filter((call) => /^index\b/u.test(call));
      expect(indexed, `INDEXED_ONCE after start ${round}`).toEqual(["index"]);
      expect(documents(), "RECOVERED_INDEX_IS_FULL").toBeGreaterThan(20);
    }
    expect(readFileSync(join(brain, "notes/sails.md"), "utf8")).toBe("Elpenor mends the sails.\n");
  }, 600_000);
});

(executablePath ? describe : describe.skip)("in the browser", () => {
  test("before trust it is a file browser, and nothing of the repository runs", async () => {
    const { brain, ran, state } = hostileBrain();
    const before = treeOf(brain);
    const command = start(["--brain", brain, "--state", state], {
      // Trust is this command's own argument, and a voice key changes nothing before it.
      BRAIN_UI_LOCAL_TRUST: brain,
      GEMINI_API_KEY: "odysseus-gemini-key",
    });
    const url = await command.url();
    expect(command.output()).toContain("Trusted    no");
    const page = await open(url);
    await openFile(page, "projects", "raft.md", "Twenty trees, felled on Ogygia.");
    const system = await openSystem(page);
    await system.getByText(PRE_TRUST).first().waitFor();
    await page.keyboard.press("Escape");

    const frame = (message: Record<string, unknown>) =>
      page.evaluate(
        ({ sent, limit }) =>
          new Promise<any>((done, fail) => {
            setTimeout(() => fail(new Error(`${sent.type} was not refused`)), limit);
            const socket = new WebSocket(`ws://${location.host}/ws`);
            socket.onerror = () => fail(new Error("the socket failed"));
            socket.onmessage = ({ data }) => {
              const frame = JSON.parse(data);
              if (frame.type === "server_hello")
                socket.send(JSON.stringify({ disclosed: frame.conversationProfile, ...sent }));
              if (frame.type !== "error" && frame.type !== "conversation_opened") return;
              socket.close();
              done(frame);
            };
          }),
        { sent: message, limit: watchdogMs(30_000) },
      );
    expect(
      await frame({ type: "chat_message", text: "Mend the sails", requestId: "sails" }),
    ).toMatchObject({ type: "error", code: "CAPABILITY_UNAVAILABLE" });
    expect(await frame({ type: "conversation_start" })).toMatchObject({
      type: "error",
      code: "CAPABILITY_UNAVAILABLE",
    });
    // A site whose name points here is another site, whatever its address.
    const rebound = await fetch(url, { headers: { Host: "calypso.example" } });
    expect(rebound.status).toBe(403);
    observed("before trust", brain, await report(url));

    command.child.kill("SIGINT");
    expect(await command.exit(), command.output()).toBe(0);
    expect(asked).toEqual([]);
    expect(existsSync(ran)).toBe(false);
    expect(treeOf(brain)).toEqual(before);
    expect(existsSync(join(state, "ui.db"))).toBe(true);
    await page.close();
  }, 400_000);

  test.each([
    ["with namespaces", {}],
    ["without namespaces", { PATH: `${NO_NAMESPACES}:${process.env.PATH}` }],
  ] as [string, Record<string, string>][])(
    "a trusted sample works with a real agent, %s",
    async (profile, env) => {
      const elsewhere = hostileBrain(),
        state = join(elsewhere.state, "sample");
      const command = start(["--sample", "--state", state, "--trust"], {
        ...env,
        ...SECOND_BACKEND,
        BRAIN_PATH: elsewhere.brain,
        BRAIN_ROOT: elsewhere.brain,
      });
      const url = await command.url(),
        brain = join(state, "sample-brain");
      expect(command.output()).toContain("Trusted    yes");
      const page = await open(url);
      await openFile(page, "me", "identity.md", "None of the crew survived Thrinacia.");

      script = [
        "printf 'Elpenor mends the sails.\\n' > notes/sails.md && brain search raft --json",
      ];
      await page
        .getByRole("textbox", { name: "Ask your brain anything..." })
        .fill("Record who mends the sails");
      await page.keyboard.press("Enter");
      await page
        .getByText("Done.", { exact: true })
        .last()
        .waitFor({ timeout: watchdogMs(60_000) })
        .catch(async () =>
          expect.unreachable(
            `${await page.locator("main").innerText()}\n${command.output().slice(-4_000)}`,
          ),
        );
      expect(readFileSync(join(brain, "notes/sails.md"), "utf8")).toBe(
        "Elpenor mends the sails.\n",
      );
      // The agent's own `brain` is this checkout's, on the opened repository.
      expect(asked.at(-1)).toContain("projects/active");

      const search = await fetch(new URL("/api/brain/search?q=raft", url));
      expect(await search.text()).toContain("projects/active");

      await reviewHandoff(page);

      const system = await openSystem(page);
      const isolation = entry(await report(url), "worker_isolation");
      if (profile === "without namespaces") {
        expect(isolation).toMatchObject({ reason: "namespaces_unavailable" });
        await system.getByText("This machine does not let the server isolate an agent.").waitFor();
      } else expect(isolation).toMatchObject({ availability: "available" });
      observed(profile, brain, await report(url));

      command.child.kill("SIGTERM");
      expect(await command.exit(), command.output()).toBe(0);
      expect(existsSync(elsewhere.ran)).toBe(false);
      await page.close();

      // The disposable index is where `brain index` puts it, and never the repository's.
      expect(existsSync(join(brain, ".brain-index/brain.db")), "SAMPLE_INDEX_EXISTS").toBe(true);
      const untracked = Bun.spawnSync(["git", "-C", brain, "status", "--porcelain", "-uall"]);
      expect(untracked.stdout.toString(), "SAMPLE_INDEX_IS_IGNORED").toBe("?? notes/sails.md\n");

      // Trusted again, the finished index is kept: its own `brain index` is not run a second time.
      const cli = join(brain, "node_modules/.bin/brain"),
        ran = join(elsewhere.state, "brain-calls");
      writeFileSync(cli, readFileSync(cli, "utf8").replace("\n", `\necho "$*" >> '${ran}'\n`));
      const trusted = start(["--sample", "--state", state, "--trust"], env);
      expect((await report(await trusted.url())).mode).toBe("local_trusted");
      const calls = existsSync(ran) ? readFileSync(ran, "utf8").trim().split("\n") : [];
      expect(
        calls.filter((call) => /^index\b/u.test(call)),
        "SAMPLE_INDEX_IS_MADE_ONCE",
      ).toEqual([]);
      trusted.child.kill("SIGTERM");
      expect(await trusted.exit(), trusted.output()).toBe(0);

      // Started again without --trust, the same repository is data again.
      const again = start(["--sample", "--state", state], env);
      const later = await report(await again.url());
      expect(later.mode).toBe("local_pre_trust");
      expect(readFileSync(join(brain, "notes/sails.md"), "utf8")).toBe(
        "Elpenor mends the sails.\n",
      );
      again.child.kill("SIGINT");
      expect(await again.exit(), again.output()).toBe(0);
    },
    600_000,
  );

  test("a temporary folder that cannot hold worker pipes refuses agent work, and nothing else", async () => {
    // Real where this folder cannot, as on a Windows mount. Elsewhere the server is given that one answer.
    const real = !folderHoldsPipes(),
      preload = join(scratch, "fifo-fault.cjs");
    writeFileSync(
      preload,
      `require("node:fs").fstatSync = require(${JSON.stringify(
        join(repo, "tests/helpers/unlinked-fifo-fault.cjs"),
      )}).fstatWithoutUnlinkedFifos;\n`,
    );
    const state = join(mkdtempSync(join(ground, "voyage-")), "state");
    const command = start(
      ["--sample", "--state", state, "--trust"],
      real ? {} : { BUN_OPTIONS: `--preload=${preload}` },
    );
    const url = await command.url(),
      brain = join(state, "sample-brain");
    const page = await open(url);
    await openFile(page, "me", "identity.md", "None of the crew survived Thrinacia.");
    await page
      .getByRole("textbox", { name: "Ask your brain anything..." })
      .fill("Record who mends the sails");
    await page.keyboard.press("Enter");
    await page
      .getByRole("main")
      .getByText(FOLDER_REASON)
      .first()
      .waitFor()
      .catch(async () =>
        expect.unreachable(`FOLDER_REFUSAL_SAYS_WHY: ${await page.locator("main").innerText()}`),
      );
    expect(asked, "FOLDER_REFUSAL_ASKS_NO_MODEL").toEqual([]);
    // The composer says what Settings says, not that a hosted sandbox is missing.
    const notice = page.locator('[data-capability-notice="agent_turns"]');
    await notice
      .getByText(FOLDER_REMEDY)
      .waitFor()
      .catch(async () =>
        expect.unreachable(`FOLDER_NOTICE_SAYS_REMEDY: ${await page.locator("main").innerText()}`),
      );
    await notice.getByRole("button", { name: "Details: Chat with an agent" }).waitFor();
    expect(await page.locator("[data-worker-host-notice]").count(), "ONE_NOTICE").toBe(0);
    const search = await fetch(new URL("/api/brain/search?q=raft", url));
    expect(await search.text(), "SEARCH_STAYS").toContain("projects/active");

    const from = await report(url);
    for (const id of ["agent_turns", "voice_tasks", "worker_isolation"])
      expect(entry(from, id), id).toMatchObject({
        availability: "unavailable",
        reason: "temporary_folder_unsupported",
      });
    expect(entry(from, "repository_code")).toMatchObject({ availability: "available" });
    const system = await openSystem(page);
    await system.getByText(FOLDER_REASON).first().waitFor();
    await system.getByText(FOLDER_REMEDY).first().waitFor();
    observed(`temporary folder without worker pipes, ${real ? "real" : "simulated"}`, brain, from);
    command.child.kill("SIGTERM");
    expect(await command.exit(), command.output()).toBe(0);
    await page.close();
  }, 400_000);
});
