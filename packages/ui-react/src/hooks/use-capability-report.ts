import type { CapabilityReport, WorkerHostStatus } from "@schlessera/brain-ui-sdk/protocol";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { createStore } from "zustand/vanilla";

import { ApiRequestError } from "../lib/api-client.js";
import { visibleInterval } from "../lib/visible-interval.js";
import { useBrainUiRoot } from "../root-context.js";
import type { BrainUiRoot } from "../root.js";

/** What this device last heard from `/api/status` about the server's capabilities (#3139). */
interface CapabilityEvidence {
  /** The auth epoch these facts belong to. */
  epoch: number;
  /** The last complete report. Null before one is read, and for a server that sends none. */
  report: CapabilityReport | null;
  /** The worker host's own status (#1632), from the same answer. */
  workerHost: WorkerHostStatus | null;
  /** The server answered at least once, so a null `report` means it sends none. */
  answered: boolean;
  /** This device's clock when `report` arrived. */
  receivedAt: number | null;
  /** The owner's own check is running. */
  checking: boolean;
  /** Why the latest read or check failed, in words that are safe to show. The facts above are then old. */
  failure: { by: "read" | "check"; reason: string } | null;
}

const empty = (epoch: number): CapabilityEvidence => ({
  epoch,
  report: null,
  workerHost: null,
  answered: false,
  receivedAt: null,
  checking: false,
  failure: null,
});

const READ_MS = 15_000;
/** The server bounds each probe; this only ends a check whose answer never comes. */
const CHECK_MS = 60_000;

/** Never the error's own text: it can name paths and hosts. */
function safeReason(error: unknown): string {
  if (error instanceof ApiRequestError)
    return error.status === 401 || error.status === 403
      ? "you are not signed in"
      : "the server could not finish the check";
  const name = error instanceof Error ? error.name : "";
  return name === "TimeoutError" || name === "AbortError"
    ? "the server did not answer in time"
    : "the server can't be reached";
}

const sameIdentity = (a: CapabilityReport, b: CapabilityReport) =>
  a.identity?.app === b.identity?.app &&
  a.identity?.brain === b.identity?.brain &&
  a.identity?.account === b.identity?.account &&
  a.identity?.authEpoch === b.identity?.authEpoch;

/**
 * The one reader of the server's capability report per mounted root. Every
 * surface draws from it, so they cannot disagree, and an account's report
 * leaves with the account. It is a report, never a gate: nothing here stops
 * an action, and the server decides each one for itself.
 */
function createReader(root: BrainUiRoot) {
  const state = createStore<CapabilityEvidence>(() => empty(root.authLock.epoch()));
  let users = 0,
    // Whichever request started last owns the next answer; an earlier one that arrives late is dropped.
    owner = 0;
  let stops: Array<() => void> = [];
  const active = () => root.authLock.state.getState().phase === "active";

  function clear() {
    owner++;
    state.setState(empty(root.authLock.epoch()), true);
  }

  /** Take one whole answer. Two reports are never merged. */
  function take(
    answer: { capabilityReport?: CapabilityReport; runtime?: { workerHost?: WorkerHostStatus } },
    by: "read" | "check",
  ) {
    const current = state.getState(),
      next = answer.capabilityReport ?? null;
    const known = current.report && next && sameIdentity(current.report, next);
    // An older generation of what is already shown says nothing new.
    if (known && next.generation < current.report!.generation) return;
    const newer = !known || next.generation > current.report!.generation;
    state.setState({
      report: next,
      workerHost: answer.runtime?.workerHost ?? null,
      answered: true,
      receivedAt: Date.now(),
      // A failed check stays said until a check succeeds or the facts move on.
      failure: by === "check" || newer || current.failure?.by !== "check" ? null : current.failure,
    });
  }

  /** Runs `work` as the newest request; `settle` runs only while it still is. */
  async function request<T>(
    work: (signal: AbortSignal) => Promise<T>,
    ms: number,
    settle: (result: { value: T } | { error: unknown }) => void,
  ) {
    const mine = ++owner,
      epoch = root.authLock.epoch(),
      account = root.stores.connection.getState().accountKey;
    let result: { value: T } | { error: unknown };
    try {
      result = { value: await work(AbortSignal.timeout(ms)) };
    } catch (error) {
      result = { error };
    }
    if (
      mine !== owner ||
      !active() ||
      epoch !== root.authLock.epoch() ||
      account !== root.stores.connection.getState().accountKey
    )
      return;
    settle(result);
  }

  function read() {
    // A running check answers with the same facts, newer.
    if (!active() || state.getState().checking) return;
    void request(
      (signal) => root.api.status(signal),
      READ_MS,
      (result) => {
        if ("value" in result) take(result.value, "read");
        else if (state.getState().failure?.by !== "check")
          state.setState({ failure: { by: "read", reason: safeReason(result.error) } });
      },
    );
  }

  /** "Check again": the server repeats its own probes. It enables nothing and changes no policy. */
  function check() {
    if (!active() || state.getState().checking) return;
    const reports = state.getState().report !== null || !state.getState().answered;
    state.setState({ checking: true });
    void request(
      async (signal) => {
        const workerHost = await root.api.checkWorkerHost(signal);
        return reports
          ? await root.api.status(signal)
          : { runtime: { workerHost }, capabilityReport: undefined };
      },
      CHECK_MS,
      (result) => {
        if ("value" in result) take(result.value, "check");
        else state.setState({ failure: { by: "check", reason: safeReason(result.error) } });
        state.setState({ checking: false });
      },
    );
  }

  return {
    state,
    read,
    check,
    subscribe(listener: () => void) {
      const stop = state.subscribe(listener);
      if (++users === 1) {
        if (state.getState().epoch !== root.authLock.epoch()) clear();
        let phase = root.authLock.state.getState().phase,
          epoch = root.authLock.epoch();
        stops = [
          root.authLock.state.subscribe(() => {
            const now = root.authLock.state.getState().phase;
            if (now === phase && epoch === root.authLock.epoch()) return;
            phase = now;
            epoch = root.authLock.epoch();
            clear();
            read();
          }),
          root.stores.connection.subscribe((next, previous) => {
            if (next.accountKey !== previous.accountKey) {
              clear();
              read();
            } else if (next.socketOpens !== previous.socketOpens) read();
          }),
          visibleInterval(read, 60_000, true),
        ];
        read();
      }
      return () => {
        stop();
        if (--users === 0) {
          for (const end of stops) end();
          stops = [];
          clear();
        }
      };
    },
  };
}

const readers = new WeakMap<BrainUiRoot, ReturnType<typeof createReader>>();
function readerOf(root: BrainUiRoot) {
  let reader = readers.get(root);
  if (!reader) readers.set(root, (reader = createReader(root)));
  return reader;
}

/** The root's shared capability evidence. Empty while signed out and after a change of account. */
export function useCapabilityReport(): CapabilityEvidence & {
  check: () => void;
  read: () => void;
} {
  const root = useBrainUiRoot();
  const reader = useMemo(() => readerOf(root), [root]);
  const auth = () => `${root.authLock.epoch()}:${root.authLock.state.getState().phase}`;
  const now = useSyncExternalStore(root.authLock.state.subscribe, auth, auth);
  const subscribe = useCallback((listener: () => void) => reader.subscribe(listener), [reader]);
  const value = useSyncExternalStore(subscribe, reader.state.getState, reader.state.getState);
  // The first render after an auth change can precede the reader's own clearing.
  const visible = now === `${value.epoch}:active` ? value : empty(root.authLock.epoch());
  return { ...visible, check: reader.check, read: reader.read };
}
