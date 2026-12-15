/** Read provenance the installed SDK omits from its normalized history API. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { transcriptPaths } from "./transcript-archive.js";
import { directory, isSessionId, regular } from "./worker-state.js";

const TASK_NOTIFICATION_BYTES = Buffer.from("task-notification");
const UNICODE_ESCAPE_BYTES = Buffer.from("\\u");

export function taskNotificationMessages(
  brainPath: string,
  sessionId: string,
  env?: Record<string, string | undefined>,
): Map<string, string> {
  const notices = new Map<string, string>();
  if (!isSessionId(sessionId)) return notices;
  const { live } = transcriptPaths(brainPath, env),
    path = join(live, `${sessionId}.jsonl`);
  if (!existsSync(path)) return notices;
  directory(live);
  // This is the same authoritative native transcript the SDK reads. Keep its
  // chain selection; enrich only UUIDs whose message bytes still agree. No
  // XML matching: a human can legitimately submit a complete notification.
  // Any valid JSON line with origin.kind === "task-notification" must contain
  // either the literal ASCII bytes or a \uXXXX escape sequence; scan the raw
  // buffer directly so unrelated lines are neither decoded nor parsed.
  const bytes = regular(path, Infinity);
  let pos = 0;
  let nextLiteral = bytes.indexOf(TASK_NOTIFICATION_BYTES, 0);
  let nextEscape = bytes.indexOf(UNICODE_ESCAPE_BYTES, 0);
  while (pos < bytes.length) {
    if (nextLiteral >= 0 && nextLiteral < pos)
      nextLiteral = bytes.indexOf(TASK_NOTIFICATION_BYTES, pos);
    if (nextEscape >= 0 && nextEscape < pos) nextEscape = bytes.indexOf(UNICODE_ESCAPE_BYTES, pos);
    const hit =
      nextLiteral < 0
        ? nextEscape
        : nextEscape < 0
          ? nextLiteral
          : nextLiteral < nextEscape
            ? nextLiteral
            : nextEscape;
    if (hit < 0) break;
    const start = bytes.lastIndexOf(10, hit) + 1;
    const end = bytes.indexOf(10, hit);
    const lineEnd = end < 0 ? bytes.length : end;
    pos = lineEnd + 1;
    let entry;
    try {
      entry = JSON.parse(bytes.toString("utf8", start, lineEnd));
    } catch {
      continue;
    }
    if (
      entry?.type === "user" &&
      typeof entry.uuid === "string" &&
      entry.origin?.kind === "task-notification"
    )
      notices.set(entry.uuid, JSON.stringify(entry.message));
  }
  return notices;
}
