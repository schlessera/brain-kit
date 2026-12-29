/** A brain's real isolation boundary whose private state a test moves in and out of reach (#4496). */
import { expect, spyOn } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHostBoundary } from "../../src/brain/host-boundary.js";
import * as operationalState from "../../src/brain/operational-state.js";

type Read = () => Promise<{ content: string }>;

export function isolationVerdicts(brain: string) {
  // Beside the brain: only the same filesystem can hold an alias.
  const root = mkdtempSync(join(dirname(brain), "odysseus-verdicts-")),
    state = join(root, "state"),
    journal = join(root, "journal");
  mkdirSync(state);
  mkdirSync(journal);
  writeFileSync(join(state, "ui.db"), "Odysseus private database");
  writeFileSync(join(journal, "log"), "Odysseus private journal");
  const boundary = createHostBoundary({
    brainPath: brain,
    dbPath: join(state, "ui.db"),
    privateStatePaths: [
      { setting: "turn journal", path: journal },
      { setting: "poke token", path: join(root, "poke-token") },
    ],
    exec: {},
  });
  const alias = join(brain, "odysseus-alias");
  return {
    boundary,
    /** What each reason takes; the returned function undoes it. */
    refusals: {
      private_state_unverified() {
        // No number of attempts resolves a link to itself.
        symlinkSync(join(root, "poke-token"), join(root, "poke-token"));
        return () => rmSync(join(root, "poke-token"));
      },
      private_state_in_brain() {
        linkSync(join(journal, "log"), alias);
        return () => rmSync(alias);
      },
      database_in_brain() {
        linkSync(join(state, "ui.db"), alias);
        return () => rmSync(alias);
      },
    },
    close() {
      boundary.disposePrivateState?.();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/**
 * The same turn's reads around every verdict: refused by name from the check
 * that stopped verifying, restored by the next one that verifies, and never
 * running a check themselves. `start` builds the turn over the boundary.
 */
export async function expectReadsFollowTheVerdict(
  brain: string,
  start: (
    isolationRefusal: ReturnType<typeof createHostBoundary>["isolationRefusal"],
    body: (read: Read) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  const verdicts = isolationVerdicts(brain);
  const checks = spyOn(operationalState, "operationalStateRefusal");
  try {
    const check = () => verdicts.boundary.governed();
    check();
    await start(verdicts.boundary.isolationRefusal, async (read) => {
      const outcome = async () => {
        const before = checks.mock.calls.length;
        const result = await read().then(
          () => "read" as const,
          (error: Error & { reason?: string }) => ({
            reason: error.reason,
            message: error.message,
          }),
        );
        expect(checks.mock.calls.length, "A_READ_RUNS_NO_ISOLATION_CHECK").toBe(before);
        return result;
      };
      expect(await outcome(), "A_VERIFIED_HOST_SERVES_READS").toBe("read");
      for (const [reason, expose] of Object.entries(verdicts.refusals)) {
        const restore = expose();
        try {
          expect(await outcome(), "THE_LAST_COMPLETED_VERDICT_STILL_HOLDS").toBe("read");
          expect(check(), "THE_HOST_NOW_REFUSES").toMatchObject({ available: false, reason });
          expect(await outcome(), `A_RUNNING_TURN_LOSES_READS_ON_${reason}`).toEqual({
            reason,
            message: expect.stringMatching(new RegExp(`^${reason}: `)),
          });
        } finally {
          restore();
        }
        check();
        expect(await outcome(), `A_VERIFIED_CHECK_RESTORES_READS_AFTER_${reason}`).toBe("read");
      }
    });
  } finally {
    checks.mockRestore();
    verdicts.close();
  }
}
