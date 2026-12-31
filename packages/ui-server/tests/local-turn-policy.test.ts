/** Which governance rules a trusted local turn can enforce (#3137). */
import { expect, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_GOVERNANCE_POLICY } from "@schlessera/brain-common/internal/governance-policy";

import { workerCommand } from "../../host-runtime/src/server/worker-launcher";
import type { TurnGovernancePolicy } from "../src/brain/governance-policy";
import { createLocalTurns, unenforceableRule } from "../src/local/turns";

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

/** Admission with everything around it answering at once; the sandbox and its checks are the real ones. */
async function admitted(brainPath: string, isolated: boolean) {
  const turns = createLocalTurns({
    local: { requireCode: () => {}, require: () => {} },
    brainPath,
    execution: {
      boundary: { brainPath, maintenance: {}, run: async () => ({ exitCode: 0 }) },
      gate: () => ({ acquire: async () => ({ release: async () => {} }) }),
      manifests: () => ({ begin: async () => {}, end: async () => null }),
    },
    profile: "governed",
    maskPaths: [],
    checkWorkerHost: async () =>
      isolated ? { ok: true } : { ok: false, requirement: "user namespaces" },
    requireCapability: async () => {},
    admitRecords: async () => {},
    index: async () => {},
    report: () => {},
  } as unknown as Parameters<typeof createLocalTurns>[0]);
  const hold = await turns.begin("voyage-1", new AbortController().signal);
  await hold.end();
  return hold.sandbox;
}

test.each([true, false])(
  "a turn is admitted beside packages linked into scratch, isolated: %s (#3138)",
  async (isolated) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-admission-"))),
      brain = join(root, "ithaca"),
      cached = join(root, "package-cache.js"),
      installed = join(brain, ".brain/scratch/node_modules/lyre/index.js");
    try {
      mkdirSync(join(installed, ".."), { recursive: true });
      writeFileSync(cached, "export const strings = 7;\n");
      linkSync(cached, installed);
      const sandbox = await admitted(brain, isolated);
      expect(sandbox.profile).toBe("governed");
      expect(sandbox.areas.find(({ name }) => name === "scratch")?.mount).toMatchObject({
        writable: false,
        reason: expect.stringContaining("hard-linked to files outside .brain/scratch/"),
      });
      expect(Boolean(sandbox.unconfined)).toBe(!isolated);
      if (isolated) {
        // What the launch of this very sandbox mounts, after every mount of a parent.
        const argv = workerCommand({ brainPath: brain, sandbox, env: {}, command: ["/bin/true"] });
        const binds = argv.flatMap((option, at) =>
          ["--bind", "--ro-bind"].includes(option) && `${installed}/`.startsWith(`${argv[at + 2]}/`)
            ? [`${option} ${argv[at + 2]}`]
            : [],
        );
        expect(binds.at(-1), "SCRATCH_IS_MOUNTED_READ_ONLY").toBe(
          `--ro-bind ${brain}/.brain/scratch`,
        );
        // The same file under a writable name refuses the turn, and names it.
        linkSync(cached, join(brain, "raft.js"));
        await expect(admitted(brain, true)).rejects.toMatchObject({
          reason: "protection_unverified",
          message: expect.stringContaining("raft.js"),
        });
      }
      expect(readFileSync(installed, "utf8"), "TURN_KEEPS_LINKED_PACKAGE").toBe(
        "export const strings = 7;\n",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
