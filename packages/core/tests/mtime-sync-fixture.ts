/** Shared by the mechanical-edit checkpoint tests. Not a test file itself. */
import { afterAll, beforeAll, expect } from "bun:test";
import { readFileSync, symlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { indexDbPath } from "@schlessera/brain-common/internal/index-location";
import { openDatabase } from "../src/lib/db";
import { silentEdits } from "../src/lib/hygiene";
import { MTIME_FILE } from "../src/lib/mtime-checkpoint";
import { readOperations } from "../src/lib/mtime-operations";
import { runSync } from "../src/lib/sync/run";
import { runCliInProcess } from "./cli-in-process-runner";
import { disableSigning } from "./git-fixture";
import {
  brainWithRemote,
  copyBrain,
  envFor,
  FIELD_NOTE,
  judgeWith,
  keepFixture,
  otherClone,
  type Brain,
} from "./sync-fixture";

export const file = MTIME_FILE;
export const other = "context/current-focus.md";

export function clone(brain: Brain, name: string) {
  const root = otherClone(brain, name);
  symlinkSync(join(brain.root, "node_modules"), join(root, "node_modules"));
  return root;
}

export async function cli(root: string, ...args: string[]) {
  const result = await runCliInProcess(root, [...args, "--json"]);
  expect(result.code, result.stderr).toBe(0);
}

export async function index(root: string, date = "2026-07-12") {
  const at = new Date(date + "T12:00:00Z");
  for (const path of [FIELD_NOTE, other, "me/identity.md"]) utimesSync(join(root, path), at, at);
  await cli(root, "index", "--force");
}

export function state(root: string) {
  const db = openDatabase(indexDbPath(root), { readonly: true });
  try {
    return { operations: readOperations(db), flagged: silentEdits(db).map((row) => row.path) };
  } finally {
    db.close();
  }
}

export async function sync(root: string) {
  const run = await runSync(await envFor(root, judgeWith(null)));
  expect(run.status, run.reason).toBe("complete");
  return run;
}

interface History {
  brain: Brain;
  stale: string;
  valid: string;
}

let history: History | undefined;

/**
 * Build the history of `revokedHistory` before the first case of a file, with
 * the real index and sync. It takes about 500 Git processes, so each case gets
 * a copy instead. No case works in the original.
 */
export function shareRevokedHistory(): void {
  let remove = () => {};
  beforeAll(async () => {
    const restore = disableSigning();
    try {
      const brain = brainWithRemote();
      remove = keepFixture(brain);
      await index(brain.root);
      await cli(brain.root, "accept-mtime", FIELD_NOTE);
      await sync(brain.root);
      const stale = readFileSync(join(brain.root, file), "utf8");
      await cli(brain.root, "accept-mtime", "--revoke", FIELD_NOTE);
      await sync(brain.root);
      history = { brain, stale, valid: readFileSync(join(brain.root, file), "utf8") };
    } finally {
      restore();
    }
  });
  afterAll(() => {
    history = undefined;
    remove();
  });
}

/** A remote whose checkpoint accepts FIELD_NOTE and then revokes it, this
 * case's own. `stale` holds only the acceptance, `valid` both operations. */
export async function revokedHistory() {
  if (!history) throw new Error("call shareRevokedHistory() in this test file first");
  const { stale, valid } = history;
  const brain = copyBrain(history.brain);
  return { brain, stale, valid, peer: otherClone(brain) };
}
