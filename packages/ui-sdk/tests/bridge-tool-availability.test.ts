/** The shared availability rule for bridge tools (#2490), over every tool in its lists. */
import { describe, expect, test } from "bun:test";
import {
  BRIDGE_TOOL_HANDLERS,
  bridgeToolAvailabilityRefusal,
  INTERACTIVE_BRIDGE_TOOLS,
  VISUAL_BRIDGE_TOOLS,
  type BackendBridge,
  type BridgeToolTurn,
} from "@schlessera/brain-ui-sdk/server";
import { APIFY_TOOL_NAMES, BRIDGE_TOOL_CONTRACTS } from "@schlessera/brain-ui-sdk/tool-contracts";

const tools = Object.keys(BRIDGE_TOOL_HANDLERS);
/** A host that supplies every bridge method, except `without`. */
const bridge = (without?: string) =>
  Object.fromEntries(
    [...new Set(Object.values(BRIDGE_TOOL_HANDLERS))]
      .filter((method) => method !== without)
      .map((method) => [method, () => {}]),
  ) as unknown as BackendBridge;
const refusal = (name: string, turn: Partial<BridgeToolTurn> = {}) =>
  bridgeToolAvailabilityRefusal({ bridge: bridge(), ...turn }, name);
const surface = (name: string) => `Tool "${name}" requires an interactive typed grant surface.`;

describe("bridge tool availability (#2490)", () => {
  test("the lists are the ones the two backends had", () => {
    expect([...VISUAL_BRIDGE_TOOLS].sort()).toEqual([
      "ask_user_form",
      "ask_user_list",
      "ask_user_rank",
      "request_image_markup",
      "request_image_mask",
      "request_secret",
    ]);
    expect([...INTERACTIVE_BRIDGE_TOOLS].sort()).toEqual([
      ...Object.values(APIFY_TOOL_NAMES).sort(),
      "brain_github_issue_comment",
      "brain_github_issue_create",
      "cancel_scheduled_task",
      "complete_share",
      "inbox_add",
      "propose_policy_change",
      "resolve_action",
      "schedule_task",
    ]);
  });

  test.each([...VISUAL_BRIDGE_TOOLS, ...INTERACTIVE_BRIDGE_TOOLS])(
    "%s runs only on a typed turn with a grant surface",
    (name) => {
      expect(refusal(name), "TYPED").toBeUndefined();
      expect(refusal(name, { posture: "voice" }), "VOICE").toBe(surface(name));
      expect(refusal(name, { noGrantSurface: true }), "NO_GRANT_SURFACE").toBe(surface(name));
      // An autonomous turn is decided by its own envelope.
      expect(
        refusal(name, { autonomous: {} as BridgeToolTurn["autonomous"], noGrantSurface: true }),
        "AUTONOMOUS",
      ).toBeUndefined();
    },
  );

  test("every other shared tool keeps its place in voice and no-grant turns", () => {
    const others = tools.filter(
      (name) => !VISUAL_BRIDGE_TOOLS.has(name) && !INTERACTIVE_BRIDGE_TOOLS.has(name),
    );
    expect(others).toContain("ask_user");
    for (const name of others)
      expect(refusal(name, { posture: "voice", noGrantSurface: true }), name).toBeUndefined();
  });

  test.each(tools)("%s needs its bridge method", (name) => {
    const missing = `Tool "${name}" has no available host handler in this turn.`;
    expect(refusal(name, { bridge: bridge(BRIDGE_TOOL_HANDLERS[name]) }), "MISSING").toBe(missing);
    expect(refusal(name, { bridge: null }), "NO_BRIDGE").toBe(missing);
  });

  test("a tool outside the session's capabilities is refused first, under the name it was called by", () => {
    const turn = { bridge: null, posture: "voice", capabilities: ["github"] } as const;
    expect(
      bridgeToolAvailabilityRefusal(turn, "brain_apify_run", { calledAs: "mcp__lyre__run" }),
    ).toStartWith('Tool "mcp__lyre__run" is not in this session\'s roster');
    expect(refusal("brain_github_issue_read", { capabilities: ["github"] })).toBeUndefined();
    // Absent, the session predates the setting and keeps everything.
    expect(refusal("brain_apify_run")).toBeUndefined();
  });

  test("a backend's own tools meet the same check", () => {
    const handlers = { write_file: "applyBrain" } as const;
    const turn: BridgeToolTurn = { bridge: bridge() };
    expect(bridgeToolAvailabilityRefusal(turn, "write_file")).toBeUndefined();
    expect(bridgeToolAvailabilityRefusal(turn, "write_file", { handlers })).toContain(
      "no available host handler",
    );
    // A name every object has is not a tool.
    expect(refusal("constructor", { bridge: null })).toBeUndefined();
  });

  test("each shared tool with a public contract has an entry", () => {
    const listed = Object.values(BRIDGE_TOOL_CONTRACTS).map((contract) => contract.name);
    // `show_block` only draws, and `turn_temp` is the worker's own.
    expect(listed.filter((name) => !tools.includes(name)).sort()).toEqual([
      "show_block",
      "turn_temp",
    ]);
  });
});
