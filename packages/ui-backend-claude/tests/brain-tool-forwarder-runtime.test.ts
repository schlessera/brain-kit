import { probeClaudeRuntime } from "../src/runtime-probe.js";
import { retainNativeRouteInputs } from "../src/native-route-inputs.js";
import { createClaudeSdkTurn } from "../src/sdk-options.js";
import { installTestHome } from "../../../scripts/test-home.js";
import { watchdogMs } from "../../../scripts/test-deadlines.js";
import { installIthacaModuleTool } from "./fixtures/brain-module-tool.js";
/** Real sandbox/stdio proof; copied immutable fixture storage stands in for native acquisition only. */
import { expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { BrainBridgeInventory } from "../src/brain-module-tools.js";
import { openDatabase } from "@schlessera/brain/internal";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { restrictedReadPaths } from "@schlessera/brain-host-runtime";
import {
  launchLimits,
  processStateLedger,
  resolveTurnTempLimits,
} from "@schlessera/brain-host-runtime/internal";
import {
  createFixtureWorkerStartupView,
  prepareFixtureWorkerSandbox,
} from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { replaceNativeStartupAcquisitionForFixture } from "../../ui-server/tests/helpers/fixture-native-startup.js";
import {
  createBrainToolForwarder,
  startBrainToolWorker,
  probeBrainBridgeInventory,
  brainInventoryEntry,
} from "../src/brain-tool-forwarder.js";

/** The brain's own installed core: this checkout's, so it is the host's version (#4325 F14). */
const CORE_MANIFEST = resolve("packages/core/package.json");
function installCore(brain: string) {
  mkdirSync(join(brain, "node_modules/@schlessera"), { recursive: true });
  symlinkSync(resolve("packages/core"), join(brain, "node_modules/@schlessera/brain"));
}
/** The template's own project entry, the only one the bridge stands in for. */
const CANONICAL_MCP = JSON.stringify({
  mcpServers: { brain: { command: "bun", args: ["node_modules/.bin/brain", "mcp"] } },
});

function inventoryTiming(kind: string) {
  const spans: Array<{
    name: string;
    durationMs: number;
    startedAt: number;
    endedAt: number;
    attributes?: unknown;
  }> = [];
  const timing = {
    start(name: string, attributes?: unknown) {
      const startedAt = performance.now();
      return () => {
        const endedAt = performance.now();
        spans.push({ name, attributes, startedAt, endedAt, durationMs: endedAt - startedAt });
      };
    },
    worker() {},
    missing() {},
    received() {},
  };
  return {
    timing,
    spans,
    verify() {
      expect(
        spans.map((span) => span.name),
        "INVENTORY_HAS_ITS_OWN_STARTUP_SPAN",
      ).toEqual(["brain_tool_inventory"]);
      expect(spans[0]!.attributes, "INVENTORY_SPAN_HAS_NO_CACHE_ATTRIBUTE").toBeUndefined();
      console.log("BRAIN_TOOL_INVENTORY_WALL", JSON.stringify({ kind, ...spans[0] }));
    },
  };
}

/** The probe's worker cleanup runs detached after its verdict; let it settle before the scratch tree goes. */
async function bridgeCleanupSettled() {
  const deadline = Date.now() + watchdogMs(10_000);
  while (processStateLedger().turnTempHeld > 0 && Date.now() < deadline) await Bun.sleep(10);
}

test("forwarded core reads use the immutable worker view and refuse provider-masked paths while the host copy remains readable", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "ithaca-brain-forwarding-")),
    brain = join(scratch, "brain"),
    home = join(scratch, "home");
  let view: ReturnType<typeof createFixtureWorkerStartupView> | undefined;
  let restore: (() => void) | undefined;
  let forward: ReturnType<typeof createBrainToolForwarder> | undefined;
  let client: Client | undefined;
  const controller = new AbortController();
  try {
    cpSync(resolve("packages/core/fixtures/corpus"), brain, { recursive: true });
    mkdirSync(home);
    mkdirSync(join(brain, "node_modules/.bin"), { recursive: true });
    writeFileSync(join(brain, ".mcp.json"), CANONICAL_MCP);
    installCore(brain);
    mkdirSync(join(brain, "notes"), { recursive: true });
    mkdirSync(join(brain, "sealed"));
    writeFileSync(join(brain, "notes/raft.md"), "Odysseus checks the original raft.\n");
    writeFileSync(join(brain, "sealed/route.md"), "Athena keeps the route private.\n");
    const mcp = resolve("packages/core/src/cli/brain.ts"),
      entry = join(brain, "node_modules/.bin/brain");
    writeFileSync(entry, `#!/usr/bin/env bun\nimport ${JSON.stringify(mcp)};\n`);
    chmodSync(entry, 0o755);
    const config = join(brain, "brain.config.ts");
    // The fixture's config is data from the canonical corpus, with its package resolved locally.
    const configText = await Bun.file(config).text();
    writeFileSync(
      config,
      configText.replace(
        '"@schlessera/brain"',
        JSON.stringify(resolve("packages/core/src/index.ts")),
      ),
    );
    openDatabase(join(brain, ".brain-index/brain.db")).close();
    view = createFixtureWorkerStartupView(brain);
    writeFileSync(
      join(brain, "notes/raft.md"),
      "Penelope changed the host raft after the snapshot.\n",
    );
    restore = replaceNativeStartupAcquisitionForFixture();
    const errors: unknown[] = [];
    const base = prepareFixtureWorkerSandbox(brain, { profile: "strict", areas: [] });
    const sandbox = {
      ...base,
      readPaths: restrictedReadPaths([mcp, entry, brainInventoryEntry(), CORE_MANIFEST]),
      providerMasks: { folders: ["sealed"], index: join(scratch, "index") },
    };
    cpSync(join(brain, ".brain-index"), join(scratch, "index"), { recursive: true });
    let starts = 0;
    const input = {
      brainPath: brain,
      exec: {},
      sandbox: sandbox as never,
      startupView: view,
      env: { PATH: process.env.PATH, HOME: home },
      limits: launchLimits({}),
      turnTempLimits: resolveTurnTempLimits({}),
      credentialEnv: [],
      req: {
        workerStarted(worker: { stderr: NodeJS.ReadableStream; exited: Promise<number> }) {
          starts++;
          worker.stderr.on("data", (chunk) => errors.push(String(chunk)));
        },
        bridge: {},
      } as never,
    };
    forward = createBrainToolForwarder(startBrainToolWorker(input), controller.signal, (error) =>
      errors.push(error),
    );
    client = new Client({ name: "odysseus-runtime", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const measured = inventoryTiming("core-only");
    const inventory = probeBrainBridgeInventory(
      { ...input, req: { bridge: {}, startupTiming: measured.timing } as never },
      controller.signal,
    );
    // These are the same independent pre-query operations as the turn runner.
    // Copied fixture storage supplies route inputs; this is offline component
    // timing, not a native-host or provider first-frame measurement.
    const preparationStarted = performance.now();
    let preparationEnded = 0;
    let routes: Awaited<ReturnType<typeof retainNativeRouteInputs>> | undefined;
    const preparation = Promise.all([
      probeClaudeRuntime({ brainPath: brain, env: input.env, exec: {}, signal: controller.signal }),
      retainNativeRouteInputs(view.root).then((owner) => {
        routes = owner;
      }),
    ]).finally(() => {
      preparationEnded = performance.now();
    });
    try {
      const [verdict, [runtime]] = await Promise.all([inventory, preparation]);
      expect(verdict, "CORE_ONLY_INVENTORY_QUALIFIES").toBe("core-only");
      measured.verify();
      const span = measured.spans[0]!;
      const overlapMs = Math.max(
        0,
        Math.min(span.endedAt, preparationEnded) - Math.max(span.startedAt, preparationStarted),
      );
      console.log(
        "BRAIN_TOOL_INVENTORY_OVERLAP",
        JSON.stringify({
          inventoryMs: span.durationMs,
          independentPreparationMs: preparationEnded - preparationStarted,
          overlapMs,
          exposedInventoryMs: span.durationMs - overlapMs,
          runtimeVersion: runtime.runtime.version,
        }),
      );
    } finally {
      await Promise.allSettled([inventory, preparation]);
      await routes?.close();
    }
    await forward.server.instance.connect(serverTransport);
    await client.connect(clientTransport);
    forward.start();
    const visible = await client.callTool({
      name: "brain_read",
      arguments: { path: "notes/raft.md" },
    });
    expect(visible.isError, JSON.stringify(errors.map(String))).not.toBe(true);
    expect((visible.content as unknown[])[0]).toEqual({
      type: "text",
      text: "Odysseus checks the original raft.\n",
    });
    const hidden = await client.callTool({
      name: "brain_read",
      arguments: { path: "sealed/route.md" },
    });
    expect(hidden.isError, "HOST_FALLBACK_MUST_NOT_EXPOSE_MASKED_CONTENT").toBe(true);
    expect(JSON.stringify(hidden)).not.toContain("Athena keeps the route private.");
    expect(await Bun.file(join(brain, "sealed/route.md")).text()).toBe(
      "Athena keeps the route private.\n",
    );
    expect(starts, "ONE_SANDBOXED_BRAIN_SERVER").toBe(1);
  } finally {
    controller.abort();
    try {
      await client?.close();
    } finally {
      try {
        await forward?.close();
        await bridgeCleanupSettled();
      } finally {
        restore?.();
        view?.cleanup();
        rmSync(scratch, { recursive: true, force: true });
      }
    }
  }
});

test("a config change between two new sessions bridges the second session's module MCP tools as the project entry lists them", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "ithaca-module-forwarding-")),
    brain = join(scratch, "brain"),
    home = join(scratch, "home");
  const restore = replaceNativeStartupAcquisitionForFixture();
  const testHome = installTestHome();
  let firstTurn: ReturnType<typeof createClaudeSdkTurn> | undefined;
  let turn: ReturnType<typeof createClaudeSdkTurn> | undefined;
  let view: ReturnType<typeof createFixtureWorkerStartupView> | undefined;
  let resource: Awaited<ReturnType<ReturnType<typeof startBrainToolWorker>>> | undefined;
  /** A client of a turn's own `brain` entry: the in-process bridge the runtime would query. */
  const bridged = async (selected: ReturnType<typeof createClaudeSdkTurn>) => {
    const entry = selected.options.mcpServers!.brain;
    if (entry?.type !== "sdk") throw new Error("MODULE_TOOLS_ARE_BRIDGED");
    const [local, remote] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "odysseus-module-runtime", version: "1" });
    await entry.instance.connect(remote);
    await client.connect(local);
    return client;
  };
  const moduleRows = async (client: Client) =>
    // The raw rows, not the client's parsed ones: what a request would carry.
    (await client.request({ method: "tools/list" }, z.object({ tools: z.array(z.any()) }))).tools
      .filter((tool) => tool.name.startsWith("ithaca_"))
      .map(({ _meta, ...row }) => ({ row: JSON.stringify(row), _meta }));
  const project = new Client({ name: "odysseus-project-entry", version: "1" });
  let client: Client | undefined;
  const controller = new AbortController();
  try {
    cpSync(resolve("packages/core/fixtures/corpus"), brain, { recursive: true });
    mkdirSync(home);
    mkdirSync(join(brain, "node_modules/.bin"), { recursive: true });
    writeFileSync(join(brain, ".mcp.json"), CANONICAL_MCP);
    installCore(brain);
    const config = join(brain, "brain.config.ts");
    writeFileSync(
      config,
      (await Bun.file(config).text()).replace(
        '"@schlessera/brain"',
        JSON.stringify(resolve("packages/core/src/index.ts")),
      ),
    );
    const cli = resolve("packages/core/src/cli/brain.ts"),
      entry = join(brain, "node_modules/.bin/brain");
    writeFileSync(entry, `import ${JSON.stringify(cli)};`);
    openDatabase(join(brain, ".brain-index/brain.db")).close();
    view = createFixtureWorkerStartupView(brain);
    const sandbox = {
      ...prepareFixtureWorkerSandbox(brain, { profile: "strict", areas: [] }),
      readPaths: restrictedReadPaths([cli, entry, brainInventoryEntry(), CORE_MANIFEST]),
    };
    const input = {
      brainPath: brain,
      exec: {},
      sandbox,
      startupView: view,
      env: { PATH: process.env.PATH, HOME: home },
      limits: launchLimits({}),
      turnTempLimits: resolveTurnTempLimits({}),
      credentialEnv: [],
      req: { bridge: {} } as never,
    };
    const diagnostics: string[] = [];
    const assemble = (
      inventory: BrainBridgeInventory | undefined,
      prompt: string,
      sessionId?: string,
    ) =>
      createClaudeSdkTurn({
        backend: { brainPath: brain },
        brainBridgeInventory: inventory,
        req: {
          prompt,
          sessionId,
          applicationAuthority: "server",
          workerSandbox: sandbox,
          workerStartupView: view,
          bridge: {
            emit() {},
            async requestPermission() {
              return { behavior: "deny" as const, message: "The fixture cannot grant." };
            },
          },
          signal: controller.signal,
        },
        profile: {
          id: "fixture",
          label: "Fixture",
          billing: "api",
          requiredEnvKeys: [],
          buildEnv: () => ({}),
        },
        turnEnvironment: { HOME: home },
        abortController: controller,
        allowedTools: [],
        confirmPatterns: [],
        turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} } as never,
        log(_level, message) {
          diagnostics.push(message);
        },
      });
    const probe = (startupView: typeof view, startupTiming?: unknown) =>
      probeBrainBridgeInventory(
        { ...input, startupView, req: { bridge: {}, startupTiming } as never },
        controller.signal,
      );
    firstTurn = assemble(
      await probeBrainBridgeInventory(input, controller.signal),
      "Odysseus checks the first route.",
    );
    expect(firstTurn.options.mcpServers!.brain?.type, "FIRST_NEW_SESSION_USES_CORE_BRIDGE").toBe(
      "sdk",
    );
    await firstTurn.finishWorker();
    firstTurn = undefined;
    view.cleanup();
    installIthacaModuleTool(brain);
    view = createFixtureWorkerStartupView(brain);
    const changedInput = { ...input, startupView: view };
    const measured = inventoryTiming("module-tools");
    const inventory = await probe(view, measured.timing);
    measured.verify();
    turn = assemble(inventory, "Odysseus checks the route.");
    expect(turn.options.mcpServers!.brain?.type, "SECOND_NEW_SESSION_BRIDGES_ITS_MODULE").toBe(
      "sdk",
    );
    expect(diagnostics, "NO_STDIO_FALLBACK").toEqual([]);
    client = await bridged(turn);
    resource = await startBrainToolWorker(changedInput)(controller.signal);
    await project.connect(resource.transport);
    const listed = await moduleRows(client),
      stdio = await moduleRows(project);
    expect(stdio.length).toBe(2);
    expect(
      listed.map(({ row }) => row),
      "BRIDGE_LISTS_THE_PROJECT_ENTRYS_ROWS",
    ).toEqual(stdio.map(({ row }) => row));
    expect(
      listed.map(({ _meta }) => _meta),
      "MODULE_DEFINITIONS_ARE_INLINE",
    ).toEqual(listed.map(() => ({ "anthropic/alwaysLoad": true })));
    expect(await client.callTool({ name: "ithaca_route", arguments: {} })).toMatchObject({
      structuredContent: { route: "Odysseus sails to Ithaca." },
    });
    // The brain's own server applies defaults and names a bad argument, as over stdio.
    for (const args of [{ crew: "Odysseus" }, { crew: "Circe", days: 0 }]) {
      const call = { name: "ithaca_passage", arguments: args };
      const answer = await client.callTool(call);
      expect(answer, "MODULE_CALL_ANSWERS_AS_OVER_STDIO").toEqual(await project.callTool(call));
      expect(answer.isError === true).toBe("days" in args);
    }
    const created = turn.options.sessionId!;
    await client.close();
    client = undefined;
    await turn.finishWorker();
    turn = undefined;
    // The owner removes the module: the created session keeps what it was sent.
    view.cleanup();
    writeFileSync(join(brain, "brain.config.json"), "{}");
    view = createFixtureWorkerStartupView(brain);
    turn = assemble(undefined, "Odysseus checks the route again.", created);
    client = await bridged(turn);
    expect(await moduleRows(client), "RESUME_KEEPS_THE_SESSIONS_MODULE_ROWS").toEqual(listed);
    expect(
      (await client.callTool({ name: "ithaca_route", arguments: {} })).isError,
      "REMOVED_MODULE_TOOL_FAILS_THE_CALL_ONLY",
    ).toBe(true);
    await client.close();
    client = undefined;
    await turn.finishWorker();
    turn = undefined;
    // A tool that writes needs the project's own entry: the bridge's brain is read-only.
    view.cleanup();
    installIthacaModuleTool(brain, { writes: true });
    view = createFixtureWorkerStartupView(brain);
    const writing = await probe(view);
    expect(writing, "A_WRITING_MODULE_TOOL_IS_NOT_BRIDGED").toBe("module-writes");
    turn = assemble(writing, "Odysseus plans the passage.");
    expect(turn.options.mcpServers!.brain, "WRITING_MODULE_KEEPS_STDIO").toBeUndefined();
    expect(turn.options.env!.ENABLE_TOOL_SEARCH, "MODULE_STDIO_SEARCH_REMAINS_OFF").toBe("false");
    expect(diagnostics.at(-1)).toBe(
      "brain_bridge_fallback_module_writes: keeping the project brain stdio entry and tool search off.",
    );
    await turn.finishWorker();
    turn = undefined;
    // A module whose definitions cannot be built has no inventory to list from.
    view.cleanup();
    installIthacaModuleTool(brain, { broken: true });
    view = createFixtureWorkerStartupView(brain);
    const broken = await probe(view);
    expect(broken, "AN_UNBUILDABLE_DEFINITION_HAS_NO_INVENTORY").toBe("module-tools");
    turn = assemble(broken, "Odysseus asks for the passage.");
    expect(turn.options.mcpServers!.brain, "NO_INVENTORY_KEEPS_STDIO").toBeUndefined();
    expect(diagnostics.at(-1)).toBe(
      "brain_bridge_fallback_module_tools: keeping the project brain stdio entry and tool search off.",
    );
  } finally {
    controller.abort();
    try {
      await client?.close();
      await project.close();
    } finally {
      try {
        await resource?.close();
        await firstTurn?.finishWorker();
        await turn?.finishWorker();
        await bridgeCleanupSettled();
      } finally {
        restore();
        testHome.dispose();
        view?.cleanup();
        rmSync(scratch, { recursive: true, force: true });
      }
    }
  }
});
