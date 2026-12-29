import { existsSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { EvidenceStream } from "@schlessera/brain-ui-sdk/server";
import { openEvidenceFile, type SessionRetirement } from "@schlessera/brain-host-runtime/internal";
import { archivedTranscript, transcriptPaths } from "./transcript-archive.js";
import { directory, isSessionId } from "./worker-state.js";

/** Subagent transcripts counted before the count stops; they are disclosed, not exported. */
const SUBORDINATE_FILES = 10_000;

/**
 * A Claude session's transcript for the evidence export (#2776): the SDK's
 * live JSONL when it exists, else the archived gzip copy, read where it is.
 * Unlike a history read this never restores the archive. A live file wins
 * because a live copy that differs from an archived one is always the newer.
 */
export async function openClaudeEvidence(
  deps: {
    brainPath: string;
    env?: Record<string, string | undefined>;
    retirement?: Pick<SessionRetirement, "hold" | "isRetired">;
  },
  sessionId: string,
  signal: AbortSignal,
): Promise<EvidenceStream | null> {
  if (!isSessionId(sessionId) || deps.retirement?.isRetired(sessionId)) return null;
  const release = deps.retirement?.hold(sessionId);
  // Until a stream owns the hold, this function does.
  let owned = true;
  const openHeld = async (path: string, kind: "claude-jsonl" | "claude-jsonl-gz", root: string) => {
    if (!existsSync(path)) return null;
    directory(dirname(path));
    const subordinateFiles = await countFiles(join(root, sessionId));
    const stream = await openEvidenceFile({ path, kind, signal, subordinateFiles });
    if (!stream) return null;
    owned = false;
    let closing: Promise<void> | undefined;
    return {
      ...stream,
      close: () => (closing ??= stream.close().finally(() => release?.())),
    } satisfies EvidenceStream;
  };
  try {
    const { live, archive } = transcriptPaths(deps.brainPath, deps.env);
    const stream =
      (await openHeld(join(live, `${sessionId}.jsonl`), "claude-jsonl", live)) ??
      (await openHeld(
        archivedTranscript(archive, sessionId) ?? "",
        "claude-jsonl-gz",
        join(archive, sessionId),
      ));
    if (stream && deps.retirement?.isRetired(sessionId)) {
      await stream.close();
      return null;
    }
    return stream;
  } finally {
    if (owned) release?.();
  }
}

/** Regular files under a directory, read an entry at a time; 0 when it does not exist. */
async function countFiles(root: string): Promise<number> {
  let count = 0;
  const pending = [root];
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    let entries;
    try {
      entries = await opendir(path);
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      throw error;
    }
    for await (const entry of entries) {
      if (entry.isDirectory()) pending.push(join(path, entry.name));
      else if (entry.isFile() && ++count >= SUBORDINATE_FILES) return count;
    }
  }
  return count;
}
