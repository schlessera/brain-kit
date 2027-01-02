import {
  GOOGLE_NOTE_BODY_SCHEMA,
  GOOGLE_READ_APPROVAL_SCHEMA,
  GOOGLE_TRAINING_WARNING_SCHEMA,
} from "@schlessera/brain-ui-sdk/tool-contracts";
/**
 * Approvals (#1361, #4966, #3595, #4967): tool-permission cards, the open
 * chat's network approval stack (with in-place revision updates and host-owned
 * terminal receipts), active session network grants, and restored-card closure.
 */
import {
  countNetworkTurnEntry,
  type NetworkTurnEntry,
} from "@schlessera/brain-ui-sdk/internal/client";
import type { NetworkApprovalOffer, ServerToolResolution } from "@schlessera/brain-ui-sdk/protocol";
import { POLICY_CHANGE_REVIEW_SCHEMA } from "@schlessera/brain-ui-sdk/tool-contracts";
import type {
  ChatKey,
  ChatMessage,
  ChatState,
  NetworkApprovalReceipt,
  NetworkTurns,
  PendingNetworkApproval,
  SessionChat,
  ToolCall,
} from "../chat-state.js";
import { sameSavedInput } from "../../lib/clipped-input.js";
import { savedCallMatches } from "../../lib/saved-input.js";
import {
  changeOpenApprovals,
  insertRequestShell,
  isOpenApproval,
  settleOlderReply,
  requestReplyIndex,
  toolTurnAt,
  separateOpenApprovals,
  withCalls,
} from "./turn-reply.js";
import {
  callTurn,
  findRequest,
  findTool,
  receiptTurn,
  requestIdentity,
  withoutToolIdentity,
} from "./tool-identity.js";
import { isLaterTurn, type ChatSliceContext } from "./buffers.js";

type ApprovalsSliceSlice = Pick<
  ChatState,
  | "networkGrants"
  | "setNetworkGrants"
  | "setNetworkTurns"
  | "setNetworkTurnOpen"
  | "addCalendarAnswer"
  | "addGoogleReadAnswer"
  | "googleReadGrants"
  | "setGoogleReadGrants"
  | "markGoogleReadGrantsUnverified"
  | "noteGoogleGrantCallResult"
  | "markGoogleReadGrant"
  | "markNetworkApprovalSending"
  | "resetNetworkApprovalSending"
  | "setNetworkRule"
  | "applyNetworkRuleReview"
  | "applyToolResolution"
  | "requestToolApproval"
  | "applyVoicePermission"
  | "resolveToolApproval"
  | "markApprovalUnbound"
  | "closeRestoredApprovals"
  | "reopenRestoredApprovals"
  | "revokeRestoredApprovals"
>;

/**
 * How a Google read card closed without an answer from this screen (#5208):
 * a decision elsewhere, an expiry nobody answered, or an outcome the host
 * does not know.
 */
function googleClosure(
  outcome: ServerToolResolution["outcome"],
): "answered" | "expired" | "unlisted" {
  return outcome === "granted" || outcome === "denied"
    ? "answered"
    : outcome === "expired"
      ? "expired"
      : "unlisted";
}

/** Human-readable short origin label (distinguishes non-default ports & CONNECT tunnels). */
export function formatNetworkOriginLabel(
  origin: string | undefined,
  network: NetworkApprovalOffer | undefined,
  input: Record<string, unknown>,
): string {
  if (network) {
    const defaultPort =
      (network.scheme === "http" && network.port === 80) ||
      ((network.scheme === "https" || network.scheme === "connect") && network.port === 443);
    const hostPort = defaultPort ? network.host : `${network.host}:${network.port}`;
    return network.transport === "connect" && !network.managedReference
      ? `${hostPort} · tunnel`
      : hostPort;
  }
  if (typeof input.host === "string" && input.host.length > 0) {
    const port = typeof input.port === "number" ? input.port : undefined;
    return port && port !== 80 && port !== 443 ? `${input.host}:${port}` : input.host;
  }
  return origin ?? "network";
}

function receiptFromResolution(
  msg: ServerToolResolution,
  existing: Pick<NetworkApprovalReceipt, "origin" | "originLabel" | "turnId" | "host"> | undefined,
  nextId: () => string,
): NetworkApprovalReceipt {
  const origin = existing?.origin ?? msg.toolUseId;
  const originLabel = existing?.originLabel ?? msg.reason?.match(/for ([^\s]+)/)?.[1] ?? "network";
  let state: NetworkApprovalReceipt["state"];
  let reason = msg.reason;
  if (msg.outcome === "granted") {
    state = "granted";
  } else if (msg.outcome === "unknown") {
    state = "unknown";
    reason = "This request had already closed — nothing ran";
  } else if (msg.outcome === "denied") {
    state = "denied";
    reason = msg.reason || `Denied · ${originLabel}`;
  } else if (msg.expiryCause === "operation_cancelled") {
    state = "withdrawn";
    reason = `Withdrawn · ${originLabel} stopped waiting`;
  } else {
    state = "expired";
    reason = msg.reason || `Expired · ${originLabel} · chat turn ended`;
  }
  // The host as reported, never one read out of a label or a reason (#6570).
  const host = msg.host ?? existing?.host;
  return {
    id: nextId(),
    toolUseId: msg.toolUseId,
    ...(host ? { host } : {}),
    ...((msg.turnId ?? existing?.turnId) ? { turnId: msg.turnId ?? existing?.turnId } : {}),
    origin,
    originLabel,
    state,
    ...(msg.networkScope
      ? { scope: msg.networkScope }
      : msg.outcome === "granted"
        ? { scope: "legacy" as const }
        : {}),
    ...(msg.grantedByGrant ? { grantedByGrant: true } : {}),
    ...(reason ? { reason } : {}),
    at: Date.now(),
  };
}

function appendReceipt(
  current: readonly NetworkApprovalReceipt[] | undefined,
  receipt: NetworkApprovalReceipt,
): NetworkApprovalReceipt[] {
  const list = [...(current ?? [])];
  const idx = list.findIndex((r) => r.toolUseId === receipt.toolUseId);
  if (idx >= 0) {
    // Idempotent upgrade: e.g., provisional expired replaced by terminal expired with cause/reason.
    list[idx] = { ...list[idx]!, ...receipt, id: list[idx]!.id };
    return list;
  }
  return [...list.slice(-99), receipt];
}

const cardHost = (item: PendingNetworkApproval): string | undefined =>
  item.network?.host ?? (typeof item.input.host === "string" ? item.input.host : undefined);

const NO_NETWORK_TURNS: NetworkTurns = { host: {}, live: {}, open: {} };

const receiptEntry = (receipt: NetworkApprovalReceipt): NetworkTurnEntry =>
  receipt.state === "granted"
    ? {
        allowedBy: receipt.scope && receipt.scope !== "legacy" ? receipt.scope : "unscoped",
        host: receipt.host,
      }
    : { outcome: receipt.state, host: receipt.host };

/** `chat`'s live counts with `receipt` in them, in place of `replaced` when it corrects one. */
function countReceipt(
  chat: SessionChat,
  receipt: NetworkApprovalReceipt,
  replaced?: NetworkApprovalReceipt,
): NetworkTurns {
  const turns = chat.networkTurns ?? NO_NETWORK_TURNS;
  const live = { ...turns.live };
  const count = (item: NetworkApprovalReceipt, delta: 1 | -1) => {
    const turnId = item.turnId ?? "";
    const tally = live[turnId] ?? { turnId, sites: [], exceptions: [] };
    live[turnId] = countNetworkTurnEntry(tally, receiptEntry(item), delta);
  };
  // Added before the other is taken away, so a site the list already names keeps its place.
  count(receipt, 1);
  if (replaced) count(replaced, -1);
  return { ...turns, live };
}

/** A card's outcome joins the chat's receipts and its turn's count; a later word on it corrects both. */
function settleReceipt(
  chat: SessionChat,
  receipt: NetworkApprovalReceipt,
): Pick<SessionChat, "networkReceipts" | "networkTurns"> {
  const sameCard = (r: NetworkApprovalReceipt) => r.toolUseId === receipt.toolUseId;
  const replaced = chat.networkReceipts?.find(sameCard);
  const networkReceipts = appendReceipt(chat.networkReceipts, receipt);
  return {
    networkReceipts,
    networkTurns: countReceipt(chat, networkReceipts.find(sameCard)!, replaced),
  };
}

/** The answered Google read records a chat keeps: the host's own replay bound (`GOOGLE_READ_ANSWER_REPLAY_LIMIT`). */
const GOOGLE_READ_ANSWERS_KEPT = 500;
const NO_GOOGLE_READ_GRANTS = {
  grants: null,
  verified: false,
  ending: [],
  ended: [],
} as const satisfies ChatState["googleReadGrants"][string];

/**
 * The card still takes a decision: it is pending, and no restored-card
 * closure (#1072) has made it read-only.
 */
export function awaitsDecision(tool: ToolCall): boolean {
  return (
    tool.status === "pending_approval" &&
    !tool.readOnly &&
    (!tool.voicePermission || tool.voicePermission.phase === "pending")
  );
}

export function createApprovalsSlice(
  ctx: ChatSliceContext,
  blocked?: (key: string) => boolean,
): ApprovalsSliceSlice {
  const { set, get, nextId, mutateBuffer } = ctx;

  function updateTool(
    chat: SessionChat,
    at: number,
    index: number,
    change: (tool: ToolCall) => ToolCall,
  ) {
    const row = chat.messages[at]!;
    const previous = row.toolCalls[index]!;
    const next = change(previous);
    if (previous === next) return {};
    const toolCalls = row.toolCalls.with(index, next);
    return { messages: ctx.replaceMessage(chat, at, { ...row, toolCalls }) };
  }

  // Mirror the first actionable match selected by currentApproval and
  // askForTurn. During rollover even a single row can contain a reused ID.
  function updatePending(key: ChatKey, id: string, change: (tool: ToolCall) => ToolCall) {
    mutateBuffer(key, (chat) => {
      for (const [at, row] of chat.messages.entries()) {
        const index = row.toolCalls.findIndex((tool) => tool.id === id && awaitsDecision(tool));
        if (index < 0) continue;
        return updateTool(chat, at, index, change);
      }
      return {};
    });
  }

  return {
    networkGrants: {},
    setNetworkGrants: (sessionId, grants) =>
      set((state) => ({
        networkGrants: blocked?.(sessionId)
          ? state.networkGrants
          : { ...state.networkGrants, [sessionId]: grants },
      })),
    setNetworkTurns: (sessionId, tallies) =>
      mutateBuffer(sessionId, (chat) => {
        const turns = chat.networkTurns ?? NO_NETWORK_TURNS;
        const host = { ...turns.host };
        for (const tally of tallies) host[tally.turnId] = tally;
        return { networkTurns: { ...turns, host } };
      }),
    setNetworkTurnOpen: (key, turnId, open) =>
      mutateBuffer(key, (chat) => {
        const turns = chat.networkTurns ?? NO_NETWORK_TURNS;
        const { [turnId]: _was, ...others } = turns.open;
        return {
          networkTurns: { ...turns, open: open ? { ...others, [turnId]: true } : others },
        };
      }),

    addCalendarAnswer: (key, answer) =>
      mutateBuffer(key, (chat) => {
        const list = chat.calendarReceipts ?? [];
        if (list.some((item) => item.id === answer.id)) return {};
        const next = [...list, answer]
          .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .slice(-GOOGLE_READ_ANSWERS_KEPT);
        return next.includes(answer) ? { calendarReceipts: next } : {};
      }),
    // Once per record id: live delivery and every resume replay carry the same
    // id (#4207). The host replays at most its newest 500 per chat; so does this.
    // A record the host later marks withheld (#5576), because its answer never
    // left, comes again under its id and takes its place; nothing unmarks one.
    addGoogleReadAnswer: (key, answer) =>
      mutateBuffer(key, (chat) => {
        const list = chat.googleReadAnswers ?? [];
        const kept = list.findIndex((item) => item.id === answer.id);
        if (kept !== -1) {
          if (!answer.withheld || list[kept]!.withheld) return {};
          return { googleReadAnswers: list.map((item, i) => (i === kept ? answer : item)) };
        }
        const next = [...list, answer]
          .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .slice(-GOOGLE_READ_ANSWERS_KEPT);
        // A replayed record older than every kept one changes nothing, so a new array means a new record.
        return next.includes(answer) ? { googleReadAnswers: next } : {};
      }),
    googleReadGrants: {},
    setGoogleReadGrants: (sessionId, grants) =>
      set((state) => {
        if (blocked?.(sessionId)) return state;
        const current = state.googleReadGrants[sessionId] ?? NO_GOOGLE_READ_GRANTS;
        // An ended grant is never listed live again, even by a list that was on its way before the end.
        const ended = new Set(current.ended.map((row) => row.id));
        return {
          googleReadGrants: {
            ...state.googleReadGrants,
            [sessionId]: {
              ...current,
              verified: true,
              grants: grants.filter((g) => !ended.has(g.id)),
            },
          },
        };
      }),
    // A subagent's step is not a flat tool call, so its result changes no
    // message: it is kept here, once, only when it settles the call that
    // caused a card answered "Allow for this session" (#5288's source id).
    // No cap: an id is kept only for such a card's cause, so the chat's own
    // answered cards bound the list (one id per card at most), and evicting
    // one would make a later cause look already seen.
    noteGoogleGrantCallResult: (key, toolUseId) =>
      mutateBuffer(key, (chat) => {
        if (chat.googleGrantCallsSettled?.includes(toolUseId)) return {};
        const calls = chat.messages.flatMap((m) => m.toolCalls);
        if (calls.some((t) => t.id === toolUseId)) return {};
        if (
          !calls.some(
            (t) =>
              t.approvalKind === "google" &&
              t.googleAnswer?.forSession &&
              (t.approvalSourceToolUseId ?? t.id) === toolUseId,
          )
        )
          return {};
        return { googleGrantCallsSettled: [...(chat.googleGrantCallsSettled ?? []), toolUseId] };
      }),
    markGoogleReadGrantsUnverified: (sessionId) =>
      set((state) => {
        if (blocked?.(sessionId)) return state;
        const current = state.googleReadGrants[sessionId] ?? NO_GOOGLE_READ_GRANTS;
        if (!current.verified) return state;
        return {
          googleReadGrants: {
            ...state.googleReadGrants,
            [sessionId]: { ...current, verified: false },
          },
        };
      }),
    markGoogleReadGrant: (sessionId, grantId, mark) =>
      set((state) => {
        if (mark === "unsettled" ? !state.googleReadGrants[sessionId] : blocked?.(sessionId))
          return state;
        const current = state.googleReadGrants[sessionId] ?? NO_GOOGLE_READ_GRANTS;
        const ending = current.ending.filter((id) => id !== grantId);
        if (mark === "ending") ending.push(grantId);
        let { grants, ended } = current;
        if (mark === "ended") {
          // A grant ended from a line before any list answered has no row: only its lines say so.
          const row = grants?.find((g) => g.id === grantId);
          if (!ended.some((r) => r.id === grantId))
            ended = [
              ...ended,
              row ?? {
                id: grantId,
                operation: null,
                grantedAt: 0,
                expiresAt: 0,
                answeredCount: 0,
                limit: 0,
              },
            ];
          grants = grants ? grants.filter((g) => g.id !== grantId) : grants;
        }
        return {
          googleReadGrants: {
            ...state.googleReadGrants,
            [sessionId]: {
              ...current,
              grants,
              ending,
              ended,
              ...(mark === "unsettled" ? { verified: false } : {}),
            },
          },
        };
      }),

    markNetworkApprovalSending: (key, toolUseId, scope) =>
      mutateBuffer(key, (chat) => {
        const list = chat.networkApprovals;
        if (!list?.some((item) => item.toolUseId === toolUseId)) return {};
        return {
          networkApprovals: list.map((item) =>
            item.toolUseId === toolUseId
              ? { ...item, sending: true, ...(scope ? { sendingScope: scope } : {}) }
              : item,
          ),
        };
      }),

    resetNetworkApprovalSending: (key, toolUseId) =>
      mutateBuffer(key, (chat) => {
        const list = chat.networkApprovals;
        if (!list?.some((item) => item.toolUseId === toolUseId && item.sending)) return {};
        return {
          networkApprovals: list.map((item) => {
            if (item.toolUseId !== toolUseId) return item;
            const { sending: _s, sendingScope: _sc, ...rest } = item;
            return rest;
          }),
        };
      }),

    setNetworkRule: (key, toolUseId, rule) =>
      mutateBuffer(key, (chat) => {
        const list = chat.networkApprovals;
        if (!list?.some((item) => item.toolUseId === toolUseId)) return {};
        return {
          networkApprovals: list.map((item) => {
            if (item.toolUseId !== toolUseId) return item;
            const { rule: _rule, ...rest } = item;
            return rule ? { ...rest, rule } : rest;
          }),
        };
      }),

    applyNetworkRuleReview: (msg) => {
      const state = get();
      const keys: ChatKey[] = [
        ...(state.activeSessionId ? [state.activeSessionId] : []),
        ...Object.keys(state.buffers).filter((k) => k !== state.activeSessionId),
        null,
      ];
      for (const key of keys) {
        const buf = key === null ? state.draft : state.buffers[key];
        const item = buf?.networkApprovals?.find((pending) => pending.toolUseId === msg.toolUseId);
        // Only a step this screen started is answered; a review nobody asked for here is dropped.
        // A refusal also closes a confirm the host found stale (#5687 review 6).
        if (
          !item ||
          !(
            item.rule?.state === "preparing" ||
            (item.rule?.state === "confirm" && msg.refused && !msg.review)
          )
        )
          continue;
        get().setNetworkRule(
          key,
          msg.toolUseId,
          msg.review
            ? { state: "confirm", review: msg.review }
            : { state: "refused", code: msg.refused?.code ?? "unavailable" },
        );
        return;
      }
    },

    applyToolResolution: (msg) => {
      const state = get();
      const candidateKeys: ChatKey[] =
        msg.sessionId !== undefined
          ? [msg.sessionId]
          : [
              ...(state.activeSessionId ? [state.activeSessionId] : []),
              ...Object.keys(state.buffers).filter((k) => k !== state.activeSessionId),
              null,
            ];
      let matchedKey: ChatKey | undefined;
      let matchedItem: PendingNetworkApproval | undefined;
      for (const k of candidateKeys) {
        const buf = k === null ? state.draft : state.buffers[k];
        const found = buf?.networkApprovals?.find((item) => item.toolUseId === msg.toolUseId);
        if (found) {
          matchedKey = k;
          matchedItem = found;
          break;
        }
      }
      if (matchedKey !== undefined && matchedItem) {
        const receipt = receiptFromResolution(
          msg,
          { ...matchedItem, host: cardHost(matchedItem) },
          nextId,
        );
        mutateBuffer(matchedKey, (chat) => ({
          networkApprovals: (chat.networkApprovals ?? []).filter(
            (item) => item.toolUseId !== msg.toolUseId,
          ),
          ...settleReceipt(chat, receipt),
        }));
        return;
      }
      // Idempotent upgrade of an already-recorded receipt (including draft buffers), preserving origin/originLabel (#4966 RC4).
      let existingReceiptKey: ChatKey | undefined;
      let existingReceipt: NetworkApprovalReceipt | undefined;
      for (const k of candidateKeys) {
        const buf = k === null ? state.draft : state.buffers[k];
        const found = buf?.networkReceipts?.find((r) => r.toolUseId === msg.toolUseId);
        if (found) {
          existingReceiptKey = k;
          existingReceipt = found;
          break;
        }
      }
      if (existingReceiptKey !== undefined && existingReceipt) {
        const receipt = receiptFromResolution(msg, existingReceipt, nextId);
        mutateBuffer(existingReceiptKey, (chat) => settleReceipt(chat, receipt));
        return;
      }
      // A connection a standing grant allowed, without a card: counted for its turn and not
      // listed, since a turn can make any number of them (#6570).
      if (msg.grantedByGrant) {
        const targetKey: ChatKey | undefined =
          msg.sessionId !== undefined
            ? msg.sessionId
            : (state.activeSessionId ?? (state.draft ? null : undefined));
        if (targetKey !== undefined) {
          const receipt = receiptFromResolution(msg, undefined, nextId);
          mutateBuffer(targetKey, (chat) => ({ networkTurns: countReceipt(chat, receipt) }));
          return;
        }
      }
      // Also settle ordinary tool cards if the host resolved them (e.g. expired/unknown) without a tool_result.
      // A Google read card answered here is reconciled too (#5208): an answer the host never took is not claimed.
      for (const k of candidateKeys) {
        const buf = k === null ? state.draft : state.buffers[k];
        if (!buf) continue;
        const call = findTool(buf.messages, msg.toolUseId, msg.turnId);
        if (!call || call === "stale") continue;
        const target = buf.messages[call.holder]!.toolCalls[call.index]!;
        if (!(
          target.status === "pending_approval" ||
          target.approvalSending ||
          (target.approvalKind === "google" && target.googleAnswer)
        ))
          continue;
        mutateBuffer(k, (chat) =>
          updateTool(chat, call.holder, call.index, (t) => {
            if (t.approvalKind === "google" && t.googleAnswer) {
              // An allowing answer chosen here that never left (#5604 item 9): the host's resolution comes again
              // marked, and the card's line says so. A denial is sent unchecked; nothing unmarks a card.
              if (
                msg.outcome === "granted" &&
                msg.withheld &&
                t.googleAnswer.choice !== "DENY_ONCE"
              )
                return { ...t, googleWithheld: { reason: msg.withheld.reason } };
              // A card choice reaches the host as an allow, so granted and denied both mean it was answered.
              if (msg.outcome === "granted" || msg.outcome === "denied") return t;
              const { googleAnswer: _dropped, ...rest } = t;
              return {
                ...rest,
                status: "denied" as const,
                googleClosed: googleClosure(msg.outcome),
              };
            }
            // A Google read card or one of Brain's own cards, the training warning (#5127) or the note card (#5126), live or
            // restored, closes in its own words; a recovery closure that already says more is kept.
            if (
              t.approvalKind === "google" &&
              (GOOGLE_READ_APPROVAL_SCHEMA.safeParse(t.input).success ||
                GOOGLE_TRAINING_WARNING_SCHEMA.safeParse(t.input).success ||
                GOOGLE_NOTE_BODY_SCHEMA.safeParse(t.input).success)
            ) {
              if (t.readOnly && t.readOnly !== "unlisted") return t;
              return {
                ...t,
                status: msg.outcome === "granted" ? ("approved" as const) : ("denied" as const),
                approvalSending: false,
                googleClosed: googleClosure(msg.outcome),
              };
            }
            // A restored card not answered from this page keeps its D52 §4 R3
            // closure semantics (`answered on another device` / `ended with the turn`).
            if (t.restored && !t.approvalSending) {
              if (t.readOnly && t.readOnly !== "unlisted") return t;
              const closure =
                msg.outcome === "granted" || msg.outcome === "denied"
                  ? ("answered" as const)
                  : ("ended" as const);
              return { ...t, readOnly: closure };
            }
            const nextStatus =
              msg.outcome === "granted" ? ("approved" as const) : ("denied" as const);
            return {
              ...t,
              status: nextStatus,
              approvalSending: false,
              ...(msg.outcome === "granted" ? { startedAt: Date.now() } : {}),
            };
          }),
        );
        break;
      }
    },

    requestToolApproval: (
      key,
      toolUseId,
      toolName,
      input,
      description,
      kind,
      rememberable,
      turnId,
      display,
      meta,
    ) =>
      mutateBuffer(key, (chat) => {
        // Network taint approval cards live in the open chat's pinned stack (#4967),
        // never creating synthetic `Network` rows in the transcript.
        const isNetworkStackCard = toolName === "Network" && Boolean(meta?.network || meta?.origin);
        if (isNetworkStackCard) {
          const now = Date.now();
          const list = [...(chat.networkApprovals ?? [])];
          const idx = list.findIndex((item) => item.toolUseId === toolUseId);
          const origin =
            meta?.origin ?? (typeof input.target === "string" ? input.target : toolUseId);
          const originLabel = formatNetworkOriginLabel(origin, meta?.network, input);
          if (idx >= 0) {
            const prev = list[idx]!;
            if (prev.readOnly && prev.readOnly !== "unlisted") return {};
            const revisionChanged = meta?.revision !== undefined && meta.revision !== prev.revision;
            const { sending: _s, sendingScope: _sc, readOnly: _ro, rule, ...basePrev } = prev;
            list[idx] = {
              ...basePrev,
              // A review asked for on a socket that dropped never arrives: the host's
              // redelivery (a reconnect) frees the choice again (#5687 review 3).
              ...(rule && rule.state !== "preparing" ? { rule } : {}),
              input,
              origin,
              originLabel,
              ...(description !== undefined ? { description } : {}),
              ...(turnId !== undefined ? { turnId } : {}),
              ...(meta?.revision !== undefined ? { revision: meta.revision } : {}),
              ...(meta?.network !== undefined ? { network: meta.network } : {}),
              updatedAt: revisionChanged ? now : prev.updatedAt,
              revisionCount: revisionChanged ? prev.revisionCount + 1 : prev.revisionCount,
            };
            return { networkApprovals: list };
          }
          const restored = !chat.isStreaming ? (true as const) : undefined;
          list.push({
            toolUseId,
            toolName,
            input,
            ...(description !== undefined ? { description } : {}),
            ...(turnId !== undefined ? { turnId } : {}),
            origin,
            originLabel,
            ...(meta?.revision !== undefined ? { revision: meta.revision } : {}),
            ...(meta?.network !== undefined ? { network: meta.network } : {}),
            createdAt: now,
            updatedAt: now,
            revisionCount: 1,
            ...(restored ? { restored } : {}),
          });
          return { networkApprovals: list };
        }

        // Without its turn, a call is this request only if it asks the same.
        const complete = (t: ToolCall) =>
          t.status === "complete" && (t.output !== undefined || t.outputCut || t.isError);
        const sameRequest = (t: ToolCall) => savedCallMatches(t, toolName, input);
        const turnAt = (rows: readonly ChatMessage[], i: number, t: ToolCall) =>
          callTurn(t) ?? toolTurnAt(rows, i, t);
        // The first request settles provisional rows. Even when that drops
        // a shell, a stale re-announcement must keep its recorded closure.
        const base = chat.replay?.base.messages ?? [];
        let closed: ToolCall | undefined;
        for (let i = base.length - 1; i >= 0 && !closed; i--) {
          closed = base[i]!.toolCalls.findLast((t) => {
            if (t.id !== toolUseId) return false;
            const owner = turnAt(base, i, t);
            if (turnId && (owner ? turnId !== owner : !sameRequest(t))) return false;
            return (t.readOnly && t.readOnly !== "unlisted") || (owner && complete(t));
          });
        }
        closed ??= chat.carried?.tools.find(
          ({ tool, turnId: owner }) =>
            tool.id === toolUseId && (!turnId || (owner ? turnId === owner : sameRequest(tool))),
        )?.tool;
        // The client answers an ID with the turn that asked last. When this
        // request is not drawn, an open card must name its own turn.
        const bindOpen = (rows: ChatMessage[]) =>
          changeOpenApprovals(rows, toolUseId, (t) => {
            const own = callTurn(t);
            return !turnId || !own || own === turnId || t.readOnly || t.approvalTurnId
              ? t
              : { ...t, approvalTurnId: own };
          });
        let drawn = chat.messages;
        if (turnId) {
          // One session runs one turn at a time, and the host holds one
          // request under an ID. While it says another turn is running, this
          // turn's request is over: it neither replaces the running turn's
          // card nor opens its own again.
          const running = meta?.runningTurn;
          const over =
            !!running &&
            running !== turnId &&
            drawn.some((m, i) =>
              m.toolCalls.some(
                (t) =>
                  t.id === toolUseId &&
                  (isOpenApproval(t)
                    ? (!t.restored || t.approvalTurnId) && turnAt(drawn, i, t) === running
                    : t.status !== "streaming" && turnAt(drawn, i, t) === turnId),
              ),
            );
          if (over || closed) drawn = separateOpenApprovals(bindOpen(drawn), toolUseId);
          if (over) return { messages: drawn };
        }
        // `seen` is the call the card stands for, also when it gets a new row.
        const request = (
          previous: ToolCall | undefined,
          restored: boolean,
          seen = previous,
        ): ToolCall =>
          closed ?? {
            ...requestIdentity(toolUseId, turnId, seen),
            id: toolUseId,
            name: toolName,
            input,
            inputJson: JSON.stringify(input, null, 2),
            status: "pending_approval",
            ...(kind ? { approvalKind: kind } : {}),
            ...(kind === "policy" &&
            POLICY_CHANGE_REVIEW_SCHEMA.safeParse(input.policyReview).success
              ? { policyChange: POLICY_CHANGE_REVIEW_SCHEMA.parse(input.policyReview) }
              : {}),
            ...(rememberable === false ? { approvalRememberable: false } : {}),
            ...(description ? { approvalDescription: description } : {}),
            ...(display ? { approvalDisplay: display } : {}),
            ...(meta?.sourceToolUseId ? { approvalSourceToolUseId: meta.sourceToolUseId } : {}),
            ...(meta?.revision ? { approvalRevision: meta.revision } : {}),
            ...(meta?.origin ? { approvalOrigin: meta.origin } : {}),
            ...(meta?.network ? { approvalNetwork: meta.network } : {}),
            ...((previous?.status === "pending_approval" ? previous.restored : restored)
              ? { restored: true as const, ...(turnId ? { approvalTurnId: turnId } : {}) }
              : {}),
            ...(turnId ? { requestTurnId: turnId } : {}),
          };
        // A call that names no turn can be another one under this ID. A saved
        // or closed one must ask the same, and a finished one must stand in a
        // reply that this turn is known to have made.
        const owns = (t: ToolCall, row: ChatMessage) => {
          const settled = row.fromHistory || (t.readOnly && t.readOnly !== "unlisted");
          const same = sameRequest(t) || (t.name === toolName && sameSavedInput(t.input, input));
          return (
            (!settled || same) &&
            (!complete(t) || row.toolCalls.some((other) => callTurn(other) === turnId))
          );
        };
        const found = findRequest(drawn, toolUseId, turnId, { name: toolName, input }, owns);
        // A recorded closure takes no answer, so it can stand beside any card.
        if (found.call === "stale" && !closed) return { messages: bindOpen(drawn) };
        const call = found.call === "stale" ? undefined : found.call;
        const current = call && found.messages[call.holder]!.toolCalls[call.index]!;
        // A closed card and a finished call keep what they say.
        if (current && (complete(current) || (current.readOnly && current.readOnly !== "unlisted")))
          return { messages: bindOpen(drawn) };
        let msgs = [...found.messages];
        // The host asks again under an ID only once the request before it is
        // over, so no earlier card with that ID takes an answer any more.
        if (!closed)
          msgs = [
            ...changeOpenApprovals(msgs, toolUseId, (t, i) => {
              if (t === current) return t;
              const owner = turnAt(msgs, i, t);
              return {
                ...t,
                restored: true,
                readOnly: "ended",
                ...(owner ? { approvalTurnId: owner } : {}),
              };
            }),
          ];
        if (call && current) {
          const target = msgs[call.holder]!;
          // The page can miss that a turn ended, and draw a later turn's call
          // on its reply. The request names its turn, so its card goes there.
          const elsewhere =
            isLaterTurn(target, turnId) &&
            (current.approvalTurnId ?? current.requestTurnId) !== turnId;
          if (!elsewhere) {
            msgs[call.holder] = {
              ...target,
              toolCalls: target.toolCalls.with(call.index, request(current, !target.isStreaming)),
            };
            return { messages: msgs };
          }
          msgs[call.holder] = withCalls(
            target,
            target.toolCalls.filter((t) => t !== current),
          );
        }
        if (turnId) msgs = [...settleOlderReply(msgs, turnId)];
        let index = turnId ? requestReplyIndex(msgs, turnId) : -1;
        if (!turnId) {
          const last = msgs.findLastIndex((m) => m.role === "assistant");
          const lastPrompt = msgs.findLastIndex((m) => m.role === "user");
          if (msgs[last]?.isStreaming || last > lastPrompt) index = last;
        }
        if (index === -1) {
          const shell: ChatMessage = {
            id: nextId(),
            role: "assistant",
            content: "",
            toolCalls: [request(undefined, true, current)],
            parts: [{ kind: "tool", toolIndex: 0 }],
            isStreaming: false,
            timestamp: Date.now(),
            turnShell: true,
            ...(turnId ? { turnId } : {}),
          };
          insertRequestShell(msgs, shell, !!turnId && meta?.runningTurn === turnId);
          return { messages: msgs };
        }
        const last = msgs[index]!;
        msgs[index] = {
          ...last,
          toolCalls: [...last.toolCalls, request(undefined, !last.isStreaming, current)],
          parts: [...last.parts, { kind: "tool", toolIndex: last.toolCalls.length }],
        };
        return { messages: msgs };
      }),

    applyVoicePermission: (receipt) => {
      const key = receipt.sessionId;
      const chat = get().buffers[key];
      if (!chat) return;
      for (let at = chat.messages.length - 1; at >= 0; at--) {
        const row = chat.messages[at]!;
        const index = row.toolCalls.findLastIndex(
          (tool) => tool.id === receipt.toolUseId && receiptTurn(tool, row) === receipt.turnId,
        );
        if (index < 0) continue;
        if (row.toolCalls[index]!.voicePermission === receipt) return;
        mutateBuffer(key, (current) =>
          updateTool(current, at, index, (tool) => ({ ...tool, voicePermission: receipt })),
        );
        return;
      }
    },

    markApprovalUnbound: (key, toolUseId) =>
      updatePending(key, toolUseId, (tool) =>
        tool.approvalUnbound ? tool : { ...tool, approvalUnbound: true },
      ),

    resolveToolApproval: (key, toolUseId, approved, googleAnswer) =>
      updatePending(key, toolUseId, (tool) => ({
        ...tool,
        status: approved ? "approved" : "denied",
        ...(approved ? { startedAt: Date.now() } : {}),
        ...(googleAnswer ? { googleAnswer } : {}),
      })),

    closeRestoredApprovals: (key, closures) => {
      if (closures.length === 0) return;
      const byId = new Map(closures.map((c) => [c.toolUseId, c.closure]));
      mutateBuffer(key, (chat) => {
        let changed = false;
        const messages = chat.messages.map((m) => {
          if (m.role !== "assistant" || !m.toolCalls.some((t) => byId.has(t.id))) return m;
          let touched = false;
          const toolCalls = m.toolCalls.map((t) => {
            const closure = byId.get(t.id);
            if (!closure || !t.restored || t.readOnly === closure) return t;
            if (t.status === "approved" || t.status === "denied") return t;
            if (t.readOnly && t.readOnly !== "unlisted") return t;
            touched = true;
            return { ...t, readOnly: closure };
          });
          if (!touched) return m;
          changed = true;
          return { ...m, toolCalls };
        });
        let netChanged = false;
        const networkApprovals = chat.networkApprovals?.map((item) => {
          const closure = byId.get(item.toolUseId);
          if (!closure || !item.restored || item.readOnly === closure) return item;
          if (item.readOnly && item.readOnly !== "unlisted") return item;
          netChanged = true;
          return { ...item, readOnly: closure };
        });
        return changed || netChanged
          ? {
              ...(changed ? { messages } : {}),
              ...(netChanged && networkApprovals ? { networkApprovals } : {}),
            }
          : {};
      });
    },

    reopenRestoredApprovals: (key, toolUseIds) => {
      const reopen = (t: ToolCall) =>
        toolUseIds.includes(t.id) && t.readOnly === "unlisted" && t.status === "pending_approval";
      const reopenNet = (item: PendingNetworkApproval) =>
        toolUseIds.includes(item.toolUseId) && item.readOnly === "unlisted";
      const chat = key === null ? get().draft : get().buffers[key];
      const hasTool = chat?.messages.some((m) => m.toolCalls.some(reopen));
      const hasNet = chat?.networkApprovals?.some(reopenNet);
      if (!hasTool && !hasNet) return;
      mutateBuffer(key, (current) => ({
        ...(hasTool
          ? {
              messages: current.messages.map((m) => {
                if (!m.toolCalls.some(reopen)) return m;
                return {
                  ...m,
                  toolCalls: m.toolCalls.map((t) => {
                    if (!reopen(t)) return t;
                    const { readOnly: _closed, ...open } = t;
                    return open;
                  }),
                };
              }),
            }
          : {}),
        ...(hasNet && current.networkApprovals
          ? {
              networkApprovals: current.networkApprovals.map((item) => {
                if (!reopenNet(item)) return item;
                const { readOnly: _closed, ...open } = item;
                return open;
              }),
            }
          : {}),
      }));
    },

    revokeRestoredApprovals: () =>
      set((state) => {
        const revoke = (chat: SessionChat): SessionChat => {
          const hasTool = chat.messages.some((m) =>
            m.toolCalls.some((t) => t.restored && t.readOnly !== "revoked"),
          );
          const hasNet = chat.networkApprovals?.some(
            (item) => item.restored && item.readOnly !== "revoked",
          );
          if (!hasTool && !hasNet) return chat;
          const messages = hasTool
            ? chat.messages.map((m) => {
                if (!m.toolCalls.some((t) => t.restored && t.readOnly !== "revoked")) return m;
                const toolCalls = m.toolCalls.map((t) => {
                  if (!t.restored || t.readOnly === "revoked") return t;
                  const { approvalTurnId: _turn, ...rest } = withoutToolIdentity(t);
                  return { ...rest, id: `revoked-${nextId()}`, readOnly: "revoked" as const };
                });
                if (!m.turnShell) return { ...m, toolCalls };
                const { turnId: _shellTurn, ...shell } = m;
                return { ...shell, toolCalls };
              })
            : chat.messages;
          const networkApprovals =
            hasNet && chat.networkApprovals
              ? chat.networkApprovals.map((item) => {
                  if (!item.restored || item.readOnly === "revoked") return item;
                  const { turnId: _t, ...rest } = item;
                  return {
                    ...rest,
                    toolUseId: `revoked-${nextId()}`,
                    readOnly: "revoked" as const,
                  };
                })
              : chat.networkApprovals;
          return { ...chat, messages, ...(networkApprovals ? { networkApprovals } : {}) };
        };
        const buffers = Object.fromEntries(
          Object.entries(state.buffers).map(([id, chat]) => [id, revoke(chat)]),
        );
        const changed = Object.keys(buffers).some((id) => buffers[id] !== state.buffers[id]);
        const draft = state.draft ? revoke(state.draft) : state.draft;
        if (!changed && draft === state.draft) return state;
        return { buffers, draft };
      }),
  };
}
