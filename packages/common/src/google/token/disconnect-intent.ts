/**
 * The owner's disconnect, kept in the Google home (#5571, after #5124; plan
 * §10, "Disconnect, revocation and where Google data lives").
 *
 * Disconnect writes this record before it revokes anything, so the decision
 * outlives the process that took it: while the record is in the home, the
 * host's credential and `brain google` refuse every Google call
 * (`unavailable` / `disconnected`) and send Google nothing, after a restart
 * too, even when the token file could not be removed. It is not one of the
 * purge's names (`GOOGLE_HOME_FILES`): only a completed connect removes it
 * (`connectGoogleOAuth`, core), last, once the new token and connection
 * marker are in place, so a connect that fails part-way leaves it in force.
 *
 * Since #5775 it also says whose purge it is and whether that purge
 * finished, so a connect never brings back what an unfinished purge left
 * (remembered approvals, inverses, training confirmations):
 *
 * - **`account`**: the address the token named when the first disconnect over
 *   no kept one began, taken before the token is removed. Every later
 *   disconnect, until a connect removes the record, purges that account, never
 *   the one a token read then names; null when it is unknown (the token did
 *   not open, or the record that was there could not be read), and an
 *   account-scoped purge then empties every row.
 * - **`purges`**: each purge path that has run on this home (`host`, the
 *   server's disconnect; `cli`, `brain google disconnect`) and whether all of
 *   its purge's stores were emptied. A path records `unfinished` as it starts
 *   and `complete` only once its own last store step read back empty. A connect
 *   refuses unless every path it names is `complete`
 *   ({@link googleDisconnectUnfinished}).
 * - **`ledger`**: the ledger the `cli` purge is for (`BRAIN_GOOGLE_LEDGER`,
 *   resolved), null when it ran with none, so had nothing to empty. A `cli`
 *   purge that is unfinished for a ledger completes only in a run whose purge
 *   of that ledger read back empty ({@link completeGoogleDisconnectPurge}); a
 *   run without it, or with another, leaves it unfinished. Absent when the
 *   record does not say which (it was kept before the field, or over one that
 *   could not be read): an unfinished `cli` purge then completes only in a run
 *   with a ledger whose purge read back empty.
 * - **Each write changes only its own fields** over the record as it is when
 *   written ({@link reviseGoogleDisconnectIntent}), so a path never puts back
 *   the other path's purge state from a copy taken before awaited work.
 *
 * - **Unknown is not clean.** A record that is present but cannot be read or
 *   does not parse restricts as a readable one does, and its purge is
 *   unfinished. So is one kept before #5775 (`google-disconnect-v1`): it reads
 *   as kept, for an unknown account, with no purge recorded complete.
 * - **Nothing Google returned.** The connection marker it closed (the random
 *   value connect wrote, `connection-generation`) when one was readable, the
 *   phase, the cause of a step that did not finish, the time, the account
 *   address, each path's completion and the `cli` purge's ledger path. Never a
 *   token.
 * - **Written atomically,** mode 0600, through a temporary file renamed over
 *   it; read without following a link or blocking, as the revocation record
 *   is (`./revocation.ts`).
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

export const GOOGLE_DISCONNECT_FILE = "disconnect.json";
/** Room for a ledger path as long as Linux allows (`PATH_MAX`), escaped. */
const MAX_BYTES = 16_384;
const KIND = "google-disconnect-v2";
/** The record before #5775: no account and no purge recorded. */
const LEGACY_KIND = "google-disconnect-v1";
const O_CLOEXEC = process.platform === "linux" ? 0o2000000 : 0;
const PHASES = ["started", "ended"] as const;
const CAUSES = ["revocation_failed", "token_not_removed"] as const;
/** The purge paths that keep a disconnect: the server's (`host`) and `brain google disconnect` (`cli`). */
export const GOOGLE_DISCONNECT_PATHS = ["host", "cli"] as const;
export type GoogleDisconnectPath = (typeof GOOGLE_DISCONNECT_PATHS)[number];
const PURGE_STATES = ["unfinished", "complete"] as const;
/** An account address as a token record names it: one plain address, nothing else. */
const ADDRESS = /^[^\s@]{1,256}@[^\s@]{1,253}$/;
/** A resolved ledger path: absolute, at most `PATH_MAX`, no control character or line separator. */
const LEDGER = /^\/[^\p{Cc}\u2028\u2029]{0,4095}$/u;

/**
 * What a kept disconnect says. `started`: written before the revocation, and
 * left so by a disconnect that did not reach its end. `ended`: the home step
 * finished; `cause` names what did not, or is null.
 */
export interface GoogleDisconnectIntent {
  /** The connection marker the disconnect closed, or null when it could not be read. */
  connection: string | null;
  phase: (typeof PHASES)[number];
  cause: (typeof CAUSES)[number] | null;
  at: string;
  /** The account the purge is for, as the token named it before it was removed (#5775); null when unknown. */
  account: string | null;
  /** Each purge path that has run, and whether its purge completed (#5775); none in a record kept before it. */
  purges: Partial<Record<GoogleDisconnectPath, (typeof PURGE_STATES)[number]>>;
  /**
   * The ledger the `cli` purge is for, resolved (#5775); null when that purge ran with none. Absent (undefined) when
   * the record does not say which.
   */
  ledger?: string | null;
}
export type GoogleDisconnectIntentRead =
  | { state: "none" }
  | { state: "kept"; intent: GoogleDisconnectIntent }
  /** Present, but unreadable or malformed: restricts, as nothing proves the owner did not disconnect. */
  | { state: "unknown" };

/** The disconnect kept in `home`. Never throws. */
export function readGoogleDisconnectIntent(home: string): GoogleDisconnectIntentRead {
  let fd: number | undefined;
  let text: string;
  try {
    fd = openSync(
      join(home, GOOGLE_DISCONNECT_FILE),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_CLOEXEC,
    );
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > MAX_BYTES) return { state: "unknown" };
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = readSync(fd, bytes, size, bytes.length - size, null);
      if (read === 0) break;
      size += read;
    }
    if (size > MAX_BYTES) return { state: "unknown" };
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "none" }
      : { state: "unknown" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { state: "unknown" };
  }
  const shape = object(value);
  const legacy = shape?.kind === LEGACY_KIND;
  // The ledger is optional: a record kept before it names none (#5775).
  const ledger = !legacy && shape !== null && "ledger" in shape;
  if (
    !shape ||
    !(shape.kind === KIND || legacy) ||
    Object.keys(shape).length !== (legacy ? 5 : ledger ? 8 : 7) ||
    (ledger && !isLedger(shape.ledger)) ||
    !(
      shape.connection === null ||
      (typeof shape.connection === "string" && /^[a-f0-9]{32}$/.test(shape.connection))
    ) ||
    !(PHASES as readonly unknown[]).includes(shape.phase) ||
    !(shape.cause === null || (CAUSES as readonly unknown[]).includes(shape.cause)) ||
    typeof shape.at !== "string" ||
    Number.isNaN(Date.parse(shape.at))
  )
    return { state: "unknown" };
  const purges = legacy ? {} : purgesOf(shape.purges);
  if (!legacy && (!isAccount(shape.account) || !purges)) return { state: "unknown" };
  return {
    state: "kept",
    intent: {
      connection: shape.connection as string | null,
      phase: shape.phase as GoogleDisconnectIntent["phase"],
      cause: shape.cause as GoogleDisconnectIntent["cause"],
      at: shape.at,
      // A record kept before #5775 never named its account, nor any purge complete.
      account: legacy ? null : (shape.account as string | null),
      purges: purges!,
      ...(ledger ? { ledger: shape.ledger as string | null } : {}),
    },
  };
}

const object = (value: unknown) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const isAccount = (value: unknown): value is string | null =>
  value === null || (typeof value === "string" && ADDRESS.test(value));
const isLedger = (value: unknown): value is string | null =>
  value === null || (typeof value === "string" && LEDGER.test(value));
/** Each recorded path's purge state, or null when the value is anything a disconnect does not write. */
function purgesOf(value: unknown): GoogleDisconnectIntent["purges"] | null {
  const shape = object(value);
  if (!shape) return null;
  const purges: GoogleDisconnectIntent["purges"] = {};
  for (const [path, state] of Object.entries(shape)) {
    if (
      !(GOOGLE_DISCONNECT_PATHS as readonly string[]).includes(path) ||
      !(PURGE_STATES as readonly unknown[]).includes(state)
    )
      return null;
    purges[path as GoogleDisconnectPath] = state as (typeof PURGE_STATES)[number];
  }
  return purges;
}

/** What a kept disconnect says of its purge, for a status to report (#5974). */
export interface GoogleDisconnectPurge {
  /**
   * `complete`: every path that ran recorded its purge complete. `unfinished`: one that ran did not. `unknown`: the
   * record cannot be read, or was kept before it recorded a purge (#5775), so whether its purge finished is unknown.
   */
  state: "complete" | "unfinished" | "unknown";
  /** Where to confirm the disconnect again: each unfinished path, every path when that is unknown, none when complete. */
  confirm: GoogleDisconnectPath[];
}

/** A kept disconnect's purge, as {@link GoogleDisconnectPurge} says it. An unknown never reads as complete. */
export function googleDisconnectPurge(
  read: Exclude<GoogleDisconnectIntentRead, { state: "none" }>,
): GoogleDisconnectPurge {
  const purges = read.state === "kept" ? read.intent.purges : {};
  if (Object.keys(purges).length === 0)
    return { state: "unknown", confirm: [...GOOGLE_DISCONNECT_PATHS] };
  const confirm = GOOGLE_DISCONNECT_PATHS.filter((path) => purges[path] === "unfinished");
  return { state: confirm.length ? "unfinished" : "complete", confirm };
}

/**
 * Whether a connect must refuse (#5775): a disconnect is kept whose purge is not recorded complete on every path that
 * ran, or whose completion is unknown ({@link googleDisconnectPurge}). No kept disconnect: false.
 */
export function googleDisconnectUnfinished(read: GoogleDisconnectIntentRead): boolean {
  return read.state !== "none" && googleDisconnectPurge(read).state !== "complete";
}

/**
 * The record `path` keeps as it starts a disconnect over what the home holds (`prior`), before it revokes anything
 * (#5775): the account a readable kept disconnect recorded, never `account`; `account` (the token's, or null) only
 * when no disconnect was kept; null when the kept one cannot be read. `path`'s purge is unfinished from here; another
 * path's state is carried over.
 *
 * The `cli` path's `ledger` is the one this run purges (resolved; null without one; undefined when it cannot be
 * resolved), unless the kept record's `cli` purge is unfinished for a ledger: that one stays, or stays unnamed, until
 * a run that empties it completes the purge. Over a record that cannot be read, the ledger is unnamed. The `host`
 * path keeps whatever ledger the record names.
 */
export function startedGoogleDisconnect(
  prior: GoogleDisconnectIntentRead,
  path: GoogleDisconnectPath,
  connection: string | null,
  account: string | null,
  ledger?: string | null,
): Omit<GoogleDisconnectIntent, "at"> {
  const kept = prior.state === "kept" ? prior.intent : null;
  const named =
    prior.state === "unknown"
      ? undefined
      : path === "host" || (kept?.purges.cli === "unfinished" && kept.ledger !== null)
        ? kept?.ledger
        : ledger;
  return {
    connection,
    phase: "started",
    cause: null,
    account: kept ? kept.account : prior.state === "none" ? account : null,
    purges: { ...kept?.purges, [path]: "unfinished" },
    ...(named !== undefined ? { ledger: named } : {}),
  };
}

/**
 * The ledger the kept disconnect's `cli` purge still waits for, when a run whose purge emptied `ledger` (resolved;
 * null when it had none) does not cover it (#5775): the ledger the record names, or `path: null` when it names none
 * and the run had no ledger. Null when the run covers it, or the `cli` purge is not unfinished.
 */
export function googleDisconnectPendingLedger(
  intent: Omit<GoogleDisconnectIntent, "at">,
  ledger: string | null,
): { path: string | null } | null {
  if (intent.purges.cli !== "unfinished" || intent.ledger === null) return null;
  if (intent.ledger === undefined) return ledger === null ? { path: null } : null;
  return intent.ledger === ledger ? null : { path: intent.ledger };
}

/** Keeps the owner's disconnect in `home`, at `at`. Atomic, mode 0600. Throws when it cannot. */
export function writeGoogleDisconnectIntent(
  home: string,
  intent: Omit<GoogleDisconnectIntent, "at">,
  at: Date,
): void {
  if (!(intent.connection === null || /^[a-f0-9]{32}$/.test(intent.connection)))
    throw new Error("The connection marker is not one connect writes.");
  if (!isAccount(intent.account)) throw new Error("The account is not one plain address.");
  if (intent.ledger !== undefined && !isLedger(intent.ledger))
    throw new Error("The ledger is not one resolved path.");
  const purges = purgesOf(intent.purges);
  if (!purges) throw new Error("The purges name a path or a state no disconnect writes.");
  const bytes = Buffer.from(
    `${JSON.stringify({
      kind: KIND,
      connection: intent.connection,
      phase: intent.phase,
      cause: intent.cause,
      at: at.toISOString(),
      account: intent.account,
      purges,
      // Undefined is left out: a record that does not say which ledger.
      ledger: intent.ledger,
    })}\n`,
    "utf8",
  );
  const temporary = join(home, `.disconnect-${randomBytes(12).toString("hex")}.tmp`);
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | O_CLOEXEC,
    0o600,
  );
  let placed = false;
  try {
    try {
      fchmodSync(fd, 0o600);
      for (let written = 0; written < bytes.length;)
        written += writeSync(fd, bytes, written, bytes.length - written);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, join(home, GOOGLE_DISCONNECT_FILE));
    placed = true;
  } finally {
    if (!placed)
      try {
        unlinkSync(temporary);
      } catch {
        /* never created or already gone */
      }
  }
  // The record is in place: make the rename durable where the directory allows it.
  try {
    const directory = openSync(home, constants.O_RDONLY | constants.O_DIRECTORY | O_CLOEXEC);
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } catch {
    /* best effort: the record is already in place */
  }
}

/**
 * Records `path`'s purge complete in the kept disconnect (#5775), once that path's last store step read back empty;
 * the rest of the record stays as it is, re-read just before the write. A `cli` purge unfinished for a ledger the run
 * did not empty (`ledger`: the one it emptied, resolved; null when it had none) stays unfinished, and the ledger it
 * waits for is returned ({@link googleDisconnectPendingLedger}); null once recorded complete. Throws when no readable
 * disconnect is kept, or it cannot be written: the purge then stays unfinished, and a connect refuses.
 */
export function completeGoogleDisconnectPurge(
  home: string,
  path: GoogleDisconnectPath,
  at: Date,
  ledger: string | null = null,
): { path: string | null } | null {
  const read = readGoogleDisconnectIntent(home);
  if (read.state !== "kept") throw new Error("No readable disconnect is kept in the home.");
  const pending = path === "cli" ? googleDisconnectPendingLedger(read.intent, ledger) : null;
  if (pending) return pending;
  writeGoogleDisconnectIntent(
    home,
    { ...read.intent, purges: { ...read.intent.purges, [path]: "complete" } },
    at,
  );
  return null;
}

/**
 * Writes one change of `path`'s to the kept disconnect over the record as it is now, re-read just before the write,
 * never over a copy taken before awaited work (#5775): the other path may have written meanwhile, and its purge state
 * stays as it is. The change is the account (`account`: `own`'s, set only where the record names none) or the end of
 * `path`'s home step (`ended`: `own`'s `phase` and `cause`, and the account where the record names none). `path`'s
 * own purge state, and the `cli` path's ledger, come from `own` only where the record has lost them. With no
 * readable record kept, `own` (the record `path` started, the change applied) is written whole. No lock spans the two
 * paths: a write landing between this read and the rename is lost.
 */
export function reviseGoogleDisconnectIntent(
  home: string,
  path: GoogleDisconnectPath,
  own: Omit<GoogleDisconnectIntent, "at">,
  change: "account" | "ended",
  at: Date,
): void {
  const read = readGoogleDisconnectIntent(home);
  if (read.state !== "kept") return writeGoogleDisconnectIntent(home, own, at);
  const current = read.intent;
  const lost = current.purges[path] === undefined;
  const ledger = lost && path === "cli" ? own.ledger : current.ledger;
  writeGoogleDisconnectIntent(
    home,
    {
      connection: current.connection,
      phase: change === "ended" ? own.phase : current.phase,
      cause: change === "ended" ? own.cause : current.cause,
      account: current.account ?? own.account,
      purges: lost
        ? { ...current.purges, [path]: own.purges[path] ?? "unfinished" }
        : current.purges,
      ...(ledger !== undefined ? { ledger } : {}),
    },
    at,
  );
}

/** Removes the kept disconnect; nothing there is fine. Connect's alone to call. Throws when it cannot. */
export function removeGoogleDisconnectIntent(home: string): void {
  try {
    unlinkSync(join(home, GOOGLE_DISCONNECT_FILE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
