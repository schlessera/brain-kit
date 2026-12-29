import { useCallback, useEffect, useReducer, useRef } from "react";
import type { SessionExportLimits, SessionExportStatus } from "@schlessera/brain-ui-sdk/protocol";
import { useBrainUiRoot } from "../root-context.js";
import {
  downloadSessionExport,
  sessionExportFailure,
  type SessionExportFailure,
} from "../lib/session-export.js";

const POLL_MS = 1000;

/** What the export sheet shows of one session (#2778). */
interface SessionExportView {
  readonly phase: "loading" | "before" | "preparing" | "ready" | "ended";
  readonly limits?: SessionExportLimits;
  readonly status?: SessionExportStatus;
  /** Why the export ended, or why the last thing asked for did not happen. */
  readonly failure?: SessionExportFailure;
  /** A request is on its way. */
  readonly busy?: "prepare" | "cancel" | "discard" | "download";
  /** Why the last poll could not say how the export stands; what is shown may be old. */
  readonly stale?: SessionExportFailure;
  /** The browser was handed a download from this sheet. */
  readonly handed?: boolean;
}

/** The phase a status is in. An unknown state cannot be fetched, so it reads as ended. */
function viewOf(status: SessionExportStatus): Pick<SessionExportView, "phase" | "failure"> {
  if (status.state === "preparing" || status.state === "ready") return { phase: status.state };
  const refusal =
    status.outcome ??
    ({ code: status.state === "cancelled" ? "cancelled" : "expired", retry: false } as const);
  return { phase: "ended", failure: { kind: "refused", refusal } };
}

/**
 * One session's export as the sheet drives it: it joins an export that is
 * already preparing or ready, whoever asked for it, and otherwise starts from
 * the beginning. Closing the sheet only stops the asking; the server goes on.
 */
export function useSessionExport(sessionId: string) {
  const { api } = useBrainUiRoot();
  const [view, change] = useReducer(
    (now: SessionExportView, next: Partial<SessionExportView>) => ({ ...now, ...next }),
    { phase: "loading" },
  );
  // Answers that arrive after the sheet closed, or after a newer request, are dropped.
  const turn = useRef(0);

  const ask = useCallback(
    async <T>(request: () => Promise<T>, then: (value: T) => Partial<SessionExportView>) => {
      const mine = ++turn.current;
      let next: Partial<SessionExportView>;
      try {
        next = then(await request());
      } catch (error) {
        next = { failure: sessionExportFailure(error) };
      }
      if (turn.current === mine) change({ busy: undefined, stale: undefined, ...next });
    },
    [],
  );

  const load = useCallback(() => {
    change({ phase: "loading", failure: undefined, status: undefined });
    return ask(
      async () => {
        try {
          return { listed: await api.sessionExports(sessionId) };
        } catch (error) {
          return { failure: sessionExportFailure(error) };
        }
      },
      (answer) => {
        if ("failure" in answer) return { phase: "ended", failure: answer.failure };
        const { limits, exports } = answer.listed;
        const status = exports.find(({ state }) => state === "preparing" || state === "ready");
        return status ? { limits, status, ...viewOf(status) } : { limits, phase: "before" };
      },
    );
  }, [api, ask, sessionId]);

  useEffect(() => {
    const turns = turn;
    void load();
    return () => void turns.current++;
  }, [load]);

  const id = view.status?.id;
  const live = (view.phase === "preparing" || view.phase === "ready") && !view.busy;
  useEffect(() => {
    if (!live || !id) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const again = () => (timer = setTimeout(() => void poll(), POLL_MS));
    const poll = async () => {
      let next: Partial<SessionExportView>;
      try {
        const status = await api.sessionExport(sessionId, id);
        // A refused download stays said until the reader does something about it.
        next = { status, stale: undefined, ...viewOf(status) };
      } catch (error) {
        const failure = sessionExportFailure(error);
        // A store that cannot answer now says nothing about the export itself.
        next =
          failure.kind === "refused" && !failure.refusal.retry
            ? { phase: "ended", failure }
            : { stale: failure };
      }
      if (stopped) return;
      change(next);
      if (next.phase !== "ended") again();
    };
    again();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [api, id, live, sessionId]);

  const prepare = useCallback(() => {
    change({ busy: "prepare", failure: undefined, handed: false });
    return ask(
      () => api.startSessionExport(sessionId),
      (status) => ({ status, ...viewOf(status) }),
    ).then(() => undefined);
  }, [api, ask, sessionId]);

  const end = useCallback(
    (busy: "cancel" | "discard") => {
      if (!id) return;
      change({ busy, failure: undefined });
      void ask(
        () => api.endSessionExport(sessionId, id),
        (status) =>
          busy === "discard"
            ? { phase: "before", status: undefined, handed: false }
            : { status, ...viewOf(status) },
      );
    },
    [api, ask, id, sessionId],
  );

  const download = useCallback(() => {
    if (!id) return;
    change({ busy: "download", failure: undefined });
    void ask(
      () => downloadSessionExport(api, sessionId, id),
      (failure) =>
        failure
          ? {
              failure,
              // Only a busy server leaves the file there to try again.
              ...(failure.kind === "refused" && !failure.refusal.retry
                ? { phase: "ended" as const }
                : {}),
            }
          : { handed: true },
    );
  }, [api, ask, id, sessionId]);

  return {
    view,
    load,
    prepare,
    cancel: () => end("cancel"),
    discard: () => end("discard"),
    download,
  };
}
