/**
 * The state of `.git/modules` around maintenance operations (#6793).
 *
 * `git init` leaves it absent. The first maintenance operation on a brain
 * prepares it (`prepareMaintenanceGitTargets`), empty and server-owned, and it
 * stays: every later operation must find that same directory, still empty.
 */
import { expect } from "bun:test";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** What the operations before this one left: only the first finds it absent. */
export type GitMaskTargetBefore = "absent" | "prepared";
export interface PreparedGitMaskTarget {
  uid: number;
  gid: number;
  /**
   * Octal. Maintenance sets exactly 0755 on a directory it creates (#4461), so
   * one in a shared repository keeps the group of its `.git`, not the setgid bit.
   */
  mode: string;
}

export function readGitMaskTarget(brain: string) {
  const path = join(brain, ".git/modules"),
    info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return { present: false as const };
  expect(info.isDirectory() && !info.isSymbolicLink(), "GIT_MASK_ORIGINAL_INPUT_IS_DIRECTORY").toBe(
    true,
  );
  const members = readdirSync(path).sort();
  expect(members, "GIT_MASK_ORIGINAL_FIXTURE_INPUT_EMPTY").toEqual([]);
  return {
    present: true as const,
    type: "directory",
    dev: String(info.dev),
    ino: String(info.ino),
    uid: info.uid,
    gid: info.gid,
    mode: (info.mode & 0o7777).toString(8),
    members,
  };
}

/**
 * Call immediately before a maintenance operation, and `check` after it and
 * after everything that follows. The first `check` settles the identity that
 * the later ones compare with, unless the directory was there already.
 */
export function watchGitMaskTarget(
  brain: string,
  before: GitMaskTargetBefore,
  prepared: PreparedGitMaskTarget,
) {
  const initial = readGitMaskTarget(brain);
  let settled: ReturnType<typeof readGitMaskTarget> | undefined;
  if (before === "absent")
    expect(initial, "GIT_MASK_SCAFFOLD_ORIGINALLY_ABSENT").toEqual({ present: false });
  else {
    expect(initial, "GIT_MASK_TARGET_PREPARED_BY_EARLIER_OPERATION").toMatchObject({
      present: true,
      ...prepared,
    });
    settled = initial;
  }
  return {
    initial,
    check(label: string) {
      const now = readGitMaskTarget(brain);
      expect(now, `GIT_MASK_TARGET_PREPARED ${label}`).toMatchObject({
        present: true,
        ...prepared,
      });
      settled ??= now;
      expect(now, label).toEqual(settled);
      return now;
    },
  };
}
