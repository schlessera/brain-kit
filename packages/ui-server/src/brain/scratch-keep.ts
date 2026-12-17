/**
 * Keep in brain (#5704): copy one scratch file, binaries included, to a brain
 * path the owner chose. The route (`POST /api/files/keep`) checks the owner;
 * this module owns the copy.
 *
 * - **Refusals before any write.** The source is a regular file under
 *   `.brain/scratch/`, reached without following a link, at most
 *   `SCRATCH_KEEP_MAX_BYTES`. The destination is a brain-relative path whose
 *   ancestors are folders (never links), outside `.brain/`, `.git/`, the index
 *   and cache directories, every `PROTECTED_TIER_A` and `PROTECTED_TIER_B`
 *   entry, the root `.env*` names and the policy's `protect` entries. An
 *   existing destination is replaced only when the request says so.
 * - **The write path.** Under the writer gate held exclusively (turns queue
 *   behind it, as for the media review effects), then the brain and git
 *   locks, a user journal turn covers the destination. A replaced file's
 *   pre-image is retained before the write. The copy goes to a private file
 *   in the destination folder and is linked (new) or renamed (replace) into
 *   place, then the journal observes and finishes the turn. Nothing is
 *   committed: the copy is a working-tree change like any other owner edit.
 *   `brain sync` commits a text file such as Markdown or HTML; it holds a
 *   media file (an image, a PDF) or one over the tracked-size limit for media
 *   review, as it does any new media file, until the owner tracks it. A Markdown copy is indexed once the locks
 *   are released.
 *
 * Every refusal names one cause, and nothing is written for it. The gate is
 * waited on for a bounded time; past it the keep is refused as `busy`, which
 * restricts this request only.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import {
  PROTECTED_TIER_A,
  PROTECTED_TIER_B,
  isEnvName,
} from "@schlessera/brain-common/internal/protected-paths";
import { BRAIN_SCRATCH_DIR } from "@schlessera/brain-common/internal/worker-areas";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { INDEX_DIR } from "@schlessera/brain-common/internal/index-location";
import { CACHE_DIR } from "@schlessera/brain-common/internal/cache-location";
import { BRAIN_LOCK_KEY, type KeyedLock } from "@schlessera/brain-ui-sdk/server";
import { GIT_LOCK_KEY } from "@schlessera/brain-ui-sdk/internal";
import { governancePolicyReaderFor } from "./governance-policy.js";
import type { TurnJournal } from "./turn-journal.js";
import type { WriterGate } from "./writer-gate.js";

/** The largest scratch file a keep copies: the whole-file preview limit, 25 MiB. */
export const SCRATCH_KEEP_MAX_BYTES = 26_214_400;

export interface ScratchKeepRequest {
  /** Repo-relative scratch path, under `.brain/scratch/`. */
  source: string;
  /** Repo-relative brain path the copy is written to. */
  destination: string;
  /** Replace an existing regular file at `destination`; without it an existing file is refused. */
  replace?: boolean;
}

/** Why a keep was refused; nothing was written for it. */
export type ScratchKeepRefusal =
  | "invalid_request"
  | "source_not_scratch"
  | "source_missing"
  | "source_not_file"
  | "source_too_large"
  | "destination_invalid"
  | "destination_outside_brain"
  | "destination_brain_internal"
  | "destination_protected"
  | "destination_symlink"
  | "destination_parent_not_folder"
  | "destination_not_file"
  | "destination_exists"
  | "destination_not_retainable"
  | "destination_changed"
  | "journal_unavailable"
  | "busy";

interface ScratchKeepResponse {
  /** The brain path the file now has. */
  path: string;
  bytes: number;
  sha256: string;
  /** An existing file at `path` was replaced, after the owner confirmed it. */
  replaced: boolean;
  /** The change journal recorded the write; `incomplete` when it could not record all of it. */
  journal: "recorded" | "incomplete";
  /** Markdown only: whether the index picked the file up; null for any other file. */
  indexed: boolean | null;
}

/**
 * The largest existing file a keep replaces: the change journal's bounded
 * recovery copy (`retainBefore`, `native-journal-capture.ts`). A larger file
 * cannot be retained before it is replaced, so it is not replaced.
 */
const SCRATCH_KEEP_REPLACE_MAX_BYTES = 64 * 1024 * 1024;

/** How long a keep waits for a Markdown copy's index before it answers; the index itself carries on. */
const SCRATCH_KEEP_INDEX_WAIT_MS = 20_000;

/** How long a keep waits for running turns to let go of the brain before it is refused as `busy`. */
const SCRATCH_KEEP_GATE_WAIT_MS = 15_000;

const MESSAGES: Record<ScratchKeepRefusal, string> = {
  invalid_request: "The keep request is not valid.",
  source_not_scratch: "Only a file in the scratch area can be kept this way.",
  source_missing: "This file has expired. Ask again to make a new one.",
  source_not_file: "Only a regular file can be kept, not a link, folder or device.",
  source_too_large: "This file is too large to keep in the brain this way.",
  destination_invalid: "Choose a folder and a file name inside the brain.",
  destination_outside_brain: "The destination must be inside the brain.",
  destination_brain_internal:
    "That folder holds the brain's own data or another repository. Choose another folder.",
  destination_protected:
    "That path is protected: it holds settings, secrets or the brain's governance. Choose another.",
  destination_symlink: "A folder on that path is a link. Choose a folder that is not a link.",
  destination_parent_not_folder: "Part of that path is a file, not a folder.",
  destination_not_file: "Something other than a file is already at that path.",
  destination_exists: "A file already has that name.",
  destination_not_retainable:
    "The file at that path cannot be saved in the change history before it is replaced, so it was left as it is. Choose another name.",
  destination_changed: "The file at that path changed while it was being kept. Try again.",
  journal_unavailable:
    "The change journal cannot record this write right now, so nothing was kept. Try again later.",
  busy: "The brain is busy with a running turn. Try again when it finishes.",
};

export class ScratchKeepRefused extends Error {
  constructor(
    readonly code: ScratchKeepRefusal,
    readonly limit?: number,
  ) {
    super(MESSAGES[code]);
    this.name = "ScratchKeepRefused";
  }
}

const refuse = (code: ScratchKeepRefusal, limit?: number): never => {
  throw new ScratchKeepRefused(code, limit);
};

const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const at = (fd: number, name: string) => `/proc/self/fd/${fd}/${name}`;
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** A repo-relative path's segments, or the refusal it earns; null for a malformed one. */
function segments(value: string): string[] | "outside" | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return null;
  // Control characters and backslashes are never part of a path this route writes.
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return null;
  if (value.startsWith("/")) return "outside";
  const parts = value.split("/");
  if (parts.includes("..")) return "outside";
  if (parts.some((part) => part === "" || part === "." || Buffer.byteLength(part) > 255))
    return null;
  return parts;
}

/** Whether `path` is `entry` or lies under it, compared case-insensitively so a differently cased name is not a way past it. */
const under = (path: string, entry: string) =>
  isWithin(entry.replace(/\/+$/, "").toLowerCase(), path.toLowerCase());

/**
 * Folders that are not a final home for a kept file: the brain's and the
 * host's own state, other repositories' checkouts and hygiene state. The same
 * list the media review's Keep a permanent copy refuses (`NOT_FINAL`,
 * `packages/core/src/lib/media-effects.ts`), less `.git/` and
 * `node_modules/`, which are refused as protected.
 */
const INTERNAL = [".brain", ".brain-ui", INDEX_DIR, CACHE_DIR, "workspaces", "context/hygiene"];

/** The destination refusal a path's name alone earns, before the file system is read. */
function destinationRefusal(
  destination: string,
  protect: readonly string[] = [],
): ScratchKeepRefusal | null {
  const parts = segments(destination);
  if (parts === "outside") return "destination_outside_brain";
  if (parts === null) return "destination_invalid";
  // Any repository's internals, the brain's own or a nested checkout's: a `.git` folder holds
  // configuration that runs code, and the change journal records nothing under one.
  if (
    parts.some((part) => part.toLowerCase() === ".git") ||
    isEnvName(parts[0]!.toLowerCase()) ||
    [...PROTECTED_TIER_A, ...PROTECTED_TIER_B, ...protect].some((entry) =>
      under(destination, entry),
    )
  )
    return "destination_protected";
  if (INTERNAL.some((dir) => under(destination, dir))) return "destination_brain_internal";
  return null;
}

/**
 * Read a scratch file without following a link at any step, bounded by the
 * cap. With `read: false` it only checks the file and returns no bytes.
 */
function readSource(brain: string, source: string, read: false): null;
function readSource(brain: string, source: string, read?: true): Buffer;
function readSource(brain: string, source: string, read = true): Buffer | null {
  const parts = segments(source);
  if (!Array.isArray(parts) || parts.length < 3 || `${parts[0]}/${parts[1]}` !== BRAIN_SCRATCH_DIR)
    return refuse("source_not_scratch");
  const name = parts.pop()!;
  let dir = openSync(brain, DIRECTORY);
  try {
    for (const part of parts) {
      let next: number;
      try {
        next = openSync(at(dir, part), DIRECTORY);
      } catch (error) {
        return refuse(errno(error) === "ENOENT" ? "source_missing" : "source_not_file");
      }
      closeSync(dir);
      dir = next;
    }
    const info = lstatSync(at(dir, name), { throwIfNoEntry: false });
    if (!info) return refuse("source_missing");
    if (!info.isFile()) return refuse("source_not_file");
    if (info.size > SCRATCH_KEEP_MAX_BYTES)
      return refuse("source_too_large", SCRATCH_KEEP_MAX_BYTES);
    if (!read) return null;
    let fd: number;
    try {
      fd = openSync(
        at(dir, name),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      return refuse(errno(error) === "ENOENT" ? "source_missing" : "source_not_file");
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return refuse("source_not_file");
      if (stat.size > SCRATCH_KEEP_MAX_BYTES)
        return refuse("source_too_large", SCRATCH_KEEP_MAX_BYTES);
      // One byte over the cap is read so a file that grew since the stat is refused, not cut short.
      const buffer = Buffer.alloc(Math.min(stat.size, SCRATCH_KEEP_MAX_BYTES) + 1);
      let length = 0;
      for (;;) {
        if (length === buffer.length) return refuse("source_too_large", SCRATCH_KEEP_MAX_BYTES);
        const read = readSync(fd, buffer, length, buffer.length - length, null);
        if (read === 0) break;
        length += read;
      }
      return buffer.subarray(0, length);
    } finally {
      closeSync(fd);
    }
  } finally {
    closeSync(dir);
  }
}

interface Destination {
  /** The folders on the path that exist, as open descriptors, root first; the caller closes them. */
  open: number[];
  /** The trailing folders that do not exist yet. */
  missing: string[];
  name: string;
  /** The size of the regular file already at the destination, or null when there is none; it is never read. */
  existing: number | null;
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Walk the destination without following a link; refuse what may not be written. */
function inspectDestination(brain: string, destination: string): Destination {
  const parts = destination.split("/");
  const name = parts.pop()!;
  const open = [openSync(brain, DIRECTORY)];
  try {
    const missing: string[] = [];
    for (const part of parts) {
      if (missing.length) {
        missing.push(part);
        continue;
      }
      const dir = open[open.length - 1]!;
      const info = lstatSync(at(dir, part), { throwIfNoEntry: false });
      if (!info) {
        missing.push(part);
        continue;
      }
      if (info.isSymbolicLink()) return refuse("destination_symlink");
      if (!info.isDirectory()) return refuse("destination_parent_not_folder");
      try {
        open.push(openSync(at(dir, part), DIRECTORY));
      } catch (error) {
        return refuse(errno(error) === "ELOOP" ? "destination_symlink" : "destination_changed");
      }
    }
    let existing: number | null = null;
    if (!missing.length) {
      const dir = open[open.length - 1]!;
      const info = lstatSync(at(dir, name), { throwIfNoEntry: false });
      if (info?.isSymbolicLink()) return refuse("destination_symlink");
      if (info && !info.isFile()) return refuse("destination_not_file");
      if (info) existing = info.size;
    }
    return { open, missing, name, existing };
  } catch (error) {
    for (const fd of open) closeSync(fd);
    throw error;
  }
}

interface ScratchKeepOptions {
  brainPath: string;
  journal: TurnJournal;
  gate: WriterGate;
  lock: KeyedLock;
  /**
   * The policy's `protect` entries, read for each keep. Default: the reader
   * turns are admitted with (`governancePolicyReaderFor`), so an invalid edit
   * keeps the last valid policy's entries.
   */
  protect?(): readonly string[];
  /** Index the brain after a Markdown copy; a failure leaves the copy in place and reports it. */
  index(): Promise<void>;
  /** How long to wait for the writer gate; default `SCRATCH_KEEP_GATE_WAIT_MS`. */
  gateWaitMs?: number;
  /** How long to wait for a Markdown copy's index; default `SCRATCH_KEEP_INDEX_WAIT_MS`. */
  indexWaitMs?: number;
}

export function createScratchKeep(options: ScratchKeepOptions) {
  const brain = options.brainPath;
  const gateWaitMs = options.gateWaitMs ?? SCRATCH_KEEP_GATE_WAIT_MS;
  const protect = options.protect ?? (() => governancePolicyReaderFor(brain).load().policy.protect);
  const indexWaitMs = options.indexWaitMs ?? SCRATCH_KEEP_INDEX_WAIT_MS;

  /** Check what can be checked without the gate: a refusal here waits on nothing. */
  function precheck(request: ScratchKeepRequest): void {
    const named = destinationRefusal(request.destination, protect());
    if (named) refuse(named);
    readSource(brain, request.source, false);
    const destination = inspectDestination(brain, request.destination);
    for (const fd of destination.open) closeSync(fd);
    if (destination.existing !== null && request.replace !== true) refuse("destination_exists");
    if (destination.existing !== null && destination.existing > SCRATCH_KEEP_REPLACE_MAX_BYTES)
      refuse("destination_not_retainable");
  }

  async function exclusive<T>(
    purpose: string,
    signal: AbortSignal | undefined,
    apply: () => Promise<T>,
  ) {
    const waited = AbortSignal.timeout(gateWaitMs);
    const hold = await options.gate
      .acquire("exclusive", purpose, {
        queueTurns: true,
        signal: signal ? AbortSignal.any([signal, waited]) : waited,
      })
      .catch((error) => {
        if (waited.aborted && !signal?.aborted) refuse("busy");
        throw error;
      });
    try {
      return await options.lock.withLock(BRAIN_LOCK_KEY, () =>
        options.lock.withLock(GIT_LOCK_KEY, apply),
      );
    } finally {
      await hold.release();
    }
  }

  /** Write the copy under the gate: the bytes written, and whether an existing file was replaced. */
  async function write(
    turnId: string,
    request: ScratchKeepRequest,
  ): Promise<{ bytes: Buffer; replaced: boolean }> {
    // Everything is read again under the locks: either side may have changed since the precheck.
    const named = destinationRefusal(request.destination, protect());
    if (named) refuse(named);
    const bytes = readSource(brain, request.source);
    const destination = inspectDestination(brain, request.destination);
    const created: Array<{ parent: number; name: string }> = [];
    let temporary: string | null = null;
    try {
      if (destination.existing !== null) {
        if (request.replace !== true) refuse("destination_exists");
        if (destination.existing > SCRATCH_KEEP_REPLACE_MAX_BYTES)
          refuse("destination_not_retainable");
        let retained: Awaited<ReturnType<TurnJournal["retainBefore"]>>;
        try {
          retained = await options.journal.retainBefore(turnId, request.destination);
        } catch (error) {
          // The journal's per-file copy bound, or its shared cap: this file cannot be retained.
          return refuse(
            /bounded recovery copy size/.test(String((error as Error).message)) ||
              (error as { reason?: string }).reason === "journal_capacity"
              ? "destination_not_retainable"
              : "journal_unavailable",
          );
        }
        // An ignored or metadata-only path is observed as facts only: nothing to restore it from.
        if (!retained) refuse("destination_not_retainable");
        // Capture before mutation: the pre-image the journal holds is the file at the destination now.
        if (
          retained!.bytes !== destination.existing ||
          !options.journal.hasRetainedVersion(turnId, retained!)
        )
          refuse("destination_changed");
      }
      for (const part of destination.missing) {
        const dir = destination.open[destination.open.length - 1]!;
        mkdirSync(at(dir, part), 0o755);
        created.push({ parent: dir, name: part });
        destination.open.push(openSync(at(dir, part), DIRECTORY));
      }
      const dir = destination.open[destination.open.length - 1]!;
      // The private name never embeds the file's own: any name the destination accepts fits beside it.
      temporary = `.keep-${randomUUID()}`;
      const fd = openSync(
        at(dir, temporary),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o644,
      );
      try {
        let written = 0;
        while (written < bytes.length)
          written += writeSync(fd, bytes, written, bytes.length - written);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (destination.existing !== null) {
        renameSync(at(dir, temporary), at(dir, destination.name));
      } else {
        try {
          // A link never replaces: a file that appeared since the check is refused, not overwritten.
          linkSync(at(dir, temporary), at(dir, destination.name));
        } catch (error) {
          if (errno(error) === "EEXIST") refuse("destination_exists");
          throw error;
        }
        unlinkSync(at(dir, temporary));
      }
      temporary = null;
      try {
        fsyncSync(dir);
      } catch {
        // The file is in place: a folder flush that fails does not make it a failed keep.
      }
      return { bytes, replaced: destination.existing !== null };
    } catch (error) {
      const dir = destination.open[destination.open.length - 1]!;
      if (temporary) {
        try {
          unlinkSync(at(dir, temporary));
        } catch {
          /* already gone */
        }
      }
      // Folders this keep made are removed again, innermost first, while still empty.
      for (const folder of created.reverse()) {
        try {
          rmdirSync(at(folder.parent, folder.name));
        } catch {
          break;
        }
      }
      throw error;
    } finally {
      for (const fd of destination.open) closeSync(fd);
    }
  }

  return {
    async keep(
      principalId: string,
      request: ScratchKeepRequest,
      signal?: AbortSignal,
    ): Promise<ScratchKeepResponse> {
      precheck(request);
      const turnId = `keep_${randomUUID()}`;
      let incomplete = false;
      const outcome = await exclusive(`keep:${turnId}`, signal, async () => {
        try {
          await options.journal.begin(
            turnId,
            {
              sessionId: null,
              actor: "user",
              principalId,
              model: null,
              profile: "strict",
              policyHash: null,
              coveredPaths: [request.destination],
            },
            () => {
              incomplete = true;
            },
          );
        } catch {
          return refuse("journal_unavailable");
        }
        try {
          const written = await write(turnId, request);
          // The copy is in place from here: a journal that fails to record it is an
          // incomplete record of a kept file, never a failed keep.
          try {
            await options.journal.observe({ turnId });
          } catch {
            incomplete = true;
          }
          return written;
        } finally {
          try {
            await options.journal.finish(turnId);
          } catch {
            incomplete = true;
          }
        }
      });
      let indexed: boolean | null = null;
      if (/\.md$/i.test(request.destination)) {
        // The index may wait for maintenance storage; the answer does not wait past the bound.
        // A slower index carries on and the file is searchable once it finishes.
        const index = options.index().then(
          () => true,
          () => false,
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        indexed = await Promise.race([
          index,
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), indexWaitMs);
          }),
        ]);
        clearTimeout(timer);
      }
      return {
        path: request.destination,
        bytes: outcome.bytes.length,
        sha256: sha256(outcome.bytes),
        replaced: outcome.replaced,
        journal: incomplete ? "incomplete" : "recorded",
        indexed,
      };
    },
  };
}

export type ScratchKeep = ReturnType<typeof createScratchKeep>;
