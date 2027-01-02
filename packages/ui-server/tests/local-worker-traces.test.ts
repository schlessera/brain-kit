/**
 * The local turn cases tell a turn's own programs and directories from every
 * other one on the machine (#3137). Real local workers without isolation run
 * the cancelled turn's command here; no model or agent does.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { launchAgentWorkerAsync } from "@schlessera/brain-host-runtime/internal";

import { until } from "../../../tests/helpers/until";
import {
  LEAVES_TWO_CHILDREN,
  liveChildren,
  localWorkerDirectories,
} from "./helpers/local-worker-traces";

let root: string;
const saved = process.env.TMPDIR;
const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-worker-traces-")));
  mkdirSync(join(root, "tmp"));
  process.env.TMPDIR = join(root, "tmp");
});
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  if (saved === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = saved;
  rmSync(root, { recursive: true, force: true });
});

function brainAt(name: string): string {
  const brain = join(root, name);
  mkdirSync(join(brain, "projects"), { recursive: true });
  return brain;
}
async function turn(brain: string) {
  const worker = await launchAgentWorkerAsync({
    brainPath: brain,
    command: ["/bin/sh", "-c", LEAVES_TWO_CHILDREN],
    env: { PATH: "/usr/bin:/bin" },
    sandbox: {
      brain,
      restricted: false,
      profile: "governed",
      unconfined: true,
      areas: [],
      scratchAliasesRemoved: [],
    },
  });
  const end = async () => {
    worker.kill("SIGKILL");
    await worker.exited;
  };
  cleanups.push(end);
  return end;
}

test("a turn's end is read from its own two programs, whatever else runs the same ones", async () => {
  // Programs with the same names and arguments, and another turn's of the same command.
  for (const seconds of ["600", "601"]) {
    const other = Bun.spawn(["sleep", seconds]);
    cleanups.push(async () => {
      other.kill("SIGKILL");
      await other.exited;
    });
  }
  const ithaca = brainAt("ithaca"),
    pylos = brainAt("pylos");
  expect(liveChildren(ithaca)).toEqual([]);
  await turn(pylos);
  await until(() => liveChildren(pylos).length === 2, "the other turn's programs");
  expect(liveChildren(ithaca), "OTHER_PROGRAMS_NOT_COUNTED").toEqual([]);

  const end = await turn(ithaca);
  await until(() => liveChildren(ithaca).length === 2, "both programs");
  await end();
  expect(liveChildren(ithaca), "BOTH_CHILDREN_ENDED").toEqual([]);
  expect(liveChildren(pylos), "OTHER_TURN_KEPT").toEqual(["bow", "stern"]);
});

test.each(["bow", "stern"])("a turn that left only %s behind has not ended", async (name) => {
  const brain = brainAt("ithaca");
  const left = Bun.spawn([
    "flock",
    "--no-fork",
    join(brain, "projects", `${name}.lock`),
    "sleep",
    "600",
  ]);
  cleanups.push(async () => {
    left.kill("SIGKILL");
    await left.exited;
  });
  await until(() => liveChildren(brain).length > 0, "the program left behind");
  expect(liveChildren(brain)).toEqual([name]);
  left.kill("SIGKILL");
  await left.exited;
  expect(liveChildren(brain)).toEqual([]);
});

test("only this process's worker directories are counted", async () => {
  const brain = brainAt("ithaca");
  const leave = (name: string, owner?: string) => {
    mkdirSync(join(root, "tmp", `brain-local-worker-${name}`));
    if (owner) writeFileSync(join(root, "tmp", `brain-local-worker-${name}`, "server"), owner);
  };
  leave("pylos", `1 ${process.pid} 1`); // The same number in another PID namespace.
  leave("starting");
  expect(localWorkerDirectories()).toEqual([]);
  const end = await turn(brain);
  expect(localWorkerDirectories(), "OWN_WORKER_COUNTED").toHaveLength(1);
  await end();
  expect(localWorkerDirectories()).toEqual([]);
});
