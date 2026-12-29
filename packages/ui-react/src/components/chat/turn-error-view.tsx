import { visibleTimeout } from "../../lib/visible-timeout.js";
import { useCallback, useEffect, useState, type ComponentType } from "react";
import { TurnErrorCard } from "@schlessera/brain-ui-kit";
import {
  FIRST_PARTY_FAILURE_CLASSES,
  HANDOFF_RETRY_NOT_FIRST,
  PROTOCOL_REV,
  SUBSCRIPTION_AUTH_INSTRUCTIONS,
} from "@schlessera/brain-ui-sdk/protocol";
import { useBrainUiRoot } from "../../root-context.js";
import type { ChatMessage } from "../../stores/chat-store.js";
import { useChatStore } from "../../stores/chat-store.js";
import { useConnectionStore } from "../../stores/connection-store.js";
import { useHandoffStore } from "../../stores/handoff-store.js";
import { useProviderStore } from "../../stores/provider-store.js";
import { failedAsk, mintHandoffId, retryOnProfiles } from "../../lib/handoff.js";
import {
  failurePresentation,
  redactProviderMessage,
  providerMessageInclusion,
} from "../../lib/turn-failure.js";
import { resetMoment } from "../../lib/format-time.js";
import type { DiagnosticReview as DiagnosticReviewType } from "../report/diagnostic-review.js";

type Review = { mode: "copy" | "report"; initial: string };

const REPORT_CLASSES: ReadonlySet<string> = new Set(Object.values(FIRST_PARTY_FAILURE_CLASSES));
/** Failures another profile may well answer at once (#5692): a limit or an overload of this one. */
const RETRY_ON_CLASSES: ReadonlySet<string> = new Set(["rate_limit", "overloaded"]);

/** Count down to the reported absolute reset; replay never starts a new delay. */
function useResetCountdown(resetsAt: number | undefined) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (resetsAt === undefined) return;
    let stopTimer: (() => void) | undefined;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      const remaining = resetsAt - current;
      if (remaining > 0) stopTimer = visibleTimeout(tick, Math.min(1000, remaining));
    };
    tick();
    return () => stopTimer?.();
  }, [resetsAt]);
  return { remaining: resetsAt === undefined ? 0 : Math.max(0, resetsAt - now), now };
}

/** A reset at most an hour away counts down; a farther one says when it resets (#5712). */
function retryWaitLabel(resetsAt: number, remaining: number, now: number): string {
  return remaining > 3_600_000
    ? `Retry · resets ${resetMoment(resetsAt, now)}`
    : `Retry · in ${Math.ceil(remaining / 1000)}s`;
}

export function TurnErrorView({
  message,
  latest,
  DiagnosticReview,
}: {
  message: ChatMessage;
  latest: boolean;
  DiagnosticReview: ComponentType<Parameters<typeof DiagnosticReviewType>[0]>;
}) {
  const root = useBrainUiRoot();
  const failure = message.failure!;
  const sessionId = useChatStore((s) => s.activeSessionId);
  const pending = useChatStore((s) => (sessionId ? s.turnRetries[sessionId] : undefined));
  const backend = useChatStore((s) => (sessionId ? s.backendIds[sessionId] : undefined));
  const repeated = useChatStore((s) =>
    sessionId
      ? (s.buffers[sessionId]?.messages.filter((m) => m.failure?.errorClass === failure.errorClass)
          .length ?? 0) > 1
      : false,
  );
  const busy =
    Boolean(pending) &&
    pending?.failedTurnId === message.retryOfTurnId &&
    pending?.state === "waiting";
  const uncertain =
    Boolean(pending) &&
    pending?.failedTurnId === message.retryOfTurnId &&
    pending?.state === "unknown";
  const presentation = failurePresentation(failure);
  const reset = useResetCountdown(
    latest && presentation.retry && message.retryOfTurnId ? failure.resetsAt : undefined,
  );
  // A failure the host replayed (it carries no `failureLive`) is not the
  // newly received one, also when a replay keeps this card mounted (#1013).
  const [announce] = useState(message.failureLive);
  const [review, setReview] = useState<Review | null>(null);
  const [notice, setNotice] = useState("");
  // Retry on another runnable profile (#5692), when the host keeps this request and says it can.
  const retryOnSupported = useHandoffStore((s) => s.retrySupported === true);
  const available = useProviderStore((s) => s.available);
  // This chat's own profile, never another chat's pin: unknown rules out its whole backend instead.
  const failedProfileId = useChatStore((s) => (sessionId ? s.profileIds[sessionId] : undefined));
  const connected = useConnectionStore((s) => s.wsStatus === "connected");
  const messages = useChatStore((s) => (sessionId ? s.buffers[sessionId]?.messages : undefined));
  const earlier = useChatStore((s) => (sessionId ? s.buffers[sessionId]?.historyPage : undefined));
  const replaying = useChatStore((s) => !!sessionId && !!s.historyReplaying[sessionId]);
  const retryOnSheet = useHandoffStore((s) =>
    s.sheet?.retry && s.sheet.retry.failedTurnId === message.retryOfTurnId ? s.sheet.retry : null,
  );
  // This failure's last one-click Retry-on, by its handle, or, once a replay dropped the handle (the host consumed
  // the request, perhaps for that very Retry-on), by the latest failure of its source chat.
  const retryOutcome = useHandoffStore((s) => {
    const outcome = sessionId ? s.retryOutcomes[sessionId] : undefined;
    return outcome &&
      (message.retryOfTurnId
        ? outcome.failedTurnId === message.retryOfTurnId
        : latest && message.turnId === outcome.failedTurnId)
      ? outcome
      : null;
  });
  const checkLabel = (providerId: string) =>
    available.find((profile) => profile.id === providerId)?.label ?? "the other profile";
  const asked = failedAsk(messages, message.id);
  const retryOn =
    latest &&
    retryOnSupported &&
    Boolean(sessionId) &&
    Boolean(message.retryOfTurnId) &&
    RETRY_ON_CLASSES.has(failure.errorClass) &&
    (asked !== null || earlier)
      ? retryOnProfiles(available, failedProfileId, backend)
      : [];
  // A tail can prove a request is later, never that it is first. Pi's
  // assistant steps can even leave the request itself on an earlier page.
  // Read only until this card can decide. A page never dispatches a retry.
  // Same-profile Retry also needs the ask for original attachment details
  // omitted from retry_receipt. It need not establish whether the ask was first.
  const retryHere = latest && presentation.retry && Boolean(message.retryOfTurnId);
  const missingAsk = !!earlier && !asked;
  const checkingAsk = !!earlier && (!asked || asked.first);
  const needEarlier =
    (missingAsk && retryHere) ||
    (checkingAsk && retryOn.length > 0) ||
    (!!earlier && failure.errorClass === "server_error" && !repeated);
  const readEarlier = useCallback(() => {
    if (sessionId && earlier)
      root.connection.send({
        type: "session_resume",
        sessionId,
        beforeIndex: earlier.startIndex,
        limit: 100,
      });
  }, [root, sessionId, earlier]);
  useEffect(() => {
    if (needEarlier && connected && !replaying && !earlier?.status) readEarlier();
  }, [needEarlier, connected, replaying, earlier, readEarlier]);
  const retryingOn = retryOnSheet?.verbatim ? retryOnSheet.providerId : null;
  function retryOnProfile(providerId: string) {
    if (!sessionId || !message.retryOfTurnId || !asked || checkingAsk) return;
    const store = root.stores.handoff.getState();
    const failedTurnId = message.retryOfTurnId;
    // A chat's first message goes over as it was, in one click; any later one is reviewed first. So is one the host
    // said was not the first (it may know of an earlier message this view does not show). Any other refusal leaves
    // the next click a one-click retry.
    const verbatim =
      asked.first &&
      !(retryOutcome?.kind === "refused" && retryOutcome.message === HANDOFF_RETRY_NOT_FIRST);
    store.setRetryOutcome(sessionId, null);
    store.open(sessionId, verbatim ? store.retryKey(failedTurnId, providerId) : mintHandoffId(), {
      retry: {
        failedTurnId,
        providerId,
        verbatim,
        text: message.retryText ?? asked.ask.content,
        ...(asked.ask.attachmentFiles?.length
          ? { attachmentFiles: asked.ask.attachmentFiles }
          : {}),
        ...(asked.ask.files?.length ? { files: asked.ask.files } : {}),
        // A handoff's own first message keeps its shape on the new chat (a chained Retry-on).
        ...(asked.ask.source === "handoff"
          ? {
              firstOffset: asked.ask.retried
                ? asked.ask.retried.offset
                : (message.retryText ?? asked.ask.content).length,
            }
          : {}),
        ...(asked.ask.attachmentCount || asked.ask.attachments?.length
          ? { attachmentCount: asked.ask.attachmentCount ?? asked.ask.attachments?.length }
          : {}),
        ...(message.retrySentAt !== undefined ? { sentAt: message.retrySentAt } : {}),
      },
    });
  }
  useEffect(() => {
    if (!message.failureLive) return;
    root.stores.chat.getState().settleAnnouncement(sessionId, message.id, "failureLive");
  }, [root, sessionId, message.id, message.failureLive]);
  const rows = [
    ...(backend ? [{ k: "backend", v: backend }] : []),
    ...(failure.status !== undefined ? [{ k: "status", v: String(failure.status) }] : []),
    ...(failure.attempts !== undefined ? [{ k: "retries", v: String(failure.attempts) }] : []),
    { k: "class", v: failure.errorClass },
  ];
  function openReview(mode: Review["mode"]) {
    const knownClass = REPORT_CLASSES.has(failure.errorClass) ? failure.errorClass : "unknown";
    const fields = [
      "brain-kit failed turn",
      `protocol: ${PROTOCOL_REV}`,
      `class: ${knownClass}`,
      ...(["claude", "pi"].includes(backend ?? "") ? [`backend: ${backend}`] : []),
      ...(failure.status !== undefined ? [`HTTP status: ${failure.status}`] : []),
      ...(failure.authAction ? ["", SUBSCRIPTION_AUTH_INSTRUCTIONS[failure.authAction]] : []),
    ];
    setReview({ mode, initial: fields.join("\n") });
  }
  const canContinue =
    (failure.errorClass === "session_too_large" ||
      (failure.errorClass === "budget_exceeded" && failure.budgetScope === "session")) &&
    Boolean(sessionId);
  const actions = [
    ...(canContinue
      ? [
          {
            label: "Continue in a new conversation",
            primary: true,
            disabled: busy,
            onClick: () =>
              root.stores.handoff
                .getState()
                .open(sessionId!, crypto.randomUUID(), { preferSourceProfile: true }),
          },
        ]
      : []),
    // Retry is wired below to the host's retained original request, rather
    // than reconstructing an attachment-bearing prompt from count-only history.
    ...(retryHere
      ? [
          {
            label: uncertain
              ? "Check delivery"
              : busy
                ? "Retrying…"
                : reset.remaining > 0
                  ? retryWaitLabel(failure.resetsAt!, reset.remaining, reset.now)
                  : "Retry",
            primary: true,
            disabled: busy || (!uncertain && (missingAsk || reset.remaining > 0)),
            onClick: () => {
              if (uncertain && sessionId) {
                root.connection.checkRetryDelivery(sessionId);
                return;
              }
              if (failure.resetsAt !== undefined && failure.resetsAt > Date.now()) return;
              const result = root.connection.retryTurn(message.retryOfTurnId!);
              if (result === "refused")
                setNotice("Couldn't send. Check the connection and try again.");
            },
          },
        ]
      : []),
    // An unanswered Retry-on whose handle a replay dropped: the same key again only asks for the chat it made.
    ...(retryOutcome?.kind === "uncertain" && !message.retryOfTurnId
      ? [
          {
            label: `Check the new chat on ${checkLabel(retryOutcome.providerId)}`,
            primary: true,
            disabled: busy || !connected || retryingOn !== null,
            onClick: () => {
              const store = root.stores.handoff.getState();
              store.setRetryOutcome(retryOutcome.sourceSessionId, null);
              store.open(retryOutcome.sourceSessionId, retryOutcome.handoffId, {
                retry: { ...retryOutcome.retry, checkOnly: true },
              });
            },
          },
        ]
      : []),
    ...retryOn.map((profile, index) => ({
      label:
        retryingOn === profile.id ? `Retrying on ${profile.label}…` : `Retry on ${profile.label}`,
      // The first is the way forward while Retry waits on a reset.
      primary: index === 0 && reset.remaining > 0,
      disabled: busy || !connected || retryingOn !== null || checkingAsk,
      onClick: () => retryOnProfile(profile.id),
    })),
    ...(needEarlier && earlier?.status === "failed"
      ? [
          {
            label: "Retry earlier messages",
            disabled: !connected || replaying,
            onClick: readEarlier,
          },
        ]
      : []),
    {
      label: failure.authAction ? "Copy instructions" : "Copy details",
      primary: !canContinue && (!presentation.retry || !latest || !message.retryOfTurnId),
      disabled: busy,
      onClick: () => openReview("copy"),
    },
    ...(presentation.report || (failure.errorClass === "server_error" && repeated)
      ? [{ label: "Report a bug", disabled: busy, onClick: () => openReview("report") }]
      : []),
  ];
  return (
    <div data-turn-failure={failure.errorClass}>
      <TurnErrorCard
        headline={presentation.headline}
        explanation={presentation.explanation}
        tone={presentation.tone}
        rows={rows}
        backend={backend}
        providerMessage={redactProviderMessage(failure.message)}
        providerOpen={
          failure.errorClass === "unknown" || failure.errorClass === "worker_host_unsupported"
        }
        operator={presentation.operator}
        announce={announce && message.failureLive !== undefined}
        actions={actions}
        busy={busy}
        notice={
          uncertain
            ? "Delivery is unconfirmed. Check delivery before sending another turn."
            : pending?.state === "refused"
              ? pending.message
              : retryOutcome?.kind === "refused"
                ? `Couldn't retry on another profile: ${retryOutcome.message ?? "the new chat wasn't created."}`
                : retryOutcome?.kind === "uncertain"
                  ? "Didn't hear back about the new chat. Checking again on the same profile won't start a second one."
                  : notice ||
                    (needEarlier && earlier?.status === "loading"
                      ? "Loading earlier messages…"
                      : "")
        }
        retryWarning={latest && presentation.retry && Boolean(message.retryOfTurnId)}
      />
      {review ? (
        <DiagnosticReview
          mode={review.mode}
          initialBody={review.initial}
          defaultIssueTitle="Chat turn failure"
          inclusions={[
            {
              id: "provider",
              label: "Include provider message for review",
              build: () => providerMessageInclusion("Provider message", failure.message),
            },
          ]}
          onClose={() => setReview(null)}
        />
      ) : null}
    </div>
  );
}
