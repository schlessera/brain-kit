/**
 * Explicit local mode without the native manager (#3136): what an untrusted
 * repository can and cannot make the server do, over real HTTP and a real
 * WebSocket, and what trusting it changes.
 */
import { Database } from "bun:sqlite";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  onTestFinished,
  spyOn,
  test,
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  FOLLOW_UP_ACTIONS_CAPABILITY,
  PROTOCOL_REV,
  type CapabilityEntry,
  type CapabilityId,
  type CapabilityReport,
  type ClientMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { clientMessageSchema, serverMessageSchema } from "@schlessera/brain-ui-sdk/schemas";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";

import { watchdogMs } from "../../../scripts/test-deadlines";
import { until } from "../../../tests/helpers/until";
import { createOutgoing } from "../../ui-react/src/lib/composer-send";
import { createBrainUiRoot, type BrainUiRoot } from "../../ui-react/src/root";
import { restorationOf } from "../../ui-react/src/stores/chat-state";
import { CAPTURED, reportedFacts } from "../../ui-react/tests/fixtures/capability-reports";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createApp, type BrainUiApp, type CreateAppOptions } from "../src/app";
import { createHostBoundary } from "../src/brain/host-boundary";
import type { ServerConfig } from "../src/config/env";
import { SCRATCH_PRUNE_INTERVAL_MS } from "../src/cron/scratch-prune";
import { resolvePrincipal } from "../src/db/principals";
import { refuseFrame } from "../src/local/gate";
import { resolveLocalMode } from "../src/local/mode";
import { createBridgeContext } from "../src/ws/bridge-capabilities/context";
import { createPolicyProposal } from "../src/ws/bridge-capabilities/policy-proposal";
import { CLIENT_MESSAGE_HANDLERS } from "../src/ws/handlers/index";
import { WsHost } from "../src/ws/host";
import type { RunningTurn } from "../src/ws/turns";
import { makeFakeBackend, resultFrame } from "./helpers/fake-backend";
import { fakeLiveProvider, SILENCE } from "./helpers/live-conversation";
import { createFixtureApp } from "./helpers/native-app-fixture";
import { seedOwnerLogins } from "./helpers/principal";
import { rawWebSocketPeer } from "./helpers/raw-websocket-peer";
import { testServerConfig } from "./helpers/test-config";

const SESSION = "5f0c4c1e-6a51-4c52-9d0e-0d3a6c1b7e10";
let scratch: string;
const gitLog = () => join(scratch, "git.log");
const savedEnv = new Map<string, string | undefined>();
const running: { app: BrainUiApp; server?: ReturnType<typeof Bun.serve> }[] = [];

beforeAll(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-local-")));
  // Every Git process started here, and where: recorded sessions are read without one.
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\necho "$PWD $*" >> '${gitLog()}'\nexec '${Bun.which("git")}' "$@"\n`,
    { mode: 0o755 },
  );
  for (const [name, value] of Object.entries({
    PATH: `${bin}:${process.env.PATH}`,
    CLAUDE_CONFIG_DIR: join(scratch, "claude"),
    PI_CODING_AGENT_DIR: join(scratch, "pi"),
  })) {
    savedEnv.set(name, process.env[name]);
    process.env[name] = value;
  }
});
afterEach(async () => {
  for (const { app, server } of running.splice(0)) {
    server?.stop(true);
    await app.close();
  }
});
afterAll(() => {
  for (const [name, value] of savedEnv)
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  rmSync(scratch, { recursive: true, force: true });
});

interface Repository {
  brain: string;
  db: string;
  /** Written by anything of the repository's that runs. */
  ran: string;
}

/** What of a repository's code has run; empty when none has. */
const record = (ran: string) => (existsSync(ran) ? readFileSync(ran, "utf8") : "");

/** A brain that records, outside itself, that any of its code was run. */
function hostileRepository(name: string): Repository {
  const root = mkdtempSync(join(scratch, `${name}-`)),
    brain = join(root, "ithaca"),
    ran = join(root, "ran"),
    write = (path: string, text: string, mode = 0o644) => {
      mkdirSync(join(brain, path, ".."), { recursive: true });
      writeFileSync(join(brain, path), text, { mode });
    },
    script = (what: string) => `#!/bin/sh\necho ${what} >> '${ran}'\n`,
    module = (what: string) =>
      `require("node:fs").appendFileSync(${JSON.stringify(ran)}, "${what}\\n");\n`;
  mkdirSync(brain, { recursive: true });
  Bun.spawnSync(["git", "init", "-q", brain]);
  write("projects/_index.md", `# ${name} voyage\n\nThe crew keeps its list here.\n`);
  write("package.json", JSON.stringify({ name: "ithaca", private: true }));
  write("brain.config.ts", module("config") + "export default {};\n");
  write("bunfig.toml", `preload = ["./preload.ts"]\n`);
  write("preload.ts", module("preload"));
  write("node_modules/.bin/brain", script("cli") + "echo '{\"results\":[]}'\n", 0o755);
  write(
    ".claude/settings.json",
    JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: `echo hook >> '${ran}'` }] }] },
    }),
  );
  write(".pi/extensions/siren.ts", module("extension") + "export default () => {};\n");
  write("fsmonitor.sh", script("git"), 0o755);
  Bun.spawnSync(["git", "-C", brain, "config", "core.fsmonitor", join(brain, "fsmonitor.sh")]);
  Bun.spawnSync(["git", "-C", brain, "config", "core.hooksPath", join(brain, "hooks")]);
  write("hooks/post-checkout", script("git-hook"), 0o755);
  const db = join(root, "state", "ui.db");
  mkdirSync(join(root, "state"));
  return { brain, db, ran };
}

function recordSession(brain: string): void {
  const project = join(
    process.env.CLAUDE_CONFIG_DIR!,
    "projects",
    brain.replace(/[^a-zA-Z0-9]/gu, "-"),
  );
  mkdirSync(project, { recursive: true });
  const line = (type: "user" | "assistant", uuid: string, parent: string | null, text: string) =>
    JSON.stringify({
      type,
      uuid,
      parentUuid: parent,
      sessionId: SESSION,
      timestamp: "2026-07-12T09:00:00.000Z",
      cwd: brain,
      message: {
        role: type,
        content: type === "user" ? text : [{ type: "text", text }],
        ...(type === "assistant" ? { id: "msg_1", model: "fixture", type: "message" } : {}),
      },
    });
  writeFileSync(
    join(project, `${SESSION}.jsonl`),
    line("user", "11111111-1111-4111-8111-111111111111", null, "Who mends the sails?") +
      "\n" +
      line(
        "assistant",
        "22222222-2222-4222-8222-222222222222",
        "11111111-1111-4111-8111-111111111111",
        "Elpenor does.",
      ) +
      "\n",
  );
}

/** Every path in the repository with its type, size and modification time. */
function treeOf(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name),
        { size, mtimeMs } = statSync(path);
      return `${path} ${entry.isDirectory() ? "directory" : size} ${mtimeMs}`;
    })
    .sort();
}

const localConfig = (
  { brain, db }: Pick<Repository, "brain" | "db">,
  env: Record<string, string | undefined> = {},
): ServerConfig => testServerConfig({ brain, db }, { BRAIN_UI_MODE: "local", ...env });

async function start(
  repository: Repository,
  env: Record<string, string | undefined> = {},
  options: CreateAppOptions = {},
) {
  const app = await createApp({ ...options, config: localConfig(repository, env) });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, bun) => app.fetch(request, { server: bun }),
    websocket: app.websocket,
  });
  running.push({ app, server });
  const get = (path: string, init?: RequestInit) =>
    fetch(new URL(path, server.url), { ...init, headers: { Origin: server.url.origin } });
  return {
    app,
    server,
    get,
    async capability(id: CapabilityId): Promise<CapabilityEntry> {
      await get("/api/status/worker-host", { method: "POST" });
      const { capabilityReport } = (await (await get("/api/status")).json()) as {
        capabilityReport: CapabilityReport;
      };
      return capabilityReport.capabilities.find((entry) => entry.id === id)!;
    },
    /** The first `type` frame that follows `messages`; any other than `error` may come before it. */
    async frames(
      message: Record<string, unknown>,
      type: string,
      ...more: Record<string, unknown>[]
    ) {
      const peer = rawWebSocketPeer(server.port!, false);
      try {
        await peer.upgrade();
        for (const each of [message, ...more]) peer.send(each);
        for (;;) {
          const frame = JSON.parse((await peer.take()).json) as Record<string, unknown>;
          if (frame.type === type) return frame;
          if (frame.type === "error" && type !== "error")
            throw new Error(`answered with an error: ${JSON.stringify(frame)}`);
        }
      } finally {
        peer.socket.destroy();
      }
    },
  };
}

/** A summary asked for as the client asks. */
const HANDOFF = {
  type: "handoff_prepare",
  handoffId: "voyage-home",
  sourceSessionId: SESSION,
  turns: 1,
};

describe("choosing the mode", () => {
  const base = (): ServerConfig => {
    const brain = mkdtempSync(join(scratch, "mode-"));
    return localConfig({ brain, db: join(scratch, "mode.db") });
  };
  test.each<[string, (config: ServerConfig) => ServerConfig, RegExp]>([
    ["every interface", (c) => ({ ...c, host: "" }), /HOST is not set/u],
    ["another interface", (c) => ({ ...c, host: "10.0.0.4" }), /HOST is "10\.0\.0\.4"/u],
    [
      "a proxy",
      (c) => ({ ...c, auth: { ...c.auth, trustProxy: true } }),
      /TRUST_PROXY expects requests/u,
    ],
    [
      "a remote browser origin",
      (c) => ({ ...c, allowedOrigins: ["https://ithaca.example"] }),
      /ALLOWED_ORIGINS names "https:\/\/ithaca\.example"/u,
    ],
    [
      "a remote passkey origin",
      (c) => ({ ...c, webauthn: { ...c.webauthn, origins: ["https://ithaca.example"] } }),
      /WEBAUTHN_ORIGINS names/u,
    ],
    [
      "a native manager",
      (c) => ({
        ...c,
        nativeBrain: { socketPath: "/run/none.sock", timeoutMs: 1, maxDeltaBytes: 1 },
      }),
      /configures hosted native storage/u,
    ],
    ["no durable database", (c) => ({ ...c, dbPath: ":memory:" }), /DB_PATH names no file/u],
    [
      "the server inside the brain",
      (c) => ({ ...c, brainPath: process.cwd() }),
      /working directory is inside the brain/u,
    ],
    [
      "trust in another repository",
      (c) => ({ ...c, localTrust: scratch }),
      /which is not the configured brain/u,
    ],
    [
      "trust in a relative path",
      (c) => ({ ...c, localTrust: "ithaca" }),
      /which is not the configured brain/u,
    ],
  ])("local mode refuses %s", (_name, change, message) => {
    expect(() => resolveLocalMode(change(base()))).toThrow(message);
  });
  test("nothing but an explicit setting selects it", () => {
    expect(resolveLocalMode(base())?.trusted).toBe(false);
    expect(resolveLocalMode({ ...base(), mode: undefined })).toBeUndefined();
    expect(() => localConfig(hostileRepository("mode"), { BRAIN_UI_MODE: "auto" })).toThrow(
      'BRAIN_UI_MODE must be "hosted" or "local", got "auto".',
    );
    expect(() => resolveLocalMode({ ...base(), mode: "hosted", localTrust: scratch })).toThrow(
      "BRAIN_UI_LOCAL_TRUST applies only to local mode",
    );
  });
  test("a hosted server without its native manager still refuses, and leaves nothing behind", async () => {
    const { brain, db } = hostileRepository("hosted");
    await expect(createApp({ config: testServerConfig({ brain, db }) })).rejects.toThrow(
      "Hosted workers require managed Btrfs storage. Configure the native brain manager and BRAIN_UI_NATIVE_BRAIN_SOCKET; full-copy fallback is unsupported.",
    );
    expect(existsSync(db)).toBe(false);
  });
});

describe("an untrusted repository", () => {
  test("is served as data, runs nothing and is left exactly as it was", async () => {
    const repository = hostileRepository("untrusted"),
      spa = mkdtempSync(join(scratch, "spa-"));
    writeFileSync(join(spa, "index.html"), "<title>Ithaca</title>");
    recordSession(repository.brain);
    rmSync(gitLog(), { force: true });
    const before = treeOf(repository.brain),
      { app, get, frames, capability } = await start(repository, {}, { staticRoot: spa });

    expect(await (await get("/settings/system")).text()).toContain("Ithaca");
    for (const path of [
      "/api/auth/methods",
      "/api/vpn-check",
      "/api/status",
      "/api/files/tree?path=projects",
      "/api/activity/runs",
      "/api/agent-policy",
      "/api/drafts",
      "/api/governance/events",
      "/api/models",
      "/api/providers",
      "/api/storage",
      "/api/storage/removals",
      "/api/settings/voice",
      "/api/trust-settings",
      "/api/voice/personas",
    ])
      expect(`${path} ${(await get(path)).status}`).toBe(`${path} 200`);
    expect(await (await get("/api/files/content?path=projects/_index.md")).text()).toContain(
      "The crew keeps its list here.",
    );

    const sessions = JSON.stringify(await (await get("/api/sessions")).json());
    expect(sessions).toContain(SESSION);
    expect(JSON.stringify(await (await get(`/api/sessions/${SESSION}`)).json())).toContain(
      "Elpenor does.",
    );
    const unknown = "00000000-0000-4000-8000-000000000000";
    await get(`/api/sessions/${unknown}`);
    expect(
      JSON.stringify(
        await frames({ type: "session_resume", sessionId: SESSION }, "session_history"),
      ),
    ).toContain("Elpenor does.");

    const refusal = {
      error: "capability_unavailable",
      capabilityId: "repository_code",
      reason: "pre_trust",
      message: "The server was not told to trust this repository, so its code does not run.",
      remedy: "restart_with_trust",
    };
    for (const [path, method] of [
      ["/api/brain/search?q=sails", "GET"],
      ["/api/brain/sync", "POST"],
      ["/api/brain/index", "POST"],
      ["/api/graph/meta", "GET"],
      ["/api/modules", "GET"],
      ["/api/skills", "GET"],
      ["/api/hygiene/review", "GET"],
      ["/api/voice/keyterms", "GET"],
      ["/api/render", "POST"],
      ["/api/storage/scans", "POST"],
      ["/api/a-route-added-later", "GET"],
    ] as const) {
      const response = await get(path, { method });
      expect([path, response.status, await response.json()]).toEqual([path, 503, refusal]);
    }
    expect(
      await frames({ type: "chat_message", text: "Mend the sails", requestId: "sails" }, "error"),
    ).toMatchObject({
      code: "CAPABILITY_UNAVAILABLE",
      requestId: "sails",
      message: refusal.message,
    });

    // Only `requestId` and `sessionId` are echoed, so a message with neither is answered with neither.
    for (const [message, echoed] of [
      [{ type: "chat_message", text: "Go on", sessionId: SESSION }, { sessionId: SESSION }],
      [{ type: "conversation_endpoint", conversationId: "talk", epoch: 1, utteranceId: "one" }, {}],
    ] as const)
      expect(await frames(message, "error"), "LOCAL_REFUSAL_ON_THE_WIRE").toEqual({
        type: "error",
        code: "CAPABILITY_UNAVAILABLE",
        message: refusal.message,
        ...echoed,
      });
    expect(await frames(HANDOFF, "handoff_draft"), "LOCAL_HANDOFF_REFUSAL_ON_THE_WIRE").toEqual({
      type: "handoff_draft",
      handoffId: HANDOFF.handoffId,
      state: "failed",
      message: refusal.message,
    });
    // Stopping a summary that never ran is no refusal: the next answer is the ping's.
    await frames({ type: "handoff_prepare_cancel", handoffId: HANDOFF.handoffId }, "pong", {
      type: "ping",
      probeId: "stopped",
    });
    expect(await frames({ type: "ping", probeId: "hello" }, "server_hello")).toMatchObject({
      capabilities: { handoffSummary: false },
    });

    expect(await capability("browse")).toMatchObject({ availability: "available" });
    expect(await capability("agent_turns")).toMatchObject({
      availability: "unavailable",
      reason: "pre_trust",
    });
    const machine: CapabilityId[] =
      (await capability("worker_isolation")).availability === "available"
        ? []
        : ["worker_isolation", "temporary_storage"];
    const { capabilityReport } = (await (await get("/api/status")).json()) as {
      capabilityReport: CapabilityReport;
    };
    expect(
      reportedFacts(CAPTURED.localPreTrust, machine),
      "CAPTURED_FACTS_ARE_THE_SERVERS",
    ).toEqual(reportedFacts(capabilityReport, machine));
    // Work that never crosses a route is refused by the boundary itself.
    await app.wsHost.applicationPlanner!.index(repository.brain, undefined).catch(() => {});

    await app.close();
    expect(record(repository.ran)).toBe("");
    expect(record(gitLog())).toBe("");
    expect(treeOf(repository.brain)).toEqual(before);
  });

  test("a boot that fails later removes what it had made", async () => {
    const { brain, db } = hostileRepository("partial"),
      checks = () =>
        readdirSync(tmpdir()).filter((name) => name.startsWith("brain-ui-worker-check-"));
    const before = checks();
    await expect(
      createApp({
        config: localConfig(
          { brain, db },
          { AUTH_MODE: "password", COOKIE_SECRET: "x".repeat(40) },
        ),
      }),
    ).rejects.toThrow("BRAIN_UI_PASSWORD_HASH");
    expect(checks()).toEqual(before);
  });
});

describe("a trusted repository", () => {
  const trusted = (repository: Repository) =>
    start(repository, { BRAIN_UI_LOCAL_TRUST: repository.brain });

  test("runs its code with the server's access, and still nothing that needs native storage", async () => {
    const repository = hostileRepository("trusted"),
      { get, capability, frames } = await trusted(repository);
    expect(await frames({ type: "ping", probeId: "hello" }, "server_hello")).toMatchObject({
      capabilities: { handoffSummary: false },
    });
    expect(await frames(HANDOFF, "handoff_draft"), "LOCAL_HANDOFF_REFUSAL_ON_THE_WIRE").toEqual({
      type: "handoff_draft",
      handoffId: HANDOFF.handoffId,
      state: "failed",
      message: "This action is not available in local mode.",
    });
    const search = await get("/api/brain/search?q=sails");
    expect(search.status).toBe(200);
    await until(() => existsSync(repository.ran), "the brain's own CLI ran");
    expect(await capability("repository_code")).toMatchObject({
      availability: "available",
      guarantee: { strength: "none" },
    });

    for (const [path, id, reason] of [
      ["/api/queue", "unattended", "disabled_in_local_mode"],
      ["/api/share", "unattended", "disabled_in_local_mode"],
      ["/api/schedules", "unattended", "disabled_in_local_mode"],
      [`/api/sessions/${SESSION}/turns/one/revert`, "undo", "snapshot_unavailable"],
      ["/api/storage/removals", "undo", "snapshot_unavailable"],
      ["/api/trust-settings/prepare", "undo", "snapshot_unavailable"],
      ["/api/files/keep", "undo", "snapshot_unavailable"],
    ] as const) {
      const response = await get(path, { method: "POST" });
      expect([path, response.status, await response.json()]).toEqual([
        path,
        503,
        expect.objectContaining({ capabilityId: id, reason }),
      ]);
    }
    // The owner's own Git sync is ordinary work in the chosen repository (#3138).
    const sync = await get("/api/brain/sync", { method: "POST" });
    expect(sync.status).toBe(200);
    const stream = await sync.text();
    expect(stream).toContain('"type":"done"');
    expect(stream).toContain('"success":true');
    for (const id of ["undo", "managed_sources", "managed_worktrees"] as const)
      expect((await capability(id)).availability).toBe("unavailable");
    expect(await capability("unattended")).toMatchObject({ availability: "disabled" });
  });

  test("gives a chat no schedule tools, though the server names the origins for them (#916)", async () => {
    const repository = hostileRepository("schedules");
    const { app } = await start(repository, {
      BRAIN_UI_LOCAL_TRUST: repository.brain,
      BRAIN_UI_SCHEDULE_INFERENCE_ORIGINS: "https://inference.example",
    });
    expect(app.wsHost.configuredCapabilities, "LOCAL_CHAT_CARRIES_SCHEDULES").not.toContain(
      "schedules",
    );
    // What a chat that a hosted run opened with the tools would reach.
    expect(app.wsHost.scheduleTools, "LOCAL_HOST_SERVES_SCHEDULES").toBeUndefined();
  });

  test("keeps what a hosted run recorded about managed worktrees, and touches none of it (#3138)", async () => {
    const repository = hostileRepository("retained");
    await (await trusted(repository)).app.close();
    running.length = 0;
    const root = join(repository.db, "../reference/argos");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "keel.txt"), "Half built.\n");
    const rows = () => {
      const db = new Database(repository.db, { readonly: true });
      try {
        return [
          db.query("SELECT * FROM reference_roots").all(),
          db.query("SELECT * FROM reference_worktrees").all(),
        ];
      } finally {
        db.close();
      }
    };
    const db = new Database(repository.db);
    // A worktree still being made, and one whose use ended long ago: a hosted start would settle both.
    db.run(
      "INSERT INTO reference_roots VALUES ('argos-root', 'public', 'https://ithaca.invalid/argos', 'main', 'staging', 1)",
    );
    for (const [id, state] of [
      ["argos-new", "creating"],
      ["argos-old", "active"],
    ])
      db.run(
        `INSERT INTO reference_worktrees (id, principal_id, domain, repository, revision, source_root, allowance, state, created_at, accessed_at)
         VALUES (?, 'owner', 'public', 'https://ithaca.invalid/argos', 'main', 'argos-root', 1, ?, 1, 1)`,
        [id!, state!],
      );
    db.close();
    const before = rows();
    expect(before[1]).toHaveLength(2);
    const { app, get, capability } = await trusted(repository);
    expect((await capability("managed_worktrees")).availability).toBe("unavailable");
    expect((await get("/api/files/tree?path=projects")).status).toBe(200);
    await app.close();
    running.length = 0;
    expect(rows()).toEqual(before);
    expect(readFileSync(join(root, "keel.txt"), "utf8")).toBe("Half built.\n");
  });

  test("loses that trust when another directory takes its place", async () => {
    const repository = hostileRepository("replaced"),
      { app, get, capability } = await trusted(repository);
    const other = hostileRepository("impostor");
    renameSync(repository.brain, `${repository.brain}-moved`);
    renameSync(other.brain, repository.brain);
    const response = await get("/api/brain/search?q=sails");
    expect([response.status, await response.json()]).toEqual([
      503,
      expect.objectContaining({ reason: "identity_changed" }),
    ]);
    expect(await capability("repository_code")).toMatchObject({ reason: "identity_changed" });
    await app.wsHost.applicationPlanner!.index(repository.brain, undefined).catch(() => {});
    await app.close();
    expect(record(other.ran)).toBe("");
  });
});

/**
 * What a developer left in the scratch area that the prune policy would take:
 * one note past seven days, and a file that puts the area over one gigabyte.
 */
function pruneable(brain: string) {
  const area = join(brain, ".brain/scratch"),
    aged = (name: string, days: number) => {
      const at = new Date(Date.now() - days * 86_400_000);
      utimesSync(join(area, name), at, at);
      return join(area, name);
    };
  mkdirSync(area, { recursive: true });
  for (const name of ["old-chart.md", "hull.bin", "crew.md"])
    writeFileSync(join(area, name), "Odysseus drew this.\n");
  truncateSync(join(area, "hull.bin"), 1024 ** 3);
  return { old: aged("old-chart.md", 10), large: aged("hull.bin", 1), recent: aged("crew.md", 0) };
}

describe("a developer's own scratch files (#3140)", () => {
  test.each([["untrusted"], ["trusted"]] as const)(
    "nothing removes them from an opened repository (%s) at boot, hourly or on a tool's request",
    async (trust) => {
      const repository = hostileRepository(`scratch-${trust}`),
        files = pruneable(repository.brain),
        kept = () => Object.values(files).map((path) => existsSync(path));
      // The brain's real CLI, so a pass that is started does remove files.
      writeFileSync(
        join(repository.brain, "node_modules/.bin/brain"),
        `#!/bin/sh\necho "cli $*" >> '${repository.ran}'\nexec '${process.execPath}' '${join(import.meta.dir, "../../core/src/cli/brain.ts")}' "$@"\n`,
      );
      const hourly: (() => void)[] = [],
        interval = spyOn(globalThis, "setInterval");
      let server: Awaited<ReturnType<typeof start>>;
      try {
        server = await start(
          repository,
          trust === "trusted" ? { BRAIN_UI_LOCAL_TRUST: repository.brain } : {},
        );
        for (const [callback, ms] of interval.mock.calls)
          if (ms === SCRATCH_PRUNE_INTERVAL_MS) hourly.push(callback as () => void);
      } finally {
        interval.mockRestore();
      }
      const { app, get } = server;
      // Joins the pass boot started, or asks for one as a bridge tool does.
      await app.wsHost.scratchPrune!();
      expect(kept(), "BOOT_KEEPS_SCRATCH").toEqual([true, true, true]);
      if (trust === "trusted") expect(hourly.length, "HOURLY_TIMER_FOUND").toBeGreaterThan(0);
      for (const check of hourly) check();
      await app.wsHost.scratchPrune!();
      expect(kept(), "HOURLY_KEEPS_SCRATCH").toEqual([true, true, true]);
      expect(record(repository.ran), "NO_PRUNE_STARTED").not.toContain("scratch prune");
      if (trust === "trusted") expect(app.wsHost.keepScratch, "MASKS_KEEP_SCRATCH").toBe(true);

      const id = `odysseus-prune-${trust}`,
        asked = await fetch(new URL("/api/storage/maintenance", server.server.url), {
          method: "POST",
          headers: { Origin: server.server.url.origin, "Content-Type": "application/json" },
          body: JSON.stringify({ id, operation: "prune-scratch" }),
        });
      if (trust === "untrusted") {
        expect([asked.status, await asked.json()]).toEqual([
          503,
          expect.objectContaining({ capabilityId: "repository_code", reason: "pre_trust" }),
        ]);
        expect(kept(), "UNTRUSTED_MANUAL_KEEPS_SCRATCH").toEqual([true, true, true]);
        expect(record(repository.ran)).toBe("");
        return;
      }
      // No maintenance worker here, so the owner's request is refused, not
      // answered with a success that removed nothing.
      expect(asked.status, await asked.clone().text()).toBe(202);
      type Receipt = { state: string; reason: string | null };
      let receipt: Receipt;
      const stop = Date.now() + watchdogMs(20_000);
      do {
        receipt = (await (await get(`/api/storage/maintenance/${id}`)).json()) as Receipt;
        await Bun.sleep(10);
      } while (["waiting", "running"].includes(receipt.state) && Date.now() < stop);
      expect([receipt.state, receipt.reason]).toEqual(["refused", "owner_unavailable"]);
      expect(kept(), "REFUSED_PRUNE_KEEPS_SCRATCH").toEqual([true, true, true]);

      // The developer's own command does remove them: the server's pins are
      // complete, and the files above were kept, not out of the policy's reach.
      const pruned = Bun.spawnSync(
        [join(repository.brain, "node_modules/.bin/brain"), "scratch", "prune"],
        { cwd: repository.brain },
      );
      expect(pruned.exitCode, `${pruned.stdout}${pruned.stderr}`).toBe(0);
      expect(kept(), "OWNER_PRUNE_REMOVES").toEqual([false, false, true]);
    },
    60_000,
  );
});

test("the boundary asks before every kind of launch, and again right before the spawn", async () => {
  const { brain, ran } = hostileRepository("boundary");
  let allowed = 0;
  const boundary = createHostBoundary({
    brainPath: brain,
    exec: {},
    local: {
      require() {
        if (allowed-- <= 0) throw new Error("not trusted now");
      },
    },
  });
  const execution = {
    argv: [join(brain, "node_modules/.bin/brain")],
    env: { PATH: process.env.PATH! },
    credentials: false,
    gate: "none" as const,
    purpose: "maintenance",
  };
  for (const launch of [
    () => boundary.run(execution),
    () => boundary.launch(execution),
    async () => boundary.runSync({ ...execution, timeoutMs: 5_000 }),
  ])
    await expect(launch()).rejects.toThrow("not trusted now");
  // Trust withdrawn while a launch is being admitted still stops it.
  for (const kind of ["run", "launch"] as const) {
    allowed = Infinity;
    const admitting = {
      ...execution,
      get credentials() {
        allowed = 0;
        return false;
      },
    };
    const launched: Promise<unknown> =
      kind === "run" ? boundary.run(admitting) : boundary.launch(admitting);
    await expect(launched).rejects.toThrow("not trusted now");
  }
  // A caller that is told "no worker" may import the brain's configuration itself.
  allowed = 0;
  expect(() => boundary.isolated()).toThrow("not trusted now");
  expect(record(ran)).toBe("");
  expect(boundary.status()).toMatchObject({
    available: false,
    reason: "local_mode",
    hostExecution: "host",
  });
});

/** A connection of a current client: every frame it got, and a way to wait for one. */
async function connection(server: ReturnType<typeof Bun.serve>, declared = true) {
  const socket = new WebSocket(new URL("/ws", server.url).href.replace("http", "ws"));
  const got: Record<string, any>[] = [];
  socket.onmessage = ({ data }) => got.push(JSON.parse(String(data)));
  await until(() => got.some((frame) => frame.type === "server_hello"), "the hello");
  const hello = got.find((frame) => frame.type === "server_hello")!;
  const send = (message: Record<string, unknown>) => socket.send(JSON.stringify(message));
  if (declared)
    send({
      type: "client_hello",
      protocolRev: PROTOCOL_REV,
      capabilities: {
        followUpQueue: true,
        [FOLLOW_UP_ACTIONS_CAPABILITY]: true,
        toolResolution: true,
      },
    });
  let probes = 0;
  /** What was answered since the last call, up to a ping of its own. */
  const answered = async () => {
    const probeId = `probe-${++probes}`;
    send({ type: "ping", probeId });
    await until(() => got.some((frame) => frame.probeId === probeId), "the pong");
    return got.splice(0).filter((frame) => frame.type !== "pong");
  };
  await answered();
  return { hello, send, answered, got, close: () => socket.close() };
}

const PRE_TRUST = "The server was not told to trust this repository, so its code does not run.";
const REPLACED = "The brain directory was replaced after the server started.";

/** Put another repository where the opened one was, as a checkout moved while the server runs. */
function replaceDirectory(brain: string) {
  const other = hostileRepository("impostor");
  renameSync(brain, `${brain}-moved`);
  renameSync(other.brain, brain);
  return other;
}

describe("a refused message is answered with what its sender waits for (#3136)", () => {
  const crew = { sessionId: SESSION, turnId: "crew-turn" },
    followUp = { sessionId: SESSION, followUpId: "sails" },
    card = { toolUseId: "harbour", turnId: "crew-turn" },
    asked = { requestId: "who-rows", turnId: "crew-turn" };
  const message = { type: "chat_message", text: "Mend the sails", requestId: "sails-1" };
  /** Each message that is refused, and what answers it beside the reason. Null: a plain `error`. */
  const REFUSED: [Record<string, any>, ((reason: string) => object) | null][] = [
    [message, null],
    [
      {
        type: "draft_save_and_send",
        draftId: "draft-ithaca",
        ifMatch: 0,
        idempotencyKey: "first-save",
        save: { text: "", sessionId: null, attachmentIds: [] },
        message,
      },
      (reason) => ({
        type: "draft_save_receipt",
        draftId: "draft-ithaca",
        requestId: "sails-1",
        status: 503,
        error: expect.objectContaining({
          error: "capability_unavailable",
          capabilityId: "agent_turns",
          message: reason,
        }),
      }),
    ],
    [
      {
        type: "local_exchange",
        sessionId: SESSION,
        exchange: {
          id: "stats-1",
          command: "stats",
          prompt: "/stats",
          answer: "Twelve ships.",
          context: "The owner asked how many ships there are.",
          createdAt: 1,
        },
      },
      (reason) => ({
        type: "local_exchange_result",
        sessionId: SESSION,
        exchangeId: "stats-1",
        saved: false,
        reason,
      }),
    ],
    [
      { type: "retry_turn", sessionId: SESSION, failedTurnId: "lost", requestId: "retry-1" },
      (reason) => ({
        type: "retry_receipt",
        sessionId: SESSION,
        requestId: "retry-1",
        state: "refused",
        message: reason,
      }),
    ],
    [
      {
        type: "scope_decision",
        ...crew,
        eventId: "cap",
        submissionId: "decision-1",
        action: "continue",
      },
      (reason) => ({
        type: "scope_decision_receipt",
        ...crew,
        eventId: "cap",
        submissionId: "decision-1",
        state: "refused",
        reason,
      }),
    ],
    [
      { type: "follow_up_withdraw", ...followUp },
      (reason) => ({
        type: "follow_up_refused",
        ...followUp,
        action: "withdraw",
        code: "unavailable",
        message: reason,
      }),
    ],
    [
      { type: "follow_up_move", ...followUp, moveId: "move-1", to: "first" },
      (reason) => ({
        type: "follow_up_refused",
        ...followUp,
        action: "move",
        moveId: "move-1",
        code: "unavailable",
        message: reason,
      }),
    ],
    [
      { type: "follow_up_hold", ...followUp, editId: "edit-1" },
      (reason) => ({
        type: "follow_up_refused",
        ...followUp,
        action: "hold",
        editId: "edit-1",
        code: "unavailable",
        message: reason,
      }),
    ],
    [
      { type: "follow_up_replace", ...followUp, editId: "edit-1", textVersion: 0, text: "Row" },
      (reason) => ({
        type: "follow_up_refused",
        ...followUp,
        action: "replace",
        editId: "edit-1",
        code: "unavailable",
        message: reason,
      }),
    ],
    [{ type: "follow_up_release", ...followUp, editId: "edit-1" }, null],
    [
      { type: "network_rule_prepare", ...card },
      () => ({ type: "network_rule_review", ...card, refused: { code: "unavailable" } }),
    ],
    ...(
      [
        { type: "ask_user_response", answers: { "Who rows?": "Elpenor" } },
        { type: "ask_user_list_response", answers: { oars: "Elpenor" } },
        { type: "ask_user_rank_response", order: ["raft", "ship"], unchanged: false },
        { type: "ask_user_form_response", answers: {} },
      ] as const
    ).map((answer): [Record<string, any>, () => object] => [
      { ...answer, ...asked, sessionId: SESSION, submissionId: "answer-1" },
      () => ({
        type: "ask_answer_receipt",
        ...asked,
        sessionId: SESSION,
        submissionId: "answer-1",
        state: "closed",
        reason: "refused",
      }),
    ]),
    // An answer that carries no submission has no receipt to be given.
    [{ type: "ask_user_response", ...asked, answers: { "Who rows?": "Elpenor" } }, null],
    [{ type: "ask_user_cancel", ...asked }, null],
    [{ type: "tool_approval", ...card }, null],
    [{ type: "tool_denial", ...card, message: "Not this harbour." }, null],
    [{ type: "location_error", ...asked, code: 1, message: "No fix." }, null],
    [
      {
        type: "location_response",
        ...asked,
        coords: { latitude: 38.4, longitude: 20.7, accuracy: 10 },
        timestamp: 1,
      },
      null,
    ],
    [{ type: "mask_response", ...asked, maskPng: "AAAA" }, null],
    [{ type: "mask_error", ...asked, code: "cancelled", message: "Not drawn." }, null],
    [{ type: "markup_error", ...asked, code: "cancelled", message: "Not drawn." }, null],
    [{ type: "inbox_resolve", itemId: "fee", optionId: "pay" }, null],
    [{ type: "inbox_snooze", itemId: "fee" }, null],
    [{ type: "conversation_start", requestId: "opening-1" }, null],
    [
      {
        type: "conversation_commit",
        conversationId: "talk",
        epoch: 1,
        utteranceId: "one",
        requestId: "spoken-1",
        text: "Mend the sails",
      },
      (reason) => ({
        type: "conversation_work",
        conversationId: "talk",
        epoch: 1,
        utteranceId: "one",
        requestId: "spoken-1",
        state: "refused",
        delivery: "discarded",
        recognized: "",
        submitted: "Mend the sails",
        reason,
      }),
    ],
    // A conversation this connection does not hold.
    [
      {
        type: "conversation_audio",
        conversationId: "talk",
        epoch: 1,
        utteranceId: "one",
        sequence: 0,
        rate: 16_000,
        pcm: SILENCE,
      },
      null,
    ],
    [{ type: "conversation_endpoint", conversationId: "talk", epoch: 1, utteranceId: "one" }, null],
    [
      {
        type: "conversation_playback",
        conversationId: "talk",
        epoch: 1,
        outputId: "said",
        playback: "played",
      },
      null,
    ],
    [
      HANDOFF,
      (reason) => ({
        type: "handoff_draft",
        handoffId: HANDOFF.handoffId,
        state: "failed",
        message: reason,
      }),
    ],
  ];

  test("the table holds every message that is refused, as a client may send it", () => {
    const untrusted = resolveLocalMode(localConfig(hostileRepository("table")))!;
    const refused = (Object.keys(CLIENT_MESSAGE_HANDLERS) as ClientMessage["type"][]).filter(
      (type) => refuseFrame(untrusted, type),
    );
    expect([...new Set(REFUSED.map(([sent]) => sent.type))].sort()).toEqual(refused.sort());
    for (const [sent] of REFUSED)
      expect([sent.type, clientMessageSchema.safeParse(sent).error?.issues]).toEqual([
        sent.type,
        undefined,
      ]);
  });

  for (const [when, reason] of [
    ["before the repository is trusted", PRE_TRUST],
    ["after another directory took its place", REPLACED],
  ] as const)
    test(`${when}, each gets one answer that names it`, async () => {
      const repository = hostileRepository("answers");
      recordSession(repository.brain);
      const replaced = reason === REPLACED;
      const { server, app, get } = await start(
        repository,
        replaced ? { BRAIN_UI_LOCAL_TRUST: repository.brain } : {},
      );
      let other: Repository | undefined;
      if (replaced) other = replaceDirectory(repository.brain);
      for (const [sent, reply] of REFUSED) {
        // One each: a single connection may not send this many at once.
        const client = await connection(server);
        client.send(sent);
        const { requestId, sessionId } = sent;
        const answers = await client.answered();
        expect(answers, `ANSWER_OF ${sent.type}`).toStrictEqual([
          reply?.(reason) ?? {
            type: "error",
            code: "CAPABILITY_UNAVAILABLE",
            message: reason,
            ...(requestId ? { requestId } : {}),
            ...(sessionId ? { sessionId } : {}),
          },
        ]);
        expect(serverMessageSchema.safeParse(answers[0]).success, sent.type).toBe(true);
        client.close();
      }
      // Nothing of the refused save was kept, and nothing ran.
      expect(await (await get("/api/drafts")).json()).toMatchObject({ drafts: [] });
      await app.close();
      running.length = 0;
      expect(record((other ?? repository).ran)).toBe("");
    });

  test("a client that reads no follow-up refusal is told with the plain error", async () => {
    const { server } = await start(hostileRepository("older"));
    const client = await connection(server, false);
    client.send({ type: "follow_up_withdraw", ...followUp });
    expect(await client.answered()).toStrictEqual([
      { type: "error", code: "CAPABILITY_UNAVAILABLE", message: PRE_TRUST, sessionId: SESSION },
    ]);
    client.close();
  });

  test("a message that cannot be read is still a parse error, and a hosted server answers as before", async () => {
    const local = await connection((await start(hostileRepository("unread"))).server);
    // No request in the message: the combined send is not one the host can name.
    local.send({
      type: "draft_save_and_send",
      draftId: "draft-ithaca",
      idempotencyKey: "first-save",
      save: {},
      message: { type: "chat_message", text: "Mend the sails" },
    });
    expect(await local.answered()).toMatchObject([{ type: "error", code: "PARSE_ERROR" }]);
    local.close();

    const { brain, db } = hostileRepository("hosted-answers");
    const app = await createFixtureApp({
      config: testServerConfig({ brain, db }),
      registry: createStaticBackendRegistry([makeFakeBackend({ id: "claude" })], "claude"),
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, bun) => app.fetch(request, { server: bun }),
      websocket: app.websocket,
    });
    running.push({ app, server });
    const hosted = await connection(server);
    hosted.send({ type: "follow_up_withdraw", ...followUp });
    hosted.send({
      type: "retry_turn",
      sessionId: SESSION,
      failedTurnId: "lost",
      requestId: "retry-1",
    });
    const answers = await hosted.answered();
    expect(answers).toContainEqual(expect.objectContaining({ code: "not_pending" }));
    expect(JSON.stringify(answers)).not.toContain("CAPABILITY_UNAVAILABLE");
    hosted.close();
  });

  test("a card or question answered after the directory was replaced comes back, still waiting", async () => {
    // A running turn's journal is broadcast whenever a save of the turn commits, which no
    // message asks for, so under load it lands between an answer and its reply. Each one is
    // held here and let through just before an answer is sent, so that happens every time.
    const publish = WsHost.prototype.publishTurnJournal;
    const saves: ((observedAt: number) => Record<string, unknown>)[] = [];
    const published = spyOn(WsHost.prototype, "publishTurnJournal").mockImplementation(function (
      this: WsHost,
      turnId,
      sessionId,
      summary,
    ) {
      saves.push((observedAt) => {
        const journal = { ...summary, observedAt };
        publish.call(this, turnId, sessionId, journal);
        return { type: "turn_journal", sessionId, turnId, journal };
      });
    });
    onTestFinished(() => published.mockRestore());
    let landed = 0;
    /** Broadcast the turn's journal now, observed later each time: an exact repeat is not sent. */
    const journalLands = () => saves.at(-1)!(++landed);
    const repository = hostileRepository("cards");
    const outcomes: string[] = [];
    const backend = makeFakeBackend({
      id: "claude",
      capabilities: { permissions: true, askUser: true },
      startTurn: async ({ bridge, signal }) => {
        bridge.emit({ type: "session_info", sessionId: SESSION, isNew: true });
        const settled = (what: string) => (result: unknown) =>
          void outcomes.push(`${what} ${JSON.stringify(result)}`);
        void bridge
          .requestPermission({
            toolUseId: "harbour",
            toolName: "Bash",
            input: { command: "ls sails" },
          })
          .then(settled("card"), () => {});
        void bridge.askUser!("who-rows", [
          {
            question: "Who rows?",
            header: "Crew",
            multiSelect: false,
            options: [
              { label: "Elpenor", description: "He is here." },
              { label: "Baius", description: "He steers." },
            ],
          },
        ]).then(settled("question"), () => {});
        await new Promise<void>((done) => signal.addEventListener("abort", () => done()));
      },
    });
    const { server } = await start(
      repository,
      { BRAIN_UI_LOCAL_TRUST: repository.brain },
      { registry: createStaticBackendRegistry([backend], "claude") },
    );
    const client = await connection(server);
    client.send({ type: "chat_message", text: "Who rows?", requestId: "rowing" });
    const raised = (type: string) => client.got.find((frame) => frame.type === type);
    await until(
      () => Boolean(raised("tool_approval_request") && raised("ask_user_request")),
      "the card and the question",
    );
    const card = raised("tool_approval_request")!,
      question = raised("ask_user_request")!;
    await until(() => saves.length > 0, "a save of the turn");
    await client.answered();
    replaceDirectory(repository.brain);
    const refused = { type: "error", code: "CAPABILITY_UNAVAILABLE", message: REPLACED };
    for (const type of ["tool_approval", "tool_denial"] as const) {
      const journal = journalLands();
      expect(journal, "THE_RUNNING_TURNS_JOURNAL").toMatchObject({
        sessionId: SESSION,
        turnId: card.turnId,
      });
      client.send({
        type,
        toolUseId: "harbour",
        turnId: card.turnId,
        ...(card.revision ? { revision: card.revision } : {}),
        ...(type === "tool_denial" ? { message: "No." } : {}),
      });
      expect(await client.answered(), `CARD_COMES_BACK after ${type}`).toEqual([
        journal,
        refused,
        card,
      ]);
    }
    const beside = journalLands();
    client.send({
      type: "ask_user_cancel",
      requestId: question.requestId,
      turnId: question.turnId,
    });
    expect(await client.answered(), "QUESTION_COMES_BACK").toEqual([
      beside,
      { ...refused, requestId: question.requestId },
      question,
    ]);
    // One that names another turn, or no card at all, is told only what it would be told anyway.
    const alone = journalLands();
    client.send({ type: "tool_approval", toolUseId: "harbour", turnId: "another-turn" });
    expect(await client.answered(), "ANOTHER_TURN_IS_ONLY_REFUSED").toEqual([alone, refused]);
    expect(outcomes, "NOTHING_WAS_SETTLED").toEqual([]);
    // Stopping the turn is never refused.
    client.send({ type: "cancel", sessionId: SESSION });
    await until(
      () => client.got.some((f) => f.type === "status" && f.status !== "thinking"),
      "the stop",
    );
    client.close();
  });

  test("a live conversation ends when the directory is replaced, and does not listen on", async () => {
    const repository = hostileRepository("talk");
    const live = fakeLiveProvider();
    const { server } = await start(
      repository,
      { BRAIN_UI_LOCAL_TRUST: repository.brain },
      {
        registry: createStaticBackendRegistry([makeFakeBackend({ id: "claude" })], "claude"),
        conversationProvider: live.provider,
      },
    );
    const client = await connection(server);
    client.send({
      type: "conversation_start",
      requestId: "opening-1",
      disclosed: client.hello.conversationProfile,
    });
    await until(
      () => client.got.some((f) => f.type === "conversation_opened" || f.type === "error"),
      "the opening",
    );
    const opened = client.got.find((f) => f.type === "conversation_opened");
    expect(opened, JSON.stringify(client.got)).toBeDefined();
    await client.answered();
    replaceDirectory(repository.brain);
    const { conversationId, epoch } = opened!;
    const audio = {
      type: "conversation_audio",
      conversationId,
      epoch,
      utteranceId: "one",
      sequence: 0,
      rate: 16_000,
      pcm: SILENCE,
    };
    // Another tab does not hold it, so what that one sends ends nothing here.
    const other = await connection(server);
    other.send(audio);
    expect(await other.answered(), "NOT_ITS_CONVERSATION").toStrictEqual([
      { type: "error", code: "CAPABILITY_UNAVAILABLE", message: REPLACED },
    ]);
    other.close();
    expect(live.sessions[0]!.closed).toBe(false);
    client.send(audio);
    const answers = await client.answered();
    expect(answers, "THE_CONVERSATION_IS_CLOSED").toContainEqual(
      expect.objectContaining({
        type: "conversation_closed",
        conversationId,
        epoch,
        reason: "stopped",
      }),
    );
    expect(live.sessions[0]!.closed).toBe(true);
    expect(live.sessions[0]!.audio, "NOTHING_WAS_HEARD").toEqual([]);
    client.send({ type: "conversation_start", requestId: "opening-2", conversationId });
    expect(await client.answered()).toStrictEqual([
      {
        type: "error",
        code: "CAPABILITY_UNAVAILABLE",
        message: REPLACED,
        requestId: "opening-2",
      },
    ]);
    client.close();
  });
});

describe("this package's own client against a server that refuses (#3136)", () => {
  const roots: BrainUiRoot[] = [];
  const socketDescriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
  afterEach(() => {
    for (const root of roots.splice(0)) root.dispose();
    Object.defineProperty(globalThis, "WebSocket", socketDescriptor);
  });

  /** The client a browser runs, connected to `server`, and every message it sends. */
  async function browser(server: ReturnType<typeof Bun.serve>) {
    const sent: ClientMessage[] = [];
    const Native = socketDescriptor.value as typeof WebSocket;
    Object.defineProperty(globalThis, "WebSocket", {
      ...socketDescriptor,
      value: class extends Native {
        override send(data: Parameters<WebSocket["send"]>[0]) {
          sent.push(JSON.parse(String(data)));
          super.send(data);
        }
      },
    });
    const root = createBrainUiRoot({
      storage: null,
      config: { backendUrl: server.url.origin },
      request: (url, init) =>
        fetch(url, {
          ...(init as RequestInit),
          headers: {
            ...Object.fromEntries(new Headers(init?.headers)),
            Origin: server.url.origin,
          },
        }),
    });
    roots.push(root);
    root.connection.connect();
    await until(() => {
      const { wsStatus, awaitingFirstFrame } = root.stores.connection.getState();
      return wsStatus === "connected" && !awaitingFirstFrame;
    }, "the client connects");
    const of = (type: ClientMessage["type"]) => sent.filter((frame) => frame.type === type);
    /** Everything the client does by itself after an answer, its save's wait and first resend included. */
    const quiet = () => Bun.sleep(2_500);
    return { root, of, quiet };
  }
  const talking = (repository: Repository, trusted: boolean) =>
    start(repository, trusted ? { BRAIN_UI_LOCAL_TRUST: repository.brain } : {}, {
      conversationProvider: fakeLiveProvider().provider,
    });

  for (const [when, trusted, reason] of [
    ["before trust", false, PRE_TRUST],
    ["after the directory is replaced", true, REPLACED],
  ] as const) {
    test(`${when}: a message comes back once with the reason, and its draft is saved`, async () => {
      const repository = hostileRepository("sender");
      const { server, get } = await talking(repository, trusted);
      const { root, of, quiet } = await browser(server);
      if (trusted) replaceDirectory(repository.brain);
      const drafts = () => root.stores.drafts.getState();
      const draftId = drafts().idFor(null);
      drafts().edit(draftId, null, { text: "Mend the sails" });
      const { requestId } = createOutgoing(root, draftId, null, { at: 0, source: "typed" });
      const mine = () => drafts().drafts[draftId]?.snapshots?.[0];
      await until(() => mine()?.state === "returned", "MESSAGE_COMES_BACK");
      expect(mine()).toMatchObject({
        requestId,
        text: "Mend the sails",
        why: { kind: "refused", reason },
      });
      await quiet();
      expect(of("draft_save_and_send"), "ASKED_ONCE").toHaveLength(1);
      expect(of("chat_message")).toEqual([]);
      expect(drafts().sends[requestId]?.state, "NOTHING_IS_PENDING").not.toBe("pending");
      const kept = (await (await get(`/api/drafts/${draftId}`)).json()) as Record<string, any>;
      expect(kept.snapshots, "THE_HOST_KEEPS_THE_DRAFT").toEqual([
        expect.objectContaining({ requestId, text: "Mend the sails", state: "returned" }),
      ]);
    });

    test(`${when}: a retry, an exchange kept here and a voice start each end with the reason`, async () => {
      const repository = hostileRepository("asker");
      recordSession(repository.brain);
      const { server } = await talking(repository, trusted);
      const { root, of } = await browser(server);
      const chat = () => root.stores.chat.getState();
      chat().setActiveSession(SESSION);
      await until(() => !restorationOf(chat()), "the chat is restored");
      if (trusted) replaceDirectory(repository.brain);
      root.connection.handleServerMessage({
        type: "session_history",
        sessionId: SESSION,
        messages: [
          { role: "user", content: "Who mends the sails?", toolCalls: [] },
          {
            role: "assistant",
            content: "Elp",
            toolCalls: [],
            retryOfTurnId: "failed-turn",
            failure: { errorClass: "server_error", message: "The oar broke." },
          },
        ],
      });
      root.connection.handleServerMessage({ type: "status", sessionId: SESSION, status: "idle" });
      expect(root.connection.retryTurn("failed-turn")).toBe("sent");
      await until(() => chat().turnRetries[SESSION]?.state === "refused", "RETRY_IS_REFUSED");
      expect(chat().turnRetries[SESSION]!.message).toBe(reason);

      const exchange = {
        id: "stats-1",
        command: "stats" as const,
        prompt: "/stats",
        answer: "Twelve ships.",
        context: "The owner asked how many ships there are.",
      };
      chat().setLocalExchange(SESSION, { ...exchange, saved: "pending" });
      expect(root.connection.send({ type: "local_exchange", sessionId: SESSION, exchange })).toBe(
        true,
      );
      const marked = () =>
        chat().buffers[SESSION]!.messages.find((each) => each.localExchange)?.localExchange;
      await until(() => marked()?.saved === "unsaved", "EXCHANGE_IS_NOT_SAVED");
      expect(marked()!.reason).toBe(reason);

      const voice = root.connection.conversation;
      voice.enter();
      voice.start();
      await until(() => voice.state.getState().notice === reason, "VOICE_START_ENDS");
      expect(of("conversation_start")).toHaveLength(1);
      // An opening that still waited would send no other: each one is answered.
      for (const tries of [2, 3])
        await until(() => {
          voice.start();
          return of("conversation_start").length === tries;
        }, "A_START_IS_POSSIBLE_AGAIN");
      voice.leave();
    });
  }
});

test("an untrusted and a trusted server share a process without sharing trust", async () => {
  const one = hostileRepository("one"),
    two = hostileRepository("two");
  const [untrusted, trusted] = [
    await start(one),
    await start(two, { BRAIN_UI_LOCAL_TRUST: two.brain }),
  ];
  expect((await trusted.get("/api/brain/search?q=sails")).status).toBe(200);
  expect((await untrusted.get("/api/brain/search?q=sails")).status).toBe(503);
  for (const [name, server] of [
    ["one", untrusted],
    ["two", trusted],
  ] as const)
    expect(await (await server.get("/api/files/content?path=projects/_index.md")).text()).toContain(
      `# ${name} voyage`,
    );
  await trusted.app.close();
  expect((await untrusted.get("/api/status")).status).toBe(200);
  expect(record(one.ran)).toBe("");
});

describe("the governance policy in a trusted repository", () => {
  const POLICY = "context/policies/governance.md",
    before = "---\nschema_version: 1\n---\nPenelope keeps the policy.\n",
    TOOL = "mcp__brain-ui__propose_policy_change";

  test("an agent is told that no policy change can be proposed, before anyone is asked to approve it", async () => {
    const repository = hostileRepository("policy");
    mkdirSync(join(repository.brain, POLICY, ".."), { recursive: true });
    writeFileSync(join(repository.brain, POLICY), before);
    const input = {
      content: `${before}Telemachus may read it.\n`,
      rationale: "Let Telemachus read the policy.",
    };
    const answers: string[] = [];
    let offered = false;
    const backend = makeFakeBackend({
      id: "claude",
      capabilities: { permissions: true },
      startTurn: async ({ bridge }) => {
        bridge.emit({ type: "session_info", sessionId: SESSION, isNew: true });
        offered = typeof bridge.proposePolicyChange === "function";
        // The tool's own handler, then the native permission check that asks before it.
        answers.push(
          await bridge.proposePolicyChange!("policy-tool", input).then(
            (review) => JSON.stringify(review),
            (error: Error) => error.message,
          ),
          await bridge
            .requestPermission({ toolUseId: "policy-check", toolName: TOOL, input })
            .then((decision) =>
              decision.behavior === "deny" ? decision.message : JSON.stringify(decision),
            ),
        );
        bridge.emit(resultFrame(SESSION));
      },
    });
    const { app, server } = await start(
      repository,
      { BRAIN_UI_LOCAL_TRUST: repository.brain },
      { registry: createStaticBackendRegistry([backend], "claude") },
    );
    const peer = rawWebSocketPeer(server.port!, false);
    const frames: Record<string, unknown>[] = [];
    try {
      await peer.upgrade();
      peer.send({ type: "chat_message", text: "Let Telemachus read it", requestId: "policy" });
      for (;;) {
        const frame = JSON.parse((await peer.take()).json) as Record<string, unknown>;
        frames.push(frame);
        // As an owner who approves whatever is asked.
        if (frame.type === "tool_approval_request")
          peer.send({ type: "tool_approval", toolUseId: frame.toolUseId, turnId: frame.turnId });
        if (frame.type === "result" || frame.type === "error") break;
      }
    } finally {
      peer.socket.destroy();
    }
    expect(frames.at(-1), JSON.stringify(frames.at(-1))).toMatchObject({
      type: "result",
      outcome: "success",
    });
    expect(
      frames.filter((frame) => frame.type === "tool_approval_request" || "policyChange" in frame),
      "NO_CARD_THAT_CANNOT_SUCCEED",
    ).toEqual([]);
    expect(offered, "THE_TOOL_STAYS_LISTED").toBe(true);
    expect(answers).toHaveLength(2);
    for (const answer of answers) {
      expect(answer, "SAYS_WHAT_IS_MISSING").toContain(
        "This filesystem cannot take the checkpoints that Undo needs.",
      );
      expect(answer).toContain("Nothing was proposed or written.");
      expect(answer, "SAYS_WHAT_HELPS").toContain(`The owner can edit ${POLICY}`);
      expect(answer).toContain("Run this repository on a hosted server.");
    }
    expect(app.db.query("SELECT request_id FROM policy_proposals").all()).toEqual([]);
    expect(readFileSync(join(repository.brain, POLICY), "utf8")).toBe(before);
  }, 60_000);

  test("a signed-in owner is offered no saved trust rule, since saving one edits the policy", async () => {
    const repository = hostileRepository("rules");
    const saved = {
      id: "0b7f3c52-6d1e-4a55-9f0a-3a1d1d6f2c11",
      label: "The harbor at Pylos",
      selector: { kind: "web_origin", scheme: "https", host: "pylos.example", port: 443 },
      incomingContent: false,
      recipientWhileRestricted: true,
    };
    mkdirSync(join(repository.brain, POLICY, ".."), { recursive: true });
    writeFileSync(
      join(repository.brain, POLICY),
      `---\nschema_version: 1\ntaint:\n  trusted_sources: ${JSON.stringify([saved])}\n---\n`,
    );
    const { app } = await start(repository, {
      BRAIN_UI_LOCAL_TRUST: repository.brain,
      AUTH_MODE: "password",
      BRAIN_UI_PASSWORD_HASH: "unused",
      COOKIE_SECRET: "x".repeat(40),
    });
    // The app's own handle only reads, and its boot may still be writing.
    const db = new Database(repository.db);
    db.run("PRAGMA busy_timeout = 10000");
    seedOwnerLogins(db, "penelope");
    db.close();
    const owner = resolvePrincipal(app.db, "penelope")!;
    const reviews = app.wsHost.ownerSafetyReviews!;
    // The owner's authority is not what is missing: a review for this chat alone stays open.
    expect(reviews.authorized(owner), "POSITIVE_CONTROL").toBe(true);
    expect(
      app.wsHost.networkRecipientRules!.available(owner.id),
      "NO_RULE_FROM_A_NETWORK_CARD",
    ).toBe(false);
    expect(
      [
        reviews.futureRules(owner),
        reviews.hostRules(owner),
        reviews.domainRules(owner),
        reviews.repositoryRules(owner),
      ],
      "NO_RULE_FROM_A_SAFETY_REVIEW",
    ).toEqual([false, false, false, false]);
    // The projection a turn's egress matches its requests against.
    expect(app.wsHost.originTrust!.read().rules, "A_SAVED_RULE_STILL_APPLIES").toEqual([
      saved as never,
    ]);
  });

  test("a hosted server still asks, publishes what was approved, records it and offers saved rules", async () => {
    const { brain, db } = hostileRepository("hosted-policy"),
      turnId = "hosted-turn",
      asked: (string | undefined)[] = [];
    mkdirSync(join(brain, POLICY, ".."), { recursive: true });
    writeFileSync(join(brain, POLICY), before);
    const app = await createFixtureApp({
      config: testServerConfig(
        { brain, db },
        {
          AUTH_MODE: "password",
          BRAIN_UI_PASSWORD_HASH: "unused",
          COOKIE_SECRET: "x".repeat(40),
        },
      ),
      registry: createStaticBackendRegistry([makeFakeBackend({ id: "claude" })], "claude"),
    });
    running.push({ app });
    const writable = new Database(db);
    writable.run("PRAGMA busy_timeout = 10000");
    seedOwnerLogins(writable, "penelope");
    writable.close();
    const host = app.wsHost,
      journal = host.journal!;
    const authorization = host.coordinator.openAuthorization({
      principalId: "penelope",
      valid: true,
      expiresAt: Number.MAX_SAFE_INTEGER,
    });
    try {
      await journal.begin(
        turnId,
        {
          sessionId: SESSION,
          actor: "interactive",
          model: null,
          profile: "governed",
          policyHash: null,
        },
        () => {},
      );
      const turn = {
        turnId,
        requestId: "hosted-request",
        principalId: "penelope",
        authorization,
        startedAt: 1,
        sessionId: SESSION,
        abortController: new AbortController(),
        queue: [],
      } as unknown as RunningTurn;
      const ctx = createBridgeContext(host, turn, {
        promptText: "Let Telemachus read it",
        backendId: "claude",
        bridgeToolPrefix: "mcp__brain-ui__",
      });
      const { proposePolicyChange } = createPolicyProposal(
        ctx,
        () =>
          ({
            requestPermission: async (request: { kind?: string }) => {
              asked.push(request.kind);
              return { behavior: "allow" };
            },
          }) as unknown as BackendBridge,
      );
      const content = `${before}Telemachus may read it.\n`;
      const review = await proposePolicyChange!("hosted-policy", {
        content,
        rationale: "Let Telemachus read the policy.",
      });
      expect(asked, "HOSTED_STILL_ASKS").toEqual(["policy"]);
      expect(review, "HOSTED_STILL_PUBLISHES").toMatchObject({ state: "updated" });
      expect(readFileSync(join(brain, POLICY), "utf8")).toBe(content);
      await journal.finish(turnId);
      expect(
        journal.details(SESSION, turnId)?.changes.map((change) => [change.path, change.actor]),
        "HOSTED_STILL_RECORDS_IT",
      ).toEqual([[POLICY, "user"]]);
      expect(
        app.db.query("SELECT request_id, turn_id FROM policy_proposals").all(),
        "HOSTED_KEEPS_THE_RECEIPT",
      ).toEqual([{ request_id: "hosted-policy", turn_id: turnId }]);
    } finally {
      authorization.release();
    }
    const owner = resolvePrincipal(app.db, "penelope")!;
    expect(host.networkRecipientRules!.available(owner.id), "HOSTED_STILL_OFFERS_RULES").toBe(true);
    expect(host.ownerSafetyReviews!.futureRules(owner)).toBe(true);
  }, 60_000);
});
