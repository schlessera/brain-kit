import { describe, expect, test } from "bun:test";
import {
  APIFY_TOOL_CONTRACTS,
  BRIDGE_MCP_PREFIX,
  BRIDGE_TOOL_CONTRACTS,
  bridgeContractForToolName,
  bridgeToolNameFor,
  bridgeToolPrefixProblem,
  GITHUB_TOOL_CONTRACTS,
  GOOGLE_TOOL_CONTRACTS,
  HOST_BRIDGE_TOOL_NAMES,
  READ_ATTACHMENT_TOOL_NAME,
  REQUEST_SECRET_TOOL_NAME,
  SCHEDULE_TOOL_CONTRACTS,
  visibleToolName,
  WEB_TOOL_CONTRACTS,
} from "../src/tool-contracts/index";
import { BRAIN_APPLICATION_TOOLS, BRIDGE_TOOL_POSTURE } from "../src/server/index";

const PREFIXES = ["", BRIDGE_MCP_PREFIX, "odyssey_", "tools-of-ithaca__"];

describe("bridge tool names", () => {
  test("the literal list is what the contracts declare", () => {
    expect([...HOST_BRIDGE_TOOL_NAMES].sort()).toEqual(
      [
        ...BRIDGE_TOOL_CONTRACTS.map((contract) => contract.name),
        ...APIFY_TOOL_CONTRACTS.map((contract) => contract.name),
        ...GITHUB_TOOL_CONTRACTS.map((contract) => contract.name),
        ...GOOGLE_TOOL_CONTRACTS.map((contract) => contract.name),
        ...SCHEDULE_TOOL_CONTRACTS.map((contract) => contract.name),
        ...WEB_TOOL_CONTRACTS.map((contract) => contract.name),
        ...Object.values(BRAIN_APPLICATION_TOOLS),
        "brain_read_base",
        READ_ATTACHMENT_TOOL_NAME,
        REQUEST_SECRET_TOOL_NAME,
      ].sort(),
    );
    expect(new Set(HOST_BRIDGE_TOOL_NAMES).size).toBe(HOST_BRIDGE_TOOL_NAMES.length);
  });

  test("one declared prefix drives every name both ways", () => {
    for (const prefix of PREFIXES) {
      expect(bridgeToolPrefixProblem(prefix), prefix).toBeNull();
      const visible = HOST_BRIDGE_TOOL_NAMES.map((name) => visibleToolName(name, prefix));
      expect(new Set(visible).size).toBe(HOST_BRIDGE_TOOL_NAMES.length);
      expect(visible.map((name) => bridgeToolNameFor(name, prefix))).toEqual([
        ...HOST_BRIDGE_TOOL_NAMES,
      ]);
      expect(BRIDGE_TOOL_POSTURE.allowedTools(prefix)).toEqual(
        BRIDGE_TOOL_POSTURE.names.map((name) => `${prefix}${name}`),
      );
      for (const contract of BRIDGE_TOOL_CONTRACTS) {
        const name = visibleToolName(contract.name, prefix);
        expect(bridgeContractForToolName(name, prefix)?.name).toBe(contract.name);
        expect(contract.brief(name)).toContain(name);
      }
    }
  });

  test("the reverse lookup is exact: no suffix, other prefix or partial name matches", () => {
    for (const name of [
      "ask_user",
      "other_odyssey_ask_user",
      "odyssey_ask",
      "odyssey_ask_users",
      "odyssey_",
      `${BRIDGE_MCP_PREFIX}ask_user`,
      "ODYSSEY_ask_user",
    ])
      expect(bridgeToolNameFor(name, "odyssey_"), name).toBeNull();
    expect(bridgeToolNameFor("mcp__other__ask_user", BRIDGE_MCP_PREFIX)).toBeNull();
    expect(bridgeToolNameFor("ask_user", null)).toBeNull();
    expect(bridgeContractForToolName("odyssey_ask_user", "")).toBeUndefined();
  });

  test("a prefix that cannot be used says why", () => {
    expect(bridgeToolPrefixProblem(null)).toBeNull();
    expect(bridgeToolPrefixProblem(undefined)).toContain("is missing");
    for (const value of [7, {}, ["odyssey_"], () => "odyssey_"])
      expect(bridgeToolPrefixProblem(value)).toContain("must be a string or null");
    for (const value of ["odyssey.", "odyssey ", "odyssey\n", "é_", "o".repeat(65)])
      expect(bridgeToolPrefixProblem(value)).toContain("at most 64");
  });
});
