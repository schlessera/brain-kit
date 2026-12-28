/** Shared by the mechanical-edit checkpoint tests. Not a test file itself. */
import { expect } from "bun:test";
import { readFileSync, symlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { indexDbPath } from "@schlessera/brain-common/internal/index-location";
import { openDatabase } from "../src/lib/db";
import { silentEdits } from "../src/lib/hygiene";
import { MTIME_FILE } from "../src/lib/mtime-checkpoint";
import { readOperations } from "../src/lib/mtime-operations";
import { runSync } from "../src/lib/sync/run";
import { runCliInProcess } from "./cli-in-process-runner";
import {
  brainWithRemote,
  envFor,
  FIELD_NOTE,
  judgeWith,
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

/** A remote whose checkpoint accepts FIELD_NOTE and then revokes it.
 * `stale` holds only the acceptance, `valid` both operations. */
export async function revokedHistory() {
  const brain = brainWithRemote();
  await index(brain.root);
  await cli(brain.root, "accept-mtime", FIELD_NOTE);
  await sync(brain.root);
  const stale = readFileSync(join(brain.root, file), "utf8");
  await cli(brain.root, "accept-mtime", "--revoke", FIELD_NOTE);
  await sync(brain.root);
  const valid = readFileSync(join(brain.root, file), "utf8");
  return { brain, stale, valid, peer: otherClone(brain) };
}
