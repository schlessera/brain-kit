import { expect } from "bun:test";
import { captureSurface } from "../scripts/measure/capture-turn-surface";
import {
  attributeTokenCounts,
  deferredToolNames,
  tokenGroupPayloads,
} from "../scripts/measure/turn-surface-token-groups";
import { countSurfaceTokens } from "../scripts/measure/measure-turn-surface-tokens";
import { STABLE_BRIDGE_ROSTER } from "../scripts/measure/turn-surface-fixture";
import { inlineReads, deferredCore } from "./turn-surface-inventory";
import { offlineClaudeSuite } from "../tests/helpers/offline-claude-suite";

// These tests start the installed Claude Code CLI in this process (#6509).
const { test } = offlineClaudeSuite(import.meta.path);

// The installed-CLI tool-surface assertions this test used to open with live
// in tests/installed-turn-surface.test.ts (#1386); this file keeps the
// token-group measurement over the same capture.
test("token groups partition the captured request and reject missing classification evidence", async () => {
  const capture = await captureSurface();
  const payloads = tokenGroupPayloads(capture.request);
  expect(payloads[0]!.body.tools).toHaveLength(0);
  expect(JSON.stringify(payloads[0]!.body.messages)).not.toContain("voyage-plan:");
  expect(payloads[1]!.body.tools.length).toBeGreaterThan(0);
  const core = (index: number) => ({
    schemas: payloads[index]!.body.tools.filter((tool) => tool.name.startsWith("mcp__brain__"))
      .map((tool) => tool.name)
      .sort(),
    names: deferredToolNames(payloads[index]!.body)
      .filter((name) => name.startsWith("mcp__brain__"))
      .sort(),
  });
  expect(JSON.stringify(payloads[0]!.body.messages)).not.toContain("mcp__brain__");
  expect(core(1)).toEqual({ schemas: [], names: [] });
  expect(deferredToolNames(payloads[1]!.body)).toContain("WebFetch");
  expect(core(2)).toEqual({ schemas: inlineReads, names: deferredCore });
  expect(payloads[2]!.body.tools.length - payloads[1]!.body.tools.length).toBe(inlineReads.length);
  expect(
    payloads[3]!.body.tools
      .filter((tool) => tool.name.startsWith("mcp__brain-ui__"))
      .map((tool) => tool.name)
      .sort(),
  ).toEqual(STABLE_BRIDGE_ROSTER.map((name) => `mcp__brain-ui__${name}`).sort());
  expect(payloads[3]!.body.tools.length - payloads[2]!.body.tools.length).toBe(
    STABLE_BRIDGE_ROSTER.length,
  );
  expect(payloads[4]!.body.tools).toEqual(capture.request.tools);
  expect(payloads[4]!.body.messages).toEqual(capture.request.messages);
  // Missing classification/listing evidence must reject the measurement.
  const missing = structuredClone(capture.request);
  missing.tools = missing.tools.filter((tool) => !tool.name.startsWith("mcp__brain__"));
  for (const { content } of missing.messages) {
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block.type === "text" && typeof block.text === "string")
        block.text = block.text.replace(/^mcp__brain__[^\n]+\n/gm, "");
    }
  }
  expect(deferredToolNames(missing).filter((name) => name.startsWith("mcp__brain__"))).toEqual([]);
  expect(() => tokenGroupPayloads(missing)).toThrow("Missing tool category");
  expect(() =>
    tokenGroupPayloads({
      ...capture.request,
      messages: [{ role: "user", content: "No skill listing." }],
    }),
  ).toThrow("deferred-tool listing");
});

test("ordered marginals retain tokenizer interactions and reject missing counts", () => {
  const counts = [
    { group: "everythingElse" as const, inputTokens: 100 },
    { group: "builtinTools" as const, inputTokens: 143 },
    { group: "brainMcpTools" as const, inputTokens: 190 },
    { group: "bridgeTools" as const, inputTokens: 250 },
    { group: "skillListing" as const, inputTokens: 247 },
  ];
  expect(attributeTokenCounts(counts).map((row) => row.marginalTokens)).toEqual([
    100, 43, 47, 60, -3,
  ]);
  expect(() => attributeTokenCounts(counts.slice(0, 4))).toThrow("Missing or invalid");
  expect(() => attributeTokenCounts(counts.map((row) => ({ ...row, inputTokens: NaN })))).toThrow(
    "Missing or invalid",
  );
});

test("token instrument records provider receipts and stops at a failed request", async () => {
  const received: Array<Record<string, unknown>> = [];
  const tokens = [10, 25, 44, 100, 120];
  const report = await countSurfaceTokens("offline-fixture-key", async (url, init) => {
    expect(String(url)).toBe("https://api.anthropic.com/v1/messages/count_tokens");
    received.push(JSON.parse(String(init?.body)));
    return Response.json({ input_tokens: tokens[received.length - 1] });
  });
  expect(received).toHaveLength(5);
  expect(received.every((body) => body.model === "claude-sonnet-5-5")).toBe(true);
  expect(report.rows.map((row) => row.marginalTokens)).toEqual([10, 15, 19, 56, 20]);
  let failedRequests = 0;
  await expect(
    countSurfaceTokens("offline-fixture-key", async () => {
      failedRequests++;
      return new Response("controlled rejection", { status: 503 });
    }),
  ).rejects.toThrow("everythingElse: HTTP 503");
  expect(failedRequests).toBe(1);
});
