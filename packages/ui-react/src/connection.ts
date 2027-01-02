import { draftSessionIds, spokenChats } from "./stores/draft-state.js";
import { purgeChat } from "./lib/chat-retirement.js";
import { photoChats } from "./lib/draft-photos.js";
import { bindTurnClock, createTurnClock } from "./ws-client/turn-clock.js";
import { attachTranscriptTimeline } from "./lib/transcript-timeline.js";
import { createConversationClient } from "./voice/conversation-client.js";
import { takeComposerTextAsAnswer } from "./lib/ask-user-typed.js";
import { holdAnswerDraft } from "./lib/answer-draft.js";
import type { ConnectionStatus } from "@schlessera/brain-ui-sdk/client";
import {
  APPROVAL_RESEND_CAPABILITY,
  INBOX_CATCH_UP_CAPABILITY,
  FOLLOW_UP_ACTIONS_CAPABILITY,
  type ClientMessage,
  type ServerMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import type { BrainUiServices } from "./root.js";
import {
  createAccountServices,
  handleSocketClose,
  registerAuthLifecycle,
} from "./ws-client/account.js";
import { createBootstrap } from "./ws-client/bootstrap.js";
import { connectionLogOf, observeConnection } from "./ws-client/connection-log.js";
import { createDeltaBuffer } from "./ws-client/delta-buffer.js";
import { createFollowUpPlacement } from "./ws-client/follow-ups.js";
import { createHistoryPages } from "./ws-client/history-pages.js";
import { createHistoryReplay } from "./ws-client/history-replay.js";
import { createInbound } from "./ws-client/inbound.js";
import { answerLocationRequest } from "./ws-client/location.js";
import { createOutbound } from "./ws-client/outbound.js";
import { createReconnectHealing } from "./ws-client/reconnect.js";
import { createRestorationDriver } from "./ws-client/restoration.js";
import {
  initialSocket,
  keepsAccount,
  socketUrl,
  verifiedLogin,
  hasConnectionGate,
} from "./ws-client/startup.js";
import { createSessionReadiness } from "./ws-client/session-readiness.js";
import { createSocketLease } from "./ws-client/socket-lease.js";
import { createTurnRetries } from "./ws-client/turn-retry.js";
import { pendingApprovals } from "./stores/chat-state.js";

export { dropConnectionContext, restoreConnectionContext } from "./ws-client/account.js";
export { RESTORE_DEADLINE_MS } from "./ws-client/restoration.js";

/**
 * Every callback and mutable queue belongs to the root supplied here.
 *
 * This composes the connection's parts (`./ws-client/`): one shared socket
 * lease, the account-scoped clients beside it, the gated outbound path, the
 * inbound routing into the typed handler map, and what a page does when its
 * socket drops and opens again.
 */
export function createWebSocketClient(root: BrainUiServices) {
  let disposed = false;
  const isActive = () => root.authLock.state.getState().phase === "active";

  const turnClock = createTurnClock(send);
  const unbindTurnClock = bindTurnClock(root.stores, turnClock);
  const log = connectionLogOf(root);
  const stopObserving = observeConnection(root);

  // An open transport alone cannot validate a login. Once one is known, wait
  // for the first frame before exposing a connected socket to stores.
  let waitingForLogin = false;
  const lease = createSocketLease({
    url: () => socketUrl(root, bootstrap.resumes() !== null),
    bootstrap: () => {
      const offer = bootstrap.offer();
      readiness.offered(offer?.requests);
      return offer;
    },
    initialSocket: () => initialSocket(root),
    disposed: () => disposed,
    active: isActive,
    noteSocketCreated: () => root.stores.connection.getState().noteSocketCreated(),
    onMessage: (message) => {
      log.alive("message");
      const bound = verifiedLogin(root);
      if (
        bound &&
        (!keepsAccount(root, bound.account) ||
          (message.type === "server_hello" && message.principalKey !== bound.principal))
      ) {
        void root.authLock.expire("Login changed");
        disconnect();
        return;
      }
      // The first legacy frame may itself target a held chat. Release
      // its handshake gate before routing that frame.
      if (lease.client()?.hello === "absent") root.stores.deletions.legacy();
      if (waitingForLogin) {
        waitingForLogin = false;
        // Connected is when due work leaves: the earlier login's goes first.
        services.drafts.login(message);
        const principal = root.stores.deletions.getState().principal;
        const running =
          message.type === "server_hello" &&
          message.principalKey === principal &&
          message.capabilities?.chatDeletion
            ? message.runningSessionIds
            : undefined;
        const same = message.type === "server_hello" && message.principalKey === principal;
        handleStatusChange("connected", { running, same });
      }
      receive(message);
      services.frameSeen();
      // Publish readiness after the hello handlers install this generation's
      // request, draft and upload capabilities. A legacy first frame works too.
      if (
        root.stores.connection.getState().awaitingFirstFrame &&
        lease.client()?.hello !== "pending"
      )
        root.stores.connection.setState({ awaitingFirstFrame: false });
    },
    onStatusChange: (status) => {
      log.transport(status);
      // Before the replays a new socket is asked for, which it counts.
      readiness.socket(status === "connected");
      handleStatusChange(status);
    },
    onClose: (close) => {
      log.closed(close);
      handleSocketClose(root, close, services.trackers);
    },
    onPong: () => log.alive("pong"),
    onProtocolError: (err) => {
      root.stores.connection
        .getState()
        .reportError(
          "PROTOCOL_ERROR",
          err.frameType
            ? `Dropped a ${err.frameType} frame: ${err.detail}`
            : `Dropped an unreadable frame: ${err.detail}`,
        );
    },
    onUnboundReply: (reply) => askForTurn(reply),
  });

  /**
   * A card's answer the client refused for want of its request's turn
   * (#5599): the host would refuse an answer that names none, and the client
   * keeps that guard. The card says why and stays answerable, and the host is
   * asked to announce the request again with its turn, so a later press goes:
   * through `approval_resend`, for that request alone, where the host offers
   * it, and otherwise by resuming the chat, which replays its history too.
   * Only a chat's pending approval is asked for; the draft has no session.
   */
  function askForTurn(reply: ClientMessage): void {
    if (reply.type !== "tool_approval" && reply.type !== "tool_denial") return;
    const chat = root.stores.chat.getState();
    const pending = pendingApprovals(chat).find((item) => item.tool.id === reply.toolUseId);
    if (!pending) return;
    chat.markApprovalUnbound(pending.key, reply.toolUseId);
    const sessionId = pending.key,
      toolUseId = reply.toolUseId;
    // After the refused send has returned: the request is a send of its own.
    if (sessionId !== null)
      queueMicrotask(() => {
        if (disposed) return;
        send(
          lease.client()?.capabilities[APPROVAL_RESEND_CAPABILITY] === true
            ? { type: "approval_resend", sessionId, toolUseId }
            : { type: "session_resume", sessionId },
        );
      });
  }

  /** The one gated path every client frame takes. */
  function send(message: ClientMessage): boolean {
    const at = turnClock.now();
    const sent = outbound(message);
    if (sent) turnClock.sent(message, at);
    return sent;
  }

  const readiness = createSessionReadiness(root, {
    log,
    healing: () => healing,
    voiceOwned: (sessionId) => conversation.historyOwnerFor(sessionId) !== undefined,
  });
  const history = createHistoryReplay(root, {
    socket: lease.client,
    requestFull: (sessionId) => {
      if (lease.client()?.send({ type: "session_resume", sessionId }))
        readiness.askedWhole(sessionId);
    },
  });

  /** Every frame of the socket, an incremental history made whole first (#6277). */
  function receive(message: ServerMessage): void {
    if (message.type === "server_hello") bootstrap.greeted(message);
    const frame = history.receive(message);
    if (!frame) return;
    turnClock.frame(frame);
    inbound.handleServerMessage(frame);
  }

  const restoration = createRestorationDriver(root, { send, disposed: () => disposed });
  const pages = createHistoryPages(root, lease.client, restoration.progress, {
    whole: (message) => history.resume(message, (resume) => lease.client()?.send(resume) ?? false),
    asked: readiness.asked,
    superseded: readiness.superseded,
  });
  const outbound = createOutbound(root, {
    socket: lease.client,
    resumeHistory: (message) => {
      const sent = pages.resume(message);
      if (sent) healing.asked(message.sessionId);
      return sent;
    },
    historyOwnerFor: (sessionId) => conversation.historyOwnerFor(sessionId),
    loadDialogue: (sessionId) => conversation.loadDialogue(sessionId),
    restoration,
  });
  const services = createAccountServices(root, {
    send,
    socket: lease.client,
    noteTurnSend: (requestId) => turnClock.started(requestId),
  });
  const { readOwner, adoption, ...conversation } = createConversationClient(
    root,
    send,
    (sessionId, text) =>
      takeComposerTextAsAnswer(root.stores.chat.getState(), sessionId, text, (answer) => {
        const draftId = root.stores.drafts.getState().idFor(sessionId);
        const giveBack = holdAnswerDraft(root, draftId, answer);
        void services.answers.submit(answer).then((result) => {
          giveBack(
            result === "admitted"
              ? undefined
              : (current) => [current, text].filter(Boolean).join("\n\n"),
          );
        });
      }),
  );
  const timeline = attachTranscriptTimeline(root.stores.chat, conversation.state);

  const deltas = createDeltaBuffer(root.stores.chat);
  const healing = createReconnectHealing(root, send, readiness.reading);
  const bootstrap = createBootstrap(root, {
    historyOwnerFor: (sessionId) => conversation.historyOwnerFor(sessionId),
    healing,
    history,
    pages,
    services,
  });
  const retries = createTurnRetries(root.stores.chat, send);
  const followUps = createFollowUpPlacement(root, {
    send,
    changeable: () => lease.client()?.capabilities[FOLLOW_UP_ACTIONS_CAPABILITY] === true,
    drafts: () => services.drafts,
    healing,
  });
  // Clear a pending take synchronously. A switch away and back can occur
  // before React commits the effect that inserts it into the draft.
  let insertDraft: string | undefined;
  const stopClosedView = root.stores.chat.subscribe((chat, old) => {
    if (chat.composerInsert !== old.composerInsert)
      insertDraft = chat.composerInsert
        ? root.stores.drafts.getState().idFor(chat.activeSessionId)
        : undefined;
    if (chat.composerInsert && chat.activeSessionId !== old.activeSessionId)
      chat.clearComposerInsert(chat.composerInsert.seq);
    if (
      root.stores.deletions.getState().closedView &&
      (chat.activeSessionId || chat.draft !== old.draft)
    )
      root.stores.deletions.setState({ closedView: null, closedKey: null });
  });
  const stopClosedDraft = root.stores.drafts.subscribe((drafts, old) => {
    if (insertDraft) {
      const chat = root.stores.chat.getState();
      if (chat.composerInsert && drafts.idFor(chat.activeSessionId) !== insertDraft)
        chat.clearComposerInsert(chat.composerInsert.seq);
    }
    if (drafts.fresh !== old.fresh && root.stores.deletions.getState().closedView)
      root.stores.deletions.setState({ closedView: null, closedKey: null });
  });
  const retainedKeys = () => {
    const { chat, drafts, trackers, deletions } = root.stores;
    const { sessionId, profile } = conversation.state.getState();
    const voice =
      sessionId ?? (profile?.historyOwnerId ? `dialogue:${profile.historyOwnerId}` : null);
    return [
      ...(chat.getState().activeSessionId ? [chat.getState().activeSessionId!] : []),
      ...root.stores.sessions
        .getState()
        .sessions.flatMap((row) =>
          row.handoffFrom ? [row.id, row.handoffFrom.sessionId] : [row.id],
        ),
      ...Object.keys(chat.getState().buffers),
      ...Object.keys(chat.getState().turnRetries),
      ...Object.keys(trackers.getState().records),
      ...Object.values(drafts.getState().drafts).flatMap(draftSessionIds),
      ...services.answers.held().flatMap((a) => (a.sessionId ? [a.sessionId] : [])),
      ...(voice ? [voice] : []),
      ...photoChats(root),
      ...deletions.getState().validating,
    ];
  };
  const detachDeletions = root.stores.deletions.attach({
    retainedKeys,
    readOwner,
    purge(key, local, confirmed) {
      deltas.discard(key);
      history.forget(key);
      readiness.forget(key);
      inbound.forget(key);
      const { chat, drafts } = root.stores;
      const view = chat.getState().activeSessionId;
      const { fresh, drafts: held } = drafts.getState();
      const active =
        view === key ||
        // A voice-only chat has no session: read its owner before its profile goes.
        (view === null &&
          (conversation.ownsNewChat(key) ||
            (!confirmed && !!held[fresh] && spokenChats(held[fresh]).includes(key))));
      conversation.retire(key, confirmed);
      if (!confirmed) return purgeChat(root, key, local, false, active);
      retries.retire(key);
      services.answers.retire(key);
      const { closedKey, closedView } = root.stores.deletions.getState();
      const gone = services.drafts.retire(key);
      // The new-chat view can get another id here, but nobody left the closed chat's.
      if (closedView) root.stores.deletions.setState({ closedKey, closedView });
      purgeChat(root, key, local, true, active, gone);
      root.localWork?.retire?.(key, gone);
    },
    refresh(switched, same) {
      const { sessions, handoff } = root.stores;
      if (switched) root.stores.chat.setState({ composerInsert: null });
      if (same) sessions.supersede();
      else if (switched) {
        sessions.reset();
        handoff.getState().setLinks([]);
      }
      void sessions.getState().refresh();
    },
    relist() {
      // A list still on its way may predate this socket, and so name a chat
      // whose deletion no frame will report. The rows already here are checked.
      const { sessions } = root.stores;
      if (sessions.getState().loading) void sessions.getState().refresh();
    },
    resume(key) {
      if (!isActive()) return;
      conversation.restored(key);
      restoration.validated(key);
      services.drafts.validated(key);
      services.answers.validated(key);
      retries.checkDelivery(key);
    },
  });
  const inbound = createInbound(root, {
    disposed: () => disposed,
    conversation,
    adoption,
    deltas,
    pages,
    healing,
    restoration,
    readiness,
    retries,
    followUps,
    services,
    // Read at call time: inbox subscriptions and resume revalidation take the
    // client's public `send`, the one a card's decision frame takes.
    send: (message) => client.send(message),
    catchesUpInbox: () => lease.client()?.capabilities[INBOX_CATCH_UP_CAPABILITY] === true,
    socketSend: (message) => {
      lease.client()?.send(message);
    },
    requestBrowserLocation: (msg) => {
      const opened = root.stores.connection.getState().socketOpens;
      // Nothing here marks the request answered, so an answer that did not
      // go out leaves it to the agent's own timeout.
      void answerLocationRequest(
        msg,
        lease.pinned(() => opened === root.stores.connection.getState().socketOpens),
      );
    },
  });

  /** `first` is what a deferred connection's first frame said. */
  function handleStatusChange(
    status: ConnectionStatus,
    first?: { running?: string[]; same?: boolean },
  ): void {
    // An open transport cannot authorize replay of a prior login's session.
    // Count it for stale network polls, but defer the connected callbacks.
    waitingForLogin =
      status === "connected" && !first && (services.drafts.named() || !!verifiedLogin(root));
    if (waitingForLogin) {
      root.stores.connection.setState({ awaitingFirstFrame: true });
      root.stores.connection.getState().noteSocketOpen();
      return;
    }
    // Install each gate before the socket-open subscribers can resume a
    // held send. Other sessions are independently released as reads return.
    if (status === "connected") {
      const { deletions, chat } = root.stores;
      const active = chat.getState().activeSessionId;
      // Revalidating a live editor makes the browser blur it and commit
      // an IME composition. A fresh same-login running turn is already
      // positive evidence. It never clears an earlier fence or lost POST.
      const live =
        active && first?.running?.includes(active) && !deletions.getState().validating.has(active)
          ? active
          : null;
      void deletions.validate(retainedKeys().filter((key) => key !== live));
      // The desktop list can stay mounted throughout a disconnect. Supersede
      // the previous connection's page walk after capturing its retained keys.
      // The same login keeps its rows until the new read answers. Each of them
      // is checked above, and one whose chat is gone leaves with its chat.
      const { sessions, handoff } = root.stores;
      if (
        deletions.getState().principal &&
        (sessions.getState().loaded || sessions.getState().loading)
      ) {
        if (first?.same) sessions.supersede();
        else {
          sessions.reset();
          handoff.getState().setLinks([]);
        }
        void sessions.getState().refresh();
      }
    }
    root.stores.connection.setState({
      wsStatus: status,
      awaitingFirstFrame:
        status === "connected" && (!!first || lease.client()?.hello === "pending"),
    });
    if (status !== "connected") {
      root.stores.deletions.socketDown();
      history.connectionChanged();
      pages.clear();
      services.socketDown();
      turnClock.disconnected();
    }
    if (status === "connected") {
      inbound.resetTurns();
      if (!first) root.stores.connection.getState().noteSocketOpen();
      retries.connected();
    }
    // A status change can be followed by a history replay that rewrites the
    // buffer, so land whatever is still buffered before anything reads it. In a
    // hidden tab requestAnimationFrame does not run at all, which is exactly the
    // case where deltas could otherwise sit unapplied across a reconnect.
    deltas.flush();
    if (status === "disconnected") {
      // Nothing sent can be confirmed until the next snapshot (#684).
      root.stores.inbox.getState().connectionLost();
      retries.disconnected();
      healing.disconnected();
    } else if (status === "connected") {
      healing.connected();
    }
  }

  /** Acquire a connection lease. Several consumers may share one root safely. */
  function connect(): () => void {
    // Standalone ChatPage consumers have no account probe. Their first
    // explicit lease still restores the device queue on an offline reload.
    if (
      !disposed &&
      !hasConnectionGate(root) &&
      root.stores.connection.getState().vpnStatus === "checking"
    )
      services.startStandalone();
    return lease.acquire(disconnect);
  }

  function disconnect(): void {
    restoration.socketClosed();
    lease.close();
    log.ended();
    readiness.ended();
    handleStatusChange("disconnected");
    root.stores.activity.getState().setSupported(false);
    root.stores.activity.getState().resetSubscriptions();
    root.stores.inbox.getState().setSupported(false);
  }

  const client = {
    /** @internal Concrete live voice controller; the ordinary chat path stays independent. */
    conversation,
    connect,
    send,
    retryTurn: retries.retryTurn,
    checkRetryDelivery: retries.checkDelivery,
    /** Retry this root's socket, skipping any remaining backoff. */
    reconnectNow: (): void => {
      lease.client()?.reconnectNow();
    },
    /** Send again and Check again for a send the host never confirmed (D52 §5, #951). */
    drafts: {
      /** Send the held snapshot once more, under a new request id; false when it could not leave. */
      resend: (requestId: string) => services.drafts.resend(requestId),
      /** Ask the host whether it accepted the held send. Reads only. */
      check: (requestId: string) => services.drafts.check(requestId),
      /** Put the held send's text and images back into its own draft. */
      edit: (requestId: string) => services.drafts.edit(requestId),
      /** Send again for an outgoing snapshot's send (#3155): a new request replaces it. */
      resendSnapshot: (requestId: string) => services.drafts.resendSnapshot(requestId),
      /** Send a held snapshot restored after reload (#3155), only on this explicit call. */
      sendPaused: (draftId: string, snapshotId: string) =>
        services.drafts.sendPaused(draftId, snapshotId),
      /**
       * Check again for a draft save whose answer was lost (#3155): one
       * read of the draft, never a save. `saved` when the host holds exactly
       * what that save sent.
       */
      checkSave: (draftId: string) => services.drafts.checkSave(draftId),
    },
    /** Delete a pending follow-up before the agent receives it (#6568). */
    withdrawFollowUp: followUps.withdraw,
    /** Run a pending follow-up earlier or later in its queue (#6569). */
    moveFollowUp: followUps.move,
    /** Change a pending follow-up's text before the agent receives it (#6571). */
    followUpEdits: {
      /** Open an editor; the host holds the follow-up while it is open. */
      begin: followUps.edits.begin,
      /** What the editor now holds. */
      type: followUps.edits.type,
      /** Save it; unchanged text is given up instead. */
      save: followUps.edits.save,
      /** Give the edit up, unsaved text included. */
      cancel: followUps.edits.cancel,
    },
    handleServerMessage: inbound.handleServerMessage,
    answers: services.answers,
    /**
     * Apply every buffered delta now. Production never needs to: every path
     * that reads the transcript flushes first. Tests force the frame with it.
     */
    flushChatDeltas: deltas.flush,
    dispose() {
      inbound.resetTurns();
      if (disposed) return;
      disposed = true;
      stopClosedView();
      stopClosedDraft();
      detachDeletions();
      unbindTurnClock();
      pages.dispose();
      timeline.dispose();
      conversation.dispose();
      retries.clearTimers();
      followUps.edits.dispose();
      disconnect();
      stopObserving();
      readiness.dispose();
      services.dispose();
      healing.dispose();
      history.dispose();
      restoration.dispose();
      stopRestoration();
    },
  };
  const stopRestoration = restoration.start();
  registerAuthLifecycle(root, {
    drop() {
      root.stores.deletions.drop();
      disconnect();
      services.dispose();
      retries.clearTimers();
      healing.drop();
      bootstrap.clear();
      history.clear();
    },
    restore() {
      services.restore();
      client.answers = services.answers;
      // An embedder can own a lease outside the protected gate. Remounting
      // ChatPage is then optional, so restore that surviving owner too.
      queueMicrotask(() => {
        if (!disposed && lease.owners() > 0 && !lease.client() && isActive()) {
          const release = connect();
          release();
        }
      });
    },
  });
  return client;
}
