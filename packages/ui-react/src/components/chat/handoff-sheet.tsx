import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Overlay,
  Label,
  Button,
  HandoffAttachmentList,
  IconButton,
  TextButton,
  photoCount,
} from "@schlessera/brain-ui-kit";
import {
  ATTACHMENT_MAX_FILES,
  CAPABILITY_REASONS,
  composeHandoffText,
  composeRetriedHandoffText,
  HANDOFF_DRAFT_MESSAGES,
  HANDOFF_MAX_CHARS,
  HANDOFF_MAX_REFERENCES,
  type AttachmentFile,
  type ClientMessage,
  type ProviderInfo,
  type UnavailableProfileInfo,
} from "@schlessera/brain-ui-sdk/protocol";
import { useBrainUiRoot } from "../../root-context.js";
import { useChatStore } from "../../stores/chat-store.js";
import { useConnectionStore } from "../../stores/connection-store.js";
import { useHandoffStore } from "../../stores/handoff-store.js";
import { useProviderStore } from "../../stores/provider-store.js";
import { useMediaQuery } from "../../hooks/use-media-query.js";
import { useOpenSession } from "../../hooks/use-open-session.js";
import {
  countTurns,
  deterministicDraft,
  retryOnProfiles,
  snapshotSource,
  sourceAttachments,
  suggestedReferences,
  unavailableReasonCopy,
  withoutFailedAsk,
  type HandoffSnapshot,
} from "../../lib/handoff.js";
import type { HandoffRetry } from "../../stores/handoff-state.js";
export { unavailableReasonCopy };
import { fileKindLabel } from "../../lib/attachment-queue.js";
import { formatBytes } from "../../lib/format-bytes.js";
import { detectClientEnvironment } from "../../lib/client-environment.js";
import { cn } from "../../lib/utils.js";
import { sentAtLabel } from "./handoff-links.js";

/** How long the sheet waits for an unloaded source's history. */
const HISTORY_WAIT_MS = 5000;
/** How long a send may go unacknowledged before it reads as uncertain. */
const ACK_WAIT_MS = 15000;

type ReferenceState = "checking" | "readable" | "missing" | "unreadable";
interface Reference {
  path: string;
  state: ReferenceState;
}
type Origin = "deterministic" | "model" | "user" | "none";

/** What a listed original is called: a photo set has no file name, so its number of photos. */
const attachmentName = (file: AttachmentFile): string =>
  file.photoSet ? photoCount(file.photoSet.count) : file.incomingName || file.name;

/** Where a choice of destination profile stands. */
function destinationWhy(
  profile: ProviderInfo | undefined,
  connected: boolean,
  unavailable: UnavailableProfileInfo | undefined,
): string | undefined {
  if (!connected) return "host offline";
  if (!profile && unavailable) return unavailableReasonCopy(unavailable.reason);
  if (!profile) return "choose an available profile";
  return undefined;
}

/**
 * Continue in a new conversation (#61; design approved
 * 2026-10-05). Opening the sheet snapshots the source at its latest settled
 * turn and runs one `handoff preparation` summary on the SOURCE's own
 * backend; the deterministic draft from the last six messages is the
 * fallback when that run is stopped, fails, or cannot run. The user reviews
 * and edits; nothing reaches the destination before `Start new chat`, and
 * starting it grants no tool permission.
 */
export function HandoffSheet({ settlesAtOpen }: { settlesAtOpen?: number } = {}) {
  const root = useBrainUiRoot();
  const sheet = useHandoffStore((s) => s.sheet);
  // Stable across renders: the review's cleanup (which stops a running
  // summary) must run when the review leaves, not on every parent render.
  const send = useCallback((message: ClientMessage) => root.connection.send(message), [root]);
  if (!sheet) return null;
  // A chat's first message retried on another profile goes in one click, with nothing to review (#5692).
  if (sheet.retry?.verbatim)
    return (
      <RetryOnSend
        key={sheet.handoffId}
        sourceSessionId={sheet.sourceSessionId}
        handoffId={sheet.handoffId}
        retry={sheet.retry}
        send={send}
      />
    );
  // Keyed by the review: a new open is a new review with its own key.
  return (
    <HandoffReview
      key={sheet.handoffId}
      sourceSessionId={sheet.sourceSessionId}
      handoffId={sheet.handoffId}
      awaitHistory={sheet.awaitHistory === true}
      preferSourceProfile={sheet.preferSourceProfile === true}
      settlesAtOpen={settlesAtOpen}
      {...(sheet.retry ? { retry: sheet.retry } : {})}
      send={send}
    />
  );
}

/**
 * How long the retried message is, as the host holds it (#5692). A long one this chat replayed shortened
 * (`…[N chars elided]`) is counted whole and said to be shortened here: the host sends all of it.
 */
export function retryLength(text: string): string {
  const cut = /\n…\[(\d+) chars elided\]$/.exec(text);
  if (!cut) return `${text.length.toLocaleString()} characters`;
  const whole = cut.index + Number(cut[1]);
  return `${whole.toLocaleString()} characters, shortened here and sent in full`;
}

/**
 * One click on "Retry on <profile>" for a chat's first message (#5692): the
 * host's retained request is sent as it was, by reference, to a new linked
 * chat on that profile. Nothing to review, so nothing is drawn; the failure
 * card shows where it stands. A refusal or a lost answer closes it and says so
 * on the card; the same click again reuses the key, so the host returns the
 * chat it made rather than starting another.
 */
function RetryOnSend({
  sourceSessionId,
  handoffId,
  retry,
  send,
}: {
  sourceSessionId: string;
  handoffId: string;
  retry: HandoffRetry;
  send: (message: ClientMessage) => boolean | void;
}) {
  const root = useBrainUiRoot();
  const handoff = useHandoffStore((s) => s);
  const connected = useConnectionStore((s) => s.wsStatus === "connected" && !s.awaitingFirstFrame);
  const providers = useProviderStore((s) => s.available);
  const sourceBackendId = useChatStore((s) => s.backendIds[sourceSessionId]);
  const source = useChatStore((s) => s.buffers[sourceSessionId]);
  const openSession = useOpenSession();
  const sent = useRef(false);

  useEffect(() => {
    if (!connected || sent.current || root.stores.connection.getState().awaitingFirstFrame) return;
    sent.current = true;
    const store = root.stores.handoff.getState();
    // Sent once per click: a remount while it is answered (or after) never sends it again (#5692).
    if (store.phase.kind !== "review") return;
    // Checking an unanswered one only asks what became of its key: it never sends the request again.
    if (retry.checkOnly) {
      store.setPhase({ kind: "checking" });
      if (send({ type: "handoff_status", handoffId }) === false)
        store.setPhase({ kind: "uncertain" });
      return;
    }
    const requestId = crypto.randomUUID();
    store.beginSend({
      handoffId,
      requestId,
      draftId: handoffId,
      text: retry.text,
      providerId: retry.providerId,
      ...(retry.attachmentFiles?.length ? { attachmentFiles: retry.attachmentFiles } : {}),
      ...(retry.files?.length ? { files: retry.files } : {}),
      ...(retry.attachmentCount ? { attachmentCount: retry.attachmentCount } : {}),
      retried: {
        offset: retry.firstOffset ?? 0,
        ...(retry.sentAt !== undefined ? { sentAt: retry.sentAt } : {}),
      },
    });
    const ok = send({
      type: "chat_message",
      // Empty: the host sends its retained request, never text from here.
      text: "",
      providerId: retry.providerId,
      requestId,
      draftId: handoffId,
      client: detectClientEnvironment(),
      source: "handoff",
      handoff: {
        handoffId,
        sourceSessionId,
        references: [],
        retryOfTurnId: retry.failedTurnId,
      },
    });
    if (ok === false) store.setPhase({ kind: "uncertain" });
  }, [root, handoffId, retry, send, sourceSessionId, connected]);

  // An unacknowledged send turns uncertain when the socket drops or the ack never comes.
  const phase = handoff.phase;
  useEffect(() => {
    if (phase.kind !== "creating" && phase.kind !== "checking") return;
    if (!connected) {
      root.stores.handoff.getState().setPhase({ kind: "uncertain" });
      return;
    }
    const timer = setTimeout(
      () => root.stores.handoff.getState().setPhase({ kind: "uncertain" }),
      ACK_WAIT_MS,
    );
    return () => clearTimeout(timer);
  }, [phase.kind, connected, root]);

  // Refused or unanswered: the card says so, and the next click decides.
  useEffect(() => {
    if (phase.kind !== "refused" && phase.kind !== "uncertain") return;
    const store = root.stores.handoff.getState();
    store.setRetryOutcome(sourceSessionId, {
      failedTurnId: retry.failedTurnId,
      providerId: retry.providerId,
      kind: phase.kind,
      sourceSessionId,
      handoffId,
      retry,
      ...(phase.kind === "refused" ? { message: phase.message } : {}),
    });
    store.close();
  }, [phase, retry, root, sourceSessionId, handoffId]);

  // Created: link it both ways and open it; the source keeps its failure card.
  const created = handoff.created;
  useEffect(() => {
    if (!created) return;
    const store = root.stores.handoff.getState();
    const backendId = providers.find((p) => p.id === retry.providerId)?.backendId;
    store.addLink(
      sourceSessionId,
      {
        sessionId: created.sessionId,
        title: null,
        ...(backendId ? { backendId } : {}),
        afterTurns: countTurns(source?.messages ?? []),
      },
      {
        sessionId: sourceSessionId,
        title: retry.text.trim().slice(0, 60) || null,
        ...(sourceBackendId ? { backendId: sourceBackendId } : {}),
      },
    );
    if (created.live) {
      root.stores.chat.getState().setActiveSession(created.sessionId);
      root.stores.provider.getState().setPinned(retry.providerId);
    } else {
      openSession(created.sessionId);
    }
    store.close();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- handle the one-shot `created` transition once.
  }, [created]);
  return null;
}

function HandoffReview({
  sourceSessionId,
  handoffId,
  awaitHistory,
  preferSourceProfile,
  settlesAtOpen: initialSettlesProp,
  retry,
  send,
}: {
  sourceSessionId: string;
  handoffId: string;
  /** The source was just opened: snapshot its fresh history, not a cached buffer. */
  awaitHistory: boolean;
  preferSourceProfile: boolean;
  /** Captured synchronously when the sheet opened, before lazy chunk load. */
  settlesAtOpen?: number;
  /**
   * Retry on another profile (#5692): the failed message rides below the draft, which leaves it out, and no summary
   * runs on the profile that refused it.
   */
  retry?: HandoffRetry;
  send: (message: ClientMessage) => boolean | void;
}) {
  const root = useBrainUiRoot();
  const titleId = useId();
  const pointer = useMediaQuery("(min-width: 900px)");
  const openSession = useOpenSession();
  const toRef = useRef<HTMLSelectElement>(null);

  const handoff = useHandoffStore((s) => s);
  const connected = useConnectionStore((s) => s.wsStatus === "connected" && !s.awaitingFirstFrame);
  const providers = useProviderStore((s) => s.available);
  const backends = useProviderStore((s) => s.backends);
  const pinnedId = useProviderStore((s) => s.pinnedId);
  // The source's own profile (#5692): a Retry-on never offers it.
  const sourceProfileId = useChatStore((s) => s.profileIds[sourceSessionId]);
  const sourceBackendId = useChatStore((s) => s.backendIds[sourceSessionId]);
  const source = useChatStore((s) => s.buffers[sourceSessionId]);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const runState = useChatStore((s) => s.runStates[sourceSessionId]);

  const sourceProfile =
    providers.find((p) => p.id === pinnedId && activeSessionId === sourceSessionId) ??
    providers.find((p) => p.backendId === sourceBackendId);
  const sourceName = sourceProfile?.label ?? sourceBackendId ?? "this chat's model";
  // A Retry-on never goes back to the profile that refused it (#5692): that is Retry.
  const destinations = useMemo(
    () =>
      retry
        ? retryOnProfiles(providers, sourceProfileId, sourceBackendId)
        : providers.filter((p) => p.backendId),
    [providers, retry, sourceProfileId, sourceBackendId],
  );
  const canSummarize = Boolean(
    sourceBackendId && backends[sourceBackendId]?.capabilities.autonomous,
  );

  // Configured but unable to run now (#1044): listed,
  // disabled, with the reason printed; never chosen.
  const unavailableProfiles = useProviderStore((s) => s.unavailable);
  const unavailableDestinations = useMemo(
    () => unavailableProfiles.filter((p) => p.backendId),
    [unavailableProfiles],
  );

  const [destinationId, setDestinationId] = useState<string>(
    () =>
      retry?.providerId ??
      (preferSourceProfile ? sourceProfile?.id : undefined) ??
      destinations.find((p) => p.backendId !== sourceBackendId)?.id ??
      destinations[0]?.id ??
      unavailableDestinations[0]?.id ??
      "",
  );
  const destination = destinations.find((p) => p.id === destinationId);
  const unavailableDestination = destination
    ? undefined
    : unavailableDestinations.find((p) => p.id === destinationId);
  function chooseDestination(id: string) {
    if (destinations.some((p) => p.id === id)) setDestinationId(id);
  }
  const [snapshot, setSnapshot] = useState<HandoffSnapshot | null>(null);
  /** The source as this review summarizes it: a Retry-on's failed message is attached below, never drafted twice. */
  const take = useCallback(
    (chat: Parameters<typeof snapshotSource>[0]): HandoffSnapshot => {
      const taken = snapshotSource(chat, runState);
      return retry ? { ...taken, messages: withoutFailedAsk(taken.messages, retry.text) } : taken;
    },
    [retry, runState],
  );
  const [historyError, setHistoryError] = useState(false);
  const [text, setText] = useState("");
  const [origin, setOrigin] = useState<Origin>("none");
  const [references, setReferences] = useState<Reference[]>([]);
  const [adding, setAdding] = useState<string | null>(null);
  const [confirmReplace, setConfirmReplace] = useState<null | { text: string; origin: Origin }>(
    null,
  );
  // The source's user attachments (#5708): every one is carried unless unchecked here.
  const [unchecked, setUnchecked] = useState<readonly string[]>([]);

  // --- Snapshot, at open (§3): the latest settled turn, once history is here.
  // A replay arrives in one or more chunks and is whole only once the host's
  // status after the last one arrives (#5708): a snapshot taken between chunks
  // would miss the attachments of the rest. That holds for a source opened just
  // now and for one already open that is replaying as the review opens.
  const historySettled = useChatStore((s) => s.historySettles[sourceSessionId] ?? 0);
  const replaying = useChatStore((s) => s.historyReplaying[sourceSessionId] === true);
  const [settlesAtOpen] = useState(() => initialSettlesProp ?? historySettled);
  const earlier = source?.historyPage;
  const ready = !earlier && !replaying && (!awaitHistory || historySettled > settlesAtOpen);
  const lateAfterTyping = useRef(false);
  // Read at the moment a late replay lands, without restarting the history wait on every keystroke.
  const typed = useRef(false);
  typed.current = origin === "user";
  // A replay that lands while the new chat is being started is not taken until that send is answered. A refused or
  // uncertain send takes it, so Try again lists and carries the attachments it brought.
  const reviewing = useHandoffStore(
    (s) => s.phase.kind !== "creating" && s.phase.kind !== "checking",
  );
  useEffect(() => {
    if (snapshot || !reviewing) return;
    if (ready && source && source.messages.length > 0) {
      // A replay that lands after the wait still gives the review its snapshot and attachments, but once the owner
      // has started writing it starts no summary: typing stops preparation (R1).
      lateAfterTyping.current = typed.current;
      setHistoryError(false);
      setSnapshot(take(source));
      return;
    }
    // A known partial chat has its own deadline and retry. The fallback
    // for missing history must never silently omit its earlier attachments.
    if (earlier) {
      setHistoryError(false);
      return;
    }
    if (historyError) return;
    const timer = setTimeout(() => setHistoryError(true), HISTORY_WAIT_MS);
    return () => clearTimeout(timer);
  }, [source, snapshot, historyError, earlier, ready, reviewing, take]);

  function checkReference(path: string) {
    const clean = path.trim().replace(/^\.?\/+/, "");
    if (!clean) return;
    setReferences((current) =>
      current.some((r) => r.path === clean) || current.length >= HANDOFF_MAX_REFERENCES
        ? current
        : [
            ...current,
            {
              path: clean,
              state: clean.split("/").some((part) => part.startsWith("."))
                ? "unreadable"
                : "checking",
            },
          ],
    );
    if (clean.split("/").some((part) => part.startsWith("."))) return;
    root.api.fileResolve(clean).then(
      (result) =>
        setReferences((current) =>
          current.map((r) =>
            r.path === clean
              ? {
                  ...r,
                  state: result.exists
                    ? result.type === "file"
                      ? "readable"
                      : "unreadable"
                    : "missing",
                }
              : r,
          ),
        ),
      () =>
        setReferences((current) =>
          current.map((r) => (r.path === clean ? { ...r, state: "unreadable" } : r)),
        ),
    );
  }

  const runs = useRef(0);
  const running = useRef<string | null>(null);
  function prepare(turns: number) {
    // A Retry-on never summarizes on the backend that just refused (#5692; R1 suppressed).
    if (retry) return;
    const prepareId = `${handoffId}-p${++runs.current}`;
    // Local mode drafts none, whatever the backend can do: say why, and ask for nothing (#3139).
    if (root.stores.handoff.getState().summarySupported === false) {
      root.stores.handoff.getState().startPrepare(prepareId);
      root.stores.handoff.getState().setDraft(prepareId, {
        state: "failed",
        message: CAPABILITY_REASONS.mode_unsupported.message,
      });
      return;
    }
    if (!canSummarize) return;
    running.current = prepareId;
    root.stores.handoff.getState().startPrepare(prepareId);
    if (send({ type: "handoff_prepare", handoffId: prepareId, sourceSessionId, turns }) === false) {
      running.current = null;
      root.stores.handoff
        .getState()
        .setDraft(prepareId, { state: "failed", message: "Couldn't reach the host." });
    }
  }

  function stopSummary() {
    const prepareId = running.current;
    if (!prepareId) return;
    running.current = null;
    send({ type: "handoff_prepare_cancel", handoffId: prepareId });
    root.stores.handoff.getState().setDraft(prepareId, { state: "cancelled" });
  }

  /** Put text in the field, unless that would overwrite edits without asking. */
  function offerText(next: string, nextOrigin: Origin) {
    if (origin === "user" && next !== text) setConfirmReplace({ text: next, origin: nextOrigin });
    else {
      setText(next);
      setOrigin(nextOrigin);
    }
  }

  // When the snapshot lands (and on each explicit Refresh): the fallback
  // draft, the suggested references, and (R1) a summary run, which starts
  // now whether or not the handoff is then started.
  useEffect(() => {
    if (!snapshot) return;
    offerText(deterministicDraft(snapshot.messages), "deterministic");
    for (const path of suggestedReferences(snapshot.messages)) checkReference(path);
    if (!lateAfterTyping.current) prepare(countTurns(snapshot.messages));
    lateAfterTyping.current = false;
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- seed fallback draft, check references and start summary preparation only when a new snapshot arrives.
  }, [snapshot]);

  // The summary replaces only text nobody touched; edits are never overwritten silently.
  const draft = handoff.draft;
  useEffect(() => {
    if (draft.state !== "running") running.current = null;
    if (draft.state !== "ready" || draft.text === undefined) return;
    offerText(draft.text, "model");
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- offer model draft only when draft state or text updates, without re-triggering on user edits via `offerText`.
  }, [draft.state, draft.text]);

  // The host aborts a closed connection's run and cannot answer it. Fall back
  // to the no-model draft; a new run starts only on an explicit Refresh.
  useEffect(() => {
    if (connected || !running.current) return;
    const prepareId = running.current;
    running.current = null;
    root.stores.handoff.getState().setDraft(prepareId, {
      state: "failed",
      message: "The connection dropped, so no summary was drafted.",
    });
  }, [connected, root]);

  // Leaving with the run still going stops it: nobody is left to read it.
  useEffect(
    () => () => {
      if (running.current) send({ type: "handoff_prepare_cancel", handoffId: running.current });
    },
    [send],
  );

  // --- Created: open the destination; the source is untouched.
  const created = handoff.created;
  useEffect(() => {
    if (!created) return;
    const store = root.stores.handoff.getState();
    const sent = store.pendingSend;
    const backendId = providers.find(
      (p) => p.id === (sent?.providerId ?? destinationId),
    )?.backendId;
    store.addLink(
      sourceSessionId,
      {
        sessionId: created.sessionId,
        title: null,
        ...(backendId ? { backendId } : {}),
        afterTurns: countTurns(source?.messages ?? snapshot?.messages ?? []),
      },
      {
        sessionId: sourceSessionId,
        title: sourceTitle(),
        ...(sourceBackendId ? { backendId: sourceBackendId } : {}),
      },
    );
    if (created.live) {
      // The destination's buffer already holds the reviewed message and
      // streams its first reply; viewing it needs no history load.
      root.stores.chat.getState().setActiveSession(created.sessionId);
      if (sent) root.stores.provider.getState().setPinned(sent.providerId);
    } else {
      openSession(created.sessionId);
    }
    store.close();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- handle the one-shot `created` handoff transition once using current session and provider state at completion.
  }, [created]);

  // An unacknowledged send turns uncertain when the socket drops or the ack never comes.
  const phase = handoff.phase;
  useEffect(() => {
    if (phase.kind !== "creating" && phase.kind !== "checking") return;
    if (!connected) {
      root.stores.handoff.getState().setPhase({ kind: "uncertain" });
      return;
    }
    const timer = setTimeout(
      () => root.stores.handoff.getState().setPhase({ kind: "uncertain" }),
      ACK_WAIT_MS,
    );
    return () => clearTimeout(timer);
  }, [phase.kind, connected, root]);

  function sourceTitle(): string | null {
    const first = snapshot?.messages.find((m) => m.role === "user")?.content.trim();
    return first ? first.slice(0, 60) : null;
  }

  // --- New content during review (§3).
  const settledNow = ready && source ? take(source).messages.length : 0;
  const newSince = snapshot ? Math.max(0, settledNow - snapshot.messages.length) : 0;
  function refreshDraft() {
    if (!ready || !source) return;
    stopSummary();
    setSnapshot(take(source));
  }

  function onType(value: string) {
    // Typing stops the summary and keeps what was written (R1).
    stopSummary();
    setText(value);
    setOrigin("user");
  }

  const retrySupported = useHandoffStore((s) => s.retrySupported === true);
  // Only a host that carries them is offered them: an older one would ignore the references (#5708).
  const attachmentsSupported = useHandoffStore((s) => s.attachmentsSupported);
  // From the source as it stands, not the snapshot: a replay that completes after the snapshot (a cached chat
  // refreshed as the review opened) lists what the refreshed source holds. Every user message counts, a running
  // one's ask included: its originals are already the source's, and a running state that is only a reconnect's
  // first frame must not hide them. Nothing is listed mid-replay.
  const sourceFiles = useMemo(
    () => (snapshot && ready && source ? sourceAttachments(source.messages) : []),
    [snapshot, ready, source],
  );
  // A Retry-on's own originals always go with the message they belong to (#5692); they are not offered to uncheck.
  const attachable = (attachmentsSupported === true ? sourceFiles : []).filter(
    (file) => !retry?.attachmentFiles?.some((own) => own.fileId === file.fileId),
  );
  // Until the host's hello says whether it carries them, starting would drop them unseen.
  const awaitingHost = attachmentsSupported === null && sourceFiles.length > 0;
  // Nor before the snapshot lists them: a source still replaying would send none the owner reviewed. A history that
  // never arrives is written by hand, as before (#5708).
  const awaitingSource =
    attachmentsSupported !== false && (replaying || !!earlier || (!snapshot && !historyError));
  const carried = attachable.filter((file) => !unchecked.includes(file.fileId));
  const left = attachable.filter((file) => unchecked.includes(file.fileId));
  const readable = references.filter((r) => r.state === "readable");
  const excluded = references.filter((r) => r.state === "missing" || r.state === "unreadable");
  const checking = references.some((r) => r.state === "checking");
  const over = text.length > HANDOFF_MAX_CHARS;
  const busy = phase.kind === "creating" || phase.kind === "checking";
  const why = !connected
    ? "needs the host"
    : // A host that does not say it retries on another profile would drop the message (#5692).
      retry && !retrySupported
      ? "waiting for the host"
      : (destinationWhy(destination, connected, unavailableDestination) ??
        (over
          ? "shorten the handoff"
          : !text.trim()
            ? "write the handoff"
            : checking
              ? "checking references"
              : carried.length > ATTACHMENT_MAX_FILES
                ? `carry at most ${ATTACHMENT_MAX_FILES} attached files`
                : awaitingHost
                  ? "waiting for the host"
                  : awaitingSource
                    ? "loading this chat"
                    : undefined));

  function start() {
    if (why || busy || !destination || root.stores.connection.getState().awaitingFirstFrame) return;
    const store = root.stores.handoff.getState();
    stopSummary();
    const requestId = crypto.randomUUID();
    const paths = readable.map((r) => r.path);
    // A Retry-on's message follows the reviewed handoff; the host adds it from what it retained (#5692).
    const composed = retry
      ? composeRetriedHandoffText(composeHandoffText(text, paths), retry.text)
      : { text: composeHandoffText(text, paths), offset: 0 };
    const firstFiles = [...carried, ...(retry?.attachmentFiles ?? [])];
    store.beginSend({
      handoffId,
      requestId,
      draftId: handoffId,
      text: composed.text,
      providerId: destination.id,
      ...(firstFiles.length ? { attachmentFiles: firstFiles } : {}),
      ...(retry
        ? {
            retried: {
              offset: composed.offset,
              ...(retry.sentAt !== undefined ? { sentAt: retry.sentAt } : {}),
            },
            ...(retry.files?.length ? { files: retry.files } : {}),
            ...(retry.attachmentCount ? { attachmentCount: retry.attachmentCount } : {}),
          }
        : {}),
    });
    const sent = send({
      type: "chat_message",
      text,
      providerId: destination.id,
      requestId,
      draftId: handoffId,
      client: detectClientEnvironment(),
      source: "handoff",
      handoff: {
        handoffId,
        sourceSessionId,
        references: paths,
        // By reference only: the host checks each against the source and attaches the stored original.
        ...(carried.length
          ? {
              attachmentRefs: carried.map((file) => ({
                kind: "attachment" as const,
                fileId: file.fileId,
              })),
            }
          : {}),
        ...(retry ? { retryOfTurnId: retry.failedTurnId } : {}),
      },
    });
    // A question the source still awaits does not move with it (#5691): its card ends there.
    if (sent !== false) root.stores.chat.getState().endAwaitingQuestions(sourceSessionId);
    if (sent === false) store.setPhase({ kind: "uncertain" });
  }

  function checkAgain() {
    root.stores.handoff.getState().setPhase({ kind: "checking" });
    if (send({ type: "handoff_status", handoffId }) === false)
      root.stores.handoff.getState().setPhase({ kind: "uncertain" });
  }

  function cancel() {
    if (busy) return;
    root.stores.handoff.getState().close();
  }

  function draftLabel() {
    if (earlier?.status === "failed") return "Couldn't load earlier messages.";
    if (earlier) return "Loading earlier messages…";
    if (historyError && !snapshot)
      return "Couldn't load this chat's history. Write the handoff yourself.";
    if (draft.state === "running") return `Drafting a summary with ${sourceName} · spends`;
    if (origin === "model")
      return `summarized by ${sourceName} · ${draft.costUsd !== undefined ? `$${draft.costUsd.toFixed(2)}` : "cost unknown"}`;
    if (origin === "user") return "your text";
    return snapshot
      ? `drafted from the last ${HANDOFF_DRAFT_MESSAGES} messages · no model`
      : "Loading this chat…";
  }
  const draftNote =
    draft.state === "failed" && draft.message && origin !== "model"
      ? `No summary: ${draft.message}`
      : null;

  function submitReference() {
    if (adding === null) return;
    checkReference(adding);
    setAdding(null);
  }

  const body = (
    <div
      className="flex flex-col"
      style={{ maxHeight: pointer ? "min(86vh, 760px)" : "calc(92dvh - 132px)" }}
    >
      {/* Everything that can grow scrolls; the outcome and the actions stay in view. */}
      <div className="-mx-1 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-1 pb-1">
        {/* To */}
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${titleId}-to`}>
            <Label text="To" />
          </label>
          {destinations.length === 0 && unavailableDestinations.length === 0 ? (
            <p className="text-sm text-muted-foreground">No profiles are set up on this host.</p>
          ) : (
            <select
              id={`${titleId}-to`}
              ref={toRef}
              value={destinationId}
              disabled={busy}
              onChange={(e) => chooseDestination(e.target.value)}
              className="min-h-11 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
            >
              {destinations.map((p) => (
                <option key={p.id} value={p.id} disabled={!connected}>
                  {p.label}
                  {p.id === sourceProfile?.id ? " · new conversation" : ""} · {p.backendId}
                  {p.billingMode === "api" ? " · spends" : ""}
                  {!connected ? " — host offline" : ""}
                </option>
              ))}
              {unavailableDestinations.map((p) => (
                <option key={`unavailable:${p.id}`} value={p.id} disabled>
                  {p.label} · {p.backendId} —{" "}
                  {!connected ? "host offline" : unavailableReasonCopy(p.reason)}
                </option>
              ))}
            </select>
          )}
        </div>

        {/* Handoff text */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-baseline justify-between gap-2">
            <label htmlFor={`${titleId}-text`}>
              <Label text="Handoff · edit freely" />
            </label>
            <span
              className={cn(
                "font-mono text-[11px]",
                over ? "text-destructive" : "text-muted-foreground",
              )}
              aria-live="polite"
            >
              {text.length} / {HANDOFF_MAX_CHARS}
            </span>
          </div>
          <textarea
            id={`${titleId}-text`}
            value={text}
            disabled={busy}
            onChange={(e) => onType(e.target.value)}
            rows={pointer ? 7 : 6}
            aria-busy={draft.state === "running" || undefined}
            aria-describedby={`${titleId}-source`}
            className="w-full resize-y rounded-lg border border-border bg-background p-3 text-sm leading-relaxed text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
          />
          <div
            id={`${titleId}-source`}
            className="flex flex-wrap items-center justify-between gap-x-3 text-[11px] text-muted-foreground"
            aria-live="polite"
          >
            <span className={cn("font-mono", draft.state === "running" && "animate-pulse")}>
              {draftLabel()}
            </span>
            {earlier?.status === "failed" ? (
              <TextButton
                tone="link"
                label="Retry earlier messages"
                disabled={!connected || busy || replaying || activeSessionId !== sourceSessionId}
                onClick={() =>
                  send({
                    type: "session_resume",
                    sessionId: sourceSessionId,
                    beforeIndex: earlier.startIndex,
                    limit: 100,
                  })
                }
              />
            ) : null}
            {draft.state === "running" ? (
              <TextButton tone="link" label="Stop" style={{ minWidth: 44 }} onClick={stopSummary} />
            ) : null}
          </div>
          {draftNote ? <p className="text-[11px] text-muted-foreground">{draftNote}</p> : null}
          {confirmReplace ? (
            <div
              role="alert"
              className="flex flex-wrap items-center gap-2 any-pointer-coarse:gap-y-4 rounded-lg border border-border p-2 text-sm"
            >
              <span className="flex-1">Replace your edits?</span>
              <Button
                tone="ghost"
                size="sm"
                block={false}
                reach
                label="Keep mine"
                onClick={() => setConfirmReplace(null)}
              />
              <Button
                tone="primary"
                size="sm"
                block={false}
                reach
                label="Replace"
                onClick={() => {
                  setText(confirmReplace.text);
                  setOrigin(confirmReplace.origin);
                  setConfirmReplace(null);
                }}
              />
            </div>
          ) : null}
          {snapshot?.running ? (
            <p className="text-xs text-muted-foreground">
              A reply is still running here. It isn't included, and it keeps running.
            </p>
          ) : null}
          {newSince > 0 ? (
            <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
              <span>
                {newSince === 1 ? "1 new message" : `${newSince} new messages`} since you opened
                this ·
              </span>
              <TextButton
                tone="link"
                label="Refresh draft"
                onClick={refreshDraft}
                disabled={busy}
              />
            </div>
          ) : null}
        </div>

        {/* References */}
        <div className="flex flex-col gap-1.5">
          <Label text="References" />
          <ul className="flex flex-wrap items-center gap-1.5" aria-label="References">
            {references.map((r) => {
              const off = r.state === "missing" || r.state === "unreadable";
              const reason =
                r.state === "missing"
                  ? "missing"
                  : r.state === "unreadable"
                    ? `not readable by ${destination?.backendId ?? "the destination"}`
                    : r.state === "checking"
                      ? "checking"
                      : undefined;
              return (
                <li
                  key={r.path}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md border border-border pl-2 font-mono text-[11px]",
                    off ? "text-muted-foreground" : "text-foreground",
                  )}
                >
                  <span className={off ? "line-through" : undefined}>{r.path}</span>
                  {reason ? (
                    <span className="font-sans text-[10px] text-muted-foreground">{reason}</span>
                  ) : null}
                  <IconButton
                    size="sm"
                    name={`Remove reference ${r.path}`}
                    icon="dismiss"
                    disabled={busy}
                    onClick={() =>
                      setReferences((current) => current.filter((x) => x.path !== r.path))
                    }
                  />
                </li>
              );
            })}
            <li>
              {adding === null ? (
                <TextButton
                  tone="link"
                  label="+ add a file"
                  onClick={() => setAdding("")}
                  disabled={busy || references.length >= HANDOFF_MAX_REFERENCES}
                />
              ) : (
                <form
                  className="flex items-center gap-1"
                  onSubmit={(e) => {
                    e.preventDefault();
                    submitReference();
                  }}
                >
                  <input
                    autoFocus
                    value={adding}
                    onChange={(e) => setAdding(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        setAdding(null);
                      }
                    }}
                    placeholder="plans/ithaca.md"
                    aria-label="Brain file path"
                    className="min-h-11 w-44 rounded-md border border-border bg-background px-2 font-mono text-xs"
                  />
                  <Button
                    tone="ghost"
                    size="sm"
                    block={false}
                    reach
                    label="Add"
                    onClick={submitReference}
                  />
                </form>
              )}
            </li>
          </ul>
          <p className="text-[11px] text-muted-foreground">
            Links in the text stay text; nothing opens on its own.
          </p>
        </div>

        {/* The source's user attachments, carried by reference (#5708) */}
        {attachable.length ? (
          <div className="flex flex-col gap-1.5">
            <Label text="Attached files" />
            <HandoffAttachmentList
              items={attachable.map((file) => ({
                id: file.fileId,
                name: attachmentName(file),
                detail: `${fileKindLabel(file)} · ${formatBytes(file.photoSet?.bytes ?? file.bytes)}`,
              }))}
              checked={carried.map((file) => file.fileId)}
              disabled={busy}
              onToggle={(id) =>
                setUnchecked((current) =>
                  current.includes(id) ? current.filter((x) => x !== id) : [...current, id],
                )
              }
            />
          </div>
        ) : null}

        {/* The message that failed, carried as it was below the handoff (#5692) */}
        {retry ? (
          <div className="flex flex-col gap-1.5" data-retried-message="">
            <Label text="Then the message that failed" />
            <div className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border bg-surface p-3 text-sm leading-relaxed text-foreground">
              {retry.text}
            </div>
            {/* Everything it carries, so nothing reaches the other profile unseen. */}
            {retry.attachmentFiles?.length || retry.files?.length ? (
              <ul aria-label="Sent with it" className="flex flex-wrap gap-1.5">
                {[
                  ...(retry.attachmentFiles ?? []).map(attachmentName),
                  ...(retry.files ?? []).map((file) => file.path),
                ].map((name) => (
                  <li
                    key={name}
                    className="rounded-md border border-border px-2 py-1 font-mono text-[11px] text-foreground"
                  >
                    {name}
                  </li>
                ))}
              </ul>
            ) : null}
            <p className="text-[11px] text-muted-foreground">
              {[
                retry.sentAt !== undefined ? `sent ${sentAtLabel(retry.sentAt)}` : null,
                retryLength(retry.text),
                retry.attachmentFiles?.length
                  ? `${retry.attachmentFiles.length} attached ${retry.attachmentFiles.length === 1 ? "file" : "files"}`
                  : null,
                retry.files?.length
                  ? `${retry.files.length} ${retry.files.length === 1 ? "track" : "tracks"}`
                  : null,
                retry.attachmentCount
                  ? `${retry.attachmentCount} ${retry.attachmentCount === 1 ? "image" : "images"}`
                  : null,
                "sent as it was",
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
        ) : null}

        {/* Not carried over, always visible */}
        <div className="flex flex-col gap-1">
          <Label text="Not carried over" />
          <ul className="list-inside list-disc text-xs text-muted-foreground">
            <li>
              the rest of this chat
              {snapshot
                ? ` (${snapshot.messages.length} ${snapshot.messages.length === 1 ? "message" : "messages"})`
                : null}
            </li>
            {snapshot && snapshot.pendingApprovals > 0 ? (
              <li className="text-destructive">
                {snapshot.pendingApprovals === 1
                  ? "1 pending approval"
                  : `${snapshot.pendingApprovals} pending approvals`}{" "}
                · stays here
              </li>
            ) : null}
            <li>remembered permissions</li>
            {snapshot?.running ? <li>a running reply · stays here</li> : null}
            {excluded.map((r) => (
              <li key={r.path}>
                {r.path} · {r.state === "missing" ? "missing" : "not readable"}
              </li>
            ))}
            {left.map((file) => (
              <li key={file.fileId}>{attachmentName(file)} · unchecked</li>
            ))}
          </ul>
        </div>
      </div>

      {/* Outcome of Start new chat (§4) */}
      <div aria-live="assertive" className="pt-3 empty:pt-0">
        {phase.kind === "creating" ? (
          <p className="text-sm text-foreground">
            Starting new chat on {destination?.label ?? "the selected profile"}…
          </p>
        ) : phase.kind === "checking" ? (
          <p className="text-sm text-foreground">Checking whether the new chat exists…</p>
        ) : phase.kind === "refused" ? (
          <div
            role="alert"
            className="flex flex-col gap-2 rounded-lg border border-destructive/50 p-3 text-sm"
          >
            <p>Couldn't start the new chat: {phase.message} Your handoff is kept.</p>
            <div className="flex flex-wrap gap-2 any-pointer-coarse:gap-y-4">
              <Button
                tone="primary"
                size="sm"
                block={false}
                reach
                label="Try again"
                onClick={start}
                disabled={Boolean(why)}
              />
              <Button
                tone="ghost"
                size="sm"
                block={false}
                reach
                label="Back to edit"
                onClick={() => root.stores.handoff.getState().setPhase({ kind: "review" })}
              />
            </div>
          </div>
        ) : phase.kind === "uncertain" ? (
          <div
            role="alert"
            className="flex flex-col gap-2 rounded-lg border border-border p-3 text-sm"
          >
            <p>
              Didn't hear back. The new chat may or may not exist. Checking again won't create a
              second one.
            </p>
            <p className="font-mono text-[11px] text-muted-foreground">
              handoff {handoffId.slice(0, 12)}…
            </p>
            <div className="flex flex-wrap gap-2 any-pointer-coarse:gap-y-4">
              <Button
                tone="primary"
                size="sm"
                block={false}
                reach
                label="Check again"
                onClick={checkAgain}
                disabled={!connected}
              />
              <Button
                tone="ghost"
                size="sm"
                block={false}
                reach
                label="Back to edit"
                onClick={() => root.stores.handoff.getState().setPhase({ kind: "review" })}
              />
            </div>
          </div>
        ) : null}
      </div>

      {/* Actions */}
      <div className="mt-3 flex flex-col gap-2 border-t border-border pt-3">
        <p className="text-xs text-muted-foreground">
          Nothing is sent until you start it.{why && phase.kind === "review" ? ` · ${why}` : ""}
        </p>
        <div className="flex gap-2 tablet:justify-end">
          <Button
            tone="ghost"
            size="md"
            block={false}
            reach
            style={{ flex: "1 1 0", width: "auto" }}
            label="Cancel"
            onClick={cancel}
            disabled={busy}
          />
          <Button
            tone="primary"
            size="md"
            block={false}
            reach
            style={{ flex: "1 1 0", width: "auto" }}
            label="Start new chat"
            onClick={start}
            disabled={Boolean(why) || busy || phase.kind !== "review"}
            ariaLabel={`Start new chat on ${destination?.label ?? "the selected profile"}`}
          />
        </div>
      </div>
    </div>
  );

  return (
    <Overlay
      open
      variant="dialog"
      size="md"
      title={retry ? "Retry on another profile" : "Continue in a new conversation"}
      subtitle={
        retry
          ? "Starts a new linked chat with this handoff and the message that failed. This one stays as it is."
          : "Starts a new linked chat. This one stays as it is."
      }
      closeLabel="Cancel handoff"
      closedBy={busy ? "none" : "any"}
      initialFocus={toRef}
      onClose={cancel}
      returnFocus={
        created
          ? () =>
              pointer
                ? document.querySelector<HTMLTextAreaElement>("[data-composer] textarea")
                : null
          : true
      }
    >
      {body}
    </Overlay>
  );
}
