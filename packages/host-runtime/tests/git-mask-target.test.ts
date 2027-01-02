import { afterEach, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../../tests/helpers/temp";
import { createHostBoundary } from "../../ui-server/src/brain/host-boundary.js";
import * as startup from "../src/server/worker-startup-view.js";
import { APPLICATION_SCENARIOS } from "./fixtures/application-qualification.js";
import { ordinaryIdentityPhases } from "./fixtures/ordinary-identity-phases.js";
import { readGitMaskTarget, watchGitMaskTarget } from "./helpers/git-mask-target.js";

const temporary = tempDirs();
const umask = process.umask(0o022);
process.umask(umask);
const captured = new Error("fixture checkpoint captured");
let acquire: { mockRestore(): void } | undefined;
let managed: { mockRestore(): void } | undefined;
afterEach(() => {
  acquire?.mockRestore();
  managed?.mockRestore();
  process.umask(umask);
});

/** A shared repository's metadata as `git init --shared` leaves it, and the real boundary. */
function sharedBrain() {
  process.umask(0o022);
  const brain = join(temporary("odysseus-git-mask-"), "brain");
  mkdirSync(join(brain, ".git/hooks"), { recursive: true });
  mkdirSync(join(brain, ".git/info"));
  // Only a checkout with a config gets the Git adapter, and with it the target (#4466).
  writeFileSync(join(brain, ".git/config"), "[core]\n\tbare = false\n\tsharedRepository = 1\n");
  chmodSync(join(brain, ".git"), 0o2775);
  const owner = lstatSync(join(brain, ".git"));
  // Two doubles: the fixture is no Btrfs subvolume, so the managed-root check
  // answers for one, and the native checkpoint runs after the target is prepared.
  managed = spyOn(startup, "isManagedBrainRoot").mockReturnValue(true);
  acquire = spyOn(startup, "prepareNativeWorkerStartupView").mockRejectedValue(captured);
  const boundary = createHostBoundary({
    brainPath: brain,
    nativeManager: {} as never,
    workerHost: () => ({ ok: true }),
  });
  const operation = () =>
    expect(
      boundary.run({
        argv: [process.execPath, "--version"],
        env: {},
        credentials: false,
        gate: "none",
        purpose: "Odysseus Git mask target",
      }),
    ).rejects.toBe(captured);
  return {
    brain,
    modules: join(brain, ".git/modules"),
    prepared: { uid: owner.uid, gid: owner.gid, mode: "755" },
    boundary,
    operation,
  };
}

test("the first maintenance run prepares the target and later ones keep it, in both phase orders", async () => {
  const { brain, prepared, boundary, operation } = sharedBrain();
  boundary.status();
  const standalone = watchGitMaskTarget(brain, "absent", prepared);
  await operation();
  const first = standalone.check("FIRST_RUN_PREPARES_THE_TARGET");
  await operation();
  expect(standalone.check("SECOND_RUN_KEEPS_THE_TARGET")).toEqual(first);
  // A focused phase starts its own process on the same repository.
  const focused = watchGitMaskTarget(brain, "prepared", prepared);
  expect(focused.initial, "FOCUSED_PHASE_FINDS_THE_SAME_DIRECTORY").toEqual(first);
  await operation();
  focused.check("FOCUSED_RUN_KEEPS_THE_TARGET");
  expect(
    () => watchGitMaskTarget(brain, "absent", prepared),
    "PREPARED_TARGET_IS_NOT_REPORTED_ABSENT",
  ).toThrow("GIT_MASK_SCAFFOLD_ORIGINALLY_ABSENT");
});

test("a target that was never prepared is detected before and after an operation", async () => {
  const { brain, modules, prepared, operation } = sharedBrain();
  expect(() => watchGitMaskTarget(brain, "prepared", prepared)).toThrow(
    "GIT_MASK_TARGET_PREPARED_BY_EARLIER_OPERATION",
  );
  const watched = watchGitMaskTarget(brain, "absent", prepared);
  expect(() => watched.check("NO_OPERATION_RAN")).toThrow(
    "GIT_MASK_TARGET_PREPARED NO_OPERATION_RAN",
  );
  await operation();
  watched.check("PREPARED_NOW");
  rmdirSync(modules);
  expect(() => watched.check("TARGET_REMOVED")).toThrow("GIT_MASK_TARGET_PREPARED TARGET_REMOVED");
});

const changes: Record<string, [string, (modules: string) => void, (modules: string) => void]> = {
  "unexpected contents": [
    "GIT_MASK_ORIGINAL_FIXTURE_INPUT_EMPTY",
    (modules) => writeFileSync(join(modules, "hostile"), "Odysseus"),
    (modules) => unlinkSync(join(modules, "hostile")),
  ],
  "another mode": [
    "GIT_MASK_TARGET_PREPARED",
    (modules) => chmodSync(modules, 0o2775),
    (modules) => chmodSync(modules, 0o755),
  ],
  "a replacement directory": [
    "TARGET_CHANGED",
    (modules) => {
      renameSync(modules, `${modules}-original`);
      mkdirSync(modules);
      // The setgid parent hands its bit down; without it only the identity differs.
      chmodSync(modules, 0o755);
    },
    (modules) => {
      rmdirSync(modules);
      renameSync(`${modules}-original`, modules);
    },
  ],
  "a link": [
    "GIT_MASK_ORIGINAL_INPUT_IS_DIRECTORY",
    (modules) => {
      renameSync(modules, `${modules}-original`);
      symlinkSync("modules-original", modules);
    },
    (modules) => {
      unlinkSync(modules);
      renameSync(`${modules}-original`, modules);
    },
  ],
};
for (const [name, [label, change, restore]] of Object.entries(changes))
  test(`${name} in the prepared target is detected, and the restored target passes`, async () => {
    const { brain, modules, prepared, operation } = sharedBrain();
    const watched = watchGitMaskTarget(brain, "absent", prepared);
    await operation();
    watched.check("PREPARED");
    change(modules);
    expect(() => watched.check("TARGET_CHANGED")).toThrow(label);
    restore(modules);
    watched.check("TARGET_RESTORED");
  });

test("an owner or group other than the server's is detected", async () => {
  const { brain, prepared, operation } = sharedBrain();
  await operation();
  expect(readGitMaskTarget(brain)).toMatchObject(prepared);
  for (const key of ["uid", "gid"] as const)
    expect(() =>
      watchGitMaskTarget(brain, "prepared", { ...prepared, [key]: prepared[key] + 1 }),
    ).toThrow("GIT_MASK_TARGET_PREPARED_BY_EARLIER_OPERATION");
});

test("only the standalone shared Git composition starts with its own first maintenance run", () => {
  const shared = { sharedGit: true, privateGitInputs: true };
  const focused = [
    ordinaryIdentityPhases(shared),
    ordinaryIdentityPhases({ ...shared, applicationQualification: true }),
    ...Object.keys(APPLICATION_SCENARIOS).map((scenario) =>
      ordinaryIdentityPhases({
        ...shared,
        applicationQualification: true,
        applicationScenario: scenario as keyof typeof APPLICATION_SCENARIOS,
      }),
    ),
  ];
  for (const phases of focused) {
    expect(["private", "private-positive"], "PRIVATE_PHASE_PREPARES_THE_TARGET_FIRST").toContain(
      phases[0]!,
    );
    expect(phases, "FOCUSED_ORDER_HAS_NO_STANDALONE_FRESH_PHASE").not.toContain("fresh");
  }
  expect(ordinaryIdentityPhases({ sharedGit: true })[0]).toBe("fresh");
});
