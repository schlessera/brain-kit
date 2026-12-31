import { useCallback, useEffect, useSyncExternalStore } from "react";
import { Button, Callout } from "@schlessera/brain-ui-kit";
import type { ApifySettingsRead, TurnBudgetReceipt } from "@schlessera/brain-ui-sdk/protocol";
import type { BrainUiRoot } from "../../root.js";
import { useBrainUiRoot } from "../../root-context.js";
import { useRestoreDisabledFocus } from "../../hooks/use-restore-disabled-focus.js";
import { openApifySettings } from "../../lib/apify-focus.js";
import { COVERAGE_NOTE, receiptApify, runLine, scopeSummary, usd } from "../../lib/apify.js";

interface ApifyTurnSnapshot {
  read: ApifySettingsRead | null;
  checking: boolean;
}

const EMPTY_APIFY_SNAPSHOT: ApifyTurnSnapshot = { read: null, checking: false };

interface ApifyTurnEntry {
  epoch: number;
  snapshot: ApifyTurnSnapshot;
  listeners: Set<() => void>;
  generation: number;
  loaded: boolean;
  inFlight: boolean;
}

const apifyTurnBooks = new WeakMap<
  BrainUiRoot,
  { epoch: number; entries: Map<string, ApifyTurnEntry> }
>();

function apifyTurnKey(sessionId: string, turnId: string): string {
  return `${sessionId}\0${turnId}`;
}

function peekApifyEntry(
  root: BrainUiRoot,
  epoch: number,
  sessionId: string,
  turnId: string,
): ApifyTurnEntry | undefined {
  const book = apifyTurnBooks.get(root);
  if (!book || book.epoch !== epoch) return undefined;
  return book.entries.get(apifyTurnKey(sessionId, turnId));
}

function ensureApifyEntry(
  root: BrainUiRoot,
  epoch: number,
  sessionId: string,
  turnId: string,
): ApifyTurnEntry | null {
  let book = apifyTurnBooks.get(root);
  if (book && epoch < book.epoch) return null;
  if (!book || epoch > book.epoch) {
    if (book) {
      for (const stale of book.entries.values()) {
        stale.generation++;
        stale.inFlight = false;
      }
    }
    book = { epoch, entries: new Map() };
    apifyTurnBooks.set(root, book);
  }
  const key = apifyTurnKey(sessionId, turnId);
  let entry = book.entries.get(key);
  if (!entry) {
    entry = {
      epoch,
      snapshot: EMPTY_APIFY_SNAPSHOT,
      listeners: new Set(),
      generation: 0,
      loaded: false,
      inFlight: false,
    };
    book.entries.set(key, entry);
  }
  return entry;
}

function releaseApifyListener(
  root: BrainUiRoot,
  sessionId: string,
  turnId: string,
  entry: ApifyTurnEntry,
  onChange: () => void,
): void {
  entry.listeners.delete(onChange);
  if (entry.listeners.size > 0) return;
  entry.generation++;
  entry.inFlight = false;
  entry.loaded = false;
  const book = apifyTurnBooks.get(root);
  if (book && book.epoch === entry.epoch) {
    const key = apifyTurnKey(sessionId, turnId);
    if (book.entries.get(key) === entry) book.entries.delete(key);
    if (book.entries.size === 0) apifyTurnBooks.delete(root);
  }
}

function updateApifyEntry(entry: ApifyTurnEntry, patch: Partial<ApifyTurnSnapshot>): void {
  entry.snapshot = { ...entry.snapshot, ...patch };
  for (const listener of entry.listeners) listener();
}

function fetchApifyTurn(
  root: BrainUiRoot,
  epoch: number,
  sessionId: string,
  turnId: string,
  refresh: boolean,
): void {
  if (epoch !== root.authLock.epoch() || root.authLock.state.getState().phase !== "active") return;
  const entry = peekApifyEntry(root, epoch, sessionId, turnId);
  if (!entry || entry.listeners.size === 0) return;
  if (!refresh && (entry.loaded || entry.inFlight)) return;
  const token = ++entry.generation;
  entry.inFlight = true;
  if (refresh) updateApifyEntry(entry, { checking: true });
  void root.api
    .apify({ refresh, session: sessionId, turn: turnId })
    .then(
      (next) => {
        if (
          token === entry.generation &&
          epoch === root.authLock.epoch() &&
          root.authLock.state.getState().phase === "active"
        ) {
          entry.loaded = true;
          updateApifyEntry(entry, { read: next });
        }
      },
      () => {
        /* Not an owner, or unavailable: the receipt's own facts still show. */
      },
    )
    .finally(() => {
      if (token === entry.generation) {
        entry.inFlight = false;
        if (entry.snapshot.checking) updateApifyEntry(entry, { checking: false });
      }
    });
}

function noopSubscribe(): () => void {
  return () => {};
}

function readEmptySnapshot(): ApifyTurnSnapshot {
  return EMPTY_APIFY_SNAPSHOT;
}

/**
 * A turn's Apify share, beside its inference (#3163, R3 A). Model inference
 * and Apify stay separate groups, never one exact sum. The receipt's
 * `apifyUsd` (#3307) is admitted liability, an upper bound until the run
 * settles; an unread ledger is unknown, not zero.
 *
 * The owner's live read adds this turn's runs. While any of them is not
 * settled, a notice stays above the turn: a local Stop never proves the
 * remote run stopped, so possible further charges stay visible with Check
 * again and Details until the host settles them.
 *
 * State is shared per `(root, authEpoch, sessionId, turnId)` while mounted so
 * `ApifyTurnNoticeRow` and lazy `TurnJournalBody` deduplicate `/api/apify`
 * reads and stay synchronized when Check again refreshes. When the last
 * subscriber unmounts (or auth state leaves active/advances), the entry is
 * evicted so remounts and new sign-ins fetch fresh data.
 */
export function useApifyTurn(
  receipt: TurnBudgetReceipt | undefined,
  sessionId: string | null | undefined,
  turnId: string | undefined,
) {
  const root = useBrainUiRoot();
  const share = receiptApify(receipt);
  const relevant = share.state === "unknown" || (share.state === "known" && share.apifyUsd > 0);

  const subscribeAuth = useCallback(
    (onChange: () => void) => root.authLock.state.subscribe(onChange),
    [root],
  );
  const getAuthEpoch = useCallback(
    () => (root.authLock.state.getState().phase === "active" ? root.authLock.epoch() : -1),
    [root],
  );
  const authEpoch = useSyncExternalStore(subscribeAuth, getAuthEpoch, getAuthEpoch);

  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!relevant || !sessionId || !turnId || authEpoch < 0) return noopSubscribe();
      const entry = ensureApifyEntry(root, authEpoch, sessionId, turnId);
      if (!entry) return noopSubscribe();
      entry.listeners.add(onChange);
      return () => {
        releaseApifyListener(root, sessionId, turnId, entry, onChange);
      };
    },
    [relevant, root, authEpoch, sessionId, turnId],
  );
  const getSnapshot = useCallback(
    () =>
      relevant && sessionId && turnId && authEpoch >= 0
        ? (peekApifyEntry(root, authEpoch, sessionId, turnId)?.snapshot ?? EMPTY_APIFY_SNAPSHOT)
        : EMPTY_APIFY_SNAPSHOT,
    [relevant, root, authEpoch, sessionId, turnId],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, readEmptySnapshot);

  const check = useCallback(() => {
    if (!relevant || !sessionId || !turnId || authEpoch < 0) return;
    fetchApifyTurn(root, authEpoch, sessionId, turnId, true);
  }, [relevant, root, authEpoch, sessionId, turnId]);

  useEffect(() => {
    if (!relevant || !sessionId || !turnId || authEpoch < 0) return;
    fetchApifyTurn(root, authEpoch, sessionId, turnId, false);
  }, [relevant, root, authEpoch, sessionId, turnId]);

  return { share, read: snapshot.read, checking: snapshot.checking, check, root };
}

/** Above the turn: unresolved remote work after a local stop or an unknown start. */
export function ApifyTurnNotice({ state }: { state: ReturnType<typeof useApifyTurn> }) {
  const checkFocus = useRestoreDisabledFocus(state.checking);
  const runs = state.read?.spend.unresolved ?? [];
  if (!runs.length) return null;
  const bound = runs.reduce((sum, run) => sum + run.liability_usd, 0);
  const unconfirmed = runs.some((run) => run.abort !== null || run.state === "aborting");
  const unknown = runs.some((run) => run.remote_outcome_unknown);
  const text = unconfirmed
    ? `Stopped here. Apify hasn't confirmed the run stopped. ${usd(bound)} is held as an estimate; final charges may differ.`
    : unknown
      ? `Apify hasn't confirmed whether a run started. ${usd(bound)} stays reserved as an estimate until it reports.`
      : `${runs.length} Apify ${runs.length === 1 ? "run isn't" : "runs aren't"} settled yet. ${usd(bound)} is held as an estimate; final charges may differ.`;
  return (
    <div className="mt-2 min-w-0 space-y-2" data-apify-turn-notice role="status">
      <Callout tone="gold" text={text} />
      <div className="flex flex-wrap gap-2">
        <Button
          label={state.checking ? "Checking…" : "Check again"}
          tone="quiet"
          size="sm"
          block={false}
          reach
          disabled={state.checking}
          buttonRef={checkFocus.ref}
          onClick={() => {
            checkFocus.arm();
            state.check();
          }}
        />
        <Button
          label="Details"
          ariaLabel="Apify spend details"
          tone="quiet"
          size="sm"
          block={false}
          reach
          onClick={() => openApifySettings(state.root, "today")}
        />
      </div>
    </div>
  );
}

/** Inside Turn facts: the Apify group, separate from inference. */
export function ApifyTurnCost({ state }: { state: ReturnType<typeof useApifyTurn> }) {
  const { share, read } = state;
  if (share.state === "none") return null;
  return (
    <section className="grid min-w-0 gap-2" data-apify-turn-cost={share.state}>
      <h3 className="font-medium">Apify</h3>
      {share.state === "unknown" ? (
        <p>
          Apify spend: unknown. The Apify ledger couldn't be read for this receipt, so its spend
          isn't counted here, and it isn't $0.
        </p>
      ) : (
        <p>
          Estimated Apify liability this turn: {usd(share.apifyUsd)}; final charges may differ. It
          counts against the budgets above as dollars, never as tokens. Model inference:{" "}
          {share.inferenceUsd === null
            ? "price unknown"
            : `${usd(share.inferenceUsd)} observed lower bound`}
          .
        </p>
      )}
      {read?.spend.turn && <p>Now: {scopeSummary(read.spend.turn)}.</p>}
      {read?.spend.ledger === "unavailable" && (
        <p>Now: unknown. The Apify ledger couldn't be read.</p>
      )}
      {!!read?.spend.unresolved.length && (
        <ul className="grid gap-1">
          {read.spend.unresolved.map((run) => {
            const line = runLine(run);
            return (
              <li key={run.key} className="break-words">
                <span className="font-mono">{run.actor_id}</span> build {run.build_number}:{" "}
                {line.value}. {line.note}
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-muted-foreground">{COVERAGE_NOTE}</p>
    </section>
  );
}
