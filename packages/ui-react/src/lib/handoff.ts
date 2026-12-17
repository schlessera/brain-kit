/**
 * The client half of a cross-backend handoff (#61): what the review sheet
 * snapshots from the source transcript, the deterministic draft it falls back
 * to, and the references it suggests. Pure, so the sheet and its tests read
 * one rule.
 */
import {
  HANDOFF_DRAFT_MESSAGES,
  HANDOFF_MAX_CHARS,
  HANDOFF_MAX_REFERENCES,
  type AttachmentFile,
} from "@schlessera/brain-ui-sdk/protocol";
import { awaitsDecision, type ChatMessage, type SessionChat } from "../stores/chat-state.js";

export interface HandoffSnapshot {
  /** Settled messages, in order; the running turn is not among them. */
  messages: ChatMessage[];
  /** A reply was still running when the snapshot was taken. */
  running: boolean;
  /** Tool calls waiting on the user in the source; they stay there. */
  pendingApprovals: number;
}

/**
 * The source as of now, at its latest settled turn. A running reply and the
 * message that started it are left out: they keep running in the source.
 *
 * `runState` is the host's word for whether the session is running. It
 * matters after a history reload: replayed messages are never marked
 * streaming, so a turn parked on a long tool call would otherwise read as
 * settled and its ask and partial reply would join the handoff.
 */
export function snapshotSource(
  chat:
    | (Pick<SessionChat, "messages" | "isStreaming"> &
        Partial<Pick<SessionChat, "networkApprovals">>)
    | undefined,
  runState?: "streaming" | "queued" | "idle",
): HandoffSnapshot {
  const all = chat?.messages ?? [];
  let end = all.length;
  const running =
    Boolean(chat?.isStreaming) ||
    all.some((message) => message.isStreaming) ||
    runState === "streaming" ||
    runState === "queued";
  if (running) {
    const streaming = all.findIndex((message) => message.isStreaming);
    if (streaming >= 0) {
      end = streaming;
    } else {
      // No message says where the running turn starts: it is the last ask.
      const lastAsk = all.map((message) => message.role).lastIndexOf("user");
      end = lastAsk >= 0 ? lastAsk + 1 : all.length;
    }
    // The ask that started the running reply belongs to it.
    while (end > 0 && all[end - 1]!.role === "user") end--;
  }
  const messages = all.slice(0, end);
  const pendingApprovals =
    all.reduce((n, message) => n + message.toolCalls.filter(awaitsDecision).length, 0) +
    (chat?.networkApprovals?.filter((item) => !item.readOnly).length ?? 0);
  return { messages, running, pendingApprovals };
}

function firstParagraph(text: string): string {
  const trimmed = text.trim();
  const end = trimmed.search(/\n\s*\n/);
  return (end >= 0 ? trimmed.slice(0, end) : trimmed).trim();
}

/**
 * The draft that needs no model: the user's asks verbatim and the first
 * paragraph of each reply, from the last `HANDOFF_DRAFT_MESSAGES` settled
 * messages, held to `HANDOFF_MAX_CHARS`.
 */
export function deterministicDraft(messages: readonly ChatMessage[]): string {
  const recent = messages
    .filter((message) => message.content.trim().length > 0)
    .slice(-HANDOFF_DRAFT_MESSAGES);
  const lines = recent.map((message) =>
    message.role === "user"
      ? `Asked: ${message.content.trim()}`
      : `Answer: ${firstParagraph(message.content)}`,
  );
  const text = lines.join("\n\n");
  return text.length > HANDOFF_MAX_CHARS ? text.slice(0, HANDOFF_MAX_CHARS) : text;
}

const PATH_RE =
  /(?:^|[\s("'`[])((?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.md)(?=$|[\s)"'`\],.;:!?])/g;

/** Brain-relative paths a string mentions; external links are not paths. */
export function mentionedPaths(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(PATH_RE)) {
    const path = match[1]!.trim();
    if (path.includes("://") || path.startsWith("/")) continue;
    found.push(path);
  }
  return found;
}

/**
 * Brain files the snapshot mentions, newest first, at most
 * `HANDOFF_MAX_REFERENCES`: paths in the text and in tool inputs.
 */
export function suggestedReferences(messages: readonly ChatMessage[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (path: unknown) => {
    if (
      typeof path !== "string" ||
      !path.endsWith(".md") ||
      path.startsWith("/") ||
      path.includes("://")
    )
      return;
    const clean = path.replace(/^\.\//, "");
    if (seen.has(clean) || out.length >= HANDOFF_MAX_REFERENCES) return;
    seen.add(clean);
    out.push(clean);
  };
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    for (const tool of message.toolCalls) {
      add(tool.input.path);
      add(tool.input.file_path);
    }
    for (const path of mentionedPaths(message.content)) add(path);
  }
  return out;
}

/**
 * The source's user attachments a handoff may carry (#5708): the composer
 * originals its user messages sent, oldest first, each once. Assistant
 * output, tool results and scratch files are never among them. Kind and
 * reader are kept as the host reported them, whatever their value.
 */
export function sourceAttachments(
  messages: readonly Pick<ChatMessage, "role" | "attachmentFiles">[],
): AttachmentFile[] {
  const seen = new Set<string>();
  const out: AttachmentFile[] = [];
  for (const message of messages) {
    if (message.role !== "user") continue;
    for (const file of message.attachmentFiles ?? []) {
      if (seen.has(file.fileId)) continue;
      seen.add(file.fileId);
      out.push(file);
    }
  }
  return out;
}

/** Turns in a transcript: its user messages, which a live view and a replay count alike. */
export function countTurns(messages: readonly Pick<ChatMessage, "role">[]): number {
  return messages.filter((message) => message.role === "user").length;
}

/**
 * How many messages precede a forward marker placed after `afterTurns`
 * turns: up to the next ask. Unknown or out of range means the end.
 */
export function markerPosition(
  messages: readonly Pick<ChatMessage, "role">[],
  afterTurns: number | undefined,
): number {
  if (afterTurns === undefined || afterTurns <= 0) return messages.length;
  let seen = 0;
  for (let index = 0; index < messages.length; index++) {
    if (messages[index]!.role === "user" && ++seen > afterTurns) return index;
  }
  return messages.length;
}

/** A handoff key the host accepts: letters, digits, `-`, `_`. */
export function mintHandoffId(): string {
  return `h-${crypto.randomUUID()}`;
}

/**
 * The profiles a failure card offers "Retry on <profile>" for (#5692): every
 * runnable one but the profile that failed, another backend's first, each in
 * roster order. A same-backend profile counts: another account can have a
 * limit of its own. With the failed profile unknown, none on its backend is
 * offered, so the one that refused is never among them.
 */
export function retryOnProfiles<P extends { id: string; backendId?: string }>(
  available: readonly P[],
  failedProfileId: string | null | undefined,
  failedBackendId: string | undefined,
): P[] {
  const candidates = available.filter(
    (profile) =>
      profile.backendId &&
      (failedProfileId ? profile.id !== failedProfileId : profile.backendId !== failedBackendId),
  );
  return [
    ...candidates.filter((profile) => profile.backendId !== failedBackendId),
    ...candidates.filter((profile) => profile.backendId === failedBackendId),
  ];
}

/**
 * The user message whose turn ended in the failure `failureId` (#5692), and
 * whether it was the chat's first: the last user message before it.
 */
export function failedAsk(
  messages: readonly ChatMessage[] | undefined,
  failureId: string,
): { ask: ChatMessage; first: boolean } | null {
  if (!messages) return null;
  const at = messages.findIndex((message) => message.id === failureId);
  if (at < 0) return null;
  // A replayed failure follows its own request, which the replay holds. A live one is proven only by the request it
  // answered: another tab may have the failure without the row, or without a request id, and then shows no
  // Retry-on rather than an earlier message as the one sent.
  const failure = messages[at]!;
  const requestId = failure.requestId;
  for (let index = at - 1; index >= 0; index--) {
    if (messages[index]!.role !== "user") continue;
    if (
      failure.failureLive !== undefined &&
      (!requestId || messages[index]!.requestId !== requestId)
    )
      return null;
    if (requestId && messages[index]!.requestId !== requestId) return null;
    // Earlier failed attempts of the same request (a Retry that failed again) are that request, not another one; an
    // answered turn makes even the same words a new request, and an empty text (images only) is no identity. A row
    // the host says is not exactly the request (`retryText`) merged an earlier message into it.
    const ask = messages[index]!;
    const earlier = messages.slice(0, index);
    // Judged per turn, as the host judges it: a turn may keep a tool call apart from the failure that ended it.
    const turns: ChatMessage[][] = [];
    for (const message of earlier) {
      if (message.role === "user") turns.push([]);
      else turns.at(-1)?.push(message);
    }
    const first =
      failure.retryText === undefined &&
      (ask.content.trim() !== "" || !earlier.some((message) => message.role === "user")) &&
      earlier.every((message) => message.role !== "user" || message.content === ask.content) &&
      turns.every(
        (replies) =>
          replies.some((message) => message.failure !== undefined) ||
          replies.every((message) => !message.content.trim() && message.toolCalls.length === 0),
      );
    return { ask, first };
  }
  return null;
}

/**
 * The source a reviewed Retry-on summarizes (#5692): its settled messages up
 * to, not including, the failed message, which rides below the draft instead
 * and so never appears twice.
 */
export function withoutFailedAsk(
  messages: readonly ChatMessage[],
  /** The request as the host holds it, when the row shows more than it (`retryText`). */
  retained?: string,
): ChatMessage[] {
  const last = messages.map((message) => message.role).lastIndexOf("user");
  if (last < 0) return [...messages];
  const row = messages[last]!;
  // A row that merged an earlier message with the request keeps that earlier part for the draft.
  if (retained !== undefined && row.content !== retained && row.content.endsWith(retained)) {
    const before = row.content.slice(0, -retained.length).trim();
    return [...messages.slice(0, last), ...(before ? [{ ...row, content: before }] : [])];
  }
  const text = row.content;
  let end = last;
  // An earlier attempt of the same request that failed too (a Retry that failed again) leaves with it.
  for (;;) {
    const ask = messages
      .slice(0, end)
      .map((message) => message.role)
      .lastIndexOf("user");
    if (ask < 0 || messages[ask]!.content !== text) break;
    const between = messages.slice(ask + 1, end);
    if (!between.every((message) => message.role === "assistant" && message.failure)) break;
    end = ask;
  }
  return messages.slice(0, end);
}
