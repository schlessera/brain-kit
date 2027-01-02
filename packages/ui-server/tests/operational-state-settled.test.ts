import { watchdogMs } from "../../../scripts/test-deadlines.js";
import { afterEach, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { operationalStateRefusal } from "../src/brain/operational-state.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync("/var/tmp/odysseus-settled-state-");
  roots.push(root);
  const brain = join(root, "brain"),
    state = join(root, "state");
  for (const tree of [brain, state])
    for (const directory of ["a-harbour", "z-harbour"])
      mkdirSync(join(tree, directory), { recursive: true });
  const layout = { brainPath: brain, privateStatePaths: [{ setting: "journal", path: state }] };
  return { root, brain, state, layout };
}

/**
 * Runs `body` in a child whose `node:fs` goes through `hooks` first. The hooks
 * see resolved directory paths, so a scenario names the directory it changes.
 */
function observe<T>(hooks: string, body: string): T {
  const module = resolve(import.meta.dir, "../src/brain/operational-state.ts");
  const program = `
    import * as real from "node:fs";
    import { mock } from "bun:test";
    const fs = { ...real };
    const at = (path) => { try { return fs.realpathSync(path); } catch { return String(path); } };
    const failure = (error) => ({ name: error.name, cause: error.cause?.message, code: error.cause?.code });
    const hooks = {};
    ${hooks}
    mock.module("node:fs", () => ({ ...fs,
      readdirSync(path, options) {
        const directory = at(path);
        hooks.listing?.(directory);
        const names = fs.readdirSync(path, options)
          .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
        hooks.listed?.(directory);
        return names;
      },
      lstatSync(path, options) { hooks.lstat?.(String(path)); return fs.lstatSync(path, options); },
      readlinkSync(path, options) { hooks.readlink?.(String(path)); return fs.readlinkSync(path, options); },
    }));
    const { operationalStateRefusal, operationalStateMasks, assertOperationalStateOutsideBrain } =
      await import(${JSON.stringify(module)});
    ${body}`;
  const child = Bun.spawnSync(
    [
      process.execPath,
      "--preload",
      resolve(import.meta.dir, "../../../scripts/test-network-child-preload.ts"),
      "-e",
      program,
    ],
    { env: { PATH: "/usr/bin:/bin" }, timeout: watchdogMs(30_000) },
  );
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  return JSON.parse(child.stdout.toString()) as T;
}

for (const side of ["private", "brain"] as const)
  test(`an alias that moves behind the ${side} walk is still found`, () => {
    const { brain, state, layout } = fixture();
    writeFileSync(join(state, "z-harbour/log"), "private journal object");
    linkSync(join(state, "z-harbour/log"), join(brain, "z-harbour/log"));
    const tree = side === "private" ? state : brain;
    // The first directory is already read when the entry leaves the second one for it.
    const { refusal, moved } = observe<{ refusal?: object; moved: boolean }>(
      `let moved = false;
       hooks.listing = (directory) => {
         if (moved || directory !== ${JSON.stringify(join(tree, "z-harbour"))}) return;
         moved = true;
         fs.renameSync(directory + "/log", ${JSON.stringify(join(tree, "a-harbour/log"))});
       };`,
      `const refusal = operationalStateRefusal(${JSON.stringify(layout)});
       console.log(JSON.stringify({ refusal, moved }));`,
    );
    expect(moved, "THE_ENTRY_MOVED_DURING_THE_WALK").toBe(true);
    expect(refusal, "AN_ENTRY_MISSED_BY_BOTH_LISTINGS_IS_FOUND").toMatchObject({
      available: false,
      reason: "private_state_in_brain",
    });
  });

test("boot verifies private state whose files keep disappearing during the walk", () => {
  const { state, layout } = fixture();
  // More than the attempts a check has: one per attempt used to exhaust them.
  for (let n = 0; n < 5; n++) writeFileSync(join(state, `object-${n}`), "journal object");
  const { error, removed } = observe<{ error?: object; removed: number }>(
    `let removed = 0;
     hooks.lstat = (path) => {
       const name = path.match(/object-\\d$/)?.[0];
       if (!name) return;
       const file = ${JSON.stringify(state)} + "/" + name;
       if (fs.existsSync(file)) { fs.unlinkSync(file); removed++; }
     };`,
    `let error;
     try { assertOperationalStateOutsideBrain(${JSON.stringify(layout)}); }
     catch (caught) { error = failure(caught); }
     console.log(JSON.stringify({ error, removed }));`,
  );
  expect(error, "DISAPPEARING_FILES_DO_NOT_REFUSE_BOOT").toBeUndefined();
  expect(removed, "EVERY_FILE_WENT_BETWEEN_LISTING_AND_LOOKUP").toBe(5);
});

test("private state that never holds still is unverified after a bounded number of reads", () => {
  const { state, layout } = fixture();
  const { refusal, reads } = observe<{ refusal?: object; reads: number }>(
    `let reads = 0;
     hooks.listed = (directory) => {
       if (directory !== ${JSON.stringify(state)}) return;
       reads++;
       fs.utimesSync(directory, reads, reads);
     };`,
    `const refusal = operationalStateRefusal(${JSON.stringify(layout)});
     console.log(JSON.stringify({ refusal, reads }));`,
  );
  expect(refusal, "A_CHANGING_VIEW_IS_NEVER_CLEAN").toMatchObject({
    available: false,
    reason: "private_state_unverified",
    detail: expect.stringContaining("kept changing"),
  });
  // Three attempts, each one read and eight rounds.
  expect(reads, "A_CHANGING_VIEW_IS_READ_A_BOUNDED_NUMBER_OF_TIMES").toBe(27);
});

test("a stable tree verifies on its first attempt, and a real alias still refuses", () => {
  const { root, brain, state, layout } = fixture();
  writeFileSync(join(state, "log"), "private journal object");
  linkSync(join(state, "log"), join(root, "outside"));
  const counts = { scans: 0, entries: 0 };
  expect(operationalStateRefusal(layout, counts), "STABLE_TREE_VERIFIES").toBeUndefined();
  expect(counts.entries, "STABLE_TREE_IS_READ_ONCE").toBe(5);
  linkSync(join(state, "log"), join(brain, "z-harbour/log"));
  expect(operationalStateRefusal(layout), "REAL_ALIAS_REFUSES").toMatchObject({
    reason: "private_state_in_brain",
  });
});

for (const site of ["brain root", "mask"] as const)
  for (const persistent of [false, true])
    test(`a ${persistent ? "persistent" : "transient"} failure to resolve the ${site} is ${persistent ? "named" : "retried"}`, () => {
      const { root, brain, state } = fixture();
      const link = join(root, "ithaca");
      symlinkSync(site === "mask" ? state : brain, link);
      const layout = {
        brainPath: site === "mask" ? brain : link,
        privateStatePaths: [{ setting: "journal", path: site === "mask" ? link : state }],
      };
      const receipt = observe<{ result?: unknown; error?: object; failed: number }>(
        `let failed = 0;
         hooks.readlink = (path) => {
           if (path !== ${JSON.stringify(link)} || (failed && !${persistent})) return;
           failed++;
           throw Object.assign(Error("fixture link vanished"), { code: "ENOENT" });
         };`,
        `let result, error;
         try { result = ${site === "mask" ? "operationalStateMasks" : "operationalStateRefusal"}(${JSON.stringify(layout)}) ?? null; }
         catch (caught) { error = failure(caught); }
         console.log(JSON.stringify({ result, error, failed }));`,
      );
      if (site === "mask") {
        if (persistent)
          expect(receipt.error, "UNRESOLVED_MASK_REFUSES_BY_NAME_WITH_ITS_CAUSE").toEqual({
            name: "OperationalStateAliasVerificationUnavailable",
            cause: "fixture link vanished",
            code: "ENOENT",
          });
        else {
          expect(receipt.error, "TRANSIENT_MASK_FAILURE_IS_RETRIED").toBeUndefined();
          expect(receipt.result, "RETRIED_MASK_COVERS_THE_TARGET").toContain(state);
        }
      } else {
        expect(receipt.error, "BRAIN_ROOT_FAILURE_IS_A_VERDICT").toBeUndefined();
        if (persistent)
          expect(receipt.result, "UNRESOLVED_BRAIN_ROOT_IS_UNVERIFIED").toMatchObject({
            reason: "private_state_unverified",
            detail: expect.stringContaining("fixture link vanished"),
          });
        else expect(receipt.result, "TRANSIENT_BRAIN_ROOT_FAILURE_IS_RETRIED").toBeNull();
      }
      expect(receipt.failed, "RESOLUTION_ATTEMPTS_ARE_BOUNDED").toBe(persistent ? 3 : 1);
    });
