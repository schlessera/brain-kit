import { isAskExchangeTool } from "./tool-names.js";
import { isCutNotice } from "./cut-notice.js";
import { matchAskExchanges } from "./ask-exchanges.js";
import { recognitionIdentity, isRestoredConversationOutput } from "../voice/conversation-client.js";
import { rewriteTexts } from "./promoted-links.js";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { AskUserExchange, ChatMessage, ChatState } from "../stores/chat-state.js";
import type {
  ConversationClientState,
  ConversationClientOutput,
  ConversationRecognition,
} from "../voice/conversation-client.js";
import type { DialogueRecord } from "@schlessera/brain-ui-sdk/protocol";

export type TranscriptEntry =
  | {
      key: string;
      sessionId: string | null;
      kind: "message";
      message: ChatMessage;
      index: number;
      section: "whole" | "progress" | "answer" | "tool" | "tool-start";
      toolIndex?: number;
      positionedTools?: number[];
      terminal?: true;
      start?: number;
      end?: number;
    }
  | {
      key: string;
      sessionId: string | null;
      kind: "speech";
      output: ConversationClientOutput;
      restored: boolean;
      /** Character offsets of the source fragments in a grouped reply, before re-keying. */
      textOffsets?: ReadonlyMap<string, number>;
      /** Set only on a reply's last segment, and only from a retained interruption naming its output. */
      cutOff?: true;
    }
  | {
      key: string;
      sessionId: string | null;
      kind: "voice-boundary";
      conversationId: string;
      epoch: number;
      label: "Voice ended" | "Voice reconnected";
      /** From the retained end's host clock span. "Voice ended" comes only from retained evidence, so live and reloaded chats agree. */
      durationMs?: number;
    }
  | { key: string; sessionId: string | null; kind: "history-notice"; label: string }
  /** R2 (#3699): the startup-context coverage of one live conversation, at the start of its live section, when it names a sent count or is incomplete. */
  | {
      key: string;
      sessionId: string | null;
      kind: "voice-coverage";
      conversationId: string;
      coverage: NonNullable<NonNullable<ConversationClientState["profile"]>["historyCoverage"]>;
    }
  | {
      key: string;
      sessionId: string | null;
      kind: "recognition";
      fragments: ConversationRecognition[];
      /** Child positions of the visible recognized fragments, before re-keying. */
      textOffsets?: ReadonlyMap<string, number>;
    };

type MessageEntry = Extract<TranscriptEntry, { kind: "message" }>;

// The same interactive card can move from native order to a witnessed
// call and then to a separated result. Its React identity must survive.
function toolCardKey(entry: MessageEntry, index: number) {
  return JSON.stringify(["native-tool", entry.key, index]);
}

// A missing tool record supplies no cross-stream position. Keep the card
// immediately after its native predecessor, splitting a text run if needed.
function placeNativeTools(entries: TranscriptEntry[]) {
  const anchors = new Map<
    ChatMessage,
    { text: { offset: number; tool: MessageEntry }[]; after: Map<number, MessageEntry[]> }
  >();
  for (const entry of entries) {
    if (entry.kind !== "message" || entry.section !== "progress" || !entry.message.toolCalls.length)
      continue;
    const positioned = new Set(entry.positionedTools);
    const text: { offset: number; tool: MessageEntry }[] = [];
    const after = new Map<number, MessageEntry[]>();
    let offset = 0;
    let previous: number | undefined;
    for (const part of entry.message.parts) {
      if (part.kind === "text" && part.text.length) {
        offset += part.text.length;
        previous = undefined;
      } else if (part.kind === "tool") {
        if (positioned.has(part.toolIndex)) {
          previous = part.toolIndex;
          continue;
        }
        if (!offset && previous === undefined) previous = -1;
        const tool: MessageEntry = {
          ...entry,
          section: "tool",
          toolIndex: part.toolIndex,
          key: toolCardKey(entry, part.toolIndex),
        };
        (entry.positionedTools ??= []).push(part.toolIndex);
        if (previous === undefined) text.push({ offset, tool });
        else {
          const tools = after.get(previous) ?? [];
          tools.push(tool);
          after.set(previous, tools);
        }
      }
    }
    if (text.length || after.size) anchors.set(entry.message, { text: text.reverse(), after });
  }
  if (!anchors.size) return entries;
  const result: TranscriptEntry[] = [];
  for (const entry of entries) {
    const anchorsForMessage = entry.kind === "message" ? anchors.get(entry.message) : undefined;
    if (entry.kind !== "message" || !anchorsForMessage) {
      result.push(entry);
      continue;
    }
    const { text, after } = anchorsForMessage;
    if (entry.section === "answer") {
      let run = entry;
      while (text.length && text.at(-1)!.offset <= entry.end!) {
        const { offset, tool } = text.pop()!;
        if (offset > run.start!) result.push({ ...run, end: offset });
        result.push(tool);
        run = { ...run, start: offset, key: JSON.stringify([entry.key, offset]) };
      }
      if (run.start! < run.end!) result.push(run);
    } else {
      result.push(entry);
      if (entry.section === "progress") result.push(...(after.get(-1) ?? []));
      if (entry.section === "tool-start" || entry.section === "tool") {
        // Only the first position of a split call is its native start.
        result.push(...(after.get(entry.toolIndex!) ?? []));
        after.delete(entry.toolIndex!);
      }
    }
  }
  return result;
}

type BoundaryEntry = Extract<TranscriptEntry, { kind: "voice-boundary" }>;
type CoverageEntry = Extract<TranscriptEntry, { kind: "voice-coverage" }>;
type SessionKey = string | null;
type SessionBuffer = ChatState["draft"] | undefined;
type ArchiveItem = {
  record: DialogueRecord;
  restored: boolean;
  sessionId: SessionKey;
  /** A retained recognition record, as the fragment the live list would hold. */
  fragment?: ConversationRecognition;
  /** The live output a retained, not restored reply reads its playback from. */
  liveOutput?: ConversationClientOutput;
};
/** The voice inputs that name one session, with every cross-session fact they read. */
interface VoiceInputs {
  archive: ArchiveItem[];
  outputs: ConversationClientOutput[];
  recognition: ConversationRecognition[];
  boundaries: BoundaryEntry[];
  coverages: CoverageEntry[];
  /** Compared by identity, item by item: equal means the session's voice passes read the same values. */
  signature: unknown[];
}
/** One session's projection and the inputs it was computed from. */
interface Projection {
  buffers: SessionBuffer[];
  speaking: boolean;
  owner: boolean;
  voice: VoiceInputs;
  entries: TranscriptEntry[];
  keys: Set<string>;
  runs: Set<string>;
  messages: Set<string>;
}
const NO_VOICE: VoiceInputs = {
  archive: [],
  outputs: [],
  recognition: [],
  boundaries: [],
  coverages: [],
  signature: [],
};
const NO_ENTRIES: TranscriptEntry[] = [];
const sameItems = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((item, index) => item === b[index]);
const outputIdentity = (conversationId: string, epoch: number, outputId: string) =>
  JSON.stringify([conversationId, epoch, outputId]);

/**
 * Keys that at least one session's projection holds. A new or released key is
 * dropped at the next sweep once no session holds it, so a sweep visits only
 * the keys that may have stopped being live, never every retained key.
 */
function liveness(drop: (key: string) => void) {
  const held = new Map<string, number>();
  const stale = new Set<string>();
  return {
    hold(keys: Iterable<string>) {
      for (const key of keys) held.set(key, (held.get(key) ?? 0) + 1);
    },
    release(keys: Iterable<string>) {
      for (const key of keys) {
        const count = held.get(key)! - 1;
        if (count) held.set(key, count);
        else held.delete(key);
        stale.add(key);
      }
    },
    touch(key: string) {
      stale.add(key);
    },
    sweep() {
      for (const key of stale) if (!held.has(key)) drop(key);
      stale.clear();
    },
    clear() {
      held.clear();
      stale.clear();
    },
  };
}

/**
 * Committed positions order the shared timeline. New arrivals follow the observed prefix.
 * Subscribe outside React so batched renders cannot reverse two received events.
 * Updates keep their slot. A task's status and its eventual words have separate
 * slots: starting work is not evidence that its answer already existed.
 * Native history supplies message order, including when a replay reuses live keys.
 * This never modifies host history.
 *
 * The projection is kept per session (#4741). A session is projected again
 * only when a buffer field it reads (`messages`, `isStreaming`) or a voice
 * input naming it changed; every other session keeps its entries and its
 * array, and a write that changes no session publishes nothing. Arrival
 * positions stay one shared, order-preserving numbering, so a session's order
 * is the same as in one projection over every session.
 */
export function createTranscriptTimeline(
  chat: StoreApi<ChatState>,
  voice: StoreApi<ConversationClientState>,
) {
  const state = createStore<{
    entries: TranscriptEntry[];
    sessions: ReadonlyMap<SessionKey, TranscriptEntry[]>;
  }>(() => ({ entries: [], sessions: new Map() }));
  let sequence = 0;
  const positions = new Map<string, { arrival: number; afterHostSequence?: number }>();
  const runs = new Map<string, Array<{ key: string; start: number; end: number }>>();
  const textBefore = new Map<string, string>();
  const split = new Set<string>();
  const messageKeys = new Map<string, string>();
  const livePositions = liveness((key) => positions.delete(key));
  const liveRuns = liveness((key) => {
    if (runs.has(key)) {
      runs.delete(key);
      textBefore.delete(key);
    }
  });
  const liveMessages = liveness((id) => {
    split.delete(id);
    messageKeys.delete(id);
  });
  const position = (key: string, before?: string, afterHostSequence?: number) => {
    if (!positions.has(key)) {
      livePositions.touch(key);
      const successor = before === undefined ? undefined : positions.get(before)?.arrival;
      if (successor === undefined) positions.set(key, { arrival: sequence++, afterHostSequence });
      else {
        // A replay can prove a missing predecessor of an already drawn row
        // (for example the user of a peer's live answer). This is source order,
        // not a new arrival after that answer. Keep every existing key and its
        // relative place, inserting immediately before the known successor.
        // Integer ranks avoid fractional-position exhaustion on long histories.
        for (const [existing, at] of positions)
          if (at.arrival >= successor) positions.set(existing, { ...at, arrival: at.arrival + 1 });
        positions.set(key, { arrival: successor, afterHostSequence });
        sequence++;
      }
    }
    return positions.get(key)!.arrival;
  };
  /** One key string per message id, made once and kept while the id is live. */
  const messageKey = (id: string) => {
    let key = messageKeys.get(id);
    if (key === undefined) messageKeys.set(id, (key = JSON.stringify(["message", id])));
    return key;
  };
  const boundaries = new Map<string, BoundaryEntry>();
  const coverages = new Map<string, CoverageEntry>();
  const latest = new Map<string | null, string>();
  const segments = (
    key: string,
    text: string,
    sessionId: string | null,
    links?: Record<string, string>,
    afterHostSequence?: number,
    before?: string,
  ) => {
    const own = runs.get(key) ?? [];
    const old = textBefore.get(key) ?? "";
    if (text === old) return own;
    const length = text.length;
    textBefore.set(key, text);
    if (own.length && !text.startsWith(old)) {
      // Link promotion supplies exact edits. Other replacement snapshots have
      // no new arrival evidence: rebase the existing contiguous ranges in place.
      const rewrite = links ? rewriteTexts([old], links)[0] : undefined;
      let edits = rewrite?.text === text ? rewrite.edits : undefined;
      if (!edits) {
        let start = 0,
          suffix = 0;
        while (start < Math.min(old.length, length) && old[start] === text[start]) start++;
        while (
          suffix < Math.min(old.length, length) - start &&
          old[old.length - suffix - 1] === text[length - suffix - 1]
        )
          suffix++;
        edits = [{ start, end: old.length - suffix, length: length - suffix - start }];
      }
      const rebase = (at: number) => {
        let shift = 0;
        for (const edit of edits) {
          if (edit.end <= at) shift += edit.length - (edit.end - edit.start);
          else if (edit.start < at) return edit.start + shift + edit.length;
          else break;
        }
        return at + shift;
      };
      for (const [index, run] of own.entries()) {
        run.start = index === 0 ? 0 : rebase(run.start);
        run.end = index === own.length - 1 ? length : rebase(run.end);
      }
      return own;
    }
    const tail = own.at(-1);
    if (length > (tail?.end ?? 0)) {
      if (tail && latest.get(sessionId) === tail.key) tail.end = length;
      else {
        const segment = {
          key: JSON.stringify([key, own.length]),
          start: tail?.end ?? 0,
          end: length,
        };
        own.push(segment);
        position(segment.key, before, afterHostSequence);
        latest.set(sessionId, segment.key);
      }
      runs.set(key, own);
    }
    return own;
  };

  // Facts every session's voice passes share: which sources the retained
  // dialogue already holds, and which replies it records as interrupted.
  let archivedRecognition = new Set<string>();
  let archivedOutput = new Set<string>();
  let interrupted = new Set<string>();
  /** Split the voice state by the session each input names. Reads only voice state. */
  const partition = (v: ConversationClientState) => {
    const parts = new Map<SessionKey, VoiceInputs>();
    const own = (sessionId: SessionKey) => {
      let part = parts.get(sessionId);
      if (!part)
        parts.set(
          sessionId,
          (part = {
            archive: [],
            outputs: [],
            recognition: [],
            boundaries: [],
            coverages: [],
            signature: [],
          }),
        );
      return part;
    };
    archivedRecognition = new Set();
    archivedOutput = new Set();
    interrupted = new Set();
    for (const [key, page] of Object.entries(v.dialogue ?? {}))
      for (const record of page.records) {
        const sessionId =
          page.sessionId ?? (v.profile?.historyOwnerId === page.ownerId ? v.sessionId : key);
        const item: ArchiveItem = {
          record,
          restored: record.sequence <= (v.dialogueRestoredThrough?.[key] ?? -1),
          sessionId,
        };
        const e = record.evidence;
        if (e.kind === "voice_interruption") {
          if (e.outputId) interrupted.add(outputIdentity(e.conversationId, e.epoch, e.outputId));
        } else if (e.kind === "voice") {
          const event = e.event;
          if (event.kind === "output_transcript") {
            archivedOutput.add(outputIdentity(e.conversationId, e.epoch, event.outputId));
            if (event.text && !item.restored)
              item.liveOutput = v.outputs.find(
                (o) =>
                  o.conversationId === e.conversationId &&
                  o.epoch === e.epoch &&
                  o.outputId === event.outputId,
              );
          } else {
            item.fragment = {
              ...event,
              conversationId: e.conversationId,
              epoch: e.epoch,
              providerId: e.providerId,
              sessionId,
              activation: e.epoch,
              contextual: true,
              restored: item.restored,
              orderUnknown: false,
            };
            archivedRecognition.add(recognitionIdentity(item.fragment));
          }
        }
        own(sessionId).archive.push(item);
      }
    for (const output of v.outputs) own(output.sessionId).outputs.push(output);
    for (const fragment of v.recognition) own(fragment.sessionId).recognition.push(fragment);
    for (const [key, boundary] of boundaries) {
      const recognition = v.recognition.find(
        (f) => f.conversationId === boundary.conversationId && f.epoch === boundary.epoch,
      );
      const output = v.outputs.find(
        (o) => o.conversationId === boundary.conversationId && o.epoch === boundary.epoch,
      );
      if (
        !recognition &&
        !output &&
        !(
          v.active &&
          v.profile?.conversationId === boundary.conversationId &&
          v.profile.epoch === boundary.epoch
        )
      ) {
        boundaries.delete(key);
        continue;
      }
      // Adoption moves source ownership, never the boundary's identity/rank.
      boundary.sessionId = recognition?.sessionId ?? output?.sessionId ?? boundary.sessionId;
      own(boundary.sessionId).boundaries.push(boundary);
    }
    for (const [key, notice] of coverages) {
      const recognition = v.recognition.find((f) => f.conversationId === notice.conversationId);
      const output = v.outputs.find((o) => o.conversationId === notice.conversationId);
      if (
        !recognition &&
        !output &&
        !(v.active && v.profile?.conversationId === notice.conversationId)
      ) {
        coverages.delete(key);
        continue;
      }
      notice.sessionId = recognition?.sessionId ?? output?.sessionId ?? notice.sessionId;
      own(notice.sessionId).coverages.push(notice);
    }
    for (const part of parts.values()) {
      for (const item of part.archive) {
        const e = item.record.evidence;
        part.signature.push(item.record, item.restored, item.liveOutput);
        if (e.kind === "voice" && e.event.kind === "output_transcript")
          part.signature.push(
            interrupted.has(outputIdentity(e.conversationId, e.epoch, e.event.outputId)),
          );
      }
      for (const output of part.outputs) {
        const id = outputIdentity(output.conversationId, output.epoch, output.outputId);
        part.signature.push(output, archivedOutput.has(id), interrupted.has(id));
      }
      for (const fragment of part.recognition)
        part.signature.push(fragment, archivedRecognition.has(recognitionIdentity(fragment)));
      part.signature.push(...part.boundaries, ...part.coverages);
    }
    return parts;
  };

  /** Project one session. Reads only its own buffers and the voice inputs naming it. */
  const project = (
    sessionId: SessionKey,
    buffers: SessionBuffer[],
    inputs: VoiceInputs,
    v: ConversationClientState,
    previousEntries: readonly TranscriptEntry[],
  ) => {
    let entries: TranscriptEntry[] = [];
    const ownRuns = new Set<string>();
    const ownMessages = new Set<string>();
    const speakingHere = v.active && v.sessionId === sessionId;
    const archive = inputs.archive;
    // The existing first-observation slot retains the durable prefix visible
    // when a transient tail arrived. Paging cannot move that tail before it.
    let observedPrefix: number | undefined;
    for (const { record } of archive)
      observedPrefix = Math.max(observedPrefix ?? 0, record.sequence);
    const observedThrough =
      observedPrefix ?? (speakingHere && v.profile?.historyOwnerId ? 0 : undefined);
    const ordered = new Map<string, number>();
    const requests = new Map<string, number>();
    const requestIds = new Map<string, number>();
    const nativeAfter = new Map<string, number>();
    const replayParents = new Map<string, string>();
    const lastByTurn = new Map<string, number>();
    const toolPositions = new Map<string, { call?: number; result?: number; separate?: boolean }>();
    const interleaved = new Set<string>();
    let priorSequence: number | undefined;
    for (const { record } of archive) {
      const e = record.evidence;
      if ("turnId" in e) {
        const previous = lastByTurn.get(e.turnId);
        if (e.kind === "tool" || (previous !== undefined && previous !== priorSequence))
          interleaved.add(e.turnId);
        lastByTurn.set(e.turnId, record.sequence);
      }
      if (e.kind === "request") {
        requests.set(e.turnId, record.sequence);
        if (e.requestId) requestIds.set(e.requestId, record.sequence);
      }
      if (e.kind === "tool") {
        const key = JSON.stringify([e.turnId, e.toolUseId, e.occurrence ?? 0]);
        const at = toolPositions.get(key) ?? {};
        if (e.phase === "result") at.separate = priorSequence !== at.call;
        at[e.phase] = record.sequence;
        toolPositions.set(key, at);
      }
      priorSequence = record.sequence;
    }
    for (const buffer of buffers) {
      let contextual = false;
      let previousTurn: number | undefined;
      const messages = buffer?.messages ?? [];
      const keys = messages.map((message) => messageKey(message.id));
      // A row that kept its key but now stands below later arrivals takes a new
      // slot there, with the runs of its answer (#6950).
      const moved = new Map<string, number | undefined>();
      let reached = -1;
      for (const key of keys) {
        const at = positions.get(key);
        if (!at) continue;
        if (at.arrival < reached) {
          moved.set(key, at.afterHostSequence);
          positions.delete(key);
        } else reached = at.arrival;
      }
      const successors: Array<string | undefined> = [];
      let successor: string | undefined;
      for (let index = messages.length - 1; index >= 0; index--) {
        successors[index] = successor;
        const key = keys[index]!;
        if (moved.has(key)) {
          position(key, successor, moved.get(key));
          for (const run of runs.get(JSON.stringify(["answer", messages[index]!.id])) ?? []) {
            const after = positions.get(run.key)?.afterHostSequence;
            positions.delete(run.key);
            position(run.key, successor, after);
          }
        }
        if (positions.has(keys[index]!)) successor = keys[index];
      }
      messages.forEach((message, index) => {
        ownMessages.add(message.id);
        if (message.role === "user") contextual = message.source === "voice-context";
        const primary = keys[index]!;
        const turnId = message.turnId ?? message.streamTurnId;
        // Native history proves turn identity on the assistant only. The
        // preceding prompt belongs at that same boundary, even after replay
        // has removed its live request ID. Never override an explicit ID.
        const next = messages[index + 1];
        const answer = message.role === "user" && next?.role === "assistant" ? next : undefined;
        const boundary = turnId ?? answer?.turnId ?? answer?.streamTurnId;
        const request =
          (message.requestId ? requestIds.get(message.requestId) : undefined) ??
          (boundary ? requests.get(boundary) : undefined);
        if (request !== undefined) ordered.set(primary, request);
        else if (previousTurn !== undefined) {
          // A pending prompt can predate the first journal page. Its native
          // predecessor remains a lower bound even before a request ID exists.
          const arrival = positions.get(primary);
          const observed = message.fromHistory
            ? undefined
            : arrival
              ? arrival.afterHostSequence
              : observedThrough;
          nativeAfter.set(primary, Math.max(previousTurn, observed ?? 0));
        }
        if (turnId) previousTurn = lastByTurn.get(turnId) ?? previousTurn;
        const add = (section: "whole" | "progress" | "answer") => {
          if (!positions.has(primary) && !successors[index]) latest.set(sessionId, primary);
          // A replayed prefix may predate the first voice record. Only a
          // newly appended live row inherits the current tail.
          position(
            primary,
            successors[index],
            successors[index] || message.fromHistory ? undefined : observedThrough,
          );
          entries.push({
            kind: "message",
            key: primary,
            sessionId,
            message,
            index,
            section,
          });
        };
        if (
          message.role === "assistant" &&
          (contextual ||
            message.toolCalls.some((tool) => isAskExchangeTool(tool)) ||
            (turnId && interleaved.has(turnId)) ||
            (speakingHere && (!positions.has(primary) || !message.content)))
        ) {
          split.add(message.id);
        }
        if (split.has(message.id)) {
          add("progress");
          const text = message.parts
            .filter((p) => p.kind === "text")
            .map((p) => p.text)
            .join("");
          const key = JSON.stringify(["answer", message.id]);
          ownRuns.add(key);
          for (const run of segments(
            key,
            text,
            sessionId,
            message.linkRewrite?.links,
            observedThrough,
            // Only history adds text to an ended reply: it is no later arrival.
            message.isStreaming ? undefined : successors[index],
          )) {
            // Until exact ranges replace them, restored words stay with
            // their native turn even if an older page is missing.
            const slot = ordered.get(primary);
            if (!message.isStreaming && slot !== undefined) ordered.set(run.key, slot);
            else if (slot !== undefined)
              nativeAfter.set(
                run.key,
                Math.max(slot, positions.get(run.key)?.afterHostSequence ?? 0),
              );
            else if (nativeAfter.has(primary)) nativeAfter.set(run.key, nativeAfter.get(primary)!);
            else if (
              message.fromHistory ||
              (!message.isStreaming && turnId && interleaved.has(turnId))
            )
              replayParents.set(run.key, primary);
            entries.push({
              kind: "message",
              sessionId,
              message,
              index,
              section: "answer",
              ...run,
            });
          }
        } else add("whole");
      });
    }
    const emptyArchive: Array<{
      fragment: ConversationRecognition;
      sequence: number;
    }> = [];
    const backendRanges = new Map<
      string,
      Array<{ sequence: number; start: number; end: number; text: string }>
    >();
    for (const { record, restored, fragment, liveOutput } of archive) {
      const e = record.evidence;
      if (e.kind === "voice_end") {
        const key = `dialogue:${record.sequence}`;
        ordered.set(key, record.sequence);
        entries.push({
          key,
          sessionId,
          kind: "voice-boundary",
          conversationId: e.conversationId,
          epoch: e.epoch,
          label: "Voice ended",
          durationMs: e.endedAt - e.startedAt,
        });
      } else if (e.kind === "voice") {
        const event = e.event;
        if (event.kind === "output_transcript") {
          if (!event.text) continue;
          const key = `dialogue:${record.sequence}`;
          ordered.set(key, record.sequence);
          entries.push({
            key,
            sessionId,
            kind: "speech",
            restored,
            output: {
              ...(liveOutput ?? {}),
              unsaved: undefined,
              unsavedGenerated: undefined,
              unsavedFragments: undefined,
              conversationId: e.conversationId,
              epoch: e.epoch,
              providerId: e.providerId,
              orderUnknown: false,
              outputId: event.outputId,
              generated: event.text,
              playback: liveOutput?.playback ?? "unknown",
              sessionId,
            },
          });
        } else if (fragment) {
          const key = recognitionIdentity(fragment);
          ordered.set(key, record.sequence);
          if (event.text)
            entries.push({ kind: "recognition", key, sessionId, fragments: [fragment] });
          else emptyArchive.push({ fragment, sequence: record.sequence });
        }
      } else if (e.kind === "backend") {
        const ranges = backendRanges.get(e.turnId) ?? [];
        ranges.push({ sequence: record.sequence, ...e });
        backendRanges.set(e.turnId, ranges);
      }
    }
    const gapKey = `dialogue-gap:${sessionId}`;
    const gap = () => {
      if (!entries.some((en) => en.key === gapKey))
        entries.push({
          key: gapKey,
          sessionId,
          kind: "history-notice",
          label: "Original discussion position unknown.",
        });
    };
    const assistants = new Map<string, MessageEntry>();
    const occurrences = new Map<string, number>();
    const cuts = new Map<ChatMessage, { offset: number; sequence: number }[]>();
    for (const entry of entries) {
      if (
        entry.kind !== "message" ||
        (entry.section !== "progress" && entry.section !== "whole") ||
        entry.message.role !== "assistant"
      )
        continue;
      const m = entry.message;
      const turnId = m.turnId ?? m.streamTurnId;
      if (!turnId) continue;
      if (!assistants.has(turnId)) assistants.set(turnId, entry);
      if (requests.has(turnId) && !backendRanges.has(turnId) && !m.isStreaming && m.content) gap();
      let offset = 0;
      for (const part of m.parts) {
        if (part.kind === "text") offset += part.text.length;
        if (part.kind !== "tool") continue;
        const tool = m.toolCalls[part.toolIndex];
        if (!tool) continue;
        const identity = JSON.stringify([turnId, tool.id]);
        const occurrence = occurrences.get(identity) ?? 0;
        occurrences.set(identity, occurrence + 1);
        const at = toolPositions.get(JSON.stringify([turnId, tool.id, occurrence]));
        // The call can be on an older page. Its retained result still
        // places the interactive card, without inventing a start marker.
        const position = at?.call ?? at?.result;
        if (!position) continue;
        const boundaries = cuts.get(m) ?? [];
        boundaries.push({ offset, sequence: position });
        cuts.set(m, boundaries);
        (entry.positionedTools ??= []).push(part.toolIndex);
        const addTool = (section: "tool" | "tool-start", sequence: number) => {
          const key =
            section === "tool" ? toolCardKey(entry, part.toolIndex) : `dialogue:${sequence}`;
          ordered.set(key, sequence);
          entries.push({
            kind: "message",
            section,
            sessionId,
            key,
            index: entry.index,
            message: m,
            toolIndex: part.toolIndex,
          });
        };
        // One interactive card. A separated result shows its originating
        // call at the earlier position without duplicating any controls.
        if (at?.call && at.result && at.separate) {
          addTool("tool-start", at.call);
          addTool("tool", at.result);
        } else addTool("tool", position);
      }
    }
    // A range is only a position witness for exact backend-owned text.
    const replaced = new Map<ChatMessage, { end: number; sequence: number }>();
    const committedAnswers: MessageEntry[] = [];
    for (const [turnId, ranges] of backendRanges) {
      const messageEntry = assistants.get(turnId);
      if (!messageEntry) {
        if (!buffers.some((buffer) => buffer?.isStreaming)) gap();
        continue;
      }
      const text = messageEntry.message.parts
        .filter((p) => p.kind === "text")
        .map((p) => p.text)
        .join("");
      const last = ranges.at(-1)!;
      const exact = ranges.every(
        (r, i) =>
          r.start === (ranges[i - 1]?.end ?? 0) &&
          r.end <= text.length &&
          text.slice(r.start, r.end) === r.text,
      );
      const partial = last.end !== text.length;
      if (!exact || partial) {
        if (!messageEntry.message.isStreaming) gap();
        // Keep verified rows stable while the journal catches up. Only a
        // split message has arrival runs to carry the remaining native text.
        if (!exact || messageEntry.section === "whole") continue;
      }
      // No other event interrupted this turn. Its native parts already
      // interleave text and tools, including on hosts predating tool records.
      if (messageEntry.section === "whole" && requests.has(turnId)) continue;
      replaced.set(messageEntry.message, {
        end: last.end,
        sequence: last.sequence,
      });
      if (messageEntry.section === "whole") messageEntry.section = "progress";
      for (const r of ranges) {
        const arrivalKey = `dialogue:${r.sequence}`;
        ordered.set(arrivalKey, r.sequence);
        committedAnswers.push({
          ...messageEntry,
          key: arrivalKey,
          section: "answer",
          start: r.start,
          end: r.end,
        });
      }
    }
    if (replaced.size) {
      entries = entries
        .filter((entry) => {
          if (entry.kind !== "message" || entry.section !== "answer") return true;
          const prefix = replaced.get(entry.message);
          if (!prefix) return true;
          if ((entry.end ?? Infinity) <= prefix.end) return false;
          entry.start = Math.max(entry.start ?? 0, prefix.end);
          ordered.delete(entry.key);
          // A replay's observation time belongs to the page, not the words.
          // Only a live delta can supply a later arrival within this turn.
          const observed = entry.message.isStreaming
            ? (nativeAfter.get(entry.key) ?? positions.get(entry.key)?.afterHostSequence ?? 0)
            : 0;
          nativeAfter.set(entry.key, Math.max(prefix.sequence, observed));
          return true;
        })
        .concat(committedAnswers);
    }
    for (const output of inputs.outputs) {
      if (
        archivedOutput.has(outputIdentity(output.conversationId, output.epoch, output.outputId)) &&
        !output.unsavedGenerated
      )
        continue;
      const generated = output.unsavedGenerated ?? output.generated;
      if (!generated) continue;
      // A tail is identified by its actual source offset, never qualifier state.
      const key = JSON.stringify([
        "speech",
        output.conversationId,
        output.epoch,
        output.outputId,
        output.unsavedGenerated ? output.generated.length : 0,
      ]);
      ownRuns.add(key);
      for (const run of segments(key, generated, sessionId, undefined, observedThrough)) {
        entries.push({
          key: run.key,
          sessionId,
          kind: "speech",
          restored: !output.unsavedGenerated && isRestoredConversationOutput(output),
          output: {
            ...output,
            generated: generated.slice(run.start, run.end),
            ...(output.unsavedGenerated
              ? { playback: "unknown" as const, unsaved: true as const, orderUnknown: false }
              : {}),
          },
        });
      }
    }
    // Preserve actual fragment identities before projection. Provider intervals
    // and equal text never determine order or captured-input ownership.
    const empty: ConversationRecognition[] = [];
    for (const fragment of inputs.recognition) {
      const key = recognitionIdentity(fragment);
      if (archivedRecognition.has(key)) continue;
      position(key, undefined, observedThrough);
      if (!fragment.text && !fragment.moved) {
        empty.push(fragment);
        continue;
      }
      entries.push({ kind: "recognition", key, sessionId, fragments: [fragment] });
    }
    entries.push(...inputs.boundaries, ...inputs.coverages);
    const rank = (key: string): readonly number[] => {
      const durable = ordered.get(key);
      if (durable !== undefined) return [durable, 0, 0];
      const at = position(replayParents.get(key) ?? key),
        anchor =
          nativeAfter.get(key) ?? positions.get(replayParents.get(key) ?? key)?.afterHostSequence;
      return anchor === undefined ? [-1, 0, at] : [anchor, 1, at];
    };
    const compareRanks = (x: readonly number[], y: readonly number[]) =>
      x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!;
    const compareKeys = (a: string, b: string) => compareRanks(rank(a), rank(b));
    // Each entry's rank once, in source order: a key first ranked here (a
    // history notice) takes its arrival now, even when it is alone.
    const ranked: { entry: TranscriptEntry; rank: readonly number[] }[] = [];
    // Unwitnessed native text can straddle a journaled call. Split it at
    // the native offset and keep each piece between its adjacent calls.
    const cursors = new Map<ChatMessage, number>();
    for (const entry of entries) {
      const observed = rank(entry.key);
      const boundaries = entry.kind === "message" ? cuts.get(entry.message) : undefined;
      if (
        entry.kind !== "message" ||
        entry.section !== "answer" ||
        !boundaries ||
        entry.key.startsWith("dialogue:")
      ) {
        ranked.push({ entry, rank: observed });
        continue;
      }
      let index = cursors.get(entry.message) ?? 0;
      let start = entry.start!;
      while (start < entry.end!) {
        while (index < boundaries.length && boundaries[index]!.offset <= start) index++;
        const before = boundaries[index];
        const after = boundaries[index - 1];
        const end = Math.min(entry.end!, before?.offset ?? Infinity);
        const key = start === entry.start ? entry.key : JSON.stringify([entry.key, start]);
        const slot =
          after && observed[0]! <= after.sequence
            ? [after.sequence, 1, 0]
            : before && observed[0]! >= before.sequence
              ? [before.sequence, -1, 0]
              : observed;
        ranked.push({ entry: { ...entry, start, end, key }, rank: slot });
        start = end;
      }
      cursors.set(entry.message, index);
    }
    // A plain native transcript already has a total order. Reused display
    // keys must not override a corrected history or a draft adoption.
    if (!entries.every((e) => e.kind === "message" && e.section === "whole"))
      ranked.sort((a, b) => compareRanks(a.rank, b.rank));
    for (const [index, { entry }] of ranked.entries()) entries[index] = entry;
    entries = placeNativeTools(entries);
    const stream = (f: ConversationRecognition) =>
      JSON.stringify([
        f.conversationId,
        f.epoch,
        f.kind,
        f.kind === "input_fragment" ? f.utteranceId : null,
        !!f.unsaved,
      ]);
    const grouped: TranscriptEntry[] = [];
    const members = new Map<TranscriptEntry, Map<string, number>>();
    for (const entry of entries) {
      const tail = grouped.at(-1);
      if (
        entry.kind === "recognition" &&
        tail?.kind === "recognition" &&
        stream(entry.fragments[0]!) === stream(tail.fragments[0]!)
      ) {
        const offsets = members.get(tail)!;
        offsets.set(entry.key, tail.fragments.length);
        tail.textOffsets = offsets;
        tail.fragments.push(...entry.fragments);
      } else if (
        entry.kind === "speech" &&
        tail?.kind === "speech" &&
        entry.output.conversationId === tail.output.conversationId &&
        entry.output.epoch === tail.output.epoch &&
        entry.output.outputId === tail.output.outputId &&
        entry.restored === tail.restored &&
        entry.output.unsaved === tail.output.unsaved
      ) {
        const offsets = members.get(tail)!;
        offsets.set(entry.key, tail.output.generated.length);
        tail.textOffsets = offsets;
        tail.output = { ...tail.output, generated: tail.output.generated + entry.output.generated };
      } else if (
        entry.kind === "message" &&
        entry.section === "answer" &&
        tail?.kind === "message" &&
        tail.section === "answer" &&
        entry.message === tail.message &&
        tail.end === entry.start
      ) {
        tail.end = entry.end;
        members.get(tail)!.set(entry.key, 0);
      } else {
        grouped.push(entry);
        members.set(entry, new Map([[entry.key, 0]]));
      }
    }
    for (const { fragment, sequence } of emptyArchive) {
      const own = grouped.findLast(
        (e) =>
          e.kind === "recognition" &&
          stream(e.fragments[0]!) === stream(fragment) &&
          (ordered.get(e.key) ?? Infinity) < sequence,
      );
      if (own?.kind === "recognition") own.fragments.push(fragment);
    }
    // Finish-only evidence belongs in details, never an empty speech bubble or
    // a new arrival slot. Keep it with the most recent retained matching source.
    for (const fragment of empty) {
      const own = grouped.findLast(
        (e) =>
          e.kind === "recognition" &&
          stream(e.fragments[0]!) === stream(fragment) &&
          position(e.key) < position(recognitionIdentity(fragment)),
      );
      if (own?.kind === "recognition") own.fragments.push(fragment);
    }
    for (const entry of grouped)
      if (entry.kind === "recognition")
        entry.fragments.sort((a, b) => compareKeys(recognitionIdentity(a), recognitionIdentity(b)));
    // One tag per interrupted reply, on its last drawn segment.
    const tagged = new Set<string>();
    const ended = new Set<ChatMessage>();
    for (let i = grouped.length - 1; i >= 0; i--) {
      const entry = grouped[i]!;
      if (
        entry.kind === "message" &&
        entry.section !== "tool-start" &&
        (entry.message.failure || entry.message.runtimeNotice) &&
        !ended.has(entry.message)
      ) {
        entry.terminal = true;
        ended.add(entry.message);
      }
      if (entry.kind !== "speech") continue;
      const id = outputIdentity(
        entry.output.conversationId,
        entry.output.epoch,
        entry.output.outputId,
      );
      if (interrupted.has(id) && !tagged.has(id)) {
        tagged.add(id);
        entry.cutOff = true;
      }
    }
    // A page can prepend members of a contiguous blurb. Keep an existing
    // canonical member as its DOM key while that exact source still survives.
    // Membership comes only from this projection; it creates no extra order.
    // Every source key stays live, the member whose key gives way to a canonical one too:
    // dropping its arrival would re-rank it as new the next time the session is projected.
    const keys = new Set(entries.map((e) => e.key));
    for (const fragment of empty) keys.add(recognitionIdentity(fragment));
    const previous = new Map(previousEntries.map((entry, index) => [entry.key, { entry, index }]));
    for (const entry of grouped) {
      let surviving: { entry: TranscriptEntry; index: number } | undefined;
      for (const key of members.get(entry)!.keys()) {
        const old = previous.get(key);
        if (
          old &&
          old.entry.kind === entry.kind &&
          old.entry.sessionId === entry.sessionId &&
          (!surviving || old.index < surviving.index)
        )
          surviving = old;
      }
      if (surviving) entry.key = surviving.entry.key;
    }
    const last = entries.at(-1);
    if (last) latest.set(sessionId, last.key);
    else latest.delete(sessionId);
    return { entries: grouped, keys, runs: ownRuns, messages: ownMessages };
  };

  let sessions = new Map<SessionKey, Projection>();
  let parts = new Map<SessionKey, VoiceInputs>();
  let voiceRead: unknown[] = [];
  let voiceStale = true;
  /** Sessions whose arrival state changed outside a projection (a local voice boundary). */
  const dirty = new Set<SessionKey>();
  const hold = (p: Projection) => {
    livePositions.hold(p.keys);
    liveRuns.hold(p.runs);
    liveMessages.hold(p.messages);
  };
  const release = (p: Projection) => {
    livePositions.release(p.keys);
    liveRuns.release(p.runs);
    liveMessages.release(p.messages);
  };
  const sync = () => {
    const s = chat.getState();
    const v = voice.getState();
    const read = [
      v.profile,
      v.recognition,
      v.outputs,
      v.active,
      v.sessionId,
      v.dialogue,
      v.dialogueRestoredThrough,
    ];
    if (voiceStale || !sameItems(read, voiceRead)) {
      parts = partition(v);
      voiceRead = read;
      voiceStale = false;
    }
    const sources = new Map<SessionKey, SessionBuffer[]>();
    const source = (sessionId: SessionKey, buffer: SessionBuffer) => {
      const own = sources.get(sessionId);
      if (own) own.push(buffer);
      else sources.set(sessionId, [buffer]);
    };
    for (const [sessionId, buffer] of Object.entries(s.buffers)) source(sessionId, buffer);
    for (const [sessionId, buffer] of Object.entries(s.detachedDrafts)) source(sessionId, buffer);
    source(null, s.draft);
    for (const sessionId of parts.keys()) if (!sources.has(sessionId)) sources.set(sessionId, []);
    const next = new Map<SessionKey, Projection>();
    let replaying = false;
    for (const [sessionId, buffers] of sources) {
      if (buffers.some((buffer) => buffer?.replay)) replaying = true;
      const inputs = parts.get(sessionId) ?? NO_VOICE;
      const speaking = v.active && v.sessionId === sessionId;
      const owner = speaking && !!v.profile?.historyOwnerId;
      const old = sessions.get(sessionId);
      if (
        old &&
        !dirty.has(sessionId) &&
        old.speaking === speaking &&
        old.owner === owner &&
        (old.voice === inputs || sameItems(old.voice.signature, inputs.signature)) &&
        old.buffers.length === buffers.length &&
        buffers.every(
          (buffer, index) =>
            buffer?.messages === old.buffers[index]?.messages &&
            buffer?.isStreaming === old.buffers[index]?.isStreaming,
        )
      ) {
        old.voice = inputs;
        old.buffers = buffers;
        next.set(sessionId, old);
        continue;
      }
      // Fast-path for plain streaming text deltas: when no voice inputs exist
      // and only the last non-split message object changed in-place, reuse the
      // entire prior entry prefix verbatim instead of re-projecting all turns.
      const hasDialogueRecords =
        sessionId !== null && (v.dialogue[sessionId]?.records.length ?? 0) > 0;
      if (
        old &&
        !dirty.has(sessionId) &&
        !hasDialogueRecords &&
        !speaking &&
        !old.speaking &&
        !owner &&
        !old.owner &&
        inputs === NO_VOICE &&
        old.voice === NO_VOICE &&
        buffers.length === 1 &&
        old.buffers.length === 1 &&
        buffers[0]?.isStreaming === old.buffers[0]?.isStreaming
      ) {
        const prevMsgs = old.buffers[0]?.messages;
        const currMsgs = buffers[0]?.messages;
        if (
          prevMsgs &&
          currMsgs &&
          prevMsgs.length === currMsgs.length &&
          currMsgs.length > 0 &&
          old.entries.length > 0
        ) {
          const lastIdx = currMsgs.length - 1;
          const prevLast = prevMsgs[lastIdx]!;
          const currLast = currMsgs[lastIdx]!;
          const lastEntryIdx = old.entries.length - 1;
          const lastEntry = old.entries[lastEntryIdx]!;
          if (
            lastEntry.kind === "message" &&
            lastEntry.section === "whole" &&
            lastEntry.index === lastIdx &&
            lastEntry.message === prevLast &&
            prevLast.id === currLast.id &&
            prevLast.role === currLast.role &&
            prevLast.source === currLast.source &&
            prevLast.turnId === currLast.turnId &&
            prevLast.streamTurnId === currLast.streamTurnId &&
            prevLast.isStreaming === currLast.isStreaming &&
            !prevLast.failure &&
            !currLast.failure &&
            !prevLast.runtimeNotice &&
            !currLast.runtimeNotice &&
            prevLast.toolCalls.length === 0 &&
            currLast.toolCalls.length === 0 &&
            !split.has(currLast.id)
          ) {
            let prefixUnchanged = true;
            for (let i = 0; i < lastIdx; i++) {
              if (prevMsgs[i] !== currMsgs[i]) {
                prefixUnchanged = false;
                break;
              }
            }
            if (prefixUnchanged) {
              const nextEntries = old.entries.slice();
              nextEntries[lastEntryIdx] = { ...lastEntry, message: currLast };
              const projection: Projection = {
                buffers,
                speaking,
                owner,
                voice: inputs,
                entries: nextEntries,
                keys: old.keys,
                runs: old.runs,
                messages: old.messages,
              };
              next.set(sessionId, projection);
              continue;
            }
          }
        }
      }
      const projection: Projection = {
        buffers,
        speaking,
        owner,
        voice: inputs,
        ...project(sessionId, buffers, inputs, v, old?.entries ?? NO_ENTRIES),
      };
      hold(projection);
      if (old) release(old);
      next.set(sessionId, projection);
    }
    for (const [sessionId, old] of sessions)
      if (!next.has(sessionId)) {
        release(old);
        latest.delete(sessionId);
      }
    sessions = next;
    dirty.clear();
    // Preserve positions across partial history chunks, but do not retain the
    // identities of evicted sessions/outputs for the lifetime of a mounted app.
    if (!replaying) {
      livePositions.sweep();
      liveRuns.sweep();
      liveMessages.sweep();
    }
    const published = state.getState().sessions;
    const bySession = new Map<SessionKey, TranscriptEntry[]>();
    for (const [sessionId, projection] of sessions)
      if (projection.entries.length) bySession.set(sessionId, projection.entries);
    if (
      bySession.size === published.size &&
      sameItems([...bySession.keys()], [...published.keys()]) &&
      [...bySession].every(([sessionId, entries]) => published.get(sessionId) === entries)
    )
      return;
    state.setState({ entries: [...bySession.values()].flat(), sessions: bySession });
  };
  // Changes in selection, timers and microphone state need no transcript scan.
  const stopChat = chat.subscribe((next, old) => {
    if (
      next.buffers !== old.buffers ||
      next.draft !== old.draft ||
      next.detachedDrafts !== old.detachedDrafts
    )
      sync();
  });
  const stopVoice = voice.subscribe((next, old) => {
    // A local end is not drawn: the host's retained end (#3729) is the divider.
    if (
      old.profile &&
      old.active &&
      next.active &&
      next.profile &&
      next.profile.conversationId === old.profile.conversationId &&
      next.profile.epoch > old.profile.epoch
    ) {
      const profile = next.profile;
      const key = JSON.stringify([
        "voice-boundary",
        profile.conversationId,
        profile.epoch,
        sequence,
      ]);
      position(key, undefined, parts.get(next.sessionId)?.archive.at(-1)?.record.sequence);
      latest.set(next.sessionId, key);
      dirty.add(next.sessionId);
      voiceStale = true;
      boundaries.set(key, {
        kind: "voice-boundary",
        key,
        sessionId: next.sessionId,
        conversationId: profile.conversationId,
        epoch: profile.epoch,
        label: "Voice reconnected",
      });
    }
    // The coverage notice opens the live section once its conversation reports it.
    const coverage = next.active ? next.profile?.historyCoverage : undefined;
    if (
      next.profile &&
      coverage &&
      ((coverage.includedMessages ?? 0) > 0 || coverage.state !== "complete") &&
      !coverages.has(JSON.stringify(["voice-coverage", next.profile.conversationId]))
    ) {
      const key = JSON.stringify(["voice-coverage", next.profile.conversationId]);
      position(key, undefined, parts.get(next.sessionId)?.archive.at(-1)?.record.sequence);
      latest.set(next.sessionId, key);
      dirty.add(next.sessionId);
      voiceStale = true;
      coverages.set(key, {
        kind: "voice-coverage",
        key,
        sessionId: next.sessionId,
        conversationId: next.profile.conversationId,
        coverage,
      });
    }
    if (
      next.profile !== old.profile ||
      next.recognition !== old.recognition ||
      next.outputs !== old.outputs ||
      next.active !== old.active ||
      next.sessionId !== old.sessionId ||
      next.dialogue !== old.dialogue
    )
      sync();
  });
  sync();
  return {
    state,
    dispose() {
      stopChat();
      stopVoice();
      positions.clear();
      boundaries.clear();
      coverages.clear();
      runs.clear();
      split.clear();
      latest.clear();
      textBefore.clear();
      messageKeys.clear();
      livePositions.clear();
      liveRuns.clear();
      liveMessages.clear();
      sessions = new Map();
      parts = new Map();
      state.setState({ entries: [], sessions: new Map() });
    },
  };
}

// Match against the complete turn before projecting individual tool cards.
// A reused ID or a legacy positional exchange must have exactly one owner.
const askOwners = new WeakMap<ChatMessage, Map<AskUserExchange, number>>();
function projectedExchanges(entry: MessageEntry) {
  const m = entry.message;
  if (!m.askUserExchanges || entry.section === "tool-start") return undefined;
  let owners = askOwners.get(m);
  if (!owners) {
    owners = new Map();
    const { byPart } = matchAskExchanges(m.parts, m.toolCalls, m.askUserExchanges);
    for (const [index, exchange] of byPart) {
      const part = m.parts[index];
      if (part?.kind === "tool") owners.set(exchange, part.toolIndex);
    }
    askOwners.set(m, owners);
  }
  return m.askUserExchanges.filter((exchange) => {
    const index = owners.get(exchange);
    return entry.section === "tool"
      ? entry.toolIndex === index
      : index === undefined || !entry.positionedTools?.includes(index);
  });
}

/** Data-only display projections. Text ordinals stay intact for classified blocks. */
function projectTranscriptMessage(
  entry: Extract<TranscriptEntry, { kind: "message" }>,
): ChatMessage {
  const m = entry.message;
  if (entry.section === "whole") return m;
  const terminal = entry.terminal ? {} : { failure: undefined, runtimeNotice: undefined };
  if (entry.section === "tool" || entry.section === "tool-start") {
    return {
      ...m,
      content: "",
      thinking: undefined,
      parts: m.parts.filter((p) => p.kind === "tool" && p.toolIndex === entry.toolIndex),
      blocks: undefined,
      journal: undefined,
      journalLive: undefined,
      ...terminal,
      retry: undefined,
      askUserExchanges: projectedExchanges(entry),
    };
  }
  if (entry.section === "answer") {
    const start = entry.start ?? 0,
      end = entry.end ?? Infinity;
    const parts = m.parts.filter((p) => p.kind === "text");
    const offsets: number[] = [];
    let offset = 0;
    for (const part of parts) {
      if (!isCutNotice(part)) offsets.push(offset);
      offset += part.text.length;
    }
    // Keep full source syntax and original block coordinates. Rendering selects
    // the arrival range after parsing, and assigns an indivisible block once.
    const blocks = m.blocks?.filter((block) => {
      const at = offsets[block.partIndex];
      return at !== undefined && at + block.start >= start && at + block.start < end;
    });
    return {
      ...m,
      parts,
      content: parts.map((p) => p.text).join(""),
      blocks,
      thinking: undefined,
      toolCalls: m.toolCalls,
      askUserExchanges: undefined,
      journal: undefined,
      journalLive: undefined,
      ...terminal,
      retry: undefined,
    };
  }
  const parts = m.parts.filter(
    (p) =>
      p.kind !== "text" && (p.kind !== "tool" || !entry.positionedTools?.includes(p.toolIndex)),
  );
  return {
    ...m,
    content: "",
    parts,
    ...terminal,
    isStreaming: entry.positionedTools?.length && !parts.length && !m.retry ? false : m.isStreaming,
    askUserExchanges: projectedExchanges(entry),
    blocks: undefined,
  };
}

const projections = new WeakMap<ChatMessage, Map<string, ChatMessage>>();
/** Keep memoized message bubbles stable when only another arrival changes. */
export function transcriptMessage(
  entry: Extract<TranscriptEntry, { kind: "message" }>,
): ChatMessage {
  if (entry.section === "whole") return entry.message;
  let own = projections.get(entry.message);
  if (!own) {
    own = new Map();
    projections.set(entry.message, own);
  }
  const key = `${entry.section}:${entry.start}:${entry.end}:${entry.toolIndex}:${entry.positionedTools}:${entry.terminal}`;
  let projected = own.get(key);
  if (!projected) {
    projected = projectTranscriptMessage(entry);
    own.set(key, projected);
  }
  return projected;
}

// Concrete display state is private to the chat store's root, not a new public
// connection API or a persisted transcript schema.
const timelines = new WeakMap<StoreApi<ChatState>, ReturnType<typeof createTranscriptTimeline>>();
export function transcriptTimelineFor(chat: StoreApi<ChatState>) {
  const timeline = timelines.get(chat);
  if (!timeline) throw new Error("Transcript timeline is not attached");
  return timeline;
}
export function attachTranscriptTimeline(
  chat: StoreApi<ChatState>,
  voice: StoreApi<ConversationClientState>,
) {
  const timeline = createTranscriptTimeline(chat, voice);
  timelines.set(chat, timeline);
  return {
    dispose() {
      timeline.dispose();
    },
  };
}

export interface TranscriptRange {
  start: number;
  end: number;
  blocks?: ChatMessage["blocks"];
  /** Complete current answer for semantic actions; projections are display only. */
  source: ChatMessage;
}
const displayRanges = new WeakMap<ChatMessage, Map<string, TranscriptRange>>();
/** Stable private props preserve the message bubble's memoization contract. */
export function transcriptRange(entry: TranscriptEntry): TranscriptRange | undefined {
  if (entry.kind !== "message" || entry.section !== "answer") return;
  let own = displayRanges.get(entry.message);
  if (!own) {
    own = new Map();
    displayRanges.set(entry.message, own);
  }
  const key = `${entry.start}:${entry.end}`;
  let range = own.get(key);
  if (!range) {
    range = {
      start: entry.start ?? 0,
      end: entry.end ?? Infinity,
      blocks: entry.message.blocks,
      source: entry.message,
    };
    own.set(key, range);
  }
  return range;
}
