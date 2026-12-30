/**
 * Cases whose fixture goes only once their body has ended (#6796).
 *
 *   import { installSettledCases } from "../../../tests/helpers/settled-cases";
 *   const test = installSettledCases();
 *   afterEach(async () => { ...remove the fixture... });
 *
 * Bun ends a case at its cap by killing the case's children; the body itself
 * goes on. Its next read then failed inside a later case, as an error of no
 * case, over a fixture already removed. Here the first teardown hook waits for
 * the body. What the body still threw is printed with its case, which the cap
 * has already failed. So is a body that never ends: that hook must not throw,
 * because Bun would then skip every hook behind it and leave the fixture to the
 * next case or file.
 *
 * Bun runs a file's `afterEach` hooks in the order they were registered, so
 * install this before every hook that removes something, those of helpers
 * included. `tests/settled-cases.test.ts` holds both the wait and that order.
 */
import { afterEach, test as bunTest } from "bun:test";
import { writeSync } from "node:fs";
import { format } from "node:util";
import { until } from "./until";

interface CaseBody {
  name: string;
  ended: boolean;
  /** The case is over: its cap ended it while the body still ran. */
  capped: boolean;
}
type Body = () => void | Promise<void>;
/** Bun spreads an array row over the body's parameters and passes any other row whole. */
type RowArguments<T> = T extends readonly unknown[] ? [...T] : [T];

/**
 * Print to the process's own stderr. The body may still hold a capture that
 * replaces `console` and `process.stderr` (`runCliInProcess`, or a spy): it
 * would swallow this, or return it as a command's output. The cap has already
 * failed the case, so nothing that goes wrong here may stop its teardown.
 */
function report(what: string, error: unknown) {
  let detail: string;
  try {
    detail = format(error);
  } catch {
    detail = "an error that cannot be printed";
  }
  try {
    writeSync(2, `${what} ${detail}\n`);
  } catch {
    // Nowhere is left to say it.
  }
}

/** `settleMs` is a hang watchdog, scaled once by `until`; only the helper's own control shortens it. */
export function installSettledCases(settleMs = 20_000) {
  let running: CaseBody | undefined;
  async function tracked(name: string, body: Body) {
    const own: CaseBody = (running = { name, ended: false, capped: false });
    try {
      await body();
    } catch (error) {
      if (!own.capped) throw error;
      report(`"${name}" passed its cap, then threw:`, error);
    } finally {
      own.ended = true;
    }
  }
  // The suite's ordinary cap, spelled out: a run with a shorter one still waits for the body.
  afterEach(async () => {
    const last = running;
    running = undefined;
    if (!last || last.ended) return;
    last.capped = true;
    try {
      await until(() => last.ended, `the body of "${last.name}" to end`, settleMs);
    } catch (error) {
      report(`"${last.name}" passed its cap and is still running:`, error);
    }
  }, 30_000);
  return Object.assign(
    (name: string, body: Body, timeout?: number) =>
      bunTest(name, () => tracked(name, body), timeout),
    {
      each:
        <T>(rows: readonly T[]) =>
        (name: string, body: (...row: RowArguments<T>) => void | Promise<void>, timeout?: number) =>
          bunTest.each([...rows])(
            name,
            // The row goes into the tracked name: every row shares one template.
            (...row: unknown[]) =>
              tracked(format(name, ...row), () => body(...(row as RowArguments<T>))),
            timeout,
          ),
    },
  );
}
