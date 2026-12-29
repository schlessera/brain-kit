import { expect, test } from "bun:test";
import { WORKSPACES_WRITE_REFUSAL } from "../../common/src/worker-areas.js";
import {
  HOST_SAYS_READ_ONLY,
  latestRefusedWrite,
  saysReadOnlyTurn,
} from "../src/lib/refused-write.js";
import type { ChatMessage, ToolCall } from "../src/stores/chat-store.js";

const tool = (output: string | undefined, isError = true): ToolCall =>
  ({ id: "loom-edit", name: "Edit", input: {}, output, isError }) as ToolCall;

test("the page knows the host's own words for a turn that started read only", () => {
  expect(HOST_SAYS_READ_ONLY, "THE_HOSTS_WORDS_ARE_THE_ONES_READ").toBe(WORKSPACES_WRITE_REFUSAL);
});

test("only a failure that carries the host's words says its turn was read only", () => {
  // Pi's failed result as its chat keeps it, a Network note after the words included.
  const kept = tool(`EROFS: read-only file system\n\n${WORKSPACES_WRITE_REFUSAL}\n\nIthaca note`);
  expect(saysReadOnlyTurn(kept), "KEPT_WORDS_ARE_PROOF").toBe(true);
  expect(
    latestRefusedWrite([
      { id: "a", role: "assistant", toolCalls: [kept] },
    ] as unknown as ChatMessage[]),
  ).toBe(kept);
  expect(saysReadOnlyTurn(tool("EROFS: read-only file system")), "A_BARE_FAILURE_IS_NOT").toBe(
    false,
  );
  expect(saysReadOnlyTurn(tool(WORKSPACES_WRITE_REFUSAL, false)), "A_SUCCESS_IS_NOT").toBe(false);
  expect(saysReadOnlyTurn(tool(undefined))).toBe(false);
});
