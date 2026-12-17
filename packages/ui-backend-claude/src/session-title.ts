/** A relayed new session's generated title (#5694). */
import type { BackendLogFn } from "./options.js";

/**
 * How much of the first prompt the title request sends, from its start. The
 * runtime's own cap on its input is behind a feature flag, so without this a
 * pasted transcript would go to the provider a second time whole.
 */
export const SESSION_TITLE_DESCRIPTION_MAX = 2_000;

/**
 * How long a turn's end waits for its title before closing the session's
 * input. The request starts with the turn and is normally answered long
 * before it settles; the bound only matters for a runtime that never answers.
 */
const SESSION_TITLE_WAIT_MS = 15_000;

/** The runtime's explicit title request, which the SDK's typings do not declare. */
type TitleRequest = (description: string, options: { persist: boolean }) => Promise<unknown>;

/**
 * The prompt a turn asks a title for: only a new interactive session's first
 * turn on the inference relay. A relayed turn pins
 * `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` (#3244), which also stops the
 * runtime's automatic title helper; any other turn keeps that helper, and a
 * resumed session already had its first turn.
 */
export function sessionTitlePrompt(
  req: { sessionId?: string; autonomous?: unknown; prompt: string },
  relayed: boolean,
): string | undefined {
  return relayed && req.sessionId === undefined && !req.autonomous ? req.prompt : undefined;
}

/** The description the title request sends: the first prompt's start, never a split character. */
export function sessionTitleDescription(prompt: string): string {
  if (prompt.length <= SESSION_TITLE_DESCRIPTION_MAX) return prompt;
  const end = SESSION_TITLE_DESCRIPTION_MAX;
  const code = prompt.charCodeAt(end - 1);
  // A high surrogate at the cut would leave half a character.
  return prompt.slice(0, code >= 0xd800 && code <= 0xdbff ? end - 1 : end);
}

/**
 * Ask the runtime to generate and save a new session's title. A relayed turn
 * pins `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` (#3244), which also latches
 * off the runtime's automatic title helper, so the host asks for it
 * explicitly: the runtime's `generate_session_title` control request, through
 * the turn's inference relay like any other model request. `persist: true`
 * saves it as the runtime's AI title, which a later rename (a custom title)
 * still outranks. The SDK sends the request but does not type it, so a
 * missing method or a failure keeps the first prompt as the title and never
 * fails the turn. Never rejects.
 */
export function requestSessionTitle(
  cli: unknown,
  prompt: string,
  log: BackendLogFn,
): Promise<void> | undefined {
  const description = sessionTitleDescription(prompt.trim());
  if (!description) return undefined;
  const generate = (cli as { generateSessionTitle?: TitleRequest } | null)?.generateSessionTitle;
  if (typeof generate !== "function") {
    log(
      "warn",
      "Claude SDK has no session title request; the session keeps its first prompt as title",
    );
    return undefined;
  }
  try {
    return Promise.resolve(generate.call(cli, description, { persist: true })).then(
      () => undefined,
      (error: unknown) => reportFailure(log, error),
    );
  } catch (error) {
    reportFailure(log, error);
    return undefined;
  }
}

function reportFailure(log: BackendLogFn, error: unknown): void {
  log("warn", "session title request failed; the session keeps its first prompt as title", {
    error: error instanceof Error ? error.message : String(error),
  });
}

/**
 * Wait for a pending title request before the session's input closes, for at
 * most `SESSION_TITLE_WAIT_MS` and never past the turn's abort.
 */
export async function settleSessionTitle(
  pending: Promise<void> | undefined,
  signal: AbortSignal,
  waitMs = SESSION_TITLE_WAIT_MS,
): Promise<void> {
  if (!pending || signal.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      pending,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
        onAbort = resolve;
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
