import { claudePromptContext } from "./prompt-context.js";
import {
  pairToolResults,
  type ToolResult,
} from "@schlessera/brain-common/internal/tool-result-pairing";
import { textOfParts } from "@schlessera/brain-ui-sdk/server";
import { stripHostContextFromTitle } from "./host-context-title.js";
import { sessionReplay } from "@schlessera/brain-ui-sdk/server";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { FIRST_PARTY_FAILURE_CLASSES } from "@schlessera/brain-ui-sdk/protocol";
import {
  listSessions as sdkListSessions,
  getSessionMessages as sdkGetSessionMessages,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  RuntimeNotice,
  ChatSession,
  MessagePart,
  SessionHistoryMessage,
  TurnFailure,
} from "@schlessera/brain-ui-sdk";
import { subscriptionAuthAction } from "@schlessera/brain-ui-sdk";
import { setNativeMessageIdentity, type BackendLogFn } from "@schlessera/brain-ui-sdk/server";
import type { SessionRetirement } from "@schlessera/brain-host-runtime";
import {
  listArchivedSessions,
  restoreArchivedSession,
  transcriptPaths,
} from "./transcript-archive.js";
import { isSessionId } from "./worker-state.js";
import { hostRefusal } from "./host-refusal.js";
import { usageLimitText } from "./usage-limit.js";
import { statusFromText } from "./stream-adapter.js";
import { taskNotificationMessages } from "./task-notification-history.js";
import { readTranscriptEntries } from "./transcript-entries.js";

/**
 * Session list + transcript reader backed by the Claude Agent SDK's native
 * JSONL persistence (no separate transcript store — the SDK is the source of
 * truth). The SDK functions are injectable so the normalization logic can be
 * unit-tested against recorded transcripts.
 */
export interface HistoryDeps {
  brainPath: string;
  /** Read only this directory's own transcripts, so the SDK never runs Git in it (#3136). */
  dataOnly?: true;
  /** @internal Isolated native storage for offline tests. */
  env?: Record<string, string | undefined>;
  listSessionsFn?: typeof sdkListSessions;
  getSessionMessagesFn?: typeof sdkGetSessionMessages;
  /** Explicitly retired sessions (#3229): never listed, read or restored. */
  retirement?: Pick<SessionRetirement, "filter" | "hold" | "isRetired">;
  log?: BackendLogFn;
}

export interface History {
  listSessions(): Promise<ChatSession[]>;
  getHistory(sessionId: string): Promise<SessionHistoryMessage[]>;
}

export function createHistory(deps: HistoryDeps): History {
  const listSessionsFn = deps.listSessionsFn ?? sdkListSessions;
  const getSessionMessagesFn = deps.getSessionMessagesFn ?? sdkGetSessionMessages;
  const dir = deps.brainPath;
  const archive = { brainPath: dir, env: deps.env };

  async function listSessions(): Promise<ChatSession[]> {
    let sdkSessions: Awaited<ReturnType<typeof sdkListSessions>>;
    try {
      sdkSessions = await listSessionsFn({
        dir,
        ...(deps.dataOnly ? { includeWorktrees: false } : {}),
      });
    } catch {
      sdkSessions = [];
    }

    // Hide automation-initiated sessions (e.g. a `sync` job) from the human
    // conversation list.
    const humanSessions = sdkSessions.filter((s) => {
      const prompt = s.firstPrompt?.trim().toLowerCase() ?? "";
      if (prompt === "/sync" || prompt === "sync") return false;
      return true;
    });

    const live = humanSessions.map((s) => ({
      id: s.sessionId,
      title:
        s.customTitle ||
        s.summary ||
        (s.firstPrompt ? stripHostContextFromTitle(s.firstPrompt) : null) ||
        null,
      createdAt: s.createdAt || s.lastModified,
      lastActiveAt: s.lastModified,
      totalCostUsd: 0,
      numTurns: 0,
    }));
    const ids = new Set(sdkSessions.map((s) => s.sessionId));
    // Archive trouble degrades to the live list, as SDK trouble does above.
    let archived: ReturnType<typeof listArchivedSessions> = [];
    try {
      archived = listArchivedSessions(archive);
    } catch (error) {
      console.warn("Claude transcript archive listing failed", error);
    }
    const listed = [
      ...live,
      ...archived
        .filter((s) => !ids.has(s.id))
        .map((s) => ({
          ...s,
          totalCostUsd: 0,
          numTurns: 0,
        })),
    ];
    // After the awaits: a session retired while the SDK listed is not listed.
    return deps.retirement ? deps.retirement.filter(listed) : listed;
  }

  async function getHistory(sessionId: string): Promise<SessionHistoryMessage[]> {
    // A retired chat reads as an unknown one, and its archive is never restored.
    if (deps.retirement?.isRetired(sessionId)) return [];
    // A removal waits for this read; the read never publishes what it found once retired.
    const release =
      deps.retirement && isSessionId(sessionId) ? deps.retirement.hold(sessionId) : undefined;
    try {
      if (isSessionId(sessionId)) restoreArchivedSession(sessionId, archive);
      const root = dirname(dirname(transcriptPaths(dir, deps.env).live));
      // The SDK asks Git for the worktrees of a session this directory does not hold.
      if (
        deps.dataOnly &&
        !existsSync(join(transcriptPaths(dir, deps.env).live, `${sessionId}.jsonl`))
      )
        throw new Error(`Session ${sessionId} not found`);
      const history = await buildSessionHistory(
        sessionId,
        getSessionMessagesFn,
        dir,
        deps.env,
        sessionReplay(root, dir, sessionId).texts(),
        deps.log,
      );
      return deps.retirement?.isRetired(sessionId) ? [] : history;
    } finally {
      release?.();
    }
  }

  return { listSessions, getHistory };
}

/**
 * Read a Claude Agent SDK session transcript (JSONL) and fold it into the
 * structured, replay-friendly {@link SessionHistoryMessage} shape the client
 * renders: consecutive same-role entries are merged, tool results are matched
 * to their tool_use blocks, and thinking/text/tool segments keep chronological
 * order via `parts`. Throws if the transcript can't be read.
 */
export async function buildSessionHistory(
  sessionId: string,
  getSessionMessagesFn: typeof sdkGetSessionMessages,
  dir: string,
  env?: Record<string, string | undefined>,
  displayText: (id: string, part: number, text: string) => string = (_id, _part, text) => text,
  log?: BackendLogFn,
): Promise<SessionHistoryMessage[]> {
  const { entries: history, skipped } = readTranscriptEntries(
    await getSessionMessagesFn(sessionId, { dir }),
  );
  if (skipped.size > 0)
    log?.(
      "warn",
      `chat history left out transcript content it cannot read: ${[...skipped]
        .map(([what, count]) => `${what} (${count})`)
        .join(", ")}`,
      { "session.id": sessionId },
    );
  const taskNotices = taskNotificationMessages(dir, sessionId, env);

  const context = claudePromptContext(dir, sessionId);
  // One prompt-context read per history read, taken at the first user entry (#4859).
  let userText: ((providerId: string, wire: string) => string) | undefined;
  const messages: SessionHistoryMessage[] = [];
  const results = pairToolResults<Partial<ToolResult>>();

  for (const entry of history) {
    const { content } = entry;

    if (entry.type === "user") {
      for (const block of entry.blocks) {
        if (block?.type === "unreadable_tool_result") {
          results.result(block.tool_use_id, undefined);
        }
        if (block?.type !== "tool_result") continue;
        // Replay joins the blocks as the live stream did (stream-adapter.ts).
        const output = Array.isArray(block.content)
          ? textOfParts(block.content, "\n")
          : (block.content ?? "");
        results.result(block.tool_use_id, { output, isError: block.is_error ?? false });
      }
      // Runtime notifications have their own native entries, even when they
      // appear prepended to a prompt after consecutive-user folding below.
      if (taskNotices.get(entry.uuid) === JSON.stringify(entry.message)) continue;
      const wire = typeof content === "string" ? content : textOfParts(content, "");
      const text = (userText ??= context.userTexts())(entry.uuid, wire);
      const attachmentCount = entry.blocks.filter((block) => block?.type === "image").length;
      // A prompt the chat does not show still starts a turn.
      if (wire || attachmentCount > 0) results.prompt();
      if (!text && attachmentCount === 0) continue;

      // Merge with previous user message if consecutive
      const last = messages[messages.length - 1];
      if (last?.role === "user") {
        if (text) {
          last.content += last.content ? "\n\n" + text : text;
        }
        if (attachmentCount > 0) {
          last.attachmentCount = (last.attachmentCount ?? 0) + attachmentCount;
        }
      } else {
        messages.push({
          role: "user",
          content: text,
          toolCalls: [],
          ...(attachmentCount > 0 ? { attachmentCount } : {}),
        });
      }
    }

    if (entry.type === "assistant" && Array.isArray(content)) {
      // The runtime's own API-error message: the failure that ended the
      // turn, not something the model said. It lands on the assistant
      // message it ended, after any partial answer, as the live frame did.
      const failure = apiErrorFailure(entry.message, content);
      if (failure) {
        let last = messages[messages.length - 1];
        if (last?.role === "assistant") {
          last.failure = failure;
        } else {
          last = { role: "assistant", content: "", toolCalls: [], parts: [], failure };
          messages.push(last);
        }
        // The entry that wrote the failure names the answer, host-only, so the host's record of the live failure
        // attaches to it and to no later entry in the same words (#5612 item 91).
        setNativeMessageIdentity(last, entry.uuid);
        continue;
      }
      // The runtime's own note that a turn stopped: a status for that turn,
      // not something the model said (#3356). Like a failure, it lands on the
      // assistant message it ended, after any partial answer, and the same
      // notice observed again there is shown once.
      const notice = runtimeNotice(entry.message, content);
      if (notice) {
        const last = messages[messages.length - 1];
        if (last?.role === "assistant") {
          // A failure is the fuller account of the same stop, and an aborted
          // request says more than an unspecified notice.
          if (!last.failure && last.runtimeNotice?.cause !== "aborted") last.runtimeNotice = notice;
        } else {
          messages.push({
            role: "assistant",
            content: "",
            toolCalls: [],
            parts: [],
            runtimeNotice: notice,
          });
        }
        continue;
      }
      let text = "";
      let thinking = "";
      const toolCalls: SessionHistoryMessage["toolCalls"] = [];
      // Claude saves the blocks of one step as entries that share the message's ID.
      const step = entry.messageId ?? entry;
      // Chronological segments: blocks arrive in true order within each
      // assistant entry (thinking/text/tool_use interleaved).
      const parts: MessagePart[] = [];
      const pushText = (kind: "thinking" | "text", t: string) => {
        const lastPart = parts[parts.length - 1];
        if (lastPart && lastPart.kind === kind) {
          lastPart.text += t;
        } else {
          parts.push({ kind, text: t });
        }
      };

      // An unreadable block is skipped; indices stay the transcript's own.
      for (const [index, block] of entry.blocks.entries()) {
        if (!block) continue;
        if (block.type === "thinking" && block.thinking) {
          thinking += block.thinking;
          pushText("thinking", block.thinking);
        }
        if (block.type === "text" && block.text) {
          const displayed = displayText(entry.uuid, index, block.text);
          text += displayed;
          pushText("text", displayed);
        }
        // Takes its own result, which is shown nowhere, as the call is not.
        if (block.type === "unreadable_tool_use") {
          results.call(block.id, {}, step);
        }
        if (block.type === "tool_use") {
          const call = {
            id: block.id,
            name: block.name,
            input: block.input ?? {},
            // `results` fills these when the result is read.
            output: undefined,
            isError: undefined,
          };
          parts.push({ kind: "tool", toolIndex: toolCalls.length });
          toolCalls.push(call);
          results.call(block.id, call, step);
        }
      }

      // Merge with previous assistant message if consecutive
      const last = messages[messages.length - 1];
      if (last?.role === "assistant") {
        if (text) last.content += (last.content ? "\n\n" : "") + text;
        if (thinking) last.thinking = (last.thinking ? last.thinking + "\n\n" : "") + thinking;
        const offset = last.toolCalls.length;
        last.parts = [
          ...(last.parts ?? []),
          ...parts.map((p) => (p.kind === "tool" ? { ...p, toolIndex: p.toolIndex + offset } : p)),
        ];
        last.toolCalls.push(...toolCalls);
      } else {
        messages.push({
          role: "assistant",
          content: text,
          thinking: thinking || undefined,
          toolCalls,
          parts,
        });
      }
    }
  }

  return messages;
}

/**
 * The model name Claude Code gives the messages it writes itself, API errors
 * among them (`W3t` in the 2.1.x CLI). The SDK's transcript reader drops the
 * entry's `isApiErrorMessage` and `error` fields, so this and the text are all
 * a replay has to recognise one by.
 */
const SYNTHETIC_MODEL = "<synthetic>";

/** A transcript content block; anything else in a content array is skipped, never dereferenced. */
function isBlock(block: unknown): block is Record<string, unknown> {
  return typeof block === "object" && block !== null;
}

/**
 * How Claude Code words the API errors it writes into a transcript: its
 * "API Error" prefix (also mid-text, after "Failed to authenticate."), and the
 * login and billing texts it writes without one. A synthetic message that
 * matches none of them is not a failure: "No response requested." and an
 * aborted request replay as a runtime notice (`runtimeNotice`), and any other
 * fallback notice replays as text.
 */
const API_ERROR_TEXTS: ReadonlyArray<{ pattern: RegExp; errorClass: string }> = [
  { pattern: /^Not logged in\b/, errorClass: FIRST_PARTY_FAILURE_CLASSES.authentication_failed },
  {
    pattern: /^Failed to authenticate\b/,
    errorClass: FIRST_PARTY_FAILURE_CLASSES.authentication_failed,
  },
  { pattern: /^Invalid API key\b/, errorClass: FIRST_PARTY_FAILURE_CLASSES.authentication_failed },
  {
    pattern: /^Credit balance is too low\b/,
    errorClass: FIRST_PARTY_FAILURE_CLASSES.billing_error,
  },
  { pattern: /^API Error\b/, errorClass: FIRST_PARTY_FAILURE_CLASSES.unknown },
  // The installed runtime's words for an auth-class API error on a host whose managed `apiKeyHelper` failed, a relay
  // refusal among them (#5612 item 78): a failure whose cause the text does not name, so the host's record of the live
  // turn's classification can be joined onto it (#5612 item 86).
  {
    pattern: /^Your apiKeyHelper script is failing\b/,
    errorClass: FIRST_PARTY_FAILURE_CLASSES.unknown,
  },
];

/** What Claude Code writes when a request is aborted: a cancellation. */
const ABORTED_TEXT = /^API Error: Request was aborted\.?$/;

/**
 * What Claude Code writes into a transcript, under its own synthetic model,
 * when a turn stops without an answer the model gave. Both strings are the
 * installed CLI's own constants: "No response requested." is the reply it
 * synthesises for an interrupted conversation it resumes, and "API Error:
 * Request was aborted." is what it records for an aborted request. Only the
 * second establishes anything about the cause, and neither says who stopped
 * the turn.
 */
const RUNTIME_NOTICES: ReadonlyArray<{ text: string; cause: RuntimeNotice["cause"] }> = [
  { text: "No response requested.", cause: "unspecified" },
  { text: "API Error: Request was aborted.", cause: "aborted" },
];

/**
 * The runtime notice a replayed synthetic message records, or null for any
 * other message. Provenance first: the same words from the model, or from
 * the user, are theirs and replay as text.
 */
export function runtimeNotice(message: unknown, content: unknown[]): RuntimeNotice | null {
  if ((message as { model?: unknown } | null)?.model !== SYNTHETIC_MODEL) return null;
  const blocks = content as Array<{ type?: unknown; text?: unknown }>;
  if (blocks.length === 0 || !blocks.every((block) => isBlock(block) && block.type === "text"))
    return null;
  const text = blocks
    .map((block) => (typeof block.text === "string" ? block.text : ""))
    .join("")
    .trim();
  const bare = text.replace(/\.$/, "");
  const known = RUNTIME_NOTICES.find((notice) => notice.text.replace(/\.$/, "") === bare);
  return known ? { cause: known.cause, message: text } : null;
}

/**
 * The failure a replayed synthetic API-error message records, or null for
 * any other message. The class is read from the text only where the text
 * names it; everything else is `unknown`, and the status is only the one the
 * text states.
 */
export function apiErrorFailure(message: unknown, content: unknown[]): TurnFailure | null {
  if ((message as { model?: unknown } | null)?.model !== SYNTHETIC_MODEL) return null;
  const blocks = content as Array<{ type?: unknown; text?: unknown }>;
  if (!blocks.every((block) => isBlock(block) && block.type === "text")) return null;
  const text = blocks
    .map((block) => (typeof block.text === "string" ? block.text : ""))
    .join("")
    .trim();
  // A turn the user cancelled is written the same way, and is not a failure.
  if (ABORTED_TEXT.test(text)) return null;
  const limitText = usageLimitText(message, content);
  if (limitText) return { errorClass: FIRST_PARTY_FAILURE_CLASSES.rate_limit, message: limitText };
  const refused = hostRefusal(text, statusFromText(text));
  if (refused) return refused;
  const known = API_ERROR_TEXTS.find(({ pattern }) => pattern.test(text));
  if (!known) return null;
  const status = statusFromText(text);
  // Only the subscription's own wording earns its instruction: an API key
  // rejected on its own profile is not the subscription's to fix.
  const subscription = /\bOAuth\b|\/login\b/.test(text);
  return {
    errorClass: known.errorClass,
    ...(status !== undefined ? { status } : {}),
    message: text,
    ...(subscription && known.errorClass === "authentication_failed"
      ? { authAction: subscriptionAuthAction(known.errorClass) }
      : {}),
  };
}
