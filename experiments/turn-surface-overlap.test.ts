import { expect } from "bun:test";
import { captureSurface, type CapturedRequest } from "../scripts/measure/capture-turn-surface";
import type { SurfaceDecision } from "../scripts/measure/turn-surface-overlap";
import { observedSkills } from "../scripts/measure/turn-surface-skills";
import { deferredToolNames } from "../scripts/measure/turn-surface-token-groups";
import { STABLE_BRIDGE_ROSTER } from "../scripts/measure/turn-surface-fixture";
import { inlineReads, deferredCore } from "./turn-surface-inventory";
import { offlineClaudeSuite } from "../tests/helpers/offline-claude-suite";

// These tests start the installed Claude Code CLI in this process (#6509).
const { test } = offlineClaudeSuite(import.meta.path);

const completeBridgeNames = STABLE_BRIDGE_ROSTER.map((name) => `mcp__brain-ui__${name}`);
const eagerMcp = (request: CapturedRequest) =>
  request.tools
    .filter((tool) => tool.name.startsWith("mcp__"))
    .map((tool) => tool.name)
    .sort();
const deferredMcp = (request: CapturedRequest) =>
  deferredToolNames(request)
    .filter((name) => name.startsWith("mcp__"))
    .sort();

test("installed CLI spawns before routing settles, then applies MCP load set", async () => {
  let spawned = false;
  let decisionSettled = false;
  let spawnWasBeforeDecision = false;
  let settle!: (decision: SurfaceDecision) => void;
  const decision = new Promise<SurfaceDecision>((resolve) => {
    settle = resolve;
  });
  const result = await captureSurface({
    decision,
    onSpawn: () => {
      spawned = true;
      spawnWasBeforeDecision = !decisionSettled;
      decisionSettled = true;
      settle({ arm: "load-set", routed: true, tools: ["mcp__brain-ui__show_block"], skills: [] });
    },
    recoverTool: "mcp__brain__brain_search",
  });
  expect(spawned).toBe(true);
  expect(spawnWasBeforeDecision).toBe(true);
  const bridge = result.request.tools.filter((tool) => tool.name.startsWith("mcp__brain-ui__"));
  expect(bridge).toHaveLength(1);
  expect(bridge.find((tool) => tool.name === "mcp__brain-ui__show_block")?.defer_loading).not.toBe(
    true,
  );
  expect(result.request.tools.some((tool) => tool.name === "ToolSearch")).toBe(true);
  expect(eagerMcp(result.request)).toEqual(["mcp__brain-ui__show_block"]);
  expect(deferredMcp(result.request)).toEqual(
    [
      ...completeBridgeNames.filter((name) => name !== "mcp__brain-ui__show_block"),
      ...inlineReads,
      ...deferredCore,
    ].sort(),
  );
  expect(result.requests).toHaveLength(2);
  const recovered = result.requests[1]!.tools.find(
    (tool) => tool.name === "mcp__brain__brain_search",
  );
  expect(recovered?.input_schema).toBeDefined();
  expect(recovered?.defer_loading).toBe(true);
  expect(JSON.stringify(result.requests[1]!.messages)).toContain("tool_reference");
  expect(JSON.stringify(result.requests[1]!.messages)).toContain("mcp__brain__brain_search");
  expect(result.cliVersion).toBe(result.runtime.claudeCode);
});

test("installed CLI hard pruning removes rejected MCP tools and project skill listings", async () => {
  const result = await captureSurface({
    decision: Promise.resolve({
      arm: "hard-prune",
      routed: true,
      tools: ["mcp__brain-ui__show_block"],
      skills: ["voyage-plan"],
    }),
    skillCatalogue: [
      "voyage-plan",
      "shipbuilding",
      "crew-log",
      "dataviz",
      "code-review",
      "claude-api",
    ],
  });
  expect(eagerMcp(result.request)).toEqual(["mcp__brain-ui__show_block"]);
  expect(deferredMcp(result.request)).toEqual([]);
  expect(result.request.tools.some((tool) => tool.name === "mcp__brain-ui__show_block")).toBe(true);
  const messages = JSON.stringify(result.request.messages);
  expect(messages).toContain("voyage-plan:");
  expect(messages).not.toContain("shipbuilding:");
  expect(messages).not.toContain("crew-log:");
  expect(messages).not.toContain("dataviz:");
  expect(messages).not.toContain("code-review:");
  expect(messages).not.toContain("claude-api:");
  // The diagnostic prunes MCP/skills; built-in availability stays constant.
  expect(result.request.tools.some((tool) => tool.name === "Read")).toBe(true);
});

test("installed CLI relevance hint follows the unchanged complete skill listing", async () => {
  // Compare with the actual installed CLI's baseline, including every bundled
  // skill and its complete description. Runtime updates may add entries.
  const baseline = await captureSurface();
  const baselineSkills = observedSkills(baseline.request);
  expect(baseline.fixtureSkills.map((skill) => skill.name).sort()).toEqual([
    "crew-log",
    "shipbuilding",
    "voyage-plan",
  ]);
  for (const skill of baseline.fixtureSkills) {
    expect(baselineSkills.find((entry) => entry.name === skill.name)).toEqual(skill);
  }
  const result = await captureSurface({
    decision: Promise.resolve({
      arm: "hint",
      routed: true,
      tools: ["mcp__brain-ui__show_block"],
      skills: ["voyage-plan"],
    }),
  });
  const skills = observedSkills(result.request);
  expect(skills).toEqual(baselineSkills);
  expect(eagerMcp(result.request)).toEqual([...completeBridgeNames, ...inlineReads].sort());
  expect(deferredMcp(result.request)).toEqual(deferredCore);
  const messages = JSON.stringify(result.request.messages);
  const hint = messages.indexOf("<tool_relevance>");
  expect(hint).toBeGreaterThan(0);
  for (const name of ["voyage-plan:", "shipbuilding:", "crew-log:"]) {
    const listed = messages.indexOf(name);
    expect(listed).toBeGreaterThan(0);
    expect(hint).toBeGreaterThan(listed);
  }
  expect(JSON.stringify(result.request.system)).not.toContain("<tool_relevance>");
  expect(skills.find((skill) => skill.name === "claude-api")?.description).toContain(
    "SKIP only when another provider",
  );
  expect(skills.find((skill) => skill.name === "dataviz")?.description).toContain(
    "color by series",
  );
});

test("native skill load set keeps rejected names discoverable without their descriptions", async () => {
  const result = await captureSurface({
    decision: Promise.resolve({
      arm: "load-set",
      routed: true,
      tools: [],
      skills: ["voyage-plan"],
    }),
    skillCatalogue: ["voyage-plan", "shipbuilding", "crew-log", "dataviz"],
  });
  const messages = JSON.stringify(result.request.messages);
  expect(eagerMcp(result.request)).toEqual([]);
  expect(deferredMcp(result.request)).toEqual(
    [...completeBridgeNames, ...inlineReads, ...deferredCore].sort(),
  );
  expect(messages).toContain("voyage-plan: Plan Odysseus");
  expect(messages).toContain("shipbuilding");
  expect(messages).not.toContain("Review timber and assembly notes for Odysseus");
  expect(messages).toContain("dataviz");
  expect(messages).not.toContain("Use this skill whenever you are about to create ANY chart");
});

test("router fallback preserves all actual MCP tools and all project skills", async () => {
  const result = await captureSurface({
    decision: Promise.resolve({ arm: "hard-prune", routed: false, tools: [], skills: [] }),
  });
  expect(eagerMcp(result.request)).toEqual([...completeBridgeNames, ...inlineReads].sort());
  expect(deferredMcp(result.request)).toEqual(deferredCore);
  expect(
    result.request.tools
      .filter((tool) => tool.name.startsWith("mcp__"))
      .every((tool) => tool.defer_loading !== true),
  ).toBe(true);
  const messages = JSON.stringify(result.request.messages);
  for (const name of ["voyage-plan:", "shipbuilding:", "crew-log:"])
    expect(messages).toContain(name);
  expect(messages).not.toContain("<tool_relevance>");
});
