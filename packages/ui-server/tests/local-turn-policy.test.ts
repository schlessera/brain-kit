/** Which governance rules a trusted local turn can enforce (#3137). */
import { expect, test } from "bun:test";
import { BUILTIN_GOVERNANCE_POLICY } from "@schlessera/brain-common/internal/governance-policy";

import type { TurnGovernancePolicy } from "../src/brain/governance-policy";
import { unenforceableRule } from "../src/local/turns";

type Rules = typeof BUILTIN_GOVERNANCE_POLICY;
const policy = (change: (rules: Rules) => void = () => {}, errors: unknown[] = []) => {
  const rules = structuredClone(BUILTIN_GOVERNANCE_POLICY);
  change(rules);
  return { policy: rules, errors, warnings: [] } as unknown as TurnGovernancePolicy;
};
const rule = (change: (rules: any) => void, sandboxed: boolean) =>
  unenforceableRule(policy(change), "interactive", sandboxed);

test("the built-in policy is enforceable with and without isolation", () => {
  expect(unenforceableRule(policy(), "interactive", true)).toBeUndefined();
  expect(unenforceableRule(policy(), "interactive", false)).toBeUndefined();
  expect(unenforceableRule(policy(), "voice", false)).toBeUndefined();
});

test.each<[string, (rules: any) => void]>([
  ["profiles.interactive: strict", (r) => (r.profiles.interactive = "strict")],
  ["providers", (r) => r.providers.push({})],
  ["scope.max_files_changed", (r) => (r.scope.max_files_changed = 1)],
  ["scope.max_bytes_written", (r) => (r.scope.max_bytes_written = 1)],
])("%s needs what no local turn has", (name, change) => {
  expect(rule(change, true)).toBe(name);
  expect(rule(change, false)).toBe(name);
});

test.each<[string, (rules: any) => void]>([
  ["protect", (r) => r.protect.push("people")],
  ["egress.mode: allowlist", (r) => (r.egress.mode = "allowlist")],
  ["egress.deny", (r) => r.egress.deny.push("scylla.example")],
  ["egress.max_bytes_per_turn", (r) => (r.egress.max_bytes_per_turn = 1)],
  ["taint.egress.allow", (r) => r.taint.egress.allow.push("ithaca.example")],
  ["taint.classifier", (r) => (r.taint.classifier = "on")],
])("%s needs an isolated worker", (name, change) => {
  expect(rule(change, true)).toBeUndefined();
  expect(rule(change, false)).toBe(name);
});

test("a voice task's own profile counts, and a file with errors may hold any rule", () => {
  const strictVoice = policy((r) => (r.profiles.voice = "strict" as never));
  expect(unenforceableRule(strictVoice, "voice", true)).toBe("profiles.voice: strict");
  expect(unenforceableRule(strictVoice, "interactive", true)).toBeUndefined();
  expect(unenforceableRule(policy(undefined, ["bad"]), "interactive", true)).toContain(
    "cannot be read",
  );
});
