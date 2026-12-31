/**
 * Agent turns in trusted local mode (#3137): a server, a client and a loopback
 * stand-in for the model, for the real Claude Code CLI and the real pi worker.
 * `local-turns.test.ts` runs the shared cases with an isolated worker and
 * `local-turns-unconfined.test.ts` on a machine that cannot isolate one. It
 * registers nothing until one of them calls it.
 */
import { expect, spyOn } from "bun:test";
import * as fs from "node:fs";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { offlineClaudeSuite } from "../../../../tests/helpers/offline-claude-suite";
import { fstatWithoutUnlinkedFifos } from "../../../../tests/helpers/unlinked-fifo-fault.cjs";
import { until } from "../../../../tests/helpers/until";
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import {
  body,
  history,
  identical,
  system,
  type Exchange,
} from "../../../../tests/helpers/provider-history";
import {
  isSessionTitleRequest,
  nativeModelReply,
} from "../../../ui-backend-claude/tests/helpers/native-model-reply";
import { git } from "../../../core/tests/git-fixture";
import { createApp, type BrainUiApp, type CreateAppOptions } from "../../src/app";
import { fakeLiveProvider, SILENCE } from "./live-conversation";
import { testServerConfig } from "./test-config";

type Frame = Record<string, unknown> & { type: string };
export type Isolation = "isolated" | "unconfined";
type Backend = "claude" | "pi";
const BACKENDS: [Backend][] = [["claude"], ["pi"]];
const CLAUDE_LOGIN = `sk-ant-oat01-${"o".repeat(95)}AA`,
  PI_KEY = "odysseus-pi-anthropic-key",
  GOOGLE_KEY = "odysseus-pi-google-key",
  OTHER_KEY = "odysseus-unrelated-key";

/** A host tool the model calls, by the end of its name: each backend prefixes it differently. */
interface HostToolCall {
  tool: string;
  input: Record<string, unknown>;
}
const offered = (raw: string, tool: string): string =>
  (JSON.parse(raw) as { tools: { name: string }[] }).tools.find(({ name }) => name.endsWith(tool))
    ?.name ?? `${tool} was not offered`;

/** The registrars `offlineClaudeSuite` gives: the CLI starts only inside its isolation (#6477). */
type Registrars = ReturnType<typeof offlineClaudeSuite>;

export function localTurnCases(
  { afterAll, afterEach, beforeAll, describe, test }: Registrars,
  isolation: Isolation,
) {
  let scratch: string;
  const savedEnv = { ...process.env };
  const running: { app: BrainUiApp; server: ReturnType<typeof Bun.serve>; socket?: WebSocket }[] =
    [];

  /** Every inference request, title helpers aside, with the answer it got. */
  let requests: (Exchange & { credential: string | null })[] = [];
  /** What the model does next, one entry per request; it answers plainly when there is none. */
  let script: (string | HostToolCall)[] = [];
  let answered = 0;
  let model: ReturnType<typeof Bun.serve>;

  const googleReply = () =>
    new Response(
      `data: ${JSON.stringify({
        candidates: [
          {
            content: { role: "model", parts: [{ text: "Done." }] },
            finishReason: "STOP",
            index: 0,
          },
        ],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );

  beforeAll(() => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-local-turns-")));
    model = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url),
          raw = await request.text();
        const google = pathname.includes(":streamGenerateContent");
        if (!google && !pathname.endsWith("/v1/messages"))
          return new Response(null, { status: 404 });
        if (isSessionTitleRequest(JSON.parse(raw))) return nativeModelReply();
        const step = script.shift(),
          pi = !raw.includes('"name":"Bash"'),
          id = `toolu_ithaca_${++answered}`,
          call =
            step === undefined
              ? undefined
              : typeof step === "string"
                ? { id, name: pi ? "bash" : "Bash", input: { command: step } }
                : { id, name: offered(raw, step.tool), input: step.input };
        requests.push({
          turn: requests.length + 1,
          path: pathname,
          raw,
          main: true,
          answer: {
            role: "assistant",
            content: [call ? { type: "tool_use", ...call } : { type: "text", text: "Done." }],
          },
          credential:
            request.headers.get("authorization") ??
            request.headers.get("x-api-key") ??
            request.headers.get("x-goog-api-key"),
        });
        if (google) return googleReply();
        // One ID per message, as a provider gives: a stored history joins blocks that share one.
        const reply = nativeModelReply(call);
        return new Response(
          (await reply.text()).replace("msg_ithaca", `msg_ithaca_${answered}`),
          reply,
        );
      },
    });
    const claude = join(scratch, "claude"),
      pi = join(scratch, "pi");
    mkdirSync(claude);
    mkdirSync(pi);
    writeFileSync(
      join(claude, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: CLAUDE_LOGIN,
          refreshToken: "odysseus-refresh",
          expiresAt: Date.now() + 86_400_000,
          scopes: ["user:inference", "user:profile"],
          subscriptionType: "max",
        },
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(pi, "models.json"),
      JSON.stringify({
        providers: {
          anthropic: { baseUrl: model.url.origin, apiKey: "$ODYSSEUS_ANTHROPIC_KEY" },
          google: { baseUrl: `${model.url.origin}/v1beta`, apiKey: "$ODYSSEUS_GOOGLE_KEY" },
        },
      }),
    );
    writeFileSync(
      join(pi, "auth.json"),
      JSON.stringify({ openai: { type: "api_key", key: OTHER_KEY } }),
      { mode: 0o600 },
    );
    for (const name of Object.keys(process.env))
      if (/^(ANTHROPIC|CLAUDE|OPENAI|GEMINI|GOOGLE|PI_|BRAIN_UI_|AGENT_)/u.test(name))
        delete process.env[name];
    Object.assign(process.env, {
      CLAUDE_CONFIG_DIR: claude,
      PI_CODING_AGENT_DIR: pi,
      ANTHROPIC_BASE_URL: model.url.origin,
      BRAIN_UI_CLAUDE_OAUTH_ORIGINS: model.url.origin,
      BRAIN_UI_PI_CREDENTIAL_ORIGINS: `anthropic=${model.url.origin};google=${model.url.origin}`,
      ODYSSEUS_ANTHROPIC_KEY: PI_KEY,
      ODYSSEUS_GOOGLE_KEY: GOOGLE_KEY,
      ODYSSEUS_UNRELATED_SECRET_KEY: OTHER_KEY,
    });
  });
  afterEach(async () => {
    for (const { app, server, socket } of running.splice(0)) {
      socket?.close();
      server.stop(true);
      await app.close();
    }
    requests = [];
    script = [];
  });
  afterAll(() => {
    model.stop(true);
    for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
    Object.assign(process.env, savedEnv);
    rmSync(scratch, { recursive: true, force: true });
  });

  /** A trusted repository; `policy` is its governance policy's frontmatter. */
  function repository(policy?: string): { brain: string; db: string; ran: string } {
    const root = mkdtempSync(join(scratch, "voyage-")),
      brain = join(root, "ithaca"),
      ran = join(root, "ran");
    const write = (path: string, text: string, mode = 0o644) => {
      mkdirSync(join(brain, path, ".."), { recursive: true });
      writeFileSync(join(brain, path), text, { mode });
    };
    write("projects/_index.md", "# The voyage home\n\nThe crew keeps its list here.\n");
    write("AGENTS.md", "Penelope keeps the house. Keep notes in projects/.\n");
    write(".gitignore", "/.brain/\n/.brain-index/\n");
    write(
      "node_modules/.bin/brain",
      `#!/bin/sh\necho "cli $1" >> '${ran}'\necho '{"results":[]}'\n`,
      0o755,
    );
    if (policy)
      write(
        "context/policies/governance.md",
        `---\nschema_version: 1\n${policy}---\nPenelope keeps the policy.\n`,
      );
    Bun.spawnSync(["git", "init", "-q", brain]);
    mkdirSync(join(root, "state"));
    return { brain, db: join(root, "state", "ui.db"), ran };
  }

  async function start(
    place: ReturnType<typeof repository>,
    env: Record<string, string | undefined> = {},
    options: CreateAppOptions = {},
  ) {
    const app = await createApp({
      ...options,
      config: testServerConfig(place, {
        BRAIN_UI_MODE: "local",
        BRAIN_UI_LOCAL_TRUST: place.brain,
        AGENT_BACKEND: "claude",
        BRAIN_UI_PI_PROFILES: JSON.stringify([
          { id: "pi-anthropic", label: "pi", vendor: "anthropic", model: "claude-haiku-4-5" },
          { id: "pi-google", label: "pi Google", vendor: "google", model: "gemini-2.5-flash" },
        ]),
        ...env,
      }),
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, bun) => app.fetch(request, { server: bun }),
      websocket: app.websocket,
    });
    const entry: (typeof running)[number] = { app, server };
    running.push(entry);
    const frames: Frame[] = [];
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
      headers: { Origin: server.url.origin },
    } as never);
    entry.socket = socket;
    socket.onmessage = ({ data }) => frames.push(JSON.parse(String(data)) as Frame);
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error("the socket did not open"));
    });
    let sent = 0;
    const client = {
      app,
      url: server.url,
      frames,
      send: (message: Record<string, unknown>) => socket.send(JSON.stringify(message)),
      /** The first frame of these types after `from`. */
      async next(types: string[], from: number): Promise<Frame> {
        const found = () => frames.slice(from).find((frame) => types.includes(frame.type));
        await until(
          () => found() !== undefined,
          () => JSON.stringify(frames.slice(from)),
          watchdogMs(60_000),
        );
        return found()!;
      },
      /** One chat turn, to its result or its refusal. */
      async turn(
        text: string,
        more: Record<string, unknown> = {},
        ends = ["result", "error"],
      ): Promise<Frame> {
        const from = frames.length;
        client.send({ type: "chat_message", text, requestId: `voyage-${++sent}`, ...more });
        return client.next(ends, from);
      },
      async report() {
        const response = await fetch(new URL("/api/status", server.url));
        return ((await response.json()) as { capabilityReport: any }).capabilityReport;
      },
    };
    return client;
  }

  const succeeded = (frame: Frame) =>
    expect(frame, JSON.stringify(frame)).toMatchObject({ type: "result", isError: false });
  const sessionOf = (frame: Frame) => frame.sessionId as string;
  const piModel = (backend: Backend) => (backend === "pi" ? { providerId: "pi-anthropic" } : {});
  const alive = (pid: number) => {
    try {
      return !/^\d+ \(.*\) [ZX]/su.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
      return false;
    }
  };
  const localWorkerDirectories = () =>
    readdirSync(tmpdir()).filter((name) => name.startsWith("brain-local-worker-"));

  describe("a trusted local turn", () => {
    test.each(BACKENDS)(
      "%s: writes the brain, keeps credentials on the host and history byte-stable",
      async (backend) => {
        const place = repository();
        const client = await start(place);
        script = [
          `printf 'Elpenor mends the sails.\\n' > projects/crew.md; env | grep -c 'odysseus-pi-\\|odysseus-unrelated\\|sk-ant-' || true; echo "$HOME"; [ "$(readlink /proc/self/ns/mnt)" = '${readlinkSync("/proc/self/ns/mnt")}' ] && echo ran-unconfined || echo ran-isolated`,
        ];
        const first = await client.turn("Record who mends the sails", piModel(backend));
        succeeded(first);
        expect(readFileSync(join(place.brain, "projects/crew.md"), "utf8")).toBe(
          "Elpenor mends the sails.\n",
        );
        const second = await client.turn("Who mends the sails?", {
          sessionId: sessionOf(first),
          ...piModel(backend),
        });
        succeeded(second);

        expect(requests.map((request) => request.credential)).toEqual(
          requests.map(() => (backend === "claude" ? `Bearer ${CLAUDE_LOGIN}` : PI_KEY)),
        );
        expect(requests).toHaveLength(3);
        for (const [at, next] of requests.slice(1).entries()) {
          const previous = requests[at]!;
          identical(body(previous).tools, body(next).tools, `tools ${at + 1} -> ${at + 2}`);
          identical(system(previous), system(next), `system ${at + 1} -> ${at + 2}`);
          history(previous, next);
        }
        const everything = requests.map((request) => request.raw).join("\n");
        for (const secret of [CLAUDE_LOGIN, PI_KEY, GOOGLE_KEY, OTHER_KEY])
          expect(everything).not.toContain(secret);
        // The command's own count of the secrets it could read in its environment.
        const outcome = JSON.stringify(body(requests[1]!).messages.at(-1));
        expect(outcome).toMatch(/(?:^|[^0-9])0\\n/u);
        expect(outcome).toContain(`ran-${isolation}`);
        expect(localWorkerDirectories()).toEqual([]);
      },
      180_000,
    );

    test.each(BACKENDS)(
      "%s: a denied command does not run",
      async (backend) => {
        const place = repository();
        const client = await start(place);
        script = ["rm -rf projects"];
        client.send({
          type: "chat_message",
          text: "Burn the notes",
          requestId: "burn",
          ...piModel(backend),
        });
        const ask = await client.next(["tool_approval_request", "result", "error"], 0);
        expect(ask.type, JSON.stringify(ask)).toBe("tool_approval_request");
        expect(existsSync(join(place.brain, "projects/_index.md"))).toBe(true);
        client.send({ type: "tool_denial", toolUseId: ask.toolUseId, message: "Keep them." });
        await client.next(["result", "error"], 0);
        expect(existsSync(join(place.brain, "projects/_index.md"))).toBe(true);
      },
      120_000,
    );

    test.each(BACKENDS)(
      "%s: cancelling ends everything the turn started",
      async (backend) => {
        const place = repository();
        const client = await start(place);
        // One child leaves the command's session, as a program that daemonises does.
        script = [`setsid sleep 600 & sleep 601 & touch projects/started.md; wait`];
        client.send({
          type: "chat_message",
          text: "Wait for a fair wind",
          requestId: "wind",
          ...piModel(backend),
        });
        const waiting = () =>
          readdirSync("/proc").filter((name) => {
            if (!/^\d+$/u.test(name)) return false;
            try {
              return /^sleep\0(600|601)\0$/u.test(readFileSync(`/proc/${name}/cmdline`, "utf8"));
            } catch {
              return false;
            }
          });
        await until(
          () => waiting().length === 2,
          () => JSON.stringify(client.frames),
          watchdogMs(60_000),
        );
        const pids = waiting().map(Number);
        const info = await client.next(["session_info"], 0);
        client.send({ type: "cancel", sessionId: info.sessionId });
        const result = await client.next(["result", "error"], 0);
        expect(result.outcome, JSON.stringify(result)).toBe("cancelled");
        await until(
          () => !pids.some(alive),
          () => `still running: ${pids.filter(alive).join(", ")}`,
          watchdogMs(20_000),
        );
        await until(
          () => localWorkerDirectories().length === 0,
          () => localWorkerDirectories().join(", "),
          watchdogMs(20_000),
        );
      },
      120_000,
    );

    test("a pi profile the host relay does not carry uses its own login, and no other provider's", async () => {
      const client = await start(repository());
      succeeded(await client.turn("Who mends the sails?", { providerId: "pi-google" }));
      expect(requests.map((request) => request.credential)).toEqual([GOOGLE_KEY]);
    }, 60_000);

    test.each(BACKENDS)(
      "%s: refuses managed sources and worktrees by name, and works in the chosen repository (#3138)",
      async (backend) => {
        const place = repository();
        git(place.brain, "config", "user.name", "Telemachus");
        git(place.brain, "config", "user.email", "telemachus@ithaca.invalid");
        git(place.brain, "add", ".");
        git(place.brain, "commit", "-qm", "The voyage so far");
        // The developer's own work beside it: a dirty worktree and an unknown repository.
        const own = join(place.brain, "../argos-wt");
        git(place.brain, "worktree", "add", "-q", own, "-b", "argos");
        writeFileSync(join(own, "projects/_index.md"), "Unsaved work.\n");
        const unknown = join(place.brain, "workspaces/argos");
        mkdirSync(unknown, { recursive: true });
        Bun.spawnSync(["git", "init", "-q", unknown]);
        writeFileSync(join(unknown, "keel.txt"), "Half built.\n");
        const fetched: string[] = [];
        const upstream = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch(request) {
            fetched.push(request.url);
            return new Response(null, { status: 404 });
          },
        });
        try {
          const client = await start(place);
          const source = { repository: `${upstream.url.origin}/argos.git`, revision: "main" };
          script = [
            { tool: "reference_source", input: source },
            { tool: "reference_worktree", input: { action: "request", ...source } },
            `echo 'Elpenor mends the sails.' > projects/crew.md && git add projects/crew.md && git commit -qm 'Name the sailmaker' && echo committed`,
          ];
          // pi also reports a refused host tool as an error, and the turn goes on.
          succeeded(await client.turn("Fetch the ship's plans", piModel(backend), ["result"]));
          const results = requests.map((request) => JSON.stringify(body(request).messages.at(-1)));
          expect(results[1]).toContain("Managed sources need native storage.");
          expect(results[2]).toContain("Managed worktrees need native storage.");
          for (const refused of results.slice(1, 3)) {
            expect(refused).toContain("Work in the repository you opened.");
            expect(refused).not.toMatch(/\\"ok\\":\s*true/u);
          }
          expect(results[3]).toContain("committed");
          expect(git(place.brain, "log", "-1", "--format=%s")).toBe("Name the sailmaker");
          const files = await fetch(
            new URL("/api/files/content?path=projects/crew.md", client.url),
          );
          expect(files.status).toBe(200);
        } finally {
          upstream.stop(true);
        }
        expect(fetched).toEqual([]);
        expect(git(place.brain, "worktree", "list").split("\n")).toHaveLength(2);
        expect(readFileSync(join(own, "projects/_index.md"), "utf8")).toBe("Unsaved work.\n");
        expect(readFileSync(join(unknown, "keel.txt"), "utf8")).toBe("Half built.\n");
      },
      120_000,
    );

    test.each(BACKENDS)(
      "%s: refuses a policy change by name, with no card, and goes on (#3136)",
      async (backend) => {
        const place = repository("protect: []\n"),
          policy = join(place.brain, "context/policies/governance.md"),
          before = readFileSync(policy, "utf8");
        const client = await start(place);
        script = [
          {
            tool: "propose_policy_change",
            input: {
              content: `${before}Telemachus may read it.\n`,
              rationale: "Let Telemachus read the policy.",
            },
          },
          "echo 'Elpenor.' > projects/crew.md && echo recorded",
        ];
        // An approval card would hold the turn: nobody answers one here.
        succeeded(await client.turn("Let Telemachus read it", piModel(backend), ["result"]));
        const results = requests.map((request) => JSON.stringify(body(request).messages.at(-1)));
        expect(results[1], "SAYS_WHAT_IS_MISSING").toContain("Nothing was proposed or written.");
        expect(results[1]).toContain("Run this repository on a hosted server.");
        expect(results[2]).toContain("recorded");
        expect(
          client.frames.filter((frame) => frame.type === "tool_approval_request"),
          "NO_CARD_THAT_CANNOT_SUCCEED",
        ).toEqual([]);
        expect(
          running.at(-1)!.app.db.query("SELECT request_id FROM policy_proposals").all(),
        ).toEqual([]);
        expect(readFileSync(policy, "utf8")).toBe(before);
      },
      120_000,
    );

    test.each(BACKENDS)(
      "%s: a turn keeps packages linked from outside scratch, and caches an index would move (#3138)",
      async (backend) => {
        const place = repository();
        // As `bun install` in scratch leaves it: one file with a name in the package cache too.
        const cached = join(place.brain, "../package-cache.js"),
          installed = join(place.brain, ".brain/scratch/node_modules/lyre/index.js"),
          legacy = join(place.brain, ".context-cache.jsonl");
        writeFileSync(cached, "export const strings = 7;\n");
        mkdirSync(join(installed, ".."), { recursive: true });
        linkSync(cached, installed);
        writeFileSync(legacy, '{"k":"ab:raft","v":"A raft"}\n');
        const client = await start(place);
        // An isolated worker is stopped by its mount; the other one only by what it is told.
        const attempt =
          isolation === "isolated"
            ? "cp AGENTS.md .brain/scratch/node_modules/lyre/index.js 2>&1; touch .brain/scratch/new 2>&1; "
            : "";
        for (const name of ["crew", "sails"]) {
          script = [
            `echo 'Elpenor.' > projects/${name}.md; ${attempt}cat .brain/scratch/node_modules/lyre/index.js`,
          ];
          succeeded(await client.turn("Record who mends the sails", piModel(backend)));
          const answer = JSON.stringify(body(requests.at(-1)!).messages.at(-1));
          expect(answer).toContain("strings = 7");
          expect(
            answer.split("Read-only file system").length - 1,
            "TURN_CANNOT_WRITE_SCRATCH",
          ).toBe(attempt ? 2 : 0);
          // Told once, in the message that opens this chat: the system prompt states no fact of a turn.
          const { messages } = body(requests.at(-1)!),
            opening = JSON.stringify(messages.find(({ role }: any) => role === "user")),
            mounted = "`.brain/scratch/` is read-only this turn: hard-linked",
            asked = "Do not write in `.brain/scratch/` this turn: hard-linked",
            isolated = isolation === "isolated";
          expect(opening, "TURN_IS_TOLD_ABOUT_SCRATCH").toContain(isolated ? mounted : asked);
          expect(opening, "AS_ITS_WORKER_REALLY_IS").not.toContain(isolated ? asked : mounted);
          expect(
            JSON.stringify(system(requests.at(-1)!)),
            "SYSTEM_PROMPT_HAS_NO_TURN_FACT",
          ).not.toContain("Where files go in this turn");
          expect(readFileSync(join(place.brain, `projects/${name}.md`), "utf8")).toBe("Elpenor.\n");
          expect(existsSync(installed), "TURN_KEEPS_LINKED_PACKAGE").toBe(true);
          expect(readFileSync(cached, "utf8"), "TURN_LEAVES_THE_SHARED_FILE").toBe(
            "export const strings = 7;\n",
          );
          expect(existsSync(join(place.brain, ".brain/scratch/new"))).toBe(false);
          expect(fs.statSync(cached).nlink).toBe(2);
        }
        await running.at(-1)!.app.close();
        expect(readFileSync(legacy, "utf8"), "TURN_KEEPS_CACHE").toBe(
          '{"k":"ab:raft","v":"A raft"}\n',
        );
        expect(readFileSync(place.ran, "utf8"), "NO_INDEX_AFTER_THE_TURN").not.toContain(
          "cli index",
        );

        // The same turn without that file is followed by its index: the check above can fail.
        rmSync(legacy);
        const again = await start(place);
        script = ["echo 'Elpenor.' > projects/oars.md"];
        succeeded(await again.turn("Record who mends the oars", piModel(backend)));
        await until(
          () => readFileSync(place.ran, "utf8").includes("cli index"),
          "the index after a turn",
          watchdogMs(20_000),
        );
      },
      180_000,
    );

    test("the report says what the worker really has", async () => {
      const client = await start(repository());
      succeeded(await client.turn("Who mends the sails?"));
      const report = await client.report();
      const entry = (id: string) => report.capabilities.find((each: any) => each.id === id);
      expect(entry("agent_turns")).toMatchObject({ availability: "available" });
      expect(entry("network_control").availability).toBe(
        isolation === "isolated" ? "available" : "unavailable",
      );
    }, 120_000);
  });

  test("a temporary folder that cannot hold worker pipes refuses agent work alone, until it can (#3140)", async () => {
    // Weaker isolation would also refuse this policy, for a reason that is not the cause here.
    const place = repository(ISOLATION_RULES[0]![1]);
    const fault = spyOn(fs, "fstatSync").mockImplementation(
      fstatWithoutUnlinkedFifos as typeof fs.fstatSync,
    );
    try {
      const client = await start(place);
      for (const backend of ["claude", "pi"] as const) {
        const refused = await client.turn("Record who mends the sails", piModel(backend));
        expect(refused, "UNUSABLE_FOLDER_REFUSES_THE_TURN").toMatchObject({
          type: "error",
          code: "CAPABILITY_UNAVAILABLE",
        });
        expect(refused.message, "UNUSABLE_FOLDER_IS_THE_REASON").toBe(
          "The server's temporary folder is on a filesystem that cannot hold an agent's pipes.",
        );
      }
      expect(requests).toEqual([]);
      expect(localWorkerDirectories()).toEqual([]);
      const report = await client.report();
      const entry = (id: string) => report.capabilities.find((each: any) => each.id === id);
      for (const id of [
        "agent_turns",
        "voice_tasks",
        "worker_isolation",
        "network_control",
        "credential_separation",
        "temporary_storage",
      ])
        expect(entry(id), `UNUSABLE_FOLDER_REPORTED: ${id}`).toMatchObject({
          availability: "unavailable",
          reason: "temporary_folder_unsupported",
          remedy: "move_temporary_folder",
        });
      for (const id of ["browse", "repository_code", "process_limits"])
        expect(entry(id), `OTHER_FEATURES_STAY: ${id}`).toMatchObject({
          availability: "available",
        });
      const file = await fetch(new URL("/api/files/content?path=projects/_index.md", client.url));
      expect(file.status).toBe(200);
      const search = await fetch(new URL("/api/brain/search?q=voyage", client.url));
      expect(search.status, await search.text()).toBe(200);

      // The same server, once the folder works: no restart and no Check again.
      fault.mockRestore();
      const next = await client.turn("Who mends the sails?");
      if (isolation === "isolated") succeeded(next);
      else expect(next.message, "THE_POLICY_IS_THE_REASON_AGAIN").toContain("protect");
      const later = (await client.report()).capabilities.find(
        (each: any) => each.id === "agent_turns",
      );
      expect(later).toMatchObject({ availability: "available" });
    } finally {
      fault.mockRestore();
    }
  }, 120_000);

  describe("a voice task", () => {
    async function speak(
      client: Awaited<ReturnType<typeof start>>,
      live: ReturnType<typeof fakeLiveProvider>,
      text: string,
    ) {
      const hello = await client.next(["server_hello"], 0);
      client.send({ type: "conversation_start", disclosed: hello.conversationProfile });
      const opened = await client.next(["conversation_opened", "error"], 0);
      expect(opened.type, JSON.stringify(opened)).toBe("conversation_opened");
      const scope = { conversationId: opened.conversationId, epoch: opened.epoch },
        voice = live.sessions[0]!;
      client.send({
        type: "conversation_audio",
        ...scope,
        utteranceId: "u-ithaca",
        sequence: 0,
        rate: 16000,
        pcm: SILENCE,
      });
      await until(
        () => voice.audio.length === 1,
        () => JSON.stringify(client.frames),
      );
      voice.emit({
        kind: "input_fragment",
        utteranceId: "u-ithaca",
        sequence: 0,
        text,
        finalization: "unknown",
        certainty: "unknown",
        origin: "user",
      });
      await client.next(["conversation_event"], 0);
      const from = client.frames.length;
      client.send({
        type: "conversation_commit",
        ...scope,
        utteranceId: "u-ithaca",
        requestId: "voice-1",
        text,
      });
      return client.next(["result", "error"], from);
    }
    test("is refused by name where the temporary folder cannot hold worker pipes (#3140)", async () => {
      const live = fakeLiveProvider();
      const fault = spyOn(fs, "fstatSync").mockImplementation(
        fstatWithoutUnlinkedFifos as typeof fs.fstatSync,
      );
      try {
        const client = await start(repository(), {}, { conversationProvider: live.provider });
        const refused = await speak(client, live, "Record who mends the sails");
        expect(refused, "UNUSABLE_FOLDER_REFUSES_THE_VOICE_TASK").toMatchObject({
          type: "error",
          code: "CAPABILITY_UNAVAILABLE",
        });
        expect(refused.message).toContain("cannot hold an agent's pipes");
        expect(requests).toEqual([]);
        expect(localWorkerDirectories()).toEqual([]);
      } finally {
        fault.mockRestore();
      }
    }, 120_000);

    test("runs on the host under the same authority", async () => {
      const place = repository(),
        live = fakeLiveProvider();
      const client = await start(
        place,
        {},
        {
          conversationProvider: live.provider,
        },
      );
      script = ["printf 'Elpenor.\\n' > projects/crew.md"];
      succeeded(await speak(client, live, "Record who mends the sails"));
      expect(readFileSync(join(place.brain, "projects/crew.md"), "utf8")).toBe("Elpenor.\n");
    }, 120_000);
  });

  return {
    describe,
    test,
    start,
    repository,
    requests: () => requests,
    succeeded,
    localWorkerDirectories,
  };
}

/** Policies only an isolated worker can enforce: the rule a refusal names, and the policy. */
export const ISOLATION_RULES: [string, string][] = [
  ["protect", 'protect: ["people"]\n'],
  ["egress.deny", 'egress:\n  deny: ["scylla.example"]\n'],
];
