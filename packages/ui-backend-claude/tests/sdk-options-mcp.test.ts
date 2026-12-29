import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as worker from "@schlessera/brain-host-runtime/internal";
import {
  APIFY_TOOL_NAMES,
  BRAIN_APPLICATION_TOOLS,
  BRIDGE_TOOL_POSTURE,
  GITHUB_READ_TOOL_NAMES,
  GITHUB_TOOL_CONTRACTS,
  GITHUB_TOOL_NAME_LIST,
  GITHUB_TOOL_NAMES,
  READ_ATTACHMENT_TOOL_NAME,
  REQUEST_SECRET_TOOL_NAME,
  SESSION_EXPORT_TOOL_CONTRACTS,
  toolInputJsonSchema,
} from "@schlessera/brain-ui-sdk/server";
import * as sdkServer from "@schlessera/brain-ui-sdk/server";
// Read from the namespace, so a missing export fails an assertion rather than the module load.
const GOOGLE_CONTRACTS = ((sdkServer as Record<string, unknown>).GOOGLE_TOOL_CONTRACTS ??
  []) as readonly { name: string; description: string }[];
const GOOGLE_NAMES = [
  "brain_google_gmail_search",
  "brain_google_gmail_read",
  "brain_google_gmail_modify",
  "brain_google_gmail_trash",
  "brain_google_gmail_draft",
  "brain_google_gmail_send",
  "brain_google_calendar_read",
  "brain_google_calendar_event",
  "brain_google_calendar_respond",
];

import { createClaudeSdkTurn } from "../src/sdk-options.js";
import { claudePromptContext } from "../src/prompt-context.js";
import { toolAvailabilityRefusal } from "../src/tool-availability.js";

/**
 * D44's guard at the production call site.
 *
 * `tests/bridge-tools.test.ts` asserts that `createBrainUiMcpServer` stamps
 * `_meta["anthropic/alwaysLoad"]` on every tool it registers. That is the
 * factory. This asserts the thing the model is actually handed: the
 * `mcpServers` entry `createClaudeSdkTurn` builds, which is what
 * `turn-runner.ts` passes to `query()`. Without it, a call site that stopped
 * going through the factory — or built its own server — would leave the
 * factory's test green while every turn shipped deferred tools again.
 */
describe("the SDK options a turn is built with", () => {
  function turnFor(
    brain: string,
    bridge: Record<string, unknown>,
    noGrantSurface = false,
    posture?: "voice",
    autonomous?: Record<string, unknown>,
    maintenance?: worker.MaintenanceHost,
  ) {
    return createClaudeSdkTurn({
      backend: { brainPath: brain, maintenance } as never,
      req: {
        prompt: "hello",
        posture,
        autonomous,
        turnBudgetMs: 180_000,
        bridge,
        noGrantSurface,
        enforceAllowedTools: noGrantSurface,
        client: undefined,
      } as never,
      profile: { requiredEnvKeys: [], buildEnv: () => ({}) } as never,
      abortController: new AbortController(),
      allowedTools: [],
      confirmPatterns: [],
      turnLock: { acquire: () => undefined, release: () => undefined } as never,
      // Required by the real signature, and deliberately a real function
      // rather than a cast: this test exists to exercise the production call
      // path, so anything it stubs away is coverage it does not have.
      log: () => undefined,
    });
  }

  test("the brain-ui server's tools are always loaded, on the path turn-runner uses", async () => {
    const brain = mkdtempSync(join(tmpdir(), "sdk-options-mcp-"));
    try {
      const unreachable = () => Promise.reject(new Error("not called in this test"));
      const { options } = turnFor(brain, {
        askUser: unreachable,
        askUserList: unreachable,
        askUserRank: unreachable,
        askUserForm: unreachable,
        getLocation: unreachable,
        requestMask: unreachable,
        queryActivity: unreachable,
        inboxList: unreachable,
        inboxGet: unreachable,
        inboxAdd: unreachable,
        resolveAction: unreachable,
      });
      const server = options.mcpServers?.["brain-ui"];
      expect(server).toBeDefined();

      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "sdk-options-test", version: "0.1.0" }, {});
      await (server as { instance: { connect(t: unknown): Promise<void> } }).instance.connect(
        serverTransport,
      );
      await client.connect(clientTransport);
      const { tools } = await client.listTools();

      // The full roster, because a handler that silently failed to register
      // would leave a tool deferred by absence rather than by policy.
      expect(tools.map((tool) => tool.name).sort()).toEqual(
        [
          ...BRIDGE_TOOL_POSTURE.names,
          "propose_policy_change",
          "brain_read_base",
          ...Object.values(BRAIN_APPLICATION_TOOLS),
          ...Object.values(APIFY_TOOL_NAMES),
          READ_ATTACHMENT_TOOL_NAME,
          ...GITHUB_TOOL_NAME_LIST,
          ...GOOGLE_NAMES,
          // A new session lists the secret capture card (#5703).
          REQUEST_SECRET_TOOL_NAME,
          // A new session lists the session export tools (#2778).
          ...SESSION_EXPORT_TOOL_CONTRACTS.map(({ name }) => name),
        ].sort(),
      );
      for (const tool of tools) {
        expect(tool._meta?.["anthropic/alwaysLoad"]).toBe(true);
      }
    } finally {
      rmSync(brain, { recursive: true, force: true });
    }
  });
  for (const mode of ["interactive", "voice", "autonomous"] as const)
    test(`policy proposal registration: ${mode} has exact membership and no auto-allow`, async () => {
      const brain = mkdtempSync(join(tmpdir(), "policy-membership-"));
      let finish: (() => Promise<void>) | undefined;
      try {
        const proposal = async () => {
          throw new Error("not invoked while enumerating");
        };
        const turn = turnFor(
          brain,
          { proposePolicyChange: proposal },
          mode === "voice",
          mode === "voice" ? "voice" : undefined,
          mode === "autonomous"
            ? { allowedTools: [], systemPromptAppend: "Autonomous." }
            : undefined,
        );
        finish = turn.finishWorker;
        const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
        const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "policy-membership", version: "0.1.0" }, {});
        await (
          turn.options.mcpServers!["brain-ui"] as {
            instance: { connect(t: unknown): Promise<void> };
          }
        ).instance.connect(serverTransport);
        await client.connect(clientTransport);
        const names = (await client.listTools()).tools.map((tool) => tool.name);
        expect(names.includes("propose_policy_change")).toBe(mode !== "autonomous");
        expect(turn.options.allowedTools).not.toContain("mcp__brain-ui__propose_policy_change");
        expect(JSON.stringify(turn.options.systemPrompt).includes("propose_policy_change")).toBe(
          mode !== "autonomous",
        );
        await client.close();
      } finally {
        await finish?.();
        rmSync(brain, { recursive: true, force: true });
      }
    });

  // #3797, #3798: all four GitHub tools, reads and writes, are in every
  // interactive mode's roster in the contract's order, with or without a host
  // handler, with the contract's exact schemas; never in an autonomous roster.
  // Reads are auto-allowed wherever a handler exists; writes only in a typed
  // turn with a grant surface, where the host asks on its own card.
  const githubRosters = new Map<string, unknown>();
  for (const mode of ["typed", "no-grant", "voice", "autonomous"] as const)
    for (const handler of [true, false])
      test(`GitHub tools: ${mode} ${handler ? "with" : "without"} a host handler`, async () => {
        const brain = mkdtempSync(join(tmpdir(), "github-roster-"));
        let finish: (() => Promise<void>) | undefined;
        try {
          const bridge = handler
            ? {
                github: async () => {
                  throw new Error("not invoked while enumerating");
                },
              }
            : {};
          const turn = turnFor(
            brain,
            bridge,
            mode === "no-grant" || mode === "voice",
            mode === "voice" ? "voice" : undefined,
            mode === "autonomous"
              ? { allowedTools: [], systemPromptAppend: "Autonomous." }
              : undefined,
          );
          finish = turn.finishWorker;
          const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
          const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
          const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
          const client = new Client({ name: "github-roster", version: "0.1.0" }, {});
          await (
            turn.options.mcpServers!["brain-ui"] as {
              instance: { connect(t: unknown): Promise<void> };
            }
          ).instance.connect(serverTransport);
          await client.connect(clientTransport);
          const tools = (await client.listTools()).tools;
          const github = tools.filter((tool) => tool.name.startsWith("brain_github_"));
          if (mode === "autonomous")
            expect(github, "GITHUB_ABSENT_FROM_AUTONOMOUS_ROSTER").toEqual([]);
          else {
            expect(
              github.map((tool) => tool.name),
              `GITHUB_STABLE_ROSTER_${mode}`,
            ).toEqual([...GITHUB_TOOL_NAME_LIST]);
            // Byte-identical definitions in every interactive mode: posture, profile and handler never change them.
            const definitions = JSON.stringify(
              github.map((tool) => [tool.name, tool.description, tool.inputSchema]),
            );
            for (const previous of githubRosters.values())
              expect(definitions, `GITHUB_ROSTER_IDENTICAL_${mode}`).toBe(previous as string);
            githubRosters.set(`${mode}:${handler}`, definitions);
            for (const contract of GITHUB_TOOL_CONTRACTS) {
              const listed = github.find((tool) => tool.name === contract.name)!;
              expect(listed.description).toBe(contract.description);
              const { $schema: _schema, ...schema } = listed.inputSchema as Record<string, unknown>;
              expect(schema, `GITHUB_EXACT_SCHEMA_${contract.name}`).toEqual(
                toolInputJsonSchema(contract) as never,
              );
            }
          }
          const allowed = GITHUB_READ_TOOL_NAMES.map((name) => `mcp__brain-ui__${name}`);
          for (const name of allowed)
            expect(
              turn.options.allowedTools?.includes(name) ?? false,
              `GITHUB_AUTO_ALLOWED_${mode}`,
            ).toBe(handler && mode !== "autonomous");
          for (const name of [GITHUB_TOOL_NAMES.create, GITHUB_TOOL_NAMES.comment].map(
            (name) => `mcp__brain-ui__${name}`,
          ))
            expect(
              turn.options.allowedTools?.includes(name) ?? false,
              `GITHUB_WRITE_AUTO_ALLOWED_${mode}`,
            ).toBe(handler && mode === "typed");
          await client.close();
        } finally {
          await finish?.();
          rmSync(brain, { recursive: true, force: true });
        }
      });

  // #4207: all nine Google tools, reads and writes, are in every interactive
  // mode's roster in the contract's order, with or without a host handler,
  // with the contract's exact schemas and always loaded; never in an
  // autonomous roster. The host decides each call, posture included, so
  // every one is auto-allowed wherever a handler exists.
  const googleRosters = new Map<string, unknown>();
  for (const mode of ["typed", "no-grant", "voice", "autonomous"] as const)
    for (const handler of [true, false])
      test(`Gmail tools: ${mode} ${handler ? "with" : "without"} a host handler`, async () => {
        const brain = mkdtempSync(join(tmpdir(), "google-roster-"));
        let finish: (() => Promise<void>) | undefined;
        try {
          const bridge = handler
            ? {
                google: async () => {
                  throw new Error("not invoked while enumerating");
                },
              }
            : {};
          const turn = turnFor(
            brain,
            bridge,
            mode === "no-grant" || mode === "voice",
            mode === "voice" ? "voice" : undefined,
            mode === "autonomous"
              ? { allowedTools: [], systemPromptAppend: "Autonomous." }
              : undefined,
          );
          finish = turn.finishWorker;
          const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
          const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
          const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
          const client = new Client({ name: "google-roster", version: "0.1.0" }, {});
          await (
            turn.options.mcpServers!["brain-ui"] as {
              instance: { connect(t: unknown): Promise<void> };
            }
          ).instance.connect(serverTransport);
          await client.connect(clientTransport);
          const tools = (await client.listTools()).tools;
          const google = tools.filter((tool) => tool.name.startsWith("brain_google_"));
          if (mode === "autonomous")
            expect(google, "GOOGLE_ABSENT_FROM_AUTONOMOUS_ROSTER").toEqual([]);
          else {
            expect(
              google.map((tool) => tool.name),
              `GOOGLE_STABLE_ROSTER_${mode}`,
            ).toEqual(GOOGLE_NAMES);
            for (const tool of google)
              expect(
                tool._meta?.["anthropic/alwaysLoad"],
                `GOOGLE_ALWAYS_LOADED ${tool.name}`,
              ).toBe(true);
            // Byte-identical definitions in every interactive mode: posture, profile and handler never change them.
            const definitions = JSON.stringify(
              google.map((tool) => [tool.name, tool.description, tool.inputSchema]),
            );
            for (const previous of googleRosters.values())
              expect(definitions, `GOOGLE_ROSTER_IDENTICAL_${mode}`).toBe(previous as string);
            googleRosters.set(`${mode}:${handler}`, definitions);
            for (const contract of GOOGLE_CONTRACTS) {
              const listed = google.find((tool) => tool.name === contract.name)!;
              expect(listed.description).toBe(contract.description);
              const { $schema: _schema, ...schema } = listed.inputSchema as Record<string, unknown>;
              expect(schema, `GOOGLE_EXACT_SCHEMA_${contract.name}`).toEqual(
                toolInputJsonSchema(contract as never) as never,
              );
            }
          }
          for (const name of GOOGLE_NAMES.map((name) => `mcp__brain-ui__${name}`))
            expect(
              turn.options.allowedTools?.includes(name) ?? false,
              `GOOGLE_AUTO_ALLOWED_${mode} ${name}`,
            ).toBe(handler && mode !== "autonomous");
          await client.close();
        } finally {
          await finish?.();
          rmSync(brain, { recursive: true, force: true });
        }
      });

  // #4207: a call to a registered Gmail tool reaches the turn's host handler
  // with the parsed input only, and its refusal comes back as a tool error.
  test("Gmail tools: a registered tool forwards the parsed input to the host and returns its envelope", async () => {
    const brain = mkdtempSync(join(tmpdir(), "google-call-"));
    let finish: (() => Promise<void>) | undefined;
    try {
      const calls: unknown[] = [];
      const sources: (string | undefined)[] = [];
      const bridge = {
        google: async (call: unknown, sourceToolUseId?: string) => {
          calls.push(call);
          sources.push(sourceToolUseId);
          return {
            ok: false,
            tool: "brain_google_gmail_search",
            error: {
              code: "unavailable",
              reason: "not_enabled",
              message: "Google is not enabled.",
            },
          };
        },
      };
      const turn = turnFor(brain, bridge, false, undefined, undefined);
      finish = turn.finishWorker;
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "google-call", version: "0.1.0" }, {});
      await (
        turn.options.mcpServers!["brain-ui"] as { instance: { connect(t: unknown): Promise<void> } }
      ).instance.connect(serverTransport);
      await client.connect(clientTransport);
      const answer = (await client.callTool({
        name: "brain_google_gmail_search",
        arguments: { query: "from:penelope" },
        _meta: { "claudecode/toolUseId": "step-loom" },
      })) as { isError?: boolean; content: { text: string }[] };
      expect(calls, "GOOGLE_CLAUDE_FORWARDS_PARSED_INPUT").toEqual([
        { tool: "brain_google_gmail_search", input: { query: "from:penelope", view: "content" } },
      ]);
      expect(sources, "GOOGLE_CLAUDE_SOURCE_CALL").toEqual(["step-loom"]);
      expect(answer.isError, "GOOGLE_CLAUDE_REFUSAL_IS_TOOL_ERROR").toBe(true);
      expect(JSON.parse(answer.content[0]!.text), "GOOGLE_CLAUDE_ENVELOPE").toMatchObject({
        ok: false,
        error: { code: "unavailable", reason: "not_enabled" },
      });
      const bad = (await client.callTool({
        name: "brain_google_gmail_read",
        arguments: { target: "thread", id: "Penelope" },
      })) as { isError?: boolean; content: { text: string }[] };
      // The MCP server validates the registered strict schema first; the handler's own check backs it.
      expect(bad.isError, "GOOGLE_CLAUDE_INVALID_INPUT").toBe(true);
      expect(calls, "GOOGLE_CLAUDE_INVALID_NEVER_FORWARDED").toHaveLength(1);
      await client.close();
    } finally {
      await finish?.();
      rmSync(brain, { recursive: true, force: true });
    }
  });

  test("google write MCP forwarding preserves the success envelope and one host call", async () => {
    const brain = mkdtempSync(join(tmpdir(), "google-write-forward-"));
    let finish: (() => Promise<void>) | undefined;
    try {
      const calls: unknown[] = [];
      const receipt = {
        ok: true,
        tool: "brain_google_gmail_modify",
        operation: "gmail.modify",
        effect: "reversible",
        admission: "card",
        result: {
          message_ids: ["19a0c3d2e4f50601"],
          add_label_ids: [],
          remove_label_ids: ["INBOX"],
        },
      };
      const turn = turnFor(
        brain,
        {
          google: async (call: unknown) => {
            calls.push(call);
            return receipt;
          },
        },
        false,
        undefined,
        undefined,
      );
      finish = turn.finishWorker;
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "google-write", version: "0.1.0" }, {});
      await (
        turn.options.mcpServers!["brain-ui"] as { instance: { connect(t: unknown): Promise<void> } }
      ).instance.connect(serverTransport);
      await client.connect(clientTransport);
      const input = { message_ids: ["19a0c3d2e4f50601"], remove_label_ids: ["INBOX"] };
      const answer = (await client.callTool({ name: receipt.tool, arguments: input })) as {
        isError?: boolean;
        content: { text: string }[];
      };
      expect(calls, "GOOGLE_CLAUDE_ONE_HOST_WRITE").toEqual([{ tool: receipt.tool, input }]);
      expect(answer.isError).not.toBe(true);
      expect(JSON.parse(answer.content[0]!.text)).toEqual(receipt);
      await client.close();
    } finally {
      await finish?.();
      rmSync(brain, { recursive: true, force: true });
    }
  });

  test("a no-grant turn retains the form schema while withholding authority", async () => {
    const brain = mkdtempSync(join(tmpdir(), "sdk-options-form-"));
    try {
      const { options } = turnFor(brain, { askUserForm: async () => ({ answers: {} }) }, true);
      const server = options.mcpServers?.["brain-ui"];
      expect(server).toBeDefined();
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "form-posture", version: "0.1.0" }, {});
      await (server as { instance: { connect(t: unknown): Promise<void> } }).instance.connect(
        serverTransport,
      );
      await client.connect(clientTransport);
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(0);
      expect(tools.map((tool) => tool.name)).toContain("ask_user_form");
      expect(options.allowedTools).not.toContain("mcp__brain-ui__ask_user_form");
      expect(JSON.stringify(options.systemPrompt)).toContain("ask_user_form");
      await client.close();
    } finally {
      rmSync(brain, { recursive: true, force: true });
    }
  });
});

test("an interactive turn's new tail carries the runtime-state note for the backend's resolved allowance (#1625)", async () => {
  const brain = mkdtempSync(join(tmpdir(), "sdk-options-state-note-"));
  try {
    const { options, finishWorker, prompt } = createClaudeSdkTurn({
      backend: {
        brainPath: brain,
        workerState: { allowanceBytes: 32 * 1024 * 1024, budgetBytes: 96 * 1024 * 1024 },
      } as never,
      req: { prompt: "hello", turnBudgetMs: 180_000, bridge: {}, client: undefined } as never,
      profile: { requiredEnvKeys: [], buildEnv: () => ({}) } as never,
      abortController: new AbortController(),
      allowedTools: [],
      confirmPatterns: [],
      turnLock: { acquire: () => undefined, release: () => undefined } as never,
      log: () => undefined,
    });
    const text =
      typeof prompt === "string" ? prompt : JSON.stringify(await Array.fromAsync(prompt));
    expect(text).toContain("- **Runtime state: 32 MiB.**");
    expect(JSON.stringify(options.systemPrompt)).not.toContain("- **Runtime state:");
    await finishWorker();
  } finally {
    rmSync(brain, { recursive: true, force: true });
  }
});

test("an interactive turn states its turn-temp allowance next to the turn_temp tool, allows the tool and warns after steps (#1703)", async () => {
  const brain = mkdtempSync(join(tmpdir(), "sdk-options-turn-temp-"));
  try {
    const turn = createClaudeSdkTurn({
      backend: {
        brainPath: brain,
        turnTemp: { allowanceBytes: 128 * 1024 * 1024, budgetBytes: 384 * 1024 * 1024 },
      } as never,
      req: { prompt: "hello", turnBudgetMs: 180_000, bridge: {}, client: undefined } as never,
      profile: { requiredEnvKeys: [], buildEnv: () => ({}) } as never,
      abortController: new AbortController(),
      allowedTools: [],
      confirmPatterns: [],
      turnLock: { acquire: () => undefined, release: () => undefined } as never,
      log: () => undefined,
    });
    void turn.finishWorker();
    const append = (turn.options.systemPrompt as { append?: string }).append!;
    const tail =
      typeof turn.prompt === "string"
        ? turn.prompt
        : JSON.stringify(await Array.fromAsync(turn.prompt));
    expect(tail).toContain("- **Turn temp: 128 MiB.**");
    expect(tail).toContain("`mcp__brain-ui__turn_temp` shows what uses it");
    expect(append).not.toContain("- **Turn temp:");
    // The prompt brief comes from the contract, with the name the model sees.
    expect(append).toContain("call `mcp__brain-ui__turn_temp` to see what");
    expect(turn.options.allowedTools).toContain("mcp__brain-ui__turn_temp");
    expect(turn.options.hooks?.PostToolUse?.length).toBeGreaterThan(0);
    expect(turn.options.hooks?.PostToolUseFailure?.length).toBeGreaterThan(0);
    // No worker runs yet, so the hook has no turn temp to read and says nothing.
    const hook = turn.options.hooks!.PostToolUse!.at(-1)!.hooks[0]!;
    expect(
      await hook({ hook_event_name: "PostToolUse", tool_name: "Bash" } as never, undefined, {
        signal: new AbortController().signal,
      }),
    ).toEqual({ continue: true });
  } finally {
    rmSync(brain, { recursive: true, force: true });
  }
});

test("an autonomous turn states its turn-temp allowance without a tool it does not have (#1703)", () => {
  const brain = mkdtempSync(join(tmpdir(), "sdk-options-turn-temp-auto-"));
  try {
    const turn = createClaudeSdkTurn({
      backend: { brainPath: brain } as never,
      req: {
        prompt: "hello",
        bridge: {},
        autonomous: { allowedTools: [], systemPromptAppend: "Autonomous." },
      } as never,
      profile: { requiredEnvKeys: [], buildEnv: () => ({}) } as never,
      abortController: new AbortController(),
      allowedTools: [],
      confirmPatterns: [],
      turnLock: { acquire: () => undefined, release: () => undefined } as never,
      log: () => undefined,
    });
    void turn.finishWorker();
    expect(turn.options.allowedTools).not.toContain("mcp__brain-ui__turn_temp");
    expect(turn.options.hooks?.PostToolUse ?? []).toHaveLength(0);
  } finally {
    rmSync(brain, { recursive: true, force: true });
  }
});

test("Claude startup forwards host maintenance admission without adding it to worker environment", async () => {
  const brain = mkdtempSync(join(tmpdir(), "claude-maintenance-context-"));
  const maintenance = {
    tempLimits: { allowanceBytes: 8388608, budgetBytes: 16777216 },
    tempDomain: { statePath: join(brain, "..", "odysseus-ui.db") },
    maskPaths: ["/tmp/odysseus-state"],
  };
  const prepare = worker.prepareWorkerSandbox;
  let seen: unknown;
  const capture = spyOn(worker, "prepareWorkerSandbox").mockImplementation((root, options) => {
    seen = options?.maintenance;
    return prepare(root, options);
  });
  try {
    const turn = createClaudeSdkTurn({
      backend: { brainPath: brain, maintenance },
      req: {
        prompt: "Return to Ithaca",
        signal: new AbortController().signal,
        bridge: { emit: () => {}, requestPermission: async () => ({ behavior: "allow" }) },
      },
      profile: { requiredEnvKeys: [], buildEnv: () => ({}) } as never,
      abortController: new AbortController(),
      allowedTools: [],
      confirmPatterns: [],
      turnLock: { acquire: () => undefined, release: () => undefined } as never,
      log: () => {},
    });
    expect(seen, "CLAUDE_STARTUP_SHARED_ADMISSION").toEqual(maintenance);
    expect(JSON.stringify(turn.options.env)).not.toContain(maintenance.tempDomain.statePath);
    await turn.finishWorker();
  } finally {
    capture.mockRestore();
    rmSync(brain, { recursive: true, force: true });
  }
});

// #5703: the secret capture card is in every new interactive session's roster,
// with or without a host handler or a stored secret, and its credentials brief
// is in that session's retained append; it is auto-allowed only where the host
// can show the card. A session retained before it keeps its roster and append.
// An autonomous roster never lists it.
describe("the secret capture card's roster", () => {
  async function listed(turn: ReturnType<typeof createClaudeSdkTurn>): Promise<string[]> {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "secret-roster", version: "0.1.0" }, {});
    await (
      turn.options.mcpServers!["brain-ui"] as { instance: { connect(t: unknown): Promise<void> } }
    ).instance.connect(serverTransport);
    await client.connect(clientTransport);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    await client.close();
    return names;
  }
  function secretTurn(
    brain: string,
    options: {
      handler?: boolean;
      mode?: "typed" | "no-grant" | "voice" | "autonomous";
      sessionId?: string;
    },
  ) {
    const mode = options.mode ?? "typed";
    return createClaudeSdkTurn({
      backend: { brainPath: brain } as never,
      req: {
        prompt: "Odysseus wires the harbour skill.",
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        posture: mode === "voice" ? "voice" : undefined,
        noGrantSurface: mode === "no-grant" || mode === "voice",
        enforceAllowedTools: mode === "no-grant" || mode === "voice",
        ...(mode === "autonomous"
          ? { autonomous: { allowedTools: [], systemPromptAppend: "Autonomous." } }
          : {}),
        turnBudgetMs: 180_000,
        bridge: options.handler
          ? {
              requestSecret: async () => {
                throw new Error("not invoked while enumerating");
              },
              exportSession: async () => {
                throw new Error("not invoked while enumerating");
              },
              fetchSessionExport: async () => {
                throw new Error("not invoked while enumerating");
              },
            }
          : {},
        client: undefined,
      } as never,
      profile: { requiredEnvKeys: [], buildEnv: () => ({}) } as never,
      abortController: new AbortController(),
      allowedTools: [],
      confirmPatterns: [],
      turnLock: { acquire: () => undefined, release: () => undefined } as never,
      log: () => undefined,
    });
  }
  const NAME = "mcp__brain-ui__request_secret";
  // #2778: the session export tools follow the same rules, under their own pin.
  const EXPORTS = SESSION_EXPORT_TOOL_CONTRACTS.map(({ name }) => name as string);
  const exportsIn = (names: readonly string[]) => EXPORTS.filter((name) => names.includes(name));
  const exportsAllowed = (turn: ReturnType<typeof createClaudeSdkTurn>) =>
    EXPORTS.filter((name) => turn.options.allowedTools?.includes(`mcp__brain-ui__${name}`));

  for (const mode of ["typed", "no-grant", "voice", "autonomous"] as const)
    for (const handler of [true, false])
      test(`${mode} ${handler ? "with" : "without"} a host handler`, async () => {
        const brain = mkdtempSync(join(tmpdir(), "secret-roster-"));
        const turn = secretTurn(brain, { handler, mode });
        try {
          const names = await listed(turn);
          expect(names.includes("request_secret"), "SECRET_IN_NEW_INTERACTIVE_ROSTER").toBe(
            mode !== "autonomous",
          );
          expect(
            (turn.options.allowedTools ?? []).includes(NAME),
            "SECRET_AUTO_ALLOWED_ONLY_WITH_A_CARD",
          ).toBe(handler && mode === "typed");
          expect(JSON.stringify(turn.options.systemPrompt).includes("**Credentials.**")).toBe(
            mode !== "autonomous",
          );
          expect(exportsIn(names), "EXPORT_IN_NEW_INTERACTIVE_ROSTER").toEqual(
            mode === "autonomous" ? [] : EXPORTS,
          );
          expect(exportsAllowed(turn), "EXPORT_AUTO_ALLOWED_ONLY_WITH_A_CARD").toEqual(
            handler && mode === "typed" ? EXPORTS : [],
          );
          expect(JSON.stringify(turn.options.systemPrompt).includes("**Transcripts.**")).toBe(
            mode !== "autonomous",
          );
        } finally {
          await turn.finishWorker();
          rmSync(brain, { recursive: true, force: true });
        }
      });

  test("a session retained before the card keeps its roster and its append", async () => {
    const brain = mkdtempSync(join(tmpdir(), "secret-retained-"));
    const sessionId = crypto.randomUUID();
    // The pre-card snapshot format: an append and the Calendar pins, no secret pin.
    claudePromptContext(brain, sessionId).retainAppend("Odysseus keeps the old brief.", {}, true);
    const turn = secretTurn(brain, { handler: true, sessionId });
    try {
      const names = await listed(turn);
      expect(names, "SECRET_RETAINED_ROSTER_UNCHANGED").not.toContain("request_secret");
      expect(names, "the session keeps the rest of its roster").toContain(
        "brain_google_calendar_read",
      );
      expect(turn.options.allowedTools ?? []).not.toContain(NAME);
      expect(JSON.stringify(turn.options.systemPrompt)).toContain("Odysseus keeps the old brief.");
      expect(JSON.stringify(turn.options.systemPrompt)).not.toContain("**Credentials.**");
      expect(exportsIn(names), "EXPORT_RETAINED_ROSTER_UNCHANGED").toEqual([]);
    } finally {
      await turn.finishWorker();
      rmSync(brain, { recursive: true, force: true });
    }
  });

  test("a session retained with the card but before the export tools keeps exactly that roster (#2778)", async () => {
    const brain = mkdtempSync(join(tmpdir(), "export-retained-"));
    const sessionId = crypto.randomUUID();
    claudePromptContext(brain, sessionId).retainAppend("Odysseus's brief.", {}, true, true);
    const turn = secretTurn(brain, { handler: true, sessionId });
    try {
      const names = await listed(turn);
      expect(names).toContain("request_secret");
      expect(exportsIn(names), "EXPORT_RETAINED_ROSTER_UNCHANGED").toEqual([]);
      expect(exportsAllowed(turn)).toEqual([]);
      expect(JSON.stringify(turn.options.systemPrompt)).not.toContain("**Transcripts.**");
    } finally {
      await turn.finishWorker();
      rmSync(brain, { recursive: true, force: true });
    }
  });
});

// #6503: a new interactive session carries a per-deployment capability's tools,
// auto-allow and brief only when the deployment configured it at creation, and
// keeps that choice on resume whatever the configuration later says. A session
// retained before the choice existed keeps every capability. A tool outside the
// session's set is refused on every permission path.
describe("the per-deployment capabilities' roster", () => {
  const CAPABILITY_TOOLS = {
    compute: sdkServer.COMPUTE_TOOL_CONTRACTS.map((contract) => contract.name),
    apify: Object.values(APIFY_TOOL_NAMES),
    github: [...GITHUB_TOOL_NAME_LIST],
    google: GOOGLE_NAMES,
  } as const;
  type Capability = keyof typeof CAPABILITY_TOOLS;
  const ALL = Object.keys(CAPABILITY_TOOLS) as Capability[];
  // The brief line that names each capability's tools; Apify has no brief.
  const BRIEF: Record<Capability, string | undefined> = {
    compute: "mcp__brain-ui__brain_compute_run",
    apify: undefined,
    github: "mcp__brain-ui__brain_github_issue_read",
    google: "mcp__brain-ui__brain_google_gmail_search",
  };
  async function listed(turn: ReturnType<typeof createClaudeSdkTurn>): Promise<string[]> {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "capability-roster", version: "0.1.0" }, {});
    await (
      turn.options.mcpServers!["brain-ui"] as { instance: { connect(t: unknown): Promise<void> } }
    ).instance.connect(serverTransport);
    await client.connect(clientTransport);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    await client.close();
    return names;
  }
  const unused = async () => {
    throw new Error("not invoked while enumerating");
  };
  function capabilityTurn(
    brain: string,
    options: { configured?: readonly Capability[]; sessionId?: string },
  ) {
    return createClaudeSdkTurn({
      backend: { brainPath: brain } as never,
      req: {
        prompt: "Odysseus counts the oars.",
        signal: new AbortController().signal,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options.configured ? { configuredCapabilities: options.configured } : {}),
        turnBudgetMs: 180_000,
        // Every handler is live: only the session's set decides membership.
        bridge: { compute: unused, apify: unused, github: unused, google: unused },
        client: undefined,
      } as never,
      profile: { requiredEnvKeys: [], buildEnv: () => ({}) } as never,
      abortController: new AbortController(),
      allowedTools: [],
      confirmPatterns: [],
      // A refusal releases the call's lock, of which there is none here.
      turnLock: {
        acquire: () => undefined,
        release: () => undefined,
        releaseForTool: () => undefined,
      } as never,
      log: () => undefined,
    });
  }
  /** Which capabilities the turn registers, auto-allows and briefs, each checked whole. */
  async function carried(turn: ReturnType<typeof createClaudeSdkTurn>) {
    const names = await listed(turn);
    const allowed = turn.options.allowedTools ?? [];
    const append = JSON.stringify(turn.options.systemPrompt);
    const registered: Capability[] = [];
    const autoAllowed: Capability[] = [];
    const briefed: Capability[] = [];
    for (const capability of ALL) {
      const tools = CAPABILITY_TOOLS[capability];
      const present = tools.filter((name) => names.includes(name));
      // A capability is all in or all out: never a partial roster.
      expect([0, tools.length], `CAPABILITY_WHOLE ${capability}`).toContain(present.length);
      if (present.length) registered.push(capability);
      if (tools.some((name) => allowed.includes(`mcp__brain-ui__${name}`)))
        autoAllowed.push(capability);
      const brief = BRIEF[capability];
      if (brief && append.includes(brief)) briefed.push(capability);
    }
    expect(append, "APIFY_HAS_NO_BRIEF").not.toContain("brain_apify_");
    return { registered, autoAllowed, briefed };
  }
  const briefedOf = (set: readonly Capability[]) => set.filter((c) => BRIEF[c] !== undefined);

  const cases: [string, Capability[] | undefined, Capability[]][] = [
    ["none configured", [], []],
    ...ALL.map((c): [string, Capability[], Capability[]] => [`only ${c}`, [c], [c]]),
    ["every one configured", [...ALL], [...ALL]],
    ["a host that names none (a direct consumer)", undefined, [...ALL]],
  ];
  for (const [label, configured, expected] of cases)
    test(`a new session with ${label}`, async () => {
      const brain = mkdtempSync(join(tmpdir(), "capability-roster-"));
      const turn = capabilityTurn(brain, { configured });
      try {
        const { registered, autoAllowed, briefed } = await carried(turn);
        expect(registered, "CAPABILITY_REGISTERED_ONLY_WHEN_CONFIGURED").toEqual(expected);
        expect(autoAllowed, "CAPABILITY_AUTO_ALLOWED_ONLY_WHEN_REGISTERED").toEqual(expected);
        expect(briefed, "CAPABILITY_BRIEF_ONLY_WHEN_REGISTERED").toEqual(briefedOf(expected));
      } finally {
        await turn.finishWorker();
        rmSync(brain, { recursive: true, force: true });
      }
    });

  test("a resumed session keeps the set it opened with, whatever is configured now", async () => {
    const brain = mkdtempSync(join(tmpdir(), "capability-resumed-"));
    const sessionId = crypto.randomUUID();
    try {
      // Opened as a new session would be: GitHub only.
      const opening = claudePromptContext(brain, sessionId);
      opening.retainAppend("Odysseus opens with GitHub.", {}, true, true, ["github"]);
      for (const configured of [[...ALL], [] as Capability[]]) {
        const turn = capabilityTurn(brain, { sessionId, configured });
        try {
          const { registered, autoAllowed } = await carried(turn);
          expect(registered, "CAPABILITY_RESUME_KEEPS_RETAINED_SET").toEqual(["github"]);
          expect(autoAllowed, "CAPABILITY_RESUME_KEEPS_RETAINED_SET").toEqual(["github"]);
          expect(JSON.stringify(turn.options.systemPrompt)).toContain(
            "Odysseus opens with GitHub.",
          );
        } finally {
          await turn.finishWorker();
        }
      }
    } finally {
      rmSync(brain, { recursive: true, force: true });
    }
  });

  test("a session retained before the choice keeps every capability on resume", async () => {
    const brain = mkdtempSync(join(tmpdir(), "capability-legacy-"));
    const sessionId = crypto.randomUUID();
    // The format before #6503: an append and its pins, no capability set.
    claudePromptContext(brain, sessionId).retainAppend("Odysseus keeps the old brief.", {}, true);
    const turn = capabilityTurn(brain, { sessionId, configured: [] });
    try {
      const { registered, autoAllowed } = await carried(turn);
      expect(registered, "CAPABILITY_LEGACY_SESSION_KEEPS_EVERY_ONE").toEqual([...ALL]);
      expect(autoAllowed).toEqual([...ALL]);
      expect(JSON.stringify(turn.options.systemPrompt)).toContain("Odysseus keeps the old brief.");
    } finally {
      await turn.finishWorker();
      rmSync(brain, { recursive: true, force: true });
    }
  });

  test("a tool outside the session's set is refused on every permission path", async () => {
    const brain = mkdtempSync(join(tmpdir(), "capability-refused-"));
    const turn = capabilityTurn(brain, { configured: ["github"] });
    try {
      // The kept capability is not refused for its membership (its handler decides each call).
      const kept = `mcp__brain-ui__${CAPABILITY_TOOLS.github[0]}`;
      expect(
        toolAvailabilityRefusal({ bridge: { github: unused } } as never, kept, ["github"]),
        "CAPABILITY_KEPT_NOT_REFUSED",
      ).toBeUndefined();
      for (const capability of ALL.filter((c) => c !== "github")) {
        const name = `mcp__brain-ui__${CAPABILITY_TOOLS[capability][0]}`;
        const input = {};
        const decision = (await turn.options.canUseTool!(name, input, {
          signal: new AbortController().signal,
          toolUseID: `toolu_${capability}`,
        } as never)) as { behavior: string; message?: string };
        const denials: string[] = [];
        for (const matcher of turn.options.hooks?.PreToolUse ?? []) {
          if (matcher.matcher && !new RegExp(matcher.matcher).test(name)) continue;
          for (const hook of matcher.hooks) {
            const out = (await hook(
              {
                hook_event_name: "PreToolUse",
                tool_name: name,
                tool_input: input,
                tool_use_id: `toolu_${capability}`,
              } as never,
              `toolu_${capability}`,
              { signal: new AbortController().signal },
            )) as { hookSpecificOutput?: { permissionDecisionReason?: string } };
            const reason = out?.hookSpecificOutput?.permissionDecisionReason;
            if (reason) denials.push(reason);
          }
        }
        const outside = (text: string | undefined) =>
          text?.includes("is not in this session's roster") === true;
        expect(decision.behavior, `CAPABILITY_OUTSIDE_CAN_USE ${capability}`).toBe("deny");
        expect(outside(decision.message), `CAPABILITY_OUTSIDE_CAN_USE ${capability}`).toBe(true);
        expect(denials.some(outside), `CAPABILITY_OUTSIDE_HOOK ${capability}`).toBe(true);
      }
    } finally {
      await turn.finishWorker();
      rmSync(brain, { recursive: true, force: true });
    }
  });
});
