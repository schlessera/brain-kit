import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as reads from "@schlessera/brain/internal/read-definitions";
import { sessionPromptContextLocation } from "@schlessera/brain-ui-sdk/server";
import { installTestHome } from "../../../scripts/test-home.js";
import type { BrainBridgeInventory, ModuleToolDefinition } from "../src/brain-module-tools";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeSdkTurn } from "../src/sdk-options";
import { createBrainUiMcpServer } from "../src/ask-user-tool";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { BackendActivityEvent } from "@schlessera/brain-ui-sdk/server";

test("Claude hashes its actual assembled MCP roster in registration order", async () => {
  let assembled: any[] = [];
  const server = createBrainUiMcpServer({
    stableRoster: true,
    brainPath: "/tmp/odyssey",
    observeTools: (tools) => {
      assembled = tools;
    },
  });
  const client = new Client({ name: "Odysseus", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await server.instance.connect(st);
    await client.connect(ct);
    const tools = (await client.listTools()).tools;
    expect(
      assembled.map((t) => t.name),
      "ASSEMBLED_ROSTER_ORDER",
    ).toEqual(tools.map((t) => t.name));
    for (let i = 0; i < tools.length; i++) {
      expect(assembled[i].description).toBe(tools[i]!.description);
      expect(assembled[i].schema).toEqual(tools[i]!.inputSchema);
    }
  } finally {
    await client.close();
  }
});

test("Claude emits hash-only prefix assembly before inference and posture auto-allow does not change tool membership", async () => {
  const brain = mkdtempSync(join(tmpdir(), "odyssey-fingerprint-"));
  const fingerprints: any[] = [];
  try {
    for (const mode of ["ordinary", "no-grant"]) {
      const events: BackendActivityEvent[] = [];
      const turn = createClaudeSdkTurn({
        backend: { brainPath: brain, systemPromptAppend: "Odysseus reads the raft plan." },
        req: {
          prompt: "Review the sail",
          signal: new AbortController().signal,
          bridge: {
            emit() {},
            activity: (event) => events.push(event),
            requestPermission: async () => ({ behavior: "deny", message: "Fixture" }),
          },
          ...(mode === "no-grant" ? { noGrantSurface: true, enforceAllowedTools: true } : {}),
        },
        profile: { model: "odyssey-model", requiredEnvKeys: [], buildEnv: () => ({}) } as never,
        abortController: new AbortController(),
        allowedTools: [],
        confirmPatterns: [],
        turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} } as never,
        log() {},
      });
      try {
        const prefixes = events.filter((e) => e.kind === "prompt_prefix");
        expect(prefixes, "CLAUDE_ASSEMBLED_PREFIX_BEFORE_QUERY").toHaveLength(1);
        const prefix = prefixes[0]!;
        if (prefix.kind !== "prompt_prefix") throw Error("Missing prefix");
        fingerprints.push(prefix.prefix);
        for (const key of ["tools", "system", "model"] as const)
          expect(prefix.prefix[key]).toMatch(/^[a-f0-9]{64}$/);
        expect(prefix.prefix.gitStatusIncluded).toBe(false);
        expect(JSON.stringify(prefix)).not.toContain("raft plan");
      } finally {
        await turn.finishWorker();
      }
    }
    expect(fingerprints[0]).toEqual(fingerprints[1]);
  } finally {
    rmSync(brain, { recursive: true, force: true });
  }
});

test("a bridged session's tools digest covers its brain definitions and instructions, and no other session's changes (#4417)", async () => {
  const home = installTestHome(),
    brain = mkdtempSync(join(tmpdir(), "odyssey-bridge-fingerprint-"));
  const chart: ModuleToolDefinition = {
    name: "voyage_chart",
    description: "Charts the voyage to Ithaca.",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  };
  /** One turn's id and tools digest, with the core definitions a changed release would ship. */
  const digest = async (
    inventory: BrainBridgeInventory,
    changed: "core" | undefined = undefined,
    sessionId?: string,
  ) => {
    const original = reads.brainReadDefinitions;
    const release = spyOn(reads, "brainReadDefinitions").mockImplementation((types) => {
      const definitions = original(types);
      if (changed)
        definitions.brain_graph.inputSchema.path =
          definitions.brain_graph.inputSchema.path.describe("The island the voyage starts from");
      return definitions;
    });
    const prefixes: any[] = [];
    try {
      const turn = createClaudeSdkTurn({
        backend: { brainPath: brain },
        brainBridgeInventory: inventory,
        req: {
          prompt: "Odysseus checks Ithaca.",
          sessionId,
          applicationAuthority: "server",
          signal: new AbortController().signal,
          bridge: {
            emit() {},
            activity: (event: BackendActivityEvent) => {
              if (event.kind === "prompt_prefix") prefixes.push(event.prefix);
            },
          },
          workerSandbox: {
            brain,
            profile: "governed",
            restricted: false,
            areas: [],
            scratchAliasesRemoved: [],
          },
        } as never,
        profile: { model: "odyssey-model", requiredEnvKeys: [], buildEnv: () => ({}) } as never,
        abortController: new AbortController(),
        allowedTools: [],
        confirmPatterns: [],
        turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} } as never,
        log() {},
      });
      await turn.finishWorker();
      expect(prefixes).toHaveLength(1);
      expect(prefixes[0].tools).toMatch(/^[a-f0-9]{64}$/);
      return { id: sessionId ?? turn.options.sessionId!, tools: prefixes[0].tools as string };
    } finally {
      release.mockRestore();
    }
  };
  try {
    const bridged = await digest("core-only");
    expect((await digest("core-only")).tools, "THE_SAME_ASSEMBLY_REPEATS").toBe(bridged.tools);
    expect(
      (await digest("core-only", "core")).tools,
      "A_CHANGED_CORE_ARGUMENT_CHANGES_THE_DIGEST",
    ).not.toBe(bridged.tools);
    const modules = (await digest({ moduleTools: [chart] })).tools;
    expect(modules).not.toBe(bridged.tools);
    expect(
      (await digest({ moduleTools: [{ ...chart, description: "Charts the way home." }] })).tools,
      "A_CHANGED_MODULE_DEFINITION_CHANGES_THE_DIGEST",
    ).not.toBe(modules);
    // A session on the project's own brain entry reports what it did before.
    const stdio = await digest("unavailable");
    expect(stdio.tools).not.toBe(bridged.tools);
    expect((await digest("unavailable", "core")).tools, "STDIO_DIGEST_IS_UNCHANGED").toBe(
      stdio.tools,
    );
    // So does a bridged session created before this release: its record has no instructions.
    const { dir, name } = sessionPromptContextLocation(
      process.env.CLAUDE_CONFIG_DIR!,
      brain,
      bridged.id,
    );
    const file = join(dir, name);
    const rewrite = (instructions?: string) => {
      const state = JSON.parse(readFileSync(file, "utf8")),
        { selectionDigest: _, brainInstructions: __, version, ...shape } = state.claudeRequestShape,
        { disallowedTools, toolSearch, brainBridge, ...pins } = shape;
      // In the order the record is signed.
      const record = {
        version,
        disallowedTools,
        toolSearch,
        brainBridge,
        ...pins,
        ...(instructions ? { brainInstructions: instructions } : {}),
      };
      state.claudeRequestShape = {
        ...record,
        selectionDigest: createHash("sha256").update(JSON.stringify(record)).digest("hex"),
      };
      writeFileSync(file, JSON.stringify(state));
    };
    rewrite("Odysseus reads his notes first.");
    expect(
      (await digest("core-only", undefined, bridged.id)).tools,
      "OTHER_INSTRUCTIONS_CHANGE_THE_DIGEST",
    ).not.toBe(bridged.tools);
    rewrite();
    expect(
      (await digest("core-only", "core", bridged.id)).tools,
      "EXISTING_BRIDGED_DIGEST_IS_UNCHANGED",
    ).toBe(stdio.tools);
  } finally {
    rmSync(brain, { recursive: true, force: true });
    home.dispose();
  }
});
