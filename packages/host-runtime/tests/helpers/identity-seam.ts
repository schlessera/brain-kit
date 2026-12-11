/**
 * The launcher's identity seam, for tests that run the real launcher as the
 * separate worker identity (#5612 item 59, item 82): the broker and its close
 * are real, against a stand-in control socket, and the supervisor's setup,
 * status and (where a case says so) termination are answered in place of a
 * root-owned helper.
 */
import { spyOn } from "bun:test";
import { mkdirSync, readlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { identityControl } from "./identity-control-fixture.js";
import * as identity from "../../src/server/worker-identity";
import type { IdentityWorkerStatus } from "../../src/server/worker-launcher";
import { workerStepSleep, type WorkerSteps } from "../../src/server/worker-steps";

export const IDENTITY_HELPER = "/usr/lib/odysseus/identity-helper";
type Broker = ReturnType<typeof identity.prepareWorkerIdentity>;

/**
 * The worker holds each requested root's directory, under `root`, on
 * descriptor 7 (state) or 8 (turn temp), as a supervisor holds its tmpfs
 * roots; the supervisor reports `status()`; `replies` answer the stand-in
 * control socket's requests (the broker's real termination and close);
 * `terminate`, given, replaces the broker's termination; `refuseSetup` makes
 * the supervisor refuse the setup once its sandbox exists, so the launch
 * fails after its spawn; `closeOutput` makes the worker close its output at
 * once, for a caller that reads it to its end. What `observe` shows just before the launch spawns
 * (once the broker is prepared, after planning) and just after (while the
 * launch waits for setup) is kept.
 */
export function identitySeam(
  root: string,
  status: () => IdentityWorkerStatus,
  options: {
    replies?: Record<string, object>;
    terminate?: () => never;
    refuseSetup?: boolean;
    closeOutput?: boolean;
    observe?: () => boolean;
  } = {},
) {
  const prepare = identity.prepareWorkerIdentity;
  const roots = { state: join(root, "state-root"), temp: join(root, "temp-root") };
  for (const directory of Object.values(roots)) mkdirSync(directory);
  const seen: { beforeSpawn?: boolean; afterSpawn?: boolean } = {};
  let broker: Broker | undefined, control: ReturnType<typeof identityControl> | undefined;
  const supervisors: number[] = [];
  const helper = spyOn(identity, "workerIdentityHelper").mockReturnValue(IDENTITY_HELPER);
  const spy = spyOn(identity, "prepareWorkerIdentity").mockImplementation(
    (...args: Parameters<typeof prepare>) => {
      seen.beforeSpawn = options.observe?.();
      const real = (broker = prepare(...args));
      control = identityControl(real, options.replies ? { replies: options.replies } : {});
      const requested = new Set(args[2].map((requestedRoot) => requestedRoot.name));
      return {
        ...real,
        command: [
          "/bin/sh",
          "-c",
          `exec 7<"$1" 8<"$2"${options.closeOutput ? " >/dev/null 2>&1" : ""}; exec sleep 30`,
          "sh",
          roots.state,
          roots.temp,
        ],
        *readySteps(supervisor: number) {
          seen.afterSpawn = options.observe?.();
          supervisors.push(supervisor);
          // Until its bootstrap has executed the shell, those descriptors are the bootstrap's own.
          const holds = (fd: number, held: string) => {
            try {
              return readlinkSync(`/proc/${supervisor}/fd/${fd}`) === held;
            } catch {
              return false;
            }
          };
          while (!control!.ready() || !holds(7, roots.state) || !holds(8, roots.temp))
            yield* workerStepSleep(1);
          if (options.refuseSetup) throw new Error("worker_identity_setup_refused at Ithaca");
          return {
            ok: true as const,
            workerUid: process.getuid!() + 1,
            worker: { pid: supervisor, start: "1" },
            roots: {
              ...(requested.has("state") ? { state: { fd: 7, dev: 0, ino: 0 } } : {}),
              ...(requested.has("temp") ? { temp: { fd: 8, dev: 0, ino: 0 } } : {}),
            },
          };
        },
        *requestSteps<T extends object>(operation: string): WorkerSteps<T> {
          yield* workerStepSleep(1);
          return (operation === "status" ? status() : { ok: true }) as T;
        },
        ...(options.terminate
          ? {
              *terminateSteps(): WorkerSteps<void> {
                yield* workerStepSleep(1);
                options.terminate!();
              },
            }
          : {}),
      };
    },
  );
  return {
    seen,
    /** Answer later requests with `replies`, from a new stand-in on the same socket. */
    answer: async (replies?: Record<string, object>) => {
      await control!.stop();
      // The stale socket would answer `listening()` before the new stand-in has bound it.
      rmSync(control!.socket, { force: true });
      control = identityControl(broker!, replies ? { replies } : {});
      await control.listening();
    },
    /** The operations the current stand-in was asked for, each again once it answered. */
    operations: () => control?.operations() ?? [],
    restore: async () => {
      // The stand-in's answers stop nothing: the supervisors this seam started end here.
      for (const pid of supervisors)
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      spy.mockRestore();
      helper.mockRestore();
      await control?.stop();
      broker?.discard();
    },
  };
}
