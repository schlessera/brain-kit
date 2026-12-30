/**
 * What a returned message says when the host refused it before any turn ran.
 * Undefined keeps the generic refusal copy.
 */
export function refusalReason(frame: {
  code?: string;
  message?: string;
  failure?: { errorClass?: string };
}): string | undefined {
  // It names what this server cannot do, and for a repository's own rule or file, which one.
  if (frame.code === "CAPABILITY_UNAVAILABLE") return frame.message;
  if (frame.code !== "SAFETY_RECORDING_UNAVAILABLE") return undefined;
  switch (frame.failure?.errorClass) {
    case "safety_recording_paused":
      return "Safety recording is paused on this server. Nothing was sent; try again in a minute.";
    // Spent room: retrying cannot free it (#3812).
    case "safety_recording_chat_full":
      return "This chat has no room left for safety records. Nothing was sent; start a new chat to continue.";
    case "safety_recording_brain_full":
      return "This server has no room left for safety records. Nothing was sent, and retrying won't help.";
    default:
      return "Safety recording failed before this was sent. Nothing ran; try again.";
  }
}

/** Optional provider text only; this heuristic is followed by explicit editable review. */
export function redactProviderMessage(text: string): string {
  return text
    .replace(/https?:\/\/[^\s<>]+/gi, "[redacted URL]")
    .replace(
      /\b(?:Bearer\s+|sk-[\w-]*|(?:api[_-]?key|token|password|secret)\s*[=:]\s*)[^\s,;]+/gi,
      "[redacted credential]",
    )
    .replace(/\b(?:cookie|authorization)\s*[:=]\s*[^\n]+/gi, "[redacted credential]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[redacted host]")
    .replace(/\b(?:[a-z0-9-]+\.)+(?:[a-z]{2,63})\b/gi, "[redacted host]")

    .replace(/(?:\/[\w.-]+){2,}/g, "[redacted path]")
    .replace(/\b[A-Z]:\\[^\s<>]+/gi, "[redacted path]");
}
