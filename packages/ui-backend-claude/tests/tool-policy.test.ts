import { expect, test } from "bun:test";
import { VOICE_ALLOWED_TOOLS } from "../src/tool-policy.js";

test("a spoken turn has tools of its own, and Bash is not one of them", () => {
  expect(VOICE_ALLOWED_TOOLS.length).toBeGreaterThan(0);
  expect(VOICE_ALLOWED_TOOLS).not.toContain("Bash");
});
