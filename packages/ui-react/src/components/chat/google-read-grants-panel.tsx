import { memo, useEffect, useMemo, useRef } from "react";
import { z } from "zod";
import type { GoogleReadGrant } from "@schlessera/brain-ui-kit";
import { GOOGLE_READ_OPERATIONS } from "@schlessera/brain-ui-sdk/tool-contracts";
import { useBrainUiRoot, useRootStore } from "../../root-context.js";
import { visibleTimeout } from "../../lib/visible-timeout.js";
import { watchSignIn } from "../../lib/auth-lock.js";
import { eagerLazyChunk } from "../../lib/lazy-chunk.js";
import { LazyChunkBoundary } from "../layout/lazy-chunk-boundary.js";
import { useConnectionStore } from "../../stores/connection-store.js";
import type { BrainUiRoot } from "../../root.js";
import type { ActivityState } from "../../stores/activity-store-types.js";
import {
  activeChat,
  useChatStore,
  type GoogleReadGrantRow,
  type SessionChat,
} from "../../stores/chat-store.js";
import { gmailDate } from "../../lib/gmail-date.js";

const LazyGoogleReadGrantsView = eagerLazyChunk(() =>
  import("./google-read-grants-view.js").then((m) => ({ default: m.GoogleReadGrantsView })),
);

export async function endGoogleReadGrant(
  root: BrainUiRoot,
  sessionId: string,
  grantId: string,
): Promise<void> {
  if (root.stores.deletions.blocked(sessionId)) return;
  const principal = root.stores.deletions.getState().principal;
  const chat = root.stores.chat;
  const view = chat.getState().googleReadGrants[sessionId];
  if (view?.ending.includes(grantId) || view?.ended.some((row) => row.id === grantId)) return;
  const signIn = root.authLock.epoch();
  const signedOut = watchSignIn(root.authLock);
  chat.getState().markGoogleReadGrant(sessionId, grantId, "ending");
  let refused: { reason: unknown } | null = null;
  try {
    await root.api.endGoogleReadGrant(sessionId, grantId);
  } catch (reason) {
    refused = { reason };
  }
  // The lock cleared this view. A later sign-in's end of the same grant is not this one's to settle.
  if (root.authLock.epoch() !== signIn) return;
  const failure = refused && readFailure(refused.reason);
  const lost = refused !== null && (failure !== "refused" || !turnedAway(refused.reason));
  const sameLogin = principal === root.stores.deletions.getState().principal;
  if (!sameLogin || root.stores.deletions.blocked(sessionId)) {
    // Another login's answer decides nothing for this one, and a chat that may be deleted shows
    // nothing. If the chat stays, the host's next list says where the grant stands.
    if (sameLogin && (!refused || lost)) doubtedEnds(root, sessionId).add(grantId);
    chat.getState().markGoogleReadGrant(sessionId, grantId, "unsettled");
    refreshGoogleReadGrants(root, sessionId);
    return;
  }
  if (failure) {
    if (lost) {
      doubtedEnds(root, sessionId).add(grantId);
      chat.getState().markGoogleReadGrantsUnverified(sessionId);
    }
    chat.getState().markGoogleReadGrant(sessionId, grantId, "live");
    if (!signedOut()) reportEndFailure(root, failure);
    if (lost) refreshGoogleReadGrants(root, sessionId);
    return;
  }
  chat.getState().markGoogleReadGrant(sessionId, grantId, "ended");
  refreshGoogleReadGrants(root, sessionId);
}

function turnedAway(reason: unknown): boolean {
  try {
    const { status } = reason as { status?: unknown };
    return typeof status === "number" && status >= 400 && status < 500;
  } catch {
    return false;
  }
}

interface SignInBooks {
  epoch: number;
  latestReads: Map<string, number>;
  endsInDoubt: Map<string, Set<string>>;
  reportedReadFailures: Map<string, Set<ReadFailure>>;
}

const books = new WeakMap<BrainUiRoot, SignInBooks>();

function booksOf(root: BrainUiRoot): SignInBooks {
  const epoch = root.authLock.epoch();
  const current = books.get(root);
  if (current?.epoch === epoch) return current;
  const fresh: SignInBooks = {
    epoch,
    latestReads: new Map(),
    endsInDoubt: new Map(),
    reportedReadFailures: new Map(),
  };
  books.set(root, fresh);
  return fresh;
}

function doubtedEnds(root: BrainUiRoot, sessionId: string): Set<string> {
  const sessions = booksOf(root).endsInDoubt;
  const doubted = sessions.get(sessionId) ?? new Set<string>();
  sessions.set(sessionId, doubted);
  return doubted;
}

function settleEndsInDoubt(
  root: BrainUiRoot,
  sessionId: string,
  grants: readonly GoogleReadGrantRow[],
): void {
  const sessions = booksOf(root).endsInDoubt;
  const doubted = sessions.get(sessionId);
  if (!doubted) return;
  sessions.delete(sessionId);
  for (const id of doubted)
    if (!grants.some((g) => g.id === id))
      root.stores.chat.getState().markGoogleReadGrant(sessionId, id, "ended");
}

type ReadFailure = "refused" | "unreadable" | "unreachable";

const READ_FAILURE_REPORTS: Record<ReadFailure, { code: string; message: string }> = {
  refused: {
    code: "GOOGLE_READ_GRANTS_REFUSED",
    message: "The request for this chat's Google read grants was answered with an error.",
  },
  unreadable: {
    code: "GOOGLE_READ_GRANTS_UNREADABLE",
    message: "The list of this chat's Google read grants could not be read.",
  },
  unreachable: {
    code: "GOOGLE_READ_GRANTS_UNREACHABLE",
    message: "This chat's Google read grants could not be checked.",
  },
};

function readFailure(reason: unknown): ReadFailure {
  try {
    if (reason instanceof Error && reason.name === "ApiRequestError" && "status" in reason)
      return "refused";
    if (reason instanceof SyntaxError) return "unreadable";
  } catch {
    /* fall through */
  }
  return "unreachable";
}

function reportReadFailure(root: BrainUiRoot, sessionId: string, failure: ReadFailure): void {
  const sessions = booksOf(root).reportedReadFailures;
  const reported = sessions.get(sessionId) ?? new Set<ReadFailure>();
  sessions.set(sessionId, reported);
  if (reported.has(failure)) return;
  reported.add(failure);
  const { code, message } = READ_FAILURE_REPORTS[failure];
  try {
    root.stores.connection.getState().reportError(code, message);
  } catch {
    /* the list already says it could not check */
  }
}

const END_FAILURE_REPORTS: Record<ReadFailure, { code: string; message: string }> = {
  refused: {
    code: "GOOGLE_READ_GRANT_END_REFUSED",
    message: "The request to end this chat's Google read grant was answered with an error.",
  },
  unreadable: {
    code: "GOOGLE_READ_GRANT_END_UNREADABLE",
    message: "The answer to ending this chat's Google read grant could not be read.",
  },
  unreachable: {
    code: "GOOGLE_READ_GRANT_END_UNREACHABLE",
    message: "Ending this chat's Google read grant could not be confirmed.",
  },
};

function reportEndFailure(root: BrainUiRoot, failure: ReadFailure): void {
  const { code, message } = END_FAILURE_REPORTS[failure];
  try {
    root.stores.connection.getState().reportError(code, message);
  } catch {
    /* the End is ready to press again, or the list is read again */
  }
}

let grantListSchema: z.ZodType<{ grants: GoogleReadGrantRow[] }> | undefined;
function getGrantListSchema() {
  if (!grantListSchema) {
    const grantTime = z.number().min(-8.64e15).max(8.64e15);
    const grantId = z.string().min(1).max(200);
    grantListSchema = z.object({
      grants: z
        .array(
          z
            .object({
              id: grantId,
              operation: z.enum(GOOGLE_READ_OPERATIONS),
              grantedAt: grantTime,
              expiresAt: grantTime,
              answeredCount: z.number().int().nonnegative(),
              limit: z.number().int().min(1),
            })
            .refine((row) => row.answeredCount <= row.limit)
            .refine(
              (row) => row.grantedAt <= row.expiresAt,
            ) satisfies z.ZodType<GoogleReadGrantRow>,
        )
        .refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length),
    });
  }
  return grantListSchema;
}

function refreshGoogleReadGrants(root: BrainUiRoot, sessionId: string): void {
  if (root.stores.deletions.blocked(sessionId)) return;
  const principal = root.stores.deletions.getState().principal;
  const reads = booksOf(root).latestReads;
  const revision = (reads.get(sessionId) ?? 0) + 1;
  reads.set(sessionId, revision);
  const signIn = root.authLock.epoch();
  const signedOut = watchSignIn(root.authLock);
  const latest = () =>
    reads.get(sessionId) === revision &&
    root.authLock.epoch() === signIn &&
    principal === root.stores.deletions.getState().principal &&
    !root.stores.deletions.blocked(sessionId);
  const failed = (failure: ReadFailure) => {
    root.stores.chat.getState().markGoogleReadGrantsUnverified(sessionId);
    if (!signedOut()) reportReadFailure(root, sessionId, failure);
  };
  void root.api.listGoogleReadGrants(sessionId).then(
    (answer: unknown) => {
      if (!latest()) return;
      let list: ReturnType<ReturnType<typeof getGrantListSchema>["safeParse"]> | undefined;
      try {
        list = getGrantListSchema().safeParse(answer);
      } catch {
        list = undefined;
      }
      if (list?.success) {
        booksOf(root).reportedReadFailures.delete(sessionId);
        settleEndsInDoubt(root, sessionId, list.data.grants);
        root.stores.chat.getState().setGoogleReadGrants(sessionId, list.data.grants);
      } else failed("unreadable");
    },
    (reason: unknown) => {
      if (latest()) failed(readFailure(reason));
    },
  );
}

const when = (ms: number) => gmailDate(new Date(ms).toISOString(), { time: true })!;

function kitGrant(row: GoogleReadGrantRow, state: GoogleReadGrant["state"]): GoogleReadGrant {
  return {
    id: row.id,
    operation: row.operation,
    grantedAt: when(row.grantedAt),
    expiresAt: when(row.expiresAt),
    answeredCount: row.answeredCount,
    limit: row.limit,
    state,
  };
}

const sessionGrantAnswers = (chat: SessionChat) =>
  chat.messages.reduce(
    (n, m) =>
      n +
      m.toolCalls.filter((t) => t.approvalKind === "google" && t.googleAnswer?.forSession).length,
    0,
  );

const grantCauses = (chat: SessionChat) =>
  chat.messages
    .flatMap((m) =>
      m.toolCalls
        .filter((t) => t.approvalKind === "google" && t.googleAnswer?.forSession)
        .map((t) => t.approvalSourceToolUseId ?? t.id),
    )
    .join("\n");

const idKey = (list: Iterable<string>) => [...new Set(list)].sort().join("\n");
const splitIds = (key: string) => (key ? key.split("\n") : []);

function closedInSession(state: ActivityState, sessionId: string, id: string): boolean {
  for (const run of Object.values(state.spans)) {
    const span = run[id];
    if (span && span.sessionId === sessionId && span.outcome !== undefined) return true;
  }
  return false;
}

function causesSettledInChat(chat: SessionChat, causes: string): string {
  if (!causes) return "";
  const watched = new Set(splitIds(causes));
  const settled: string[] = [];
  for (const m of chat.messages)
    for (const t of m.toolCalls)
      if (watched.has(t.id) && t.output !== undefined) settled.push(t.id);
  for (const id of chat.googleGrantCallsSettled ?? []) if (watched.has(id)) settled.push(id);
  return idKey(settled);
}

function resultsAfterUnnamedSessionGrant(chat: SessionChat): number {
  if (!chat.isStreaming) return -1;
  const turn = chat.messages.findLast((m) => m.role === "assistant");
  if (
    !turn?.toolCalls.some(
      (t) =>
        t.approvalKind === "google" && t.googleAnswer?.forSession && !t.approvalSourceToolUseId,
    )
  )
    return -1;
  return turn.toolCalls.filter((t) => t.output !== undefined).length;
}

const LAPSED_RECHECK_MS = 60_000;
const MAX_TIMER_MS = 2_147_483_647;

/**
 * The open chat's Google read grants, beside its network grants. Drawn only
 * when there is a row; the kit grant list UI loads lazily on first row.
 */
export const GoogleReadGrantsPanel = memo(function GoogleReadGrantsPanel() {
  const root = useBrainUiRoot();
  const sessionId = useChatStore((s) => s.activeSessionId);
  const view = useChatStore((s) =>
    s.activeSessionId ? s.googleReadGrants[s.activeSessionId] : undefined,
  );
  const records = useChatStore((s) => activeChat(s).googleReadAnswers);
  const histories = useChatStore((s) =>
    s.activeSessionId ? (s.historyLoads[s.activeSessionId] ?? 0) : 0,
  );
  const sockets = useRootStore("connection", (s) => s.socketOpens);
  const checking = useRootStore(
    "deletions",
    (s) => sessionId !== null && s.validating.has(sessionId),
  );
  const running = useChatStore((s) => activeChat(s).isStreaming);
  const granted = useChatStore((s) => sessionGrantAnswers(activeChat(s)));
  const causes = useChatStore((s) => grantCauses(activeChat(s)));
  const inChat = useChatStore((s) => causesSettledInChat(activeChat(s), causes));
  const inActivity = useRootStore("activity", (s) =>
    sessionId ? idKey(splitIds(causes).filter((id) => closedInSession(s, sessionId, id))) : "",
  );
  const settled = useMemo(
    () => idKey([...splitIds(inChat), ...splitIds(inActivity)]),
    [inChat, inActivity],
  );
  const results = useChatStore((s) => resultsAfterUnnamedSessionGrant(activeChat(s)));
  const seen = useRef(new Map<string, Set<string>>());
  const last = useRef<readonly unknown[] | null>(null);
  useEffect(() => {
    // An answer that a check outlived was dropped, so the end of the check reads the list again.
    if (!sessionId || checking) {
      last.current = null;
      return;
    }
    const triggers = [
      root,
      sessionId,
      records,
      histories,
      sockets,
      running,
      granted,
      results,
    ] as const;
    const changed =
      !last.current || triggers.some((value, i) => !Object.is(value, last.current![i]));
    last.current = triggers;
    let known = seen.current.get(sessionId);
    const first = !known;
    if (!known) seen.current.set(sessionId, (known = new Set()));
    const joined = splitIds(settled).filter((id) => !known.has(id));
    for (const id of joined) known.add(id);
    if (changed || (!first && joined.length > 0)) refreshGoogleReadGrants(root, sessionId);
  }, [root, sessionId, checking, records, histories, sockets, running, granted, results, settled]);

  const lapse =
    view?.verified && view.grants?.length ? Math.min(...view.grants.map((g) => g.expiresAt)) : null;
  useEffect(() => {
    if (!sessionId || lapse === null) return;
    const wait = lapse - Date.now();
    return visibleTimeout(
      () => refreshGoogleReadGrants(root, sessionId),
      Math.min(wait > 0 ? wait + 250 : LAPSED_RECHECK_MS, MAX_TIMER_MS),
    );
  }, [root, sessionId, lapse, view]);

  const rows = useMemo(() => {
    if (!view) return [];
    const listed = (view.grants ?? []).map((g) =>
      kitGrant(g, !view.verified ? "unverified" : view.ending.includes(g.id) ? "ending" : "live"),
    );
    const ended = view.ended.flatMap((r) =>
      r.operation === null ? [] : [kitGrant({ ...r, operation: r.operation }, "ended")],
    );
    return [...listed, ...ended];
  }, [view]);

  const wsOnline = useConnectionStore((s) => s.wsStatus === "connected");
  if (!sessionId || rows.length === 0) return null;
  return (
    <div
      className="py-2"
      data-google-read-grants-panel=""
      data-verified={view?.verified ? "" : undefined}
    >
      <LazyChunkBoundary
        label="google-read-grants"
        message="Couldn’t load active Google read grants. Retry when back online."
        resetKeys={[sessionId, wsOnline]}
      >
        <LazyGoogleReadGrantsView
          grants={rows}
          onEnd={(id) => endGoogleReadGrant(root, sessionId, id)}
        />
      </LazyChunkBoundary>
    </div>
  );
});
