import { useStore } from "zustand";
import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Button, Icon, Label, Overlay } from "@schlessera/brain-ui-kit";
import { useBrainUiRoot, useRootStore } from "../../root-context.js";
import { formatRelativeTime } from "../../lib/format-time.js";
import type { Refusal, Review } from "../../stores/chat-deletion-state.js";
import { DeletionStatus, deletionResults } from "./deletion-status.js";

const refusal: Record<Refusal, [string, string]> = {
  busy: [
    "Can't delete yet",
    "Something in this chat is still running or queued. This request deleted nothing. Stop it or let it finish, then delete again. Stopping doesn't undo what it already changed.",
  ],
  stale: [
    "This chat changed while you were reviewing",
    "This request deleted nothing. Review it again to delete the current version.",
  ],
  unsupported: [
    "Couldn't delete this chat",
    "This chat's backend can't remove its history yet. This request deleted nothing.",
  ],
  unavailable: [
    "Can't delete this chat from here",
    "This request deleted nothing. The chat may already be deleted, or it isn't yours to delete.",
  ],
  unauthorized: [
    "Couldn't delete this chat",
    "This sign-in can't delete chats on this brain. This request deleted nothing.",
  ],
  invalid: [
    "Couldn't delete this chat",
    "Something went wrong with the request. This request deleted nothing.",
  ],
  offline: ["Couldn't reach the brain", "Nothing was deleted. Try again when you're connected."],
};

/** A closed surface reads no session: every list write would cost it a render. */
const NO_ROWS: never[] = [];

type Surface = { id: string; principal: string; loginEpoch: number } & (
  | { step: "review"; review: Review }
  | { step: "sending" | "checking" | "loading" }
  | { step: "refused"; reason: Refusal }
);

function Scope({ review, live }: { review: Review; live: boolean }) {
  const { session, owner } = review;
  return (
    <>
      <div className="rounded-xl border border-border p-3">
        <strong>{session.title || "Untitled"}</strong>
        <p className="text-muted-foreground">
          your chat · {owner} · started {new Date(session.createdAt).toLocaleDateString()} · last
          active {formatRelativeTime(session.lastActiveAt)}
        </p>
      </div>
      <div>
        <Label text="Removed from this brain" />
        <p>
          Messages, replies and tool results, the voice transcript, and drafts and attachments saved
          with this chat.
        </p>
      </div>
      {live && <p>Live voice for this chat ends.</p>}
      <div>
        <Label text="Kept" />
        <p>
          Notes, files, independent recordings and changes it saved · Inbox, Activity and journal
          records · chats continued from it · what the model provider already received · exports and
          backups.
        </p>
      </div>
      <p>
        An older backup can restore this chat's text on this brain. Devices that saw the deletion
        may still hide it. Devices that are offline keep their copy until they reconnect. Older apps
        may keep copies. This can't be undone.
      </p>
    </>
  );
}

/** Consent lives only as long as this visible Sessions surface. Operation
 * evidence outlives it in the root, without a title or a focus destination. */
export function useSessionDeletion(
  container: RefObject<HTMLElement | null>,
  visible: boolean,
  wide: boolean,
  openTask?: (id: string) => void,
) {
  const root = useBrainUiRoot();
  const { deletions, sessions, connection } = root.stores;
  const { principal, loginEpoch, operations, notice } = useRootStore("deletions", (s) => s);
  const online = useRootStore("connection", (s) => s.wsStatus === "connected");
  const backends = useRootStore("provider", (s) => s.backends);
  const rows = useRootStore("sessions", (s) => (visible ? s.sessions : NO_ROWS));
  const [surface, setSurface] = useState<Surface | null>(null);
  const first = useRef<HTMLButtonElement>(null);
  const destination = useRef<HTMLElement[]>([]);
  const lifetime = useRef({ version: 0 });
  const focusStatus = useRef(false);
  const active =
    visible && principal === surface?.principal && loginEpoch === surface.loginEpoch
      ? surface
      : null;
  // Invalidate consent as soon as the surface stops belonging to this login
  // or the host retires the reviewed chat, before a stale title can paint.
  if (surface && !active) setSurface(null);
  if (active?.step === "review" && deletions.blocked(active.id))
    setSurface({
      id: active.id,
      principal: active.principal,
      loginEpoch,
      step: "refused",
      reason: "unavailable",
    });
  const step = active?.step;
  const sending = step === "sending";
  const checking = step === "checking";
  const working = useRootStore("trackers", (s) => !!active && !!s.records[active.id]);
  const find = (selector: string) =>
    container.current?.querySelector<HTMLElement>(selector) ?? null;
  const fallback = () =>
    find('[data-session-item] [role="button"][tabindex="0"]') ??
    find("[data-new-conversation] [data-bk-button]");
  const back = () => destination.current.find((t) => t.isConnected) ?? fallback();

  function close() {
    if (sending) return;
    ++lifetime.current.version;
    setSurface(null);
  }
  useLayoutEffect(() => {
    const token = lifetime.current;
    return () => {
      ++token.version;
      destination.current = [];
      focusStatus.current = false;
    };
  }, [visible, principal, loginEpoch]);
  useLayoutEffect(() => {
    if (step && !sending) first.current?.focus({ preventScroll: true });
    if (step === "review" || step === "loading" || sending) {
      deletions.setState({ reviewing: true });
      return () => deletions.setState({ reviewing: false });
    }
  }, [deletions, step, sending]);
  useLayoutEffect(() => {
    if (!checking) return;
    const token = lifetime.current.version;
    const timer = setTimeout(() => {
      if (
        token === lifetime.current.version &&
        loginEpoch === deletions.getState().loginEpoch &&
        principal === deletions.getState().principal
      )
        setSurface(null);
    }, 10000);
    return () => clearTimeout(timer);
  }, [checking, deletions, principal, loginEpoch]);

  async function review(id: string, consent?: Review) {
    if (!principal) return;
    const token = ++lifetime.current.version;
    const valid = () =>
      token === lifetime.current.version &&
      loginEpoch === deletions.getState().loginEpoch &&
      principal === deletions.getState().principal &&
      root.authLock.state.getState().phase === "active";
    const refuse = (reason: Refusal) =>
      setSurface({ id, principal, loginEpoch, step: "refused", reason });
    if (connection.getState().wsStatus !== "connected") return refuse("offline");
    setSurface({ id, principal, loginEpoch, step: "loading" });
    try {
      // Bound the entire review even when a request adapter ignores abort
      // or a refresh joins a page walk that started before confirmation.
      const signal = AbortSignal.timeout(10_000);
      const timeout = new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
      const [login] = await Promise.race([
        Promise.all([root.api.principals(signal), sessions.getState().refresh()]),
        timeout,
      ]);
      signal.throwIfAborted();
      if (!valid()) return;
      if (connection.getState().wsStatus !== "connected" || sessions.getState().refreshFailed)
        return refuse("offline");
      const owner = login.principals.find((p) => p.is_own && p.kind === "owner");
      if (!owner) return refuse("unauthorized");
      const session = sessions.getState().sessions.find((row) => row.id === id);
      if (!session || deletions.blocked(id)) return refuse("unavailable");
      const generation =
        session.generation ??
        root.connection.conversation.state.getState().dialogue[id]?.generation ??
        1;
      const snapshot: Review = {
        principal,
        session,
        owner: owner.label,
        login: owner.id,
        expected: { backendId: session.backendId ?? null, generation },
      };
      if (!consent)
        return setSurface({ id, principal, loginEpoch, step: "review", review: snapshot });
      const before = consent.session;
      if (
        consent.login !== snapshot.login ||
        consent.owner !== snapshot.owner ||
        before.createdAt !== session.createdAt ||
        before.lastActiveAt !== session.lastActiveAt ||
        before.title !== session.title ||
        before.backendId !== session.backendId ||
        before.historyOwnerId !== session.historyOwnerId ||
        consent.expected.generation !== generation
      )
        return refuse("stale");
    } catch (error) {
      if (valid())
        refuse(
          error instanceof Error &&
            "status" in error &&
            (error.status === 403 || error.status === 400)
            ? "unauthorized"
            : "offline",
        );
      return;
    }
    setSurface({ id, principal, loginEpoch, step: "sending" });
    const result = await deletions.submit(consent);
    if (!valid()) return;
    if (result === "checking") {
      focusStatus.current = true;
      setSurface({ id, principal, loginEpoch, step: "checking" });
    } else if (result === "settled" || result === "signed-out") setSurface(null);
    else refuse(result);
  }
  function open(id: string, trigger: HTMLElement) {
    focusStatus.current = false;
    const items = [
      ...container.current!.querySelectorAll<HTMLElement>('[data-session-item] [role="button"]'),
    ];
    const index = items.findIndex(
      (el) => el.closest<HTMLElement>("[data-session-item]")?.dataset.session === id,
    );
    destination.current = [trigger, ...items.slice(index + 1), ...items.slice(0, index).reverse()];
    void review(id);
  }
  const status =
    visible && operations.length ? (
      <DeletionStatus
        key={principal}
        operations={operations}
        // An older host can say who is signed in, but not answer the request.
        askable={!!principal}
        returnFocus={fallback}
      />
    ) : null;
  const backendById = useMemo(() => new Map(rows.map((row) => [row.id, row.backendId])), [rows]);
  const reason = (id: string) => {
    const backend = backendById.get(id);
    return !online
      ? "offline · connect to delete"
      : backend && backends[backend]?.capabilities.historyRemoval === false
        ? "not available for this backend"
        : undefined;
  };
  const error = active?.step === "refused" ? active.reason : null;
  const title = error
    ? refusal[error][0]
    : checking
      ? "Checking whether it was deleted"
      : "Delete this chat?";
  const retry = error === "stale" ? "Review again" : error === "offline" ? "Try again" : null;
  const live = useStore(root.connection.conversation.state, (s) => {
    if (!s.active || !active) return false;
    // A new voice-only chat has no session: its opened profile names its owner.
    const owner = s.profile?.historyOwnerId;
    const key = s.sessionId ?? (owner ? "dialogue:" + owner : null);
    return !!key && deletions.same(active.id, key);
  });
  const confirmed = active && deletions.known(active.id);
  const outcome = checking
    ? operations.find(
        ({ target }) =>
          ("sessionId" in target ? target.sessionId : "dialogue:" + target.historyOwnerId) ===
          active?.id,
      )?.receipt?.status
    : undefined;
  const overlay = (
    <>
      {visible && notice && (
        <div role="status" className="p-3 text-sm">
          {notice}
          <Button
            label="Dismiss"
            tone="ghost"
            reach
            onClick={() => deletions.setState({ notice: null })}
          />
        </div>
      )}
      <Overlay
        variant={wide ? "dialog" : "sheet"}
        open={!!active}
        title={title}
        onClose={close}
        data-delete-review=""
        closedBy={sending ? "none" : "any"}
        initialFocus={first}
        returnFocus={
          visible && !active && (!surface || principal === surface.principal)
            ? () =>
                focusStatus.current ? (find(".bk-status-indicator-btn") ?? fallback()) : back()
            : false
        }
      >
        {active && (
          <div className="flex flex-col gap-3 text-sm [overflow-wrap:anywhere]">
            {active.step === "review" && <Scope review={active.review} live={live} />}
            {step === "loading" && <p role="status">Checking the current chat…</p>}
            {sending && (
              <p role="status">
                {confirmed ? "Closed. Removing its copies…" : "Asking the brain…"}
              </p>
            )}
            {checking && (
              <p role="status">
                {outcome ? (
                  deletionResults[outcome][1]
                ) : confirmed ? (
                  "Closed · removal not confirmed"
                ) : (
                  <>
                    <Icon icon="loading" size={20} /> This chat may already be closed. Asking the
                    brain…
                  </>
                )}
              </p>
            )}
            {error && <p>{refusal[error][1]}</p>}
            <div className="grid grid-flow-col auto-cols-fr gap-3" aria-busy={sending}>
              <Button
                buttonRef={first}
                size="lg"
                tone="ghost"
                center
                reach
                ariaDisabled={sending}
                label={retry ?? (error || checking ? "Close" : "Cancel")}
                onClick={() => (retry ? void review(active.id) : close())}
              />
              {(step === "review" || sending) && (
                <Button
                  size="lg"
                  tone="danger"
                  center
                  reach
                  ariaDisabled={sending}
                  label={sending ? "Deleting…" : "Delete chat"}
                  onClick={() => {
                    if (active.step === "review") void review(active.id, active.review);
                  }}
                />
              )}
              {retry && (
                <Button size="lg" tone="ghost" center reach label="Close" onClick={close} />
              )}
              {error === "busy" && working && openTask && (
                <Button
                  size="lg"
                  tone="ghost"
                  center
                  reach
                  label="Open task"
                  onClick={() => {
                    close();
                    openTask(active.id);
                  }}
                />
              )}
            </div>
          </div>
        )}
      </Overlay>
    </>
  );
  return {
    deletion: principal ? { open, reason } : undefined,
    overlay,
    indicator: status,
  };
}
