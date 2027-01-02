/**
 * Where `brain-ui-cron crontab` records what it found at container start: the
 * module discovery outcome (#3381) and the jobs it emitted (#5714), in the UI
 * database the server shares, under one set of rules.
 */
import type { Database } from "bun:sqlite";
import { existsSync } from "fs";

import {
  assertOperationalStateOutsideBrain,
  BOOT_ALIAS_CHECK_BUDGET_MS,
} from "../brain/operational-state.js";
import { openSharedUiDb } from "../db/client.js";

/**
 * The job name the discovery outcome is recorded under. It has no `-`, so no
 * module job (always `<module>-<entry>`) can carry it. Its run also marks each
 * crontab emit, which the schedule check compares its record with.
 */
export const MODULE_DISCOVERY_JOB_NAME = "modules";

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Collapse a cause to one line, so it stays one stderr line and one cron_runs error. */
export function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, " | ");
}

/** Where `brain-ui-cron crontab` may record what it found, and how it reports a failure. */
export interface CronRecordTarget {
  brainPath: string;
  dbPath: string | undefined;
  /**
   * Whether any attempt qualified the native host. Only then may this create
   * the UI database, as a job run does after the same qualification; an
   * unqualified host records only into a database that already exists.
   */
  hostQualified: boolean;
  /** The server's private-state layout (`privateStateLayout`, #4498), checked before anything is recorded. */
  privateStatePaths?: readonly { setting: string; path: string }[];
  report: (line: string) => void;
}

/**
 * Write to the UI database the server shares, when there is one this process
 * may write: persistent, outside the brain, and either already present or
 * behind a qualified host. Fail-open: a failure is reported as `what` not
 * recorded, and the crontab is emitted regardless. Returns whether it was
 * written.
 */
export function writeCronRecord(
  target: CronRecordTarget,
  what: string,
  write: (db: Database) => void,
): boolean {
  const { brainPath, dbPath, privateStatePaths, hostQualified, report } = target;
  if (!dbPath || dbPath === ":memory:") return false;
  let db: Database | undefined;
  try {
    assertOperationalStateOutsideBrain(
      { brainPath, dbPath, ...(privateStatePaths ? { privateStatePaths } : {}) },
      BOOT_ALIAS_CHECK_BUDGET_MS,
    );
    if (!hostQualified && !existsSync(dbPath)) return false;
    db = openSharedUiDb(dbPath);
    write(db);
    return true;
  } catch (error) {
    report(`${what} not recorded: ${oneLine(messageOf(error))}`);
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      /* Closing tracking cannot fail the crontab. */
    }
  }
}
