/**
 * What a turn left in its turn temp, and the once-per-chat fact that tells the
 * agent it is gone (#5715).
 *
 * Turn temp is deleted when each turn ends (`TURN_TEMP_RULE`,
 * `packages/common/src/worker-areas.ts`), yet an agent may reach in a later
 * answer for a path it made in an earlier one. Before the server closes the
 * descriptor it holds to the worker's `/tmp`, it lists the top-level entries
 * the turn left there and in `$BRAIN_WORKER_SCRATCH`, leaving out the places
 * the host itself made. The session prompt context delivers the fact once per
 * chat (`queueOnce`, `packages/ui-sdk/src/server/session-prompt-context.ts`).
 *
 * Every name was written by the worker, so none is trusted: each is read
 * through the held descriptor without following a link, and only a name of
 * plain characters is ever shown. The rest of the fact is fixed host text.
 */
import { closeSync, fstatSync, opendirSync } from "node:fs";
import { posix } from "node:path";
import {
  at,
  directoryPath,
  openDirectory,
  TURN_TEMP_ROOT,
  within,
} from "@schlessera/brain-ui-sdk/internal";
import { WORKER_NAMESPACE_SEAL } from "./namespace-qualification.js";
import { WORKER_SCRATCH } from "./worker-constants.js";
import { MAINTENANCE_HOME } from "./worker-launcher.js";
import { WORKER_TMP_MOUNT_ROOTS } from "./worker-sandbox.js";
import { WORKER_EMPTY_HOME, WORKER_XDG_HOME } from "./worker-xdg.js";

/** The session prompt context key the fact is delivered under. */
export const TURN_TEMP_LEFT_FACT = "turnTemp";

/** The only names the fact may show; any other entry is counted, never named. */
const SHOWN_NAME = /^[A-Za-z0-9._-]{1,64}$/;
/** How many names the fact shows at most. */
const SHOWN_MAX = 3;
/** How many entries are counted before the count stops. */
const COUNT_MAX = 1000;

/**
 * The fixed places below `/tmp` the launcher makes in a worker's view, never
 * what a turn left: those it reserves from the runtime
 * (`reservedRuntimePaths`, `packages/host-runtime/src/server/worker-launcher.ts`)
 * and the namespace seal. `$BRAIN_WORKER_SCRATCH` is listed, not skipped.
 */
const HOST_PLACES: readonly string[] = Object.freeze([
  WORKER_XDG_HOME,
  WORKER_EMPTY_HOME,
  MAINTENANCE_HOME,
  WORKER_NAMESPACE_SEAL,
  ...WORKER_TMP_MOUNT_ROOTS,
]);

export interface TurnTempLeftovers {
  /** How many top-level entries the turn left, up to the counting bound. */
  count: number;
  /** Whether the count stopped at its bound. */
  more: boolean;
  /** Up to three of them, by the path the agent used, each a plain name. */
  shown: string[];
}

export interface TurnTempLeftoverOptions {
  /** A server-side path to the worker's `/tmp`: the root of the held descriptor. */
  tmp: string;
  /** Further worker paths below `/tmp` the host or runtime made: runtime state, the launch's mount points. */
  exclude?: readonly string[];
  /** Top-level names the agent runtime makes for itself in its temp folder. */
  runtime?: RegExp;
}

/**
 * The top-level entries a turn left in `/tmp` and `$BRAIN_WORKER_SCRATCH`, read
 * through the held descriptor before it is closed. An entry that is, or holds,
 * a place the host made is not one; `$BRAIN_WORKER_SCRATCH` itself is the
 * host's, and what is in it is listed in its place.
 */
export function turnTempLeftovers(options: TurnTempLeftoverOptions): TurnTempLeftovers {
  const host = [...HOST_PLACES, ...(options.exclude ?? [])];
  const hosts = (path: string) => host.some((place) => within(path, place));
  const found: string[] = [];
  let count = 0,
    more = false;
  const visit = (dir: number, device: number, base: string, top: boolean) => {
    const listing = opendirSync(at(dir, "."));
    try {
      for (let entry = listing.readSync(); entry; entry = listing.readSync()) {
        // A name that is not valid UTF-8 reads with a replacement character:
        // it matches no host place and is never shown, but it is counted.
        const name = entry.name;
        const path = `${base}/${name}`;
        if (top && path === WORKER_SCRATCH) {
          let sub: number | undefined;
          try {
            sub = openDirectory(at(dir, name));
            if (fstatSync(sub).dev === device) visit(sub, device, WORKER_SCRATCH, false);
          } catch {
            /* Not the directory the host made: nothing in it to list. */
          } finally {
            if (sub !== undefined) closeSync(sub);
          }
          continue;
        }
        if (hosts(path) || (top && options.runtime?.test(name))) continue;
        if (count >= COUNT_MAX) {
          more = true;
          return;
        }
        count++;
        if (SHOWN_NAME.test(name) && name !== "." && name !== "..")
          found.push(top ? path : `$BRAIN_WORKER_SCRATCH/${name}`);
      }
    } finally {
      listing.closeSync();
    }
  };
  const root = openDirectory(directoryPath(options.tmp));
  try {
    visit(root, fstatSync(root).dev, TURN_TEMP_ROOT, true);
  } finally {
    closeSync(root);
  }
  // `/tmp` entries first, then those in `$BRAIN_WORKER_SCRATCH`, each in name order.
  const scratch = (path: string) => path.startsWith("$");
  found.sort(
    (a, b) =>
      Number(scratch(a)) - Number(scratch(b)) || posix.basename(a).localeCompare(posix.basename(b)),
  );
  return { count, more, shown: found.slice(0, SHOWN_MAX) };
}

const series = (items: readonly string[]) =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/**
 * The once-per-chat fact for what an earlier answer left in turn temp, or
 * undefined when it left nothing. Fixed text apart from the count and the
 * plain names.
 */
export function turnTempLeftFact(left: TurnTempLeftovers): string | undefined {
  if (left.count === 0) return undefined;
  const count = `${left.more ? "more than " : ""}${left.count} ${
    left.count === 1 && !left.more ? "entry" : "entries"
  }`;
  const example = left.shown.length
    ? `, for example ${series(left.shown.map((path) => `\`${path}\``))}`
    : "";
  return `Turn temp is deleted when each turn ends. What your previous answer left there (${count}${example}) is gone. Recreate what you still need, and put files a later answer needs in a persistent area.`;
}
