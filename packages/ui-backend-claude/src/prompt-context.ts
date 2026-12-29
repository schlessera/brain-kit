import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { WorkerHostError } from "@schlessera/brain-host-runtime/internal";
import { textOfParts, type DeploymentCapability } from "@schlessera/brain-ui-sdk/server";
import type { HostContextMiss } from "@schlessera/brain-ui-sdk/protocol";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { directory, regular } from "./worker-state.js";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  sessionPromptContext,
  sessionPromptContextLocation,
} from "@schlessera/brain-ui-sdk/server";
import { envSnapshot } from "./config/env.js";
/** Content-free provenance survives loss of the append file or its directory. */
export function claudePromptContextProvenanceLocation(
  brainPath: string,
  sessionId: string,
  env = envSnapshot(),
) {
  const root = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
  const { dir, name } = sessionPromptContextLocation(root, brainPath, sessionId);
  const provenance = `${dir}.required`,
    brain = realpathSync(brainPath);
  if (isWithin(brain, provenance) || isWithin(provenance, brain))
    throw new Error("Claude prompt provenance must be outside the authoritative brain");
  return { dir: provenance, name };
}
const REQUIRED = "snapshot-required";
const retainedContext = (brainPath: string, sessionId: string, env: NodeJS.ProcessEnv) =>
  sessionPromptContext(
    env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude"),
    brainPath,
    sessionId,
  );
/**
 * The saved prompt context for reading history only. It never consults the
 * provenance marker, which protects resuming a session, not reading it (#4376).
 */
export function claudePromptHistory(
  brainPath: string,
  sessionId: string,
  env = envSnapshot(),
): Pick<ReturnType<typeof sessionPromptContext>, "userTexts"> {
  return retainedContext(brainPath, sessionId, env);
}
/** Uses host native storage; profile overrides cannot change replay ownership. */
export function claudePromptContext(
  brainPath: string,
  sessionId: string,
  env = envSnapshot(),
  existing = false,
) {
  const context = retainedContext(brainPath, sessionId, env);
  const provenance = claudePromptContextProvenanceLocation(brainPath, sessionId, env);
  const marker = join(provenance.dir, provenance.name);
  let required = false;
  // An empty marker, left by an interrupted first write, is refused here and
  // never repaired: it cannot say which append it was written for (#4376).
  try {
    if (regular(marker, 64).toString() !== REQUIRED)
      throw new Error("Invalid Claude prompt-context provenance");
    required = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing) {
    const append = context.append();
    if (typeof append !== "string" && (required || append !== undefined))
      throw new Error("Saved Claude session prompt context is missing or invalid; resume refused.");
    // No context and no provenance means an older session with unknown origin.
    // Retain the first observed append, as before host snapshots existed.
  }
  return {
    ...context,
    retainAppend(
      candidate: string,
      initialFacts: Record<string, string> = {},
      calendarTools = false,
      secretTools = false,
      capabilities?: readonly DeploymentCapability[],
    ) {
      const retained = context.retainAppend(
        candidate,
        initialFacts,
        calendarTools,
        secretTools,
        capabilities,
      );
      // Record provenance before returning any append to SDK assembly. A failed
      // marker write releases no prompt; retry retains the already-saved append.
      directory(provenance.dir);
      try {
        writeFileSync(marker, REQUIRED, { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (regular(marker, 64).toString() !== REQUIRED)
          throw new Error("Invalid Claude prompt-context provenance");
      }
      return retained;
    },
  };
}

const ACK_MAX_BYTES = 64 * 1024 * 1024;
const ACK_TAIL_BYTES = 256 * 1024;

function readExact(fd: number, offset: number, length: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const read = readSync(fd, buf, total, length - total, offset + total);
    if (read <= 0) break;
    total += read;
  }
  return total === length ? buf : buf.subarray(0, total);
}

function scanOwnedEntry(
  bytes: Buffer,
  minOffset: number,
  uuid: Buffer,
  owned: { id: string; text: string },
): boolean {
  for (let end = bytes.length; end > minOffset;) {
    const match = bytes.lastIndexOf(uuid, end - 1);
    if (match < minOffset) return false;
    const prevNewline = bytes.lastIndexOf(10, match);
    const start = prevNewline < minOffset ? minOffset : prevNewline + 1;
    const newline = bytes.indexOf(10, match);
    end = start - 1;
    let entry;
    try {
      entry = JSON.parse(bytes.toString("utf8", start, newline < 0 ? bytes.length : newline));
    } catch {
      continue;
    }
    if (entry?.type !== "user" || entry.uuid !== owned.id) continue;
    const content = entry.message?.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? textOfParts(content, "")
          : undefined;
    if (text === owned.text) return true;
  }
  return false;
}

/**
 * A successful send becomes delivered only after its exact UUID/bytes survive
 * native copy-out. Returns why it did not (#6505): the transcript is absent or
 * empty, or it holds no owned entry with the prepared text; undefined once
 * acknowledged.
 */
export function acknowledgeClaudeContext(
  brainPath: string,
  sessionId: string,
  owned: { id: string; text: string },
  env: Record<string, string | undefined>,
): Exclude<HostContextMiss, "worker_finish_failed" | "transcript_refused"> | undefined {
  if (!existsSync(brainPath)) return "no_transcript";
  const uuid = Buffer.from(owned.id);
  if (uuid.length === 0) return "text_differs";
  const root = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
  const project = `projects/${realpathSync(brainPath).replace(/[^a-zA-Z0-9]/g, "-")}`;
  const path = join(root, project, `${sessionId}.jsonl`);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "no_transcript";
    throw error;
  }
  let matched = false;
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > ACK_MAX_BYTES)
      throw new WorkerHostError("runtime state contains an alias, special file or oversized file");
    if (info.size === 0) return "no_transcript";
    // The owned entry is almost always near EOF. Read only the trailing window
    // first, trusting only complete lines after the first newline, and fall back
    // to the remaining prefix on the same descriptor without re-reading or
    // re-scanning the tail.
    if (info.size <= ACK_TAIL_BYTES) {
      matched = scanOwnedEntry(readExact(fd, 0, info.size), 0, uuid, owned);
    } else {
      const tailOffset = info.size - ACK_TAIL_BYTES;
      const tail = readExact(fd, tailOffset, ACK_TAIL_BYTES);
      const firstNewline = tail.indexOf(10);
      const completeStart = firstNewline < 0 ? tail.length : firstNewline + 1;
      if (completeStart < tail.length) {
        matched = scanOwnedEntry(tail, completeStart, uuid, owned);
      }
      if (!matched) {
        const head = readExact(fd, 0, tailOffset);
        const remaining =
          completeStart > 0 ? Buffer.concat([head, tail.subarray(0, completeStart)]) : head;
        matched = scanOwnedEntry(remaining, 0, uuid, owned);
      }
    }
  } finally {
    closeSync(fd);
  }
  if (!matched) return "text_differs";
  claudePromptContext(brainPath, sessionId).acknowledge(owned.id);
  return undefined;
}
