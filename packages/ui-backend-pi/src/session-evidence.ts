import { opendir } from "node:fs/promises";
import { join } from "node:path";
import type { EvidenceStream } from "@schlessera/brain-ui-sdk/server";
import { openEvidenceFile, type SessionRetirement } from "@schlessera/brain-host-runtime/internal";
import { isPiSessionId, piSessionHeader } from "./session-storage.js";

/** Directory entries one lookup of an older, SDK-named transcript may inspect. */
const LOOKUP_FILES = 20_000;

/**
 * A Pi session's transcript for the evidence export (#2776): the whole tree
 * as stored, every branch. It is attributed by its own header, as history and
 * removal attribute it. `SessionManager.list` is not used, because it loads
 * every transcript whole; an older SDK-managed name is found by reading at
 * most 64 KiB of each candidate, for at most `LOOKUP_FILES` entries.
 */
export async function openPiEvidence(
  deps: {
    brainPath: string;
    sessionDir: string;
    retirement?: Pick<SessionRetirement, "hold" | "isRetired">;
  },
  sessionId: string,
  signal: AbortSignal,
): Promise<EvidenceStream | null> {
  if (!isPiSessionId(sessionId) || deps.retirement?.isRetired(sessionId)) return null;
  const release = deps.retirement?.hold(sessionId);
  let owned = true;
  try {
    const path = await transcriptPath(deps.brainPath, deps.sessionDir, sessionId, signal);
    if (!path) return null;
    owned = false;
    const stream = await openEvidenceFile({
      path,
      kind: "pi-jsonl",
      signal,
      onClose: () => release?.(),
    });
    if (stream && deps.retirement?.isRetired(sessionId)) {
      await stream.close();
      return null;
    }
    return stream;
  } finally {
    if (owned) release?.();
  }
}

async function transcriptPath(
  brainPath: string,
  sessionDir: string,
  id: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const names = (path: string) => {
    const header = piSessionHeader(path);
    return header?.type === "session" && header.id === id && header.cwd === brainPath;
  };
  const fixed = join(sessionDir, `${id}.jsonl`);
  if (names(fixed)) return fixed;
  const entries = await opendir(sessionDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!entries) return undefined;
  let seen = 0;
  for await (const entry of entries) {
    signal.throwIfAborted();
    if (++seen > LOOKUP_FILES) return undefined;
    if (entry.isFile() && entry.name.endsWith(".jsonl") && names(join(sessionDir, entry.name)))
      return join(sessionDir, entry.name);
  }
  return undefined;
}
