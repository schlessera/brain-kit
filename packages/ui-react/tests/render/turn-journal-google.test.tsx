import {
  registerTurnJournalGoogleDom,
  unregisterTurnJournalGoogleDom,
} from "./turn-journal-google-dom.js";
registerTurnJournalGoogleDom();
import { afterAll, afterEach, expect, test, vi } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { setImmediate as nodeSetImmediate } from "node:timers";
import type {
  GoogleUndoEntry,
  GoogleUndoListing,
  GoogleUndoResult,
  JournalGoogleAction,
  JournalOutwardAction,
  TurnJournalDetails,
  TurnJournalSummary,
} from "@schlessera/brain-ui-sdk/protocol";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import type { ChatMessage, ToolCall } from "../../src/stores/chat-state.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { TurnJournal } from "../../src/components/chat/turn-journal.js";
import { GoogleUnknownChangesPanel } from "../../src/components/chat/google-unknown-changes.js";
import { calendarApproval } from "../fixtures/calendar-approval.js";
import { undoGoogleInverse } from "../../src/lib/google-undo.js";
import type { LocalWork } from "../../src/lib/local-work.js";

// The journal's own words, written out here rather than read from its source (#5599).
const UNDO_ANSWER_LOST =
  "Brain lost this undo's answer, so it may have run. This row now shows where the host says it stands.";
const UNDO_LIST_UNVERIFIED =
  "Brain couldn't check which Gmail changes can be undone, so none offers Undo. Close and reopen the journal to try again.";
const UNDO_HELD = "Undo is held until Brain can check this change again.";
const NOT_HERE = /Undo is not available here yet\.$/;

// The turn journal's two Google classes (#4216): reversible calls in their own
// section, irreversible ones with the outward receipts in the operation's words.
const turnId = "odysseus-journal",
  sessionId = "ithaca",
  draft = "r-8f2c41d9e0b7a6c5";
const summary: TurnJournalSummary = {
  state: "complete",
  changedFiles: 0,
  steeringFiles: 0,
  keptFiles: 0,
  costUsd: null,
  costIsEstimate: null,
  profile: "governed",
  actor: "interactive",
  model: null,
  policyHash: null,
  sharedAttribution: false,
  observedAt: Date.UTC(2026, 6, 12),
};
const reversible = (
  id: number,
  operation: string,
  decision: JournalGoogleAction["decision"],
  target: string | null,
  tainted = false,
  admission: JournalGoogleAction["admission"] = null,
): JournalGoogleAction => ({
  id,
  at: summary.observedAt!,
  callId: `call-${id}`,
  tool: "brain_google_gmail",
  operation,
  effect: "reversible",
  target,
  tainted,
  decision,
  admission,
  revertible: false,
  undoAvailable: false,
});
const outward = (
  id: number,
  decision: JournalOutwardAction["decision"],
  target: string | null,
  operation?: string,
): JournalOutwardAction => ({
  id,
  at: summary.observedAt!,
  tool: operation ? "brain_google_gmail" : "Bash",
  action: operation ? "google_write" : "git_push",
  target,
  decision,
  historyRewrite: false,
  revertible: false,
  ...(operation
    ? { google: { callId: `call-${id}`, operation, effect: "irreversible" as const } }
    : {}),
});

const roots: BrainUiRoot[] = [];
afterEach(() => {
  // A test on its own clock (`ownClock`) goes back to real time: its components are unmounted
  // first, then the timers pending at that moment run once (happy-dom's zero-delay batch timer
  // among them, as `google-read-answered.test.tsx` explains), whatever that throws.
  if (vi.isFakeTimers())
    try {
      cleanup();
      act(() => {
        vi.runOnlyPendingTimers();
      });
    } finally {
      vi.useRealTimers();
    }
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
});
afterAll(unregisterTurnJournalGoogleDom);

/** The host's two undo routes (#4217), answered by the test; absent, they fail as an older host's would. */
interface UndoRoutes {
  compensate?(body: unknown, init?: RequestInit): Response | Promise<Response>;
  list(init?: RequestInit): Response | Promise<Response>;
  undo(inverseId: string, init?: RequestInit): Response | Promise<Response>;
}

/** The host's Google status read (#5599 item 24): by default it answers, so the viewer is the Google owner. */
type StatusRoute = (init?: RequestInit) => Response | Promise<Response>;
const OWNER: StatusRoute = () => Response.json({ account: {}, policy: {}, endpoints: [] });

/**
 * A root whose host answers every turn's journal with `extra`, the undo
 * routes with `undo`, and the Google status read with `status`.
 */
function journalRoot(
  extra: Partial<TurnJournalDetails>,
  undo?: UndoRoutes,
  status: StatusRoute = OWNER,
) {
  const root = createBrainUiRoot({
    storage: null,
    request: async (input, init) => {
      const path = new URL(String(input), "http://localhost/").pathname;
      if (path === "/api/google/status") return status(init);
      if (undo && path === `/api/sessions/${sessionId}/google/inverses`) return undo.list(init);
      if (undo?.compensate && path === `/api/sessions/${sessionId}/google/inverses/compensation`)
        return undo.compensate(JSON.parse(String(init?.body)), init);
      if (undo && path === `/api/sessions/${sessionId}/google/inverses/undo`)
        return undo.undo((JSON.parse(String(init?.body)) as { inverseId: string }).inverseId, init);
      const turn = /\/turns\/([^/]+)\/journal$/.exec(path)?.[1];
      if (turn)
        return Response.json({
          turnId: decodeURIComponent(turn),
          sessionId,
          summary,
          changes: [],
          missing: [],
          ...extra,
        } satisfies TurnJournalDetails);
      if (path.endsWith("/plan")) return Response.json({ turnId, action: "revert", paths: [] });
      if (path.endsWith("/revert")) return Response.json({ receipt: null });
      throw new Error(`Unexpected journal request: ${path}`);
    },
  });
  roots.push(root);
  root.stores.chat.getState().setActiveSession(sessionId);
  return root;
}

/** Each turn's journal, opened, on one root: the chat's journals share its undo (#5599). */
async function openJournals(root: BrainUiRoot, turns: readonly string[]) {
  const view = render(
    <BrainUiProvider root={root}>
      {turns.map((turn) => (
        <div key={turn} data-turn={turn}>
          <TurnJournal turnId={turn} summary={summary} />
        </div>
      ))}
    </BrainUiProvider>,
  );
  for (const trigger of view.getAllByRole("button", { name: /changed file/ }))
    fireEvent.click(trigger);
  await waitFor(() =>
    expect(view.getAllByRole("heading", { name: "What changed" })).toHaveLength(turns.length),
  );
  return view;
}

async function journal(extra: Partial<TurnJournalDetails>, undo?: UndoRoutes) {
  const root = journalRoot(extra, undo);
  const view = await openJournals(root, [turnId]);
  const rows = (heading: string) =>
    [
      ...view.getByRole("heading", { name: heading }).closest("section")!.querySelectorAll("li"),
    ].map((li) => li.textContent);
  return { view, rows, root };
}

test("reversible calls get their own section, ahead of the irreversible outward receipts", async () => {
  const { view, rows } = await journal({
    googleActions: [
      reversible(1, "gmail.modify", "allowed", "gmail.modify", true, "session_allowance"),
      reversible(2, "gmail.draft.save", "approved", draft),
    ],
    outwardActions: [
      outward(3, "approved", draft, "gmail.draft.send"),
      outward(4, "refused", "gmail.trash", "gmail.trash"),
      outward(5, "approved", "github.com/odysseus/voyage.git"),
    ],
  });
  const headings = [...view.container.querySelectorAll("h3")].map((h) => h.textContent);
  expect(headings.indexOf("Reversible Google calls"), "REVERSIBLE_SECTION_SHOWN").toBeGreaterThan(
    -1,
  );
  expect(headings.indexOf("Reversible Google calls"), "REVERSIBLE_BEFORE_OUTWARD").toBeLessThan(
    headings.indexOf("Outward actions"),
  );
  expect(rows("Reversible Google calls")).toEqual([
    "Gmail label change · Allowed for this chatReview recommended: the chat had read text other people wrote.",
    `Gmail draft save · Approved on its card · ${draft}`,
  ]);
  expect(rows("Outward actions"), "OUTWARD_GOOGLE_OPERATION_WORDS").toEqual([
    `Gmail send · Approved · ${draft}`,
    "Gmail trash · Refused",
    "Git push · Approved · github.com/odysseus/voyage.git",
  ]);
  const outwardTargets = [
    ...view
      .getByRole("heading", { name: "Outward actions" })
      .closest("section")!
      .querySelectorAll("[data-google-journal-target]"),
  ];
  expect(
    outwardTargets.map((span) => [span.textContent, span.className]),
    "OUTWARD_DRAFT_ID_MONO",
  ).toEqual([[draft, "bk-google-mono-id"]]);
  expect(
    view.queryByRole("button", { name: /Revert|Undo/ }),
    "GOOGLE_ROWS_HAVE_NO_REVERT",
  ).toBeNull();
});

test("an unrecognized Google operation reads Google call plus its id in mono", async () => {
  const { view, rows } = await journal({
    outwardActions: [outward(1, "policy_allowed", "evt-penelope", "contacts.future")],
  });
  expect(rows("Outward actions")).toEqual([
    "Google call contacts.future · Allowed by policy · evt-penelope",
  ]);
  expect(view.container.querySelector("[data-google-operation-id]")?.className).toBe(
    "bk-google-mono-id",
  );
});

test("a Google receipt without operation facts keeps the generic words and its target", async () => {
  const legacy: JournalOutwardAction = {
    ...outward(1, "approved", "gmail.trash", "gmail.trash"),
    google: undefined,
  };
  const unresolved: JournalOutwardAction = { ...outward(2, "declined", null, "gmail.draft.send") };
  const { rows } = await journal({ outwardActions: [legacy, unresolved] });
  expect(rows("Outward actions")).toEqual([
    "Google write · Approved · gmail.trash",
    "Gmail send · Declined · Destination unresolved",
  ]);
});

test("no reversible calls draws no reversible section; a truncated list says so", async () => {
  const empty = await journal({
    googleActions: [],
    outwardActions: [outward(1, "approved", draft, "gmail.draft.send")],
  });
  expect(
    empty.view.queryByRole("heading", { name: "Reversible Google calls" }),
    "EMPTY_REVERSIBLE_HIDDEN",
  ).toBeNull();
  cleanup();
  const truncated = await journal({
    googleActions: [reversible(1, "gmail.modify", "declined", "gmail.modify")],
    googleActionsTruncated: true,
  });
  expect(
    truncated.view.getByText(
      "Showing the first 1,000 reversible Google calls. More remain in the retained governance records.",
    ),
  ).toBeTruthy();
  expect(truncated.rows("Reversible Google calls")).toEqual(["Gmail label change · Declined"]);
});

/* ── Undo (#4217 phase 2) ───────────────────────────────────────────────── */

const entry = (
  callId: string,
  inverseId: string,
  undo: GoogleUndoEntry["undo"],
  operation = "gmail.modify",
): GoogleUndoEntry => ({
  inverseId,
  callId,
  turnId,
  operation,
  createdAt: summary.observedAt!,
  expiresAt: summary.observedAt! + 7 * 86_400_000,
  undo,
});
const listing = (
  inverses: GoogleUndoEntry[],
  changes: GoogleUndoListing["unknown"]["changes"] = [],
): GoogleUndoListing => ({
  inverses,
  truncated: false,
  unknown: { count: changes.reduce((sum, change) => sum + change.count, 0), changes },
});
const LIVE = { available: true, reason: null } as const;
const unavailable = (reason: NonNullable<GoogleUndoEntry["undo"]["reason"]>) => ({
  available: false,
  reason,
});

/**
 * A host whose listing answers are the test's, in order (the last one
 * repeats), and whose undo answers are `answer`'s. It records every read
 * and every undo request.
 */
function undoHost(
  answers: GoogleUndoListing[],
  answer: (inverseId: string) => Response | Promise<Response> = (inverseId) =>
    Response.json({ ok: true, inverseId, operation: "gmail.modify", restored: [] }),
) {
  const host = { reads: 0, undos: [] as string[] };
  const routes: UndoRoutes = {
    list: () => {
      const next = answers[Math.min(host.reads, answers.length - 1)]!;
      host.reads += 1;
      return Response.json(next);
    },
    undo: (inverseId) => {
      host.undos.push(inverseId);
      return answer(inverseId);
    },
  };
  return { host, routes };
}
const button = (view: Awaited<ReturnType<typeof journal>>["view"], name: string) =>
  view.getByRole("button", { name });
const undoLines = (view: Awaited<ReturnType<typeof journal>>["view"], heading: string) =>
  [...view.getByRole("heading", { name: heading }).closest("section")!.querySelectorAll("li")].map(
    (li) => li.querySelector("[data-google-undo]")?.getAttribute("data-google-undo") ?? null,
  );

/** One assistant turn of the chat, holding `calls`. */
const chatTurn = (...calls: ToolCall[]): ChatMessage => ({
  id: "odysseus-gmail-turn",
  role: "assistant",
  content: "",
  toolCalls: calls,
  parts: [],
  isStreaming: false,
  timestamp: summary.observedAt!,
});
/** A Gmail label change the model asked for in the chat, with its result once `output` is given. */
const gmailWrite = (output?: string): ToolCall => ({
  id: "gmail-write-1",
  name: "mcp__brain-ui__brain_google_gmail_modify",
  input: {},
  inputJson: "{}",
  status: output === undefined ? "streaming" : "complete",
  ...(output === undefined ? {} : { output }),
});
/** Gives the open chat a Google row, so its list of unknown changes has reason to read (#5599). */
function withGoogleRow(root: BrainUiRoot) {
  act(() => root.stores.chat.getState().setMessages(sessionId, [chatTurn(gmailWrite("{}"))]));
  return root;
}
/** One Gmail change whose outcome is unknown, as the listing names it. */
const unknownWrite: GoogleUndoListing["unknown"]["changes"][number] = {
  inverseId: "inv-1",
  callId: "call-1",
  turnId,
  operation: "gmail.modify",
  cause: "write",
  expired: false,
  messageIds: ["19a0c3d2e4f50602"],
  draftIds: [],
  unnamedDraft: false,
  count: 1,
};

test("Undo shows only while the listing says the inverse is available", async () => {
  const { routes } = undoHost([
    listing([
      entry("call-1", "inv-1", LIVE),
      entry("call-2", "inv-2", unavailable("expired")),
      entry("call-9", "inv-9", LIVE),
    ]),
  ]);
  const { view } = await journal(
    {
      googleActions: [
        reversible(1, "gmail.modify", "allowed", "gmail.modify"),
        reversible(2, "gmail.modify", "allowed", "gmail.modify"),
        reversible(3, "gmail.modify", "allowed", "gmail.modify"),
      ],
    },
    routes,
  );
  await waitFor(() =>
    expect(undoLines(view, "Reversible Google calls"), "UNDO_ONLY_WHILE_AVAILABLE").toEqual([
      "available",
      "expired",
      null,
    ]),
  );
  expect(view.queryAllByRole("button", { name: /^Undo this/ })).toHaveLength(1);
  expect(view.getByText("Undo expired after seven days.")).toBeTruthy();
  expect(
    view.getByText(/Undo reverses one in Gmail, once, within seven days\.$/),
    "the journal says Undo is here",
  ).toBeTruthy();
});

test("the listing joins reversible rows by callId, not by position", async () => {
  const { host, routes } = undoHost([
    listing([entry("call-2", "inv-b", LIVE), entry("call-1", "inv-a", unavailable("undone"))]),
  ]);
  const { view } = await journal(
    {
      googleActions: [
        reversible(1, "gmail.modify", "allowed", "gmail.modify"),
        reversible(2, "gmail.draft.save", "approved", draft),
      ],
    },
    routes,
  );
  await waitFor(() =>
    expect(undoLines(view, "Reversible Google calls"), "UNDO_JOINS_BY_CALL_ID").toEqual([
      "undone",
      "available",
    ]),
  );
  fireEvent.click(button(view, "Undo this Gmail draft save"));
  await waitFor(() => expect(host.undos, "UNDO_POSTS_JOINED_INVERSE").toEqual(["inv-b"]));
});

test("a Google receipt joins by its google.callId and offers Undo beside the exception", async () => {
  const { host, routes } = undoHost([
    listing([entry("call-21", "inv-escalated", LIVE, "gmail.draft.save")]),
  ]);
  const { view, rows } = await journal(
    {
      outwardActions: [
        outward(21, "approved", draft, "gmail.draft.save"),
        outward(22, "approved", draft, "gmail.draft.send"),
        outward(23, "approved", "github.com/odysseus/voyage.git"),
      ],
    },
    routes,
  );
  await waitFor(() =>
    expect(undoLines(view, "Outward actions"), "RECEIPT_JOINS_BY_GOOGLE_CALL_ID").toEqual([
      "available",
      null,
      null,
    ]),
  );
  expect(rows("Outward actions")).toEqual([
    `Gmail draft save · Approved · ${draft}Undo`,
    `Gmail send · Approved · ${draft}`,
    "Git push · Approved · github.com/odysseus/voyage.git",
  ]);
  expect(
    view.getByText(/External actions are irreversible here/).textContent,
    "RECEIPT_EXCEPTION_SAID",
  ).toContain("The exception is a Gmail draft save that replaced a draft's text");
  fireEvent.click(button(view, "Undo this Gmail draft save"));
  await waitFor(() => expect(host.undos).toEqual(["inv-escalated"]));
});

test("a refusal shows the host's message under its row, and Undo stays offered", async () => {
  const refused = "The draft was edited after this change. Nothing was changed.";
  const { routes } = undoHost([listing([entry("call-1", "inv-1", LIVE)])], (inverseId) =>
    Response.json({
      ok: false,
      inverseId,
      error: { code: "policy_denied", reason: "precondition_failed", message: refused },
    } satisfies GoogleUndoResult),
  );
  const { view } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  fireEvent.click(await waitFor(() => button(view, "Undo this Gmail label change")));
  // The refusal can render before the request settles and releases the button.
  await waitFor(() => {
    expect(
      view.container.querySelector("[data-google-undo-refusal]")?.textContent,
      "UNDO_REFUSAL_SHOWN",
    ).toBe(refused);
    expect(button(view, "Undo this Gmail label change").getAttribute("aria-disabled")).toBeNull();
  });
});

test("a request the host turned away shows why; a lost answer may have run", async () => {
  let answer: () => Response | Promise<Response> = () =>
    Response.json({ error: "Google undo requires owner access." }, { status: 403 });
  const { routes } = undoHost([listing([entry("call-1", "inv-1", LIVE)])], () => answer());
  const { view } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  const refusal = () =>
    view.container.querySelector("[data-google-undo-refusal]")?.textContent ?? null;
  fireEvent.click(await waitFor(() => button(view, "Undo this Gmail label change")));
  await waitFor(() => {
    expect(refusal(), "UNDO_TURNED_AWAY_SHOWN").toBe("Google undo requires owner access.");
    expect(button(view, "Undo this Gmail label change").getAttribute("aria-disabled")).toBeNull();
  });
  answer = () => Promise.reject(new TypeError("network down"));
  fireEvent.click(button(view, "Undo this Gmail label change"));
  await waitFor(() => expect(refusal(), "UNDO_LOST_MAY_HAVE_RUN").toBe(UNDO_ANSWER_LOST));
});

test("the listing is read again after each undo, and the row shows what it now says", async () => {
  const { host, routes } = undoHost([
    listing([entry("call-1", "inv-1", LIVE)]),
    listing([entry("call-1", "inv-1", unavailable("undone"))]),
  ]);
  const { view } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  fireEvent.click(await waitFor(() => button(view, "Undo this Gmail label change")));
  await waitFor(() => expect(host.reads, "UNDO_REREADS_LISTING").toBe(2));
  await waitFor(() => expect(view.getByText("Undone")).toBeTruthy());
  expect(view.queryByRole("button", { name: /^Undo this/ })).toBeNull();
});

test("a failed read after an undo leaves nothing offering Undo and says so", async () => {
  let reads = 0;
  const routes: UndoRoutes = {
    list: () =>
      reads++ === 0
        ? Response.json(listing([entry("call-1", "inv-1", LIVE)]))
        : Response.json(
            { error: "Google undo storage is temporarily unavailable." },
            { status: 503 },
          ),
    undo: (inverseId) =>
      Response.json({ ok: true, inverseId, operation: "gmail.modify", restored: [] }),
  };
  const { view } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  fireEvent.click(await waitFor(() => button(view, "Undo this Gmail label change")));
  await waitFor(() =>
    expect(view.queryByText(UNDO_LIST_UNVERIFIED), "UNDO_UNVERIFIED_SAID").not.toBeNull(),
  );
  expect(view.queryByRole("button", { name: /^Undo this/ }), "UNDO_UNVERIFIED_NONE").toBeNull();
});

test("a listing the host does not offer here leaves the journal without Undo, once its request has failed", async () => {
  for (const [status, error] of [
    [404, "Not found"],
    [403, "Google undo requires owner access."],
  ] as const) {
    let reads = 0;
    let fail: () => void = () => {};
    const settled = new Promise<void>((resolve) => {
      fail = resolve;
    });
    const routes: UndoRoutes = {
      list: async () => {
        reads++;
        await settled;
        return Response.json({ error }, { status });
      },
      undo: () => {
        throw new Error("no undo was offered");
      },
    };
    const { view, rows } = await journal(
      { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
      routes,
    );
    await waitFor(() => expect(reads, `LISTING_REQUEST_MADE ${status}`).toBe(1));
    expect(
      view.queryByText(NOT_HERE),
      `LISTING_PENDING_CLAIMS_NOTHING ${status}: undo is not called unavailable before the host says so`,
    ).toBeNull();
    fail();
    await waitFor(() =>
      expect(view.queryByText(NOT_HERE), `LISTING_NOT_OFFERED_SAID ${status}`).not.toBeNull(),
    );
    expect(rows("Reversible Google calls"), `LISTING_NOT_OFFERED_NO_UNDO ${status}`).toEqual([
      "Gmail label change · Allowed",
    ]);
    expect(view.queryByText(UNDO_LIST_UNVERIFIED)).toBeNull();
    cleanup();
  }
});

test("a listing the host cannot give now says it could not be checked, and offers no Undo", async () => {
  let reads = 0;
  const routes: UndoRoutes = {
    list: () => {
      reads++;
      return Response.json(
        { error: "Google undo storage is temporarily unavailable." },
        { status: 503 },
      );
    },
    undo: () => {
      throw new Error("no undo was offered");
    },
  };
  const { view, rows } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  await waitFor(() =>
    expect(view.queryByText(UNDO_LIST_UNVERIFIED), "LISTING_UNAVAILABLE_SAID").not.toBeNull(),
  );
  expect(reads, "LISTING_UNAVAILABLE_REQUEST_MADE").toBe(1);
  expect(view.queryByText(NOT_HERE), "LISTING_UNAVAILABLE_NOT_CALLED_UNOFFERED").toBeNull();
  expect(rows("Reversible Google calls"), "LISTING_UNAVAILABLE_NO_UNDO").toEqual([
    "Gmail label change · Allowed",
  ]);
});

test("the unknown changes are the chat's, drawn once beside its read grants, never in a turn journal (#5599)", async () => {
  const { routes } = undoHost([
    listing(
      [entry("call-1", "inv-1", unavailable("outcome_unknown"))],
      [
        {
          inverseId: "inv-1",
          callId: "call-1",
          turnId,
          operation: "gmail.modify",
          cause: "write",
          expired: false,
          messageIds: ["19a0c3d2e4f50602", "19a0c3d2e4f50603"],
          draftIds: [],
          unnamedDraft: false,
          count: 2,
        },
        {
          inverseId: "inv-0",
          callId: "call-0",
          turnId: "odysseus-earlier",
          operation: "gmail.modify",
          cause: "undo",
          expired: true,
          messageIds: ["19a0c3d2e4f50601"],
          draftIds: [],
          unnamedDraft: false,
          count: 1,
        },
      ],
    ),
  ]);
  const { view, root } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  await waitFor(() =>
    expect(undoLines(view, "Reversible Google calls")).toEqual(["outcome_unknown"]),
  );
  expect(
    view.queryByRole("heading", { name: "Gmail changes that may have happened" }),
    "JOURNAL_DRAWS_NO_UNKNOWN_LIST",
  ).toBeNull();
  cleanup();
  // The chat holds the Gmail write, so its list reads (#5599).
  withGoogleRow(root);
  // The chat's own list, with no journal open: drawn once, with its count.
  const panel = render(
    <BrainUiProvider root={root}>
      <GoogleUnknownChangesPanel />
    </BrainUiProvider>,
  );
  await waitFor(() =>
    expect(
      panel.queryAllByRole("heading", { name: "Gmail changes that may have happened" }),
      "CHAT_UNKNOWN_LIST_WITHOUT_JOURNAL",
    ).toHaveLength(1),
  );
  const count = panel.container.querySelector("[data-google-unknown-count]")!;
  expect(count.getAttribute("data-google-unknown-count"), "UNKNOWN_LIST_COUNT").toBe("3");
  expect(count.textContent).toMatch(/^3 messages or drafts may have changed\./);
  expect(
    panel.container.querySelectorAll("[data-google-unknown-change]"),
    "UNKNOWN_LIST_ROWS",
  ).toHaveLength(2);
  expect(panel.getByText("19a0c3d2e4f50601")).toBeTruthy();
  cleanup();
  // Beside two open journals of the chat, it is still drawn once.
  const both = render(
    <BrainUiProvider root={root}>
      <GoogleUnknownChangesPanel />
      <TurnJournal turnId="odysseus-one" summary={summary} />
      <TurnJournal turnId="odysseus-two" summary={summary} />
    </BrainUiProvider>,
  );
  for (const trigger of both.getAllByRole("button", { name: /changed file/ }))
    fireEvent.click(trigger);
  await waitFor(() =>
    expect(both.getAllByRole("heading", { name: "What changed" })).toHaveLength(2),
  );
  await waitFor(() =>
    expect(
      both.queryAllByRole("heading", { name: "Gmail changes that may have happened" }),
      "CHAT_UNKNOWN_LIST_ONCE",
    ).toHaveLength(1),
  );
});

test("the chat's list draws nothing when there is no change, or the host offers no undo here", async () => {
  for (const routes of [
    undoHost([listing([entry("call-1", "inv-1", LIVE)])]).routes,
    {
      list: () => Response.json({ error: "Google undo requires owner access." }, { status: 403 }),
      undo: () => {
        throw new Error("no undo was offered");
      },
    } satisfies UndoRoutes,
  ]) {
    let reads = 0;
    const counted: UndoRoutes = {
      list: () => {
        reads++;
        return routes.list();
      },
      undo: routes.undo,
    };
    // The chat holds a Gmail write, so its list reads (#5599).
    const root = withGoogleRow(journalRoot({}, counted));
    const panel = render(
      <BrainUiProvider root={root}>
        <GoogleUnknownChangesPanel />
      </BrainUiProvider>,
    );
    await waitFor(() => expect(reads, "CHAT_UNKNOWN_LIST_READ").toBe(1));
    await new Promise((settle) => setTimeout(settle, 20));
    expect(panel.container.innerHTML, "CHAT_UNKNOWN_LIST_EMPTY").toBe("");
    cleanup();
  }
});

test("the chat's list says why and when host start set a change aside, as the listing returns it (#5604)", async () => {
  // Two set-aside changes, each at its own time: neither shows the other's (#5604 item 54).
  const at = Date.parse("2026-07-12T09:30:00Z"),
    later = Date.parse("2026-07-12T11:00:00Z");
  const { routes } = undoHost([
    listing(
      [],
      [
        { ...unknownWrite, setAside: { reason: "write_record_unreadable", at } },
        {
          ...unknownWrite,
          inverseId: "inv-2",
          callId: "call-2",
          cause: "undo",
          setAside: { reason: "undo_record_unreadable", at: later },
        },
        { ...unknownWrite, inverseId: "inv-3", callId: "call-3" },
        // A cause this screen has no words for (a newer host's) is left out; the change is still listed.
        {
          ...unknownWrite,
          inverseId: "inv-4",
          callId: "call-4",
          setAside: { reason: "ithaca_record_moved", at } as unknown as NonNullable<
            GoogleUndoListing["unknown"]["changes"][number]["setAside"]
          >,
        },
        // So is a time no date can hold: it never reaches the formatter.
        {
          ...unknownWrite,
          inverseId: "inv-5",
          callId: "call-5",
          setAside: { reason: "write_record_unreadable", at: Number.MAX_SAFE_INTEGER },
        },
        // And a time the host never writes, a negative or a fractional one, though a date could hold it (#5604 item 54).
        {
          ...unknownWrite,
          inverseId: "inv-6",
          callId: "call-6",
          setAside: { reason: "write_record_unreadable", at: -1 },
        },
        {
          ...unknownWrite,
          inverseId: "inv-7",
          callId: "call-7",
          setAside: { reason: "write_record_unreadable", at: at + 0.5 },
        },
      ],
    ),
  ]);
  const root = withGoogleRow(journalRoot({}, routes));
  const panel = render(
    <BrainUiProvider root={root}>
      <GoogleUnknownChangesPanel />
    </BrainUiProvider>,
  );
  await waitFor(() =>
    expect(
      panel.container.querySelectorAll("[data-google-unknown-change]"),
      "CHAT_UNKNOWN_UNREADABLE_SET_ASIDE_KEEPS_LISTING",
    ).toHaveLength(7),
  );
  // Only the first two say why they were set aside: each of the others is still listed, with no such line.
  expect(
    [...panel.container.querySelectorAll("[data-google-unknown-change]")].map(
      (el) => !!el.querySelector("[data-google-unknown-set-aside]"),
    ),
    "CHAT_UNKNOWN_SET_ASIDE_ONLY_READABLE_ONES",
  ).toEqual([true, true, false, false, false, false, false]);
  const lines = [...panel.container.querySelectorAll("[data-google-unknown-set-aside]")];
  expect(
    lines.map((el) => el.getAttribute("data-google-unknown-set-aside")),
    "CHAT_UNKNOWN_SET_ASIDE_REASONS",
  ).toEqual(["write_record_unreadable", "undo_record_unreadable"]);
  expect(
    lines.map((el) => el.querySelector("time")?.getAttribute("datetime")),
    "CHAT_UNKNOWN_SET_ASIDE_AT_EACH_ITS_OWN",
  ).toEqual([new Date(at).toISOString(), new Date(later).toISOString()]);
});

test("the chat's list reads nothing until this client knows the viewer is the Google owner, then reads (#5599 item 24)", async () => {
  let statusReads = 0,
    reads = 0;
  const owner = Promise.withResolvers<Response>();
  const root = journalRoot(
    {},
    {
      list: () => {
        reads++;
        return Response.json(listing([], [unknownWrite]));
      },
      undo: () => {
        throw new Error("no undo was asked for");
      },
    },
    () => {
      statusReads++;
      return owner.promise;
    },
  );
  const panel = render(
    <BrainUiProvider root={root}>
      <GoogleUnknownChangesPanel />
    </BrainUiProvider>,
  );
  await waitFor(() => expect(statusReads, "OWNER_STATUS_READ").toBe(1));
  await new Promise((settle) => setTimeout(settle, 20));
  expect(reads, "OWNER_UNKNOWN_READS_NO_LISTING").toBe(0);
  // The host says this viewer is the Google owner: the chat's list is read, and drawn.
  await act(async () => owner.resolve(OWNER()));
  await waitFor(() => expect(reads, "OWNER_KNOWN_READS_LISTING").toBe(1));
  await waitFor(() =>
    expect(
      panel.queryAllByRole("heading", { name: "Gmail changes that may have happened" }),
      "OWNER_LISTING_SHOWN",
    ).toHaveLength(1),
  );
  expect(statusReads, "OWNER_STATUS_READ_ONCE").toBe(1);
});

test("a viewer the host says is not the Google owner reads no chat's list (#5599 item 24)", async () => {
  for (const code of [403, 404]) {
    let statusReads = 0,
      reads = 0;
    const root = journalRoot(
      {},
      {
        list: () => {
          reads++;
          return Response.json(listing([], [unknownWrite]));
        },
        undo: () => {
          throw new Error("no undo was asked for");
        },
      },
      () => {
        statusReads++;
        return Response.json({ error: "Google settings require owner access." }, { status: code });
      },
    );
    const panel = render(
      <BrainUiProvider root={root}>
        <GoogleUnknownChangesPanel />
      </BrainUiProvider>,
    );
    await waitFor(() => expect(statusReads, `NOT_OWNER_${code}_STATUS_READ`).toBe(1));
    await new Promise((settle) => setTimeout(settle, 20));
    expect(reads, `NOT_OWNER_${code}_READS_NO_LISTING`).toBe(0);
    // Another chat opens: what the host said still holds, so nothing is read for it either.
    act(() => root.stores.chat.getState().setActiveSession("scheria"));
    await new Promise((settle) => setTimeout(settle, 20));
    expect([statusReads, reads], `NOT_OWNER_${code}_STAYS_KNOWN`).toEqual([1, 0]);
    expect(panel.container.innerHTML, `NOT_OWNER_${code}_DRAWS_NOTHING`).toBe("");
    cleanup();
  }
});

/** The chat's list of Gmail changes that may have happened, drawn on `root`. */
function unknownChanges(root: BrainUiRoot) {
  const panel = render(
    <BrainUiProvider root={root}>
      <GoogleUnknownChangesPanel />
    </BrainUiProvider>,
  );
  const heading = () =>
    panel.queryAllByRole("heading", { name: "Gmail changes that may have happened" });
  return { panel, heading };
}

/** The undo routes of a chat holding one change that may have happened, counting its listing reads. */
function countedListing() {
  const counted = {
    reads: 0,
    routes: {
      list: () => {
        counted.reads++;
        return Response.json(listing([], [unknownWrite]));
      },
      undo: () => {
        throw new Error("no undo was asked for");
      },
    } satisfies UndoRoutes,
  };
  return counted;
}

/**
 * The timers the owner read leaves pending on the test's clock: its 10 s
 * deadline and its backoff's waits, told apart from any other by their
 * delays. Call `restore` in `finally`: it puts back the clock's own
 * `setTimeout` and `clearTimeout`, descriptors and all.
 */
function ownerTimers() {
  const delays = new Set([2_000, 5_000, 10_000, 15_000, 60_000]);
  const pending = new Set<unknown>();
  const setDescriptor = Object.getOwnPropertyDescriptor(globalThis, "setTimeout")!;
  const clearDescriptor = Object.getOwnPropertyDescriptor(globalThis, "clearTimeout")!;
  const set = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  globalThis.setTimeout = ((
    handler: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    const id = set(() => {
      pending.delete(id);
      handler(...args);
    }, delay);
    if (delays.has(delay ?? 0)) pending.add(id);
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: Parameters<typeof clearTimeout>[0]) => {
    pending.delete(id);
    clear(id);
  }) as typeof clearTimeout;
  return {
    pending: () => pending.size,
    restore() {
      Object.defineProperty(globalThis, "setTimeout", setDescriptor);
      Object.defineProperty(globalThis, "clearTimeout", clearDescriptor);
    },
  };
}

const UNREACHABLE = () => {
  throw new TypeError("The host could not be reached.");
};
const NOT_OWNER_ANSWER = () =>
  Response.json({ error: "Google settings require owner access." }, { status: 403 });

test("an owner read that fails is read again on a bounded backoff, and the chat's list shows once the host answers, with no navigation, reconnect or remount (#5599 item 24)", async () => {
  const clock = ownClock();
  const listed = countedListing();
  let statusReads = 0;
  // The host can't be reached for the first three reads, then answers.
  const root = journalRoot({}, listed.routes, () => (++statusReads <= 3 ? UNREACHABLE() : OWNER()));
  const { heading } = unknownChanges(root);
  await settle();
  expect([statusReads, listed.reads], "OWNER_READ_FAILED_READS_NO_LISTING").toEqual([1, 0]);
  // 2 s, 5 s, then 15 s after each failed read, and never sooner.
  for (const [wait, label] of [
    [2_000, "OWNER_RETRY_FIRST_STEP"],
    [5_000, "OWNER_RETRY_SECOND_STEP"],
    [15_000, "OWNER_RETRY_THIRD_STEP"],
  ] as const) {
    const before = statusReads;
    await clock.pass(wait - 1);
    expect(statusReads, `${label}_NOT_SOONER`).toBe(before);
    await clock.pass(1);
    expect(statusReads, label).toBe(before + 1);
  }
  expect(listed.reads, "OWNER_RECOVERED_READS_LISTING").toBe(1);
  expect(heading(), "OWNER_RECOVERED_LIST_SHOWN").toHaveLength(1);
  // Known now: the status is not read again.
  await clock.pass(10 * 60_000);
  expect(statusReads, "OWNER_KNOWN_STOPS_RETRYING").toBe(4);
});

test("an owner read's backoff stops once nothing wants the answer: no chat open, or the list closed, leaves no read and no timer (#5599 item 24)", async () => {
  const clock = ownClock();
  const timers = ownerTimers();
  try {
    const signals: (AbortSignal | null)[] = [];
    // The first read can't reach the host; every later one never answers.
    const root = journalRoot({}, undefined, (init) => {
      signals.push(init?.signal ?? null);
      return signals.length === 1 ? UNREACHABLE() : new Promise<Response>(() => {});
    });
    const { panel } = unknownChanges(root);
    await settle();
    expect([signals.length, timers.pending()], "BACKOFF_FIRST_READ_WAITS").toEqual([1, 1]);
    // No chat open: nothing wants the answer, so the backoff's wait ends and nothing reads it.
    act(() => root.stores.chat.getState().setActiveSession(null));
    await settle();
    expect(timers.pending(), "BACKOFF_NO_TIMER_WITHOUT_CHAT").toBe(0);
    await clock.pass(10 * 60_000);
    expect(signals.length, "BACKOFF_STOPS_WITHOUT_CHAT").toBe(1);
    // A chat opens again: it reads at once, its deadline pending.
    act(() => root.stores.chat.getState().setActiveSession(sessionId));
    await settle();
    expect([signals.length, timers.pending()], "BACKOFF_CHAT_READS_AGAIN").toEqual([2, 1]);
    // The list closes with that read in flight: it is cancelled, and no timer outlives the list.
    panel.unmount();
    await settle();
    expect(signals[1]?.aborted, "BACKOFF_UNMOUNT_CANCELS_READ").toBe(true);
    expect(timers.pending(), "BACKOFF_NO_TIMER_UNMOUNTED").toBe(0);
    await clock.pass(10 * 60_000);
    expect(signals.length, "BACKOFF_STOPS_UNMOUNTED").toBe(2);
  } finally {
    timers.restore();
  }
});

test("a new chat reads an owner answer not yet known at once, even while the backoff waits (#5599 item 24)", async () => {
  ownClock();
  let statusReads = 0;
  const root = journalRoot({}, undefined, () => {
    statusReads++;
    return UNREACHABLE();
  });
  unknownChanges(root);
  await settle();
  expect(statusReads, "NEW_CHAT_FIRST_READ_FAILED").toBe(1);
  act(() => root.stores.chat.getState().setActiveSession("scheria"));
  await settle();
  expect(statusReads, "NEW_CHAT_READS_UNKNOWN_AT_ONCE").toBe(2);
});

test("a sign-out ends the owner read's backoff, and a new sign-in starts it over (#5599 item 24)", async () => {
  const clock = ownClock();
  const timers = ownerTimers();
  try {
    let statusReads = 0;
    const root = journalRoot({}, undefined, () => {
      statusReads++;
      return UNREACHABLE();
    });
    root.localWork = {
      snapshotNow: async () => {},
      lock() {},
      resume: async () => true,
      dispose() {},
    } as unknown as LocalWork;
    root.stores.connection.getState().setVpnStatus("connected", "odysseus-key");
    unknownChanges(root);
    await settle();
    // Four failed reads: the next would wait a minute.
    await clock.pass(2_000);
    await clock.pass(5_000);
    await clock.pass(15_000);
    expect([statusReads, timers.pending()], "SIGN_IN_BACKOFF_GROWN").toEqual([4, 1]);
    // Signed out, with the chat still open: the backoff's wait ends.
    await act(async () => {
      await root.authLock.expire();
    });
    expect(timers.pending(), "SIGN_OUT_NO_TIMER").toBe(0);
    // Signed in again: the chat opens again, reads at once, and its failed read is retried after 2 s.
    act(() => root.authLock.dropContext());
    expect(await root.authLock.signedIn("odysseus-key"), "SIGN_IN_AGAIN").toBe(true);
    act(() => root.stores.chat.getState().setActiveSession(sessionId));
    await settle();
    expect(statusReads, "SIGN_IN_READS_AT_ONCE").toBe(5);
    await clock.pass(2_000);
    expect(statusReads, "SIGN_IN_BACKOFF_STARTS_OVER").toBe(6);
  } finally {
    timers.restore();
  }
});

test("an owner read is over at its deadline whatever the transport does: it is read again on the backoff, and a late answer from it is dropped (#5599 item 24)", async () => {
  const clock = ownClock();
  const listed = countedListing();
  // Each read never settles by itself and ignores its abort: only the test answers it.
  const answers: Array<(answer: Response) => void> = [];
  const signals: (AbortSignal | null)[] = [];
  const root = journalRoot({}, listed.routes, (init) => {
    signals.push(init?.signal ?? null);
    return new Promise<Response>((resolve) => answers.push(resolve));
  });
  const { heading } = unknownChanges(root);
  await settle();
  expect(answers.length, "DEADLINE_FIRST_READ").toBe(1);
  await clock.pass(10_000);
  expect(signals[0]?.aborted, "DEADLINE_CANCELS_READ").toBe(true);
  // The read is over though its request never settled: the backoff reads again.
  await clock.pass(2_000);
  expect(answers.length, "DEADLINE_SETTLES_READ").toBe(2);
  // The first read answers late: what it says is dropped.
  await act(async () => answers[0]!(await OWNER()));
  await settle();
  expect(listed.reads, "DEADLINE_LATE_ANSWER_DROPPED").toBe(0);
  // The read after it answers: the list is read, and drawn.
  await act(async () => answers[1]!(await OWNER()));
  await settle();
  expect(listed.reads, "DEADLINE_NEXT_READ_ANSWERS").toBe(1);
  expect(heading(), "DEADLINE_LIST_SHOWN").toHaveLength(1);
});

test("a new socket reads a known owner answer again: a viewer who became the Google owner reads the chat's list (#5599 item 24)", async () => {
  const listed = countedListing();
  let statusReads = 0;
  const root = journalRoot({}, listed.routes, () =>
    ++statusReads === 1 ? NOT_OWNER_ANSWER() : OWNER(),
  );
  const { heading } = unknownChanges(root);
  await waitFor(() => expect(statusReads, "NEW_OWNER_FIRST_READ").toBe(1));
  await new Promise((settle) => setTimeout(settle, 20));
  expect(listed.reads, "NEW_OWNER_NOT_YET_READS_NO_LISTING").toBe(0);
  act(() => root.stores.connection.getState().noteSocketOpen());
  await waitFor(() => expect(statusReads, "NEW_SOCKET_READS_OWNER_AGAIN").toBe(2));
  await waitFor(() => expect(listed.reads, "NEW_OWNER_READS_LISTING").toBe(1));
  await waitFor(() => expect(heading(), "NEW_OWNER_LIST_SHOWN").toHaveLength(1));
});

test("a socket that opens while the owner is read reads it again once that read answers (#5599 item 24)", async () => {
  const listed = countedListing();
  const first = Promise.withResolvers<Response>();
  let statusReads = 0;
  const root = journalRoot({}, listed.routes, () =>
    ++statusReads === 1 ? first.promise : NOT_OWNER_ANSWER(),
  );
  const { panel } = unknownChanges(root);
  await waitFor(() => expect(statusReads, "MID_READ_SOCKET_FIRST_READ").toBe(1));
  act(() => root.stores.connection.getState().noteSocketOpen());
  await new Promise((settle) => setTimeout(settle, 20));
  expect(statusReads, "MID_READ_SOCKET_JOINS_READ_IN_FLIGHT").toBe(1);
  // The read made before that socket answers yes; the one after it, no.
  await act(async () => first.resolve(await OWNER()));
  await waitFor(() => expect(statusReads, "MID_READ_SOCKET_READS_AGAIN").toBe(2));
  await new Promise((settle) => setTimeout(settle, 20));
  expect(panel.container.innerHTML, "MID_READ_SOCKET_LATEST_ANSWER_DRAWN").toBe("");
});

test("a new socket reads a known owner answer again, keeping the list drawn while it reads: a former owner reads the chat's list no more (#5599 item 24)", async () => {
  const listed = countedListing();
  let statusReads = 0;
  const second = Promise.withResolvers<Response>();
  const root = journalRoot({}, listed.routes, () =>
    ++statusReads === 1 ? OWNER() : second.promise,
  );
  const { panel, heading } = unknownChanges(root);
  await waitFor(() => expect(heading(), "FORMER_OWNER_LIST_SHOWN").toHaveLength(1));
  // Another chat opens: the known answer holds, so the status is not read again.
  act(() => root.stores.chat.getState().setActiveSession("scheria"));
  act(() => root.stores.chat.getState().setActiveSession(sessionId));
  await waitFor(() => expect(heading(), "FORMER_OWNER_LIST_BACK").toHaveLength(1));
  expect(statusReads, "KNOWN_OWNER_CHAT_SWITCH_NO_REREAD").toBe(1);
  const reads = listed.reads;
  act(() => root.stores.connection.getState().noteSocketOpen());
  await waitFor(() => expect(statusReads, "FORMER_OWNER_STATUS_READ_AGAIN").toBe(2));
  // The known answer holds while the new one is read: the list stays drawn.
  await new Promise((settle) => setTimeout(settle, 20));
  expect(heading(), "KNOWN_OWNER_KEEPS_LIST_WHILE_REREADING").toHaveLength(1);
  await act(async () => second.resolve(NOT_OWNER_ANSWER()));
  await waitFor(() => expect(panel.container.innerHTML, "FORMER_OWNER_DRAWS_NOTHING").toBe(""));
  // A Gmail write's result in the chat reads nothing for a former owner.
  withResults(root, 1);
  await new Promise((settle) => setTimeout(settle, 20));
  expect(listed.reads, "FORMER_OWNER_READS_NO_LISTING").toBe(reads);
});

test("the chat's list reads again once a Gmail write has its result: after the read in flight settles, never joining it or cutting it short (#5599)", async () => {
  const stalled: Array<(answer: Response) => void> = [];
  const signals: (AbortSignal | null)[] = [];
  const routes: UndoRoutes = {
    list: (init) => {
      signals.push(init?.signal ?? null);
      // The first read left before the write settled; it answers late, with no change. Any read after the second never answers.
      if (signals.length === 2) return Response.json(listing([], [unknownWrite]));
      return new Promise<Response>((resolve) => stalled.push(resolve));
    },
    undo: () => {
      throw new Error("no undo was asked for");
    },
  };
  const root = journalRoot({}, routes);
  act(() => root.stores.chat.getState().setMessages(sessionId, [chatTurn(gmailWrite())]));
  const panel = render(
    <BrainUiProvider root={root}>
      <GoogleUnknownChangesPanel />
    </BrainUiProvider>,
  );
  await waitFor(() => expect(signals.length, "CHAT_LIST_FIRST_READ").toBe(1));
  // The write's result lands while that read is still in flight: it keeps its read, and its deadline.
  act(() => root.stores.chat.getState().setMessages(sessionId, [chatTurn(gmailWrite("{}"))]));
  await new Promise((settle) => setTimeout(settle, 20));
  expect(
    signals.map((signal) => signal?.aborted),
    "CHAT_LIST_RESULT_KEEPS_READ_IN_FLIGHT",
  ).toEqual([false]);
  const heading = () =>
    panel.queryAllByRole("heading", { name: "Gmail changes that may have happened" });
  // The read in flight answers from before the write; one more read follows it, and shows the change.
  await act(async () => stalled[0]!(Response.json(listing([]))));
  await waitFor(() => expect(signals.length, "CHAT_LIST_READS_AGAIN_AFTER_WRITE").toBe(2));
  await waitFor(() => expect(heading(), "CHAT_LIST_SHOWS_NEW_CHANGE").toHaveLength(1));
  await new Promise((settle) => setTimeout(settle, 20));
  expect(signals.length, "CHAT_LIST_ONE_READ_AFTER_WRITE").toBe(2);
});

/** The open chat holding `count` Gmail writes that have their results: each count is a change the list reads for. */
function withResults(root: BrainUiRoot, count: number) {
  act(() =>
    root.stores.chat.getState().setMessages(sessionId, [
      chatTurn(
        ...Array.from({ length: count }, (_, at) => ({
          ...gmailWrite("{}"),
          id: `gmail-write-${at + 1}`,
        })),
      ),
    ]),
  );
}

test("a burst of Gmail write results while the chat's list reads makes one more read, started after the last result (#5599)", async () => {
  const stalled: Array<(answer: Response) => void> = [];
  // Each read, with how many results the chat held as it was made.
  const reads: { results: number; signal: AbortSignal | null }[] = [];
  let results = 0;
  const root = journalRoot(
    {},
    {
      list: (init) => {
        reads.push({ results, signal: init?.signal ?? null });
        return new Promise<Response>((resolve) => stalled.push(resolve));
      },
      undo: () => {
        throw new Error("no undo was asked for");
      },
    },
  );
  const panel = render(
    <BrainUiProvider root={root}>
      <GoogleUnknownChangesPanel />
    </BrainUiProvider>,
  );
  await waitFor(() => expect(reads.length, "BURST_FIRST_READ").toBe(1));
  for (let count = 1; count <= 5; count++) {
    results = count;
    withResults(root, count);
  }
  await new Promise((settle) => setTimeout(settle, 20));
  expect(
    reads.map((read) => read.signal?.aborted),
    "BURST_KEEPS_READ_IN_FLIGHT",
  ).toEqual([false]);
  // The read in flight answers: exactly one read follows it, made after the last result.
  await act(async () => stalled[0]!(Response.json(listing([]))));
  await waitFor(() => expect(reads.length, "BURST_ONE_TRAILING_READ").toBe(2));
  expect(reads[1]!.results, "TRAILING_READ_AFTER_LAST_RESULT").toBe(5);
  await act(async () => stalled[1]!(Response.json(listing([], [unknownWrite]))));
  await waitFor(() =>
    expect(
      panel.queryAllByRole("heading", { name: "Gmail changes that may have happened" }),
      "BURST_LISTING_SHOWN",
    ).toHaveLength(1),
  );
  await new Promise((settle) => setTimeout(settle, 20));
  expect(reads.length, "BURST_AT_MOST_TWO_READS").toBe(2);
});

test("a second Undo cannot start while one runs, across both lists", async () => {
  const pending: Array<() => void> = [];
  const { host, routes } = undoHost(
    [
      listing([
        entry("call-1", "inv-1", LIVE),
        entry("call-21", "inv-escalated", LIVE, "gmail.draft.save"),
      ]),
    ],
    (inverseId) =>
      new Promise<Response>((resolve) => {
        pending.push(() =>
          resolve(Response.json({ ok: true, inverseId, operation: "gmail.modify", restored: [] })),
        );
      }),
  );
  const { view } = await journal(
    {
      googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")],
      outwardActions: [outward(21, "approved", draft, "gmail.draft.save")],
    },
    routes,
  );
  fireEvent.click(await waitFor(() => button(view, "Undo this Gmail label change")));
  await waitFor(() => expect(host.undos).toEqual(["inv-1"]));
  fireEvent.click(button(view, "Undo this Gmail draft save"));
  fireEvent.click(button(view, "Undo this Gmail label change"));
  await waitFor(() =>
    expect(button(view, "Undo this Gmail draft save").getAttribute("aria-disabled")).toBe("true"),
  );
  expect(host.undos, "ONE_UNDO_AT_A_TIME").toEqual(["inv-1"]);
  expect(
    [...view.container.querySelectorAll("[data-google-request-status]")].map(
      (el) => el.textContent,
    ),
    "ONE_STATUS_REGION",
  ).toEqual(["Undoing…"]);
  pending.shift()!();
  await waitFor(() =>
    expect(button(view, "Undo this Gmail draft save").getAttribute("aria-disabled")).toBeNull(),
  );
  fireEvent.click(button(view, "Undo this Gmail draft save"));
  await waitFor(() => expect(host.undos).toEqual(["inv-1", "inv-escalated"]));
  pending.shift()!();
  await waitFor(() =>
    expect(button(view, "Undo this Gmail label change").getAttribute("aria-disabled")).toBeNull(),
  );
});

/* ── One chat's undo, shared by its journals (#5599) ────────────────────── */

/** The rows of the journal drawn for `turn`. */
const inTurn = (view: Awaited<ReturnType<typeof openJournals>>, turn: string) =>
  within(view.container.querySelector<HTMLElement>(`[data-turn="${turn}"]`)!);

test("a failed read after an undo keeps each row's outcome and refusal, and withholds only Undo", async () => {
  let reads = 0;
  const routes: UndoRoutes = {
    list: () =>
      reads++ === 0
        ? Response.json(listing([entry("call-1", "inv-1", LIVE), entry("call-2", "inv-2", LIVE)]))
        : Response.json(
            { error: "Google undo storage is temporarily unavailable." },
            { status: 503 },
          ),
    undo: () => Promise.reject(new TypeError("network down")),
  };
  const { view } = await journal(
    {
      googleActions: [
        reversible(1, "gmail.modify", "allowed", "gmail.modify"),
        reversible(2, "gmail.modify", "allowed", "gmail.modify"),
      ],
    },
    routes,
  );
  await waitFor(() => expect(view.getAllByRole("button", { name: /^Undo this/ })).toHaveLength(2));
  fireEvent.click(view.getAllByRole("button", { name: /^Undo this/ })[0]!);
  await waitFor(() => expect(view.queryByText(UNDO_LIST_UNVERIFIED)).not.toBeNull());
  expect(
    view.container.querySelector("[data-google-undo-refusal]")?.textContent ?? null,
    "REREAD_FAILED_KEEPS_REFUSAL",
  ).toBe(UNDO_ANSWER_LOST);
  expect(
    [...view.container.querySelectorAll("[data-google-undo-state]")].map((el) => el.textContent),
    "REREAD_FAILED_ROWS_SAY_HELD",
  ).toEqual([UNDO_HELD, UNDO_HELD]);
  expect(
    view.queryAllByRole("button", { name: /^Undo this/ }),
    "REREAD_FAILED_WITHHOLDS_UNDO",
  ).toHaveLength(0);
});

test("a second journal of the chat shows the first one's undo running, and both learn its outcome", async () => {
  const pending: Array<() => void> = [];
  const { host, routes } = undoHost(
    [listing([entry("call-1", "inv-1", LIVE)])],
    (inverseId) =>
      new Promise<Response>((resolve) => {
        pending.push(() =>
          resolve(Response.json({ ok: true, inverseId, operation: "gmail.modify", restored: [] })),
        );
      }),
  );
  const root = journalRoot(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  const view = await openJournals(root, ["odysseus-one", "odysseus-two"]);
  const one = inTurn(view, "odysseus-one"),
    two = inTurn(view, "odysseus-two");
  fireEvent.click(await waitFor(() => one.getByRole("button", { name: /^Undo this/ })));
  await waitFor(() => expect(host.undos).toEqual(["inv-1"]));
  await waitFor(() =>
    expect(
      two.queryByRole("button", { name: /^Undo this/ }),
      "SECOND_JOURNAL_OFFERS_NO_RUNNING_UNDO",
    ).toBeNull(),
  );
  expect(two.getByText("Undo running…"), "SECOND_JOURNAL_SEES_RUNNING").toBeTruthy();
  expect(
    one.getByRole("button", { name: /^Undo this/ }).textContent,
    "FIRST_JOURNAL_KEEPS_ITS_UNDOING",
  ).toBe("Undoing…");
  host.reads = 0;
  // The host now lists it undone: one read after the undo answers both journals.
  routes.list = () => Response.json(listing([entry("call-1", "inv-1", unavailable("undone"))]));
  pending.shift()!();
  await waitFor(() =>
    expect(one.queryByText("Undone"), "FIRST_JOURNAL_LEARNS_OUTCOME").not.toBeNull(),
  );
  await waitFor(() =>
    expect(two.queryByText("Undone"), "SECOND_JOURNAL_LEARNS_OUTCOME").not.toBeNull(),
  );
});

test("a journal reopened while its undo's request is in flight shows it running, then its outcome", async () => {
  const pending: Array<() => void> = [];
  const { host, routes } = undoHost(
    [listing([entry("call-1", "inv-1", LIVE)])],
    (inverseId) =>
      new Promise<Response>((resolve) => {
        pending.push(() =>
          resolve(Response.json({ ok: true, inverseId, operation: "gmail.modify", restored: [] })),
        );
      }),
  );
  const root = journalRoot(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  const first = await openJournals(root, [turnId]);
  fireEvent.click(await waitFor(() => first.getByRole("button", { name: /^Undo this/ })));
  await waitFor(() => expect(host.undos).toEqual(["inv-1"]));
  cleanup();
  const again = await openJournals(root, [turnId]);
  await waitFor(() => expect(host.reads).toBeGreaterThanOrEqual(2));
  await waitFor(() =>
    expect(again.queryByText("Undo running…"), "REOPENED_SEES_RUNNING").not.toBeNull(),
  );
  expect(again.queryByRole("button", { name: /^Undo this/ }), "REOPENED_OFFERS_NO_UNDO").toBeNull();
  routes.list = () => Response.json(listing([entry("call-1", "inv-1", unavailable("undone"))]));
  pending.shift()!();
  await waitFor(() =>
    expect(again.queryByText("Undone"), "REOPENED_LEARNS_OUTCOME").not.toBeNull(),
  );
  expect(host.undos, "REOPENED_POSTS_NOTHING_MORE").toEqual(["inv-1"]);
});

test("the listing is read again just after the earliest live undo expires", async () => {
  const soon = { ...entry("call-1", "inv-1", LIVE), expiresAt: Date.now() + 150 };
  const { host, routes } = undoHost([
    listing([soon]),
    listing([{ ...soon, undo: unavailable("expired") }]),
  ]);
  const { view } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  await waitFor(() => expect(view.queryByRole("button", { name: /^Undo this/ })).not.toBeNull());
  await waitFor(
    () =>
      expect(view.queryByText("Undo expired after seven days."), "EXPIRY_REREAD").not.toBeNull(),
    { timeout: 3_000 },
  );
  expect(host.reads, "EXPIRY_ONE_REREAD").toBe(2);
  expect(view.queryByRole("button", { name: /^Undo this/ })).toBeNull();
});

test("an undo running from elsewhere is read again until it has finished", async () => {
  const { host, routes } = undoHost([
    listing([entry("call-1", "inv-1", unavailable("undo_running"))]),
    listing([entry("call-1", "inv-1", unavailable("undone"))]),
  ]);
  const { view } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  await waitFor(() => expect(view.queryByText("Undo running…")).not.toBeNull());
  await waitFor(
    () => expect(view.queryByText("Undone"), "RUNNING_ELSEWHERE_LEARNS_OUTCOME").not.toBeNull(),
    { timeout: 4_000 },
  );
  expect(host.reads, "RUNNING_ELSEWHERE_REREAD").toBe(2);
});

test("a second press for an undo already running joins it, and posts nothing more", async () => {
  const pending: Array<() => void> = [];
  const { host, routes } = undoHost(
    [listing([entry("call-1", "inv-1", LIVE)])],
    (inverseId) =>
      new Promise<Response>((resolve) => {
        pending.push(() =>
          resolve(Response.json({ ok: true, inverseId, operation: "gmail.modify", restored: [] })),
        );
      }),
  );
  const root = journalRoot({}, routes);
  const first = undoGoogleInverse(root, sessionId, "inv-1");
  const second = undoGoogleInverse(root, sessionId, "inv-1");
  await waitFor(() => expect(host.undos, "UNDO_JOINED_ONE_POST").toEqual(["inv-1"]));
  expect(second, "UNDO_JOINED_SAME_REQUEST").toBe(first);
  pending.shift()!();
  await first;
  expect(host.undos, "UNDO_JOINED_NOT_REPOSTED").toEqual(["inv-1"]);
});

/* ── No request strands the chat's undo (#5599) ─────────────────────────── */

/** A live entry that stays live for a day, so no expiry read joins the test's own reads. */
const future = (
  callId: string,
  inverseId: string,
  operation = "gmail.modify",
): GoogleUndoEntry => ({
  ...entry(callId, inverseId, LIVE, operation),
  expiresAt: Date.now() + 86_400_000,
});
const requestStatus = (view: Awaited<ReturnType<typeof openJournals>>) =>
  [...view.container.querySelectorAll("[data-google-request-status]")].map((el) => el.textContent);

/**
 * Lets answers already given arrive and draw, on the event loop's own turns:
 * `setImmediate`, which the test's clock does not fake (its `setTimeout` is
 * the global one, faked with it).
 */
async function settle() {
  for (let turn = 0; turn < 10; turn++)
    await act(async () => {
      await new Promise<void>((resolve) => nodeSetImmediate(resolve));
    });
}

/**
 * A clock the test moves. The listing's and the undo's deadlines are
 * watchdogs, not timings the screen promises, so a test moves far past them
 * rather than to them, and `waitFor`, which polls on timers, gives way to
 * `settle`.
 */
function ownClock() {
  vi.useFakeTimers();
  return {
    pass: async (ms: number) => {
      act(() => {
        vi.advanceTimersByTime(ms);
      });
      await settle();
    },
  };
}

/** One journal of `turnId`, opened on the test's clock. */
async function openOnClock(root: BrainUiRoot) {
  const view = render(
    <BrainUiProvider root={root}>
      <TurnJournal turnId={turnId} summary={summary} />
    </BrainUiProvider>,
  );
  fireEvent.click(view.getByRole("button", { name: /changed file/ }));
  await settle();
  expect(view.getAllByRole("heading", { name: "What changed" })).toHaveLength(1);
  return view;
}

test("a journal reopened after its listing read stalled reads again instead of joining it", async () => {
  const signals: (AbortSignal | null)[] = [];
  const routes: UndoRoutes = {
    list: (init) => {
      signals.push(init?.signal ?? null);
      return signals.length === 1
        ? new Promise<Response>(() => {})
        : Response.json(listing([future("call-1", "inv-1")]));
    },
    undo: () => {
      throw new Error("no undo was pressed");
    },
  };
  const root = journalRoot(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  await openJournals(root, [turnId]);
  await waitFor(() => expect(signals).toHaveLength(1));
  cleanup();
  const again = await openJournals(root, [turnId]);
  await waitFor(() => expect(signals.length, "REOPEN_READS_AGAIN").toBeGreaterThanOrEqual(2));
  await waitFor(() =>
    expect(
      again.queryByRole("button", { name: "Undo this Gmail label change" }),
      "REOPEN_DRAWS_NEW_LISTING",
    ).not.toBeNull(),
  );
  expect(signals[0]?.aborted, "ABANDONED_READ_CANCELLED").toBe(true);
});

test("a listing read that never answers is cancelled at its deadline and says it could not check", async () => {
  const clock = ownClock();
  const signals: (AbortSignal | null)[] = [];
  const root = journalRoot(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    {
      list: (init) => {
        signals.push(init?.signal ?? null);
        return new Promise<Response>(() => {});
      },
      undo: () => {
        throw new Error("no undo was offered");
      },
    },
  );
  const view = await openOnClock(root);
  expect(signals, "STALLED_READ_MADE").toHaveLength(1);
  expect(
    view.queryByText(UNDO_LIST_UNVERIFIED)?.textContent ?? null,
    "STALLED_READ_PENDING_SAYS_NOTHING",
  ).toBeNull();
  await clock.pass(10 * 60_000);
  expect(view.queryByText(UNDO_LIST_UNVERIFIED), "READ_DEADLINE_SAYS_UNCHECKED").not.toBeNull();
  expect(
    view.queryByText(NOT_HERE)?.textContent ?? null,
    "READ_DEADLINE_NOT_CALLED_UNOFFERED",
  ).toBeNull();
  expect(signals[0]?.aborted, "READ_DEADLINE_CANCELS").toBe(true);
});

test("the chat's list settles while Gmail write results keep coming: no result cuts a read short (#5599)", async () => {
  const clock = ownClock();
  // Each read, with how many reads had answered as it was made.
  const reads: { answered: number; signal: AbortSignal | null }[] = [];
  let answered = 0;
  const root = journalRoot(
    {},
    {
      // A slow host: each read answers 6 s after it is made, listing the change.
      list: (init) => {
        reads.push({ answered, signal: init?.signal ?? null });
        return new Promise<Response>((resolve) =>
          setTimeout(() => {
            answered++;
            resolve(Response.json(listing([], [unknownWrite])));
          }, 6_000),
        );
      },
      undo: () => {
        throw new Error("no undo was asked for");
      },
    },
  );
  const panel = render(
    <BrainUiProvider root={root}>
      <GoogleUnknownChangesPanel />
    </BrainUiProvider>,
  );
  await settle();
  expect(reads.length, "SUSTAINED_FIRST_READ").toBe(1);
  // A result every 3 s for 30 s, each sooner than a read answers.
  for (let count = 1; count <= 10; count++) {
    withResults(root, count);
    await clock.pass(3_000);
  }
  expect(
    panel.queryAllByRole("heading", { name: "Gmail changes that may have happened" }),
    "SUSTAINED_LISTING_SETTLES",
  ).toHaveLength(1);
  expect(reads.filter((read) => read.signal?.aborted).length, "SUSTAINED_NO_READ_CUT_SHORT").toBe(
    0,
  );
  // Each read after the first left once the one before it had answered: one read at a time.
  expect(
    reads.map((read) => read.answered),
    "SUSTAINED_ONE_READ_AT_A_TIME",
  ).toEqual(reads.map((_, at) => at));
});

test("a journal reopened while its undo's request stalls shows the outcome the host lists, not running", async () => {
  const { host, routes } = undoHost(
    [listing([future("call-1", "inv-1")])],
    () => new Promise<Response>(() => {}),
  );
  const root = journalRoot(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  const first = await openJournals(root, [turnId]);
  fireEvent.click(await waitFor(() => button(first, "Undo this Gmail label change")));
  await waitFor(() => expect(host.undos).toEqual(["inv-1"]));
  cleanup();
  // The host finished it; this screen never heard back.
  routes.list = () => {
    host.reads++;
    return Response.json(listing([entry("call-1", "inv-1", unavailable("undone"))]));
  };
  const again = await openJournals(root, [turnId]);
  await waitFor(() => expect(host.reads).toBeGreaterThanOrEqual(2));
  await waitFor(() =>
    expect(again.queryByText("Undone"), "LISTING_WINS_OVER_RUNNING").not.toBeNull(),
  );
  expect(
    again.queryByText("Undo running…")?.textContent ?? null,
    "LISTING_WINS_NOT_RUNNING",
  ).toBeNull();
  expect(host.undos, "LISTING_WINS_POSTS_NOTHING_MORE").toEqual(["inv-1"]);
});

test("the journal that started a stalled undo stops saying Undoing… once the listing shows it finished", async () => {
  const { host, routes } = undoHost(
    [listing([future("call-1", "inv-1"), future("call-2", "inv-2", "gmail.draft.save")])],
    () => new Promise<Response>(() => {}),
  );
  const root = journalRoot(
    {
      googleActions: [
        reversible(1, "gmail.modify", "allowed", "gmail.modify"),
        reversible(2, "gmail.draft.save", "approved", draft),
      ],
    },
    routes,
  );
  const view = await openJournals(root, [turnId]);
  fireEvent.click(await waitFor(() => button(view, "Undo this Gmail label change")));
  await waitFor(() => expect(host.undos).toEqual(["inv-1"]));
  expect(requestStatus(view)).toEqual(["Undoing…"]);
  // The chat's list reads the listing while the undo's request still has no answer. It reads
  // only for a chat holding a Google row (#5599), as the chat of these Gmail writes does.
  routes.list = () =>
    Response.json(
      listing([
        entry("call-1", "inv-1", unavailable("undone")),
        future("call-2", "inv-2", "gmail.draft.save"),
      ]),
    );
  withGoogleRow(root);
  render(
    <BrainUiProvider root={root}>
      <GoogleUnknownChangesPanel />
    </BrainUiProvider>,
  );
  await waitFor(() => expect(view.queryByText("Undone")).not.toBeNull());
  await waitFor(() => expect(requestStatus(view), "LISTING_WINS_RELEASES_UNDOING").toEqual([""]));
  expect(
    button(view, "Undo this Gmail draft save").getAttribute("aria-disabled"),
    "LISTING_WINS_FREES_OTHER_UNDO",
  ).toBeNull();
  expect(host.undos).toEqual(["inv-1"]);
});

test("an undo whose answer never arrives may have run, its request is cancelled at its deadline, and it is never posted again by itself", async () => {
  const clock = ownClock();
  const { host, routes } = undoHost(
    [listing([future("call-1", "inv-1")])],
    () => new Promise<Response>(() => {}),
  );
  // The undo request's own signal, as the host's transport receives it (#5599).
  let request: AbortSignal | null = null;
  const undo = routes.undo;
  routes.undo = (inverseId, init) => {
    request = init?.signal ?? null;
    return undo(inverseId, init);
  };
  const root = journalRoot(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  const view = await openOnClock(root);
  fireEvent.click(button(view, "Undo this Gmail label change"));
  await settle();
  expect(host.undos).toEqual(["inv-1"]);
  expect(button(view, "Undo this Gmail label change").textContent).toBe("Undoing…");
  expect(
    (request as AbortSignal | null)?.aborted ?? null,
    "LATE_UNDO_REQUEST_OPEN_BEFORE_DEADLINE",
  ).toBe(false);
  await clock.pass(10 * 60_000);
  expect(
    (request as AbortSignal | null)?.aborted ?? null,
    "LATE_UNDO_REQUEST_CANCELLED_AT_DEADLINE",
  ).toBe(true);
  await clock.pass(10 * 60_000);
  expect(host.undos, "LATE_UNDO_NEVER_REPOSTED").toEqual(["inv-1"]);
  expect(
    view.container.querySelector("[data-google-undo-refusal]")?.textContent ?? null,
    "LATE_UNDO_MAY_HAVE_RUN",
  ).toBe(UNDO_ANSWER_LOST);
  expect(host.reads, "LATE_UNDO_READS_LISTING_AGAIN").toBe(2);
  expect(requestStatus(view), "LATE_UNDO_RELEASED").toEqual([""]);
});

test("an undo's read that a newer read overtakes keeps its Undo held until a fresh listing lands", async () => {
  const both = [future("call-1", "inv-a"), future("call-2", "inv-b", "gmail.draft.save")];
  const reads: Array<(response: Response) => void> = [];
  const posts: Array<() => void> = [];
  const undos: string[] = [];
  let first = true;
  const routes: UndoRoutes = {
    list: () => {
      if (!first) return new Promise<Response>((resolve) => reads.push(resolve));
      first = false;
      return Response.json(listing(both));
    },
    undo: (inverseId) => {
      undos.push(inverseId);
      return new Promise<Response>((resolve) =>
        posts.push(() =>
          resolve(Response.json({ ok: true, inverseId, operation: "gmail.modify", restored: [] })),
        ),
      );
    },
  };
  const root = journalRoot(
    {
      googleActions: [
        reversible(1, "gmail.modify", "allowed", "gmail.modify"),
        reversible(2, "gmail.draft.save", "approved", draft),
      ],
    },
    routes,
  );
  const view = await openJournals(root, ["odysseus-one", "odysseus-two"]);
  const one = inTurn(view, "odysseus-one"),
    two = inTurn(view, "odysseus-two");
  fireEvent.click(
    await waitFor(() => one.getByRole("button", { name: "Undo this Gmail label change" })),
  );
  await waitFor(() => expect(undos).toEqual(["inv-a"]));
  fireEvent.click(two.getByRole("button", { name: "Undo this Gmail draft save" }));
  await waitFor(() => expect(undos).toEqual(["inv-a", "inv-b"]));
  posts[0]!();
  await waitFor(() => expect(reads).toHaveLength(1));
  posts[1]!();
  await waitFor(() => expect(reads).toHaveLength(2));
  // The first undo's read answers after the second's has left, with the listing from before either ran.
  reads[0]!(Response.json(listing(both)));
  await settle();
  expect(
    one.getByRole("button", { name: "Undo this Gmail label change" }).textContent,
    "OVERTAKEN_READ_KEEPS_HOLD",
  ).toBe("Undoing…");
  expect(
    two.queryByRole("button", { name: "Undo this Gmail label change" })?.textContent ?? null,
    "OVERTAKEN_READ_OFFERS_NO_STALE_UNDO",
  ).toBeNull();
  fireEvent.click(one.getByRole("button", { name: "Undo this Gmail label change" }));
  await settle();
  expect(undos, "OVERTAKEN_READ_NO_SECOND_POST").toEqual(["inv-a", "inv-b"]);
  // The newer read started after both answers: its listing releases both.
  reads[1]!(
    Response.json(
      listing([
        entry("call-1", "inv-a", unavailable("undone")),
        entry("call-2", "inv-b", unavailable("undone"), "gmail.draft.save"),
      ]),
    ),
  );
  await waitFor(() =>
    expect(one.queryAllByText("Undone"), "FRESH_LISTING_RELEASES").toHaveLength(2),
  );
  await waitFor(() => expect(two.queryAllByText("Undone")).toHaveLength(2));
  expect(requestStatus(view), "FRESH_LISTING_RELEASES_UNDOING").toEqual(["", ""]);
  expect(undos).toEqual(["inv-a", "inv-b"]);
});

test("a later failure of another kind replaces 'not available here' with the failed check", async () => {
  for (const [kind, later] of [
    [
      "503",
      () =>
        Response.json(
          { error: "Google undo storage is temporarily unavailable." },
          { status: 503 },
        ),
    ],
    ["unreadable", () => Response.json({ inverses: "none" })],
    ["network", () => Promise.reject(new TypeError("network down"))],
  ] as const) {
    let reads = 0;
    const routes: UndoRoutes = {
      list: () =>
        reads++ === 0
          ? Response.json({ error: "Google undo requires owner access." }, { status: 403 })
          : later(),
      undo: () => {
        throw new Error("no undo was offered");
      },
    };
    const root = journalRoot(
      { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
      routes,
    );
    const first = await openJournals(root, [turnId]);
    await waitFor(() =>
      expect(first.queryByText(NOT_HERE), `FIRST_NOT_OFFERED ${kind}`).not.toBeNull(),
    );
    cleanup();
    const again = await openJournals(root, [turnId]);
    await waitFor(() =>
      expect(
        again.queryByText(UNDO_LIST_UNVERIFIED),
        `LATER_FAILURE_UNVERIFIED ${kind}`,
      ).not.toBeNull(),
    );
    expect(reads, `LATER_FAILURE_READ ${kind}`).toBe(2);
    expect(
      again.queryByText(NOT_HERE)?.textContent ?? null,
      `LATER_FAILURE_REPLACES_NOT_OFFERED ${kind}`,
    ).toBeNull();
    cleanup();
  }
});

/* ── The reads an undo answered (#5774) ─────────────────────────────────── */

const HALL = "19a0c3d2e4f50601";
/** The answered lines under one section's rows, by row: each line's closed words. */
const readLinesBy = (view: Awaited<ReturnType<typeof journal>>["view"], heading: string) =>
  [...view.getByRole("heading", { name: heading }).closest("section")!.querySelectorAll("li")].map(
    (li) =>
      [...li.querySelectorAll("[data-google-undo-reads] [data-google-answered-toggle]")].map(
        (el) => el.textContent,
      ),
  );

test("the reads an undo answered are drawn under its row, a reversible row's and an escalated draft update's receipt's, as the listing returns them (#5774)", async () => {
  const { routes } = undoHost([
    listing([
      {
        ...entry("call-1", "inv-1", unavailable("undone")),
        reads: [
          { tool: "get_message", target: HALL, answer: "allowed_once", reason: null },
          { tool: "get_thread", target: HALL, answer: "declined", reason: "not_undo_target" },
        ],
      },
      entry("call-2", "inv-2", unavailable("undone")),
      {
        ...entry("call-21", "inv-escalated", unavailable("undone"), "gmail.draft.save"),
        reads: [
          {
            tool: "get_draft",
            target: draft,
            answer: "allowed_once",
            reason: "policy_changed",
            withheld: true,
          },
        ],
      },
    ]),
  ]);
  const { view } = await journal(
    {
      googleActions: [
        reversible(1, "gmail.modify", "allowed", "gmail.modify"),
        reversible(2, "gmail.modify", "allowed", "gmail.modify"),
      ],
      outwardActions: [outward(21, "approved", draft, "gmail.draft.save")],
    },
    routes,
  );
  await waitFor(() =>
    expect(readLinesBy(view, "Reversible Google calls"), "UNDO_READS_JOURNAL_ROW").toEqual([
      [
        "Google asked to read an email: allowed with the change",
        "Google asked to read a thread: not allowed",
      ],
      [],
    ]),
  );
  expect(readLinesBy(view, "Outward actions"), "UNDO_READS_JOURNAL_RECEIPT").toEqual([
    ["Google asked to read a draft: withheld"],
  ]);
  expect(
    view.container.querySelectorAll("[data-google-undo-reads]"),
    "UNDO_READS_JOURNAL_NONE",
  ).toHaveLength(2);
});

test("an undo's own answer draws the reads it answered under its row, though the listing names none (#5774)", async () => {
  const refused = "Google asked to read something this undo does not restore. Nothing was changed.";
  const { routes } = undoHost([listing([entry("call-1", "inv-1", LIVE)])], (inverseId) =>
    Response.json({
      ok: false,
      inverseId,
      error: { code: "policy_denied", reason: "denied", message: refused },
      reads: [{ tool: "get_thread", target: HALL, answer: "declined", reason: "not_undo_target" }],
    } satisfies GoogleUndoResult),
  );
  const { view } = await journal(
    { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
    routes,
  );
  fireEvent.click(await waitFor(() => button(view, "Undo this Gmail label change")));
  await waitFor(() =>
    expect(readLinesBy(view, "Reversible Google calls"), "UNDO_READS_FROM_ANSWER").toEqual([
      ["Google asked to read a thread: not allowed"],
    ]),
  );
  expect(view.container.querySelector("[data-google-undo-refusal]")?.textContent).toBe(refused);
});

/** One declined read of `target`, as an undo's answer and the listing name it, and the line it draws. */
const declinedRead = (tool: "get_thread" | "get_message") =>
  ({ tool, target: HALL, answer: "declined", reason: "not_undo_target" }) as const;
const THREAD_LINE = "Google asked to read a thread: not allowed",
  MESSAGE_LINE = "Google asked to read an email: not allowed";
const refusedUndo = (inverseId: string, tool: "get_thread" | "get_message") =>
  Response.json({
    ok: false,
    inverseId,
    error: { code: "policy_denied", reason: "denied", message: "Nothing was changed." },
    reads: [declinedRead(tool)],
  } satisfies GoogleUndoResult);
const oneModify = { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] };
const linesIn = (view: Awaited<ReturnType<typeof openJournals>>) =>
  readLinesBy(view, "Reversible Google calls")[0];

test("a used inverse shows only the reads the listing names, never an earlier refused attempt's (#5968)", async () => {
  for (const reason of [
    "undone",
    "undone_partly",
    "undo_outcome_unknown",
    "undo_running",
  ] as const) {
    let listed = listing([future("call-1", "inv-1")]);
    const { routes } = undoHost([listed], (inverseId) => refusedUndo(inverseId, "get_thread"));
    routes.list = () => Response.json(listed);
    const root = journalRoot(oneModify, routes);
    const first = await openJournals(root, [turnId]);
    fireEvent.click(await waitFor(() => button(first, "Undo this Gmail label change")));
    await waitFor(() => expect(linesIn(first), "OWN_ANSWER_READS").toEqual([THREAD_LINE]));
    cleanup();
    // Another tab's undo used it, and Google asked that one nothing: the listing leaves its reads out.
    listed = listing([{ ...future("call-1", "inv-1"), undo: unavailable(reason) }]);
    const again = await openJournals(root, [turnId]);
    await waitFor(() =>
      expect(
        again.container.querySelector("[data-google-undo]")?.getAttribute("data-google-undo"),
      ).toBe(reason),
    );
    expect(linesIn(again), `USED_READS_FROM_LISTING_ONLY ${reason}`).toEqual([]);
    cleanup();
  }
});

test("a change another tab undid drops this screen's earlier refusal, and any other row keeps it (#6840)", async () => {
  const shown = (view: Awaited<ReturnType<typeof openJournals>>) =>
    view.container.querySelector("[data-google-undo-refusal]")?.textContent;
  for (const reason of ["undone", "undone_partly", "undo_outcome_unknown", null] as const) {
    let listed = listing([future("call-1", "inv-1")]);
    const { routes } = undoHost([listed], (inverseId) => refusedUndo(inverseId, "get_thread"));
    routes.list = () => Response.json(listed);
    const root = journalRoot(oneModify, routes);
    const first = await openJournals(root, [turnId]);
    fireEvent.click(await waitFor(() => button(first, "Undo this Gmail label change")));
    await waitFor(() => expect(shown(first), "OWN_REFUSAL").toBe("Nothing was changed."));
    cleanup();
    if (reason) listed = listing([{ ...future("call-1", "inv-1"), undo: unavailable(reason) }]);
    const again = await openJournals(root, [turnId]);
    await waitFor(() =>
      expect(
        again.container.querySelector("[data-google-undo]")?.getAttribute("data-google-undo"),
      ).toBe(reason ?? "available"),
    );
    expect(shown(again), `UNDONE_DROPS_REFUSAL ${reason}`).toBe(
      reason === "undone" ? undefined : "Nothing was changed.",
    );
    cleanup();
  }
});

test("a refused undo's reads survive a listing that settled its hold first (#5968)", async () => {
  let listed = listing([future("call-1", "inv-1")]),
    answer!: (response: Response) => void;
  const { host, routes } = undoHost(
    [listed],
    () => new Promise<Response>((resolve) => (answer = resolve)),
  );
  routes.list = () => Response.json(listed);
  const root = journalRoot(oneModify, routes);
  const first = await openJournals(root, [turnId]);
  fireEvent.click(await waitFor(() => button(first, "Undo this Gmail label change")));
  await waitFor(() => expect(host.undos).toEqual(["inv-1"]));
  cleanup();
  // It expired while the undo read its precondition: the listing says so before the answer comes.
  listed = listing([{ ...future("call-1", "inv-1"), undo: unavailable("expired") }]);
  const again = await openJournals(root, [turnId]);
  await waitFor(() => expect(again.queryByText("Undo expired after seven days.")).not.toBeNull());
  expect(linesIn(again), "NO_READS_BEFORE_ANSWER").toEqual([]);
  answer(refusedUndo("inv-1", "get_thread"));
  await waitFor(() => expect(linesIn(again), "LATE_ANSWER_KEEPS_READS").toEqual([THREAD_LINE]));
  expect(
    again.container.querySelector("[data-google-undo]")?.getAttribute("data-google-undo"),
    "LISTING_WORD_STANDS",
  ).toBe("expired");
});

test("an older undo's late answer never puts its reads under a newer one, and a new undo drops the earlier ones (#5968)", async () => {
  let listed = listing([future("call-1", "inv-1")]);
  const answers: Array<(response: Response) => void> = [];
  const { host, routes } = undoHost(
    [listed],
    () => new Promise<Response>((resolve) => answers.push(resolve)),
  );
  routes.list = () => Response.json(listed);
  const root = journalRoot(oneModify, routes);
  const press = async (view: Awaited<ReturnType<typeof openJournals>>, undos: number) => {
    fireEvent.click(await waitFor(() => button(view, "Undo this Gmail label change")));
    await waitFor(() => expect(host.undos).toHaveLength(undos));
  };
  await press(await openJournals(root, [turnId]), 1);
  cleanup();
  // A listing settles the first undo's hold, and the next offers the change again.
  listed = listing([{ ...future("call-1", "inv-1"), undo: unavailable("expired") }]);
  const expired = await openJournals(root, [turnId]);
  await waitFor(() => expect(expired.queryByText("Undo expired after seven days.")).not.toBeNull());
  cleanup();
  listed = listing([future("call-1", "inv-1")]);
  const view = await openJournals(root, [turnId]);
  await press(view, 2);
  answers[1]!(refusedUndo("inv-1", "get_message"));
  await waitFor(() => expect(linesIn(view), "NEWER_ANSWER_READS").toEqual([MESSAGE_LINE]));
  answers[0]!(refusedUndo("inv-1", "get_thread"));
  await settle();
  expect(linesIn(view), "OLDER_ANSWER_DROPPED").toEqual([MESSAGE_LINE]);
  await press(view, 3);
  await waitFor(() => expect(linesIn(view), "NEW_UNDO_DROPS_EARLIER_READS").toEqual([]));
  answers[2]!(refusedUndo("inv-1", "get_thread"));
  await waitFor(() => expect(linesIn(view)).toEqual([THREAD_LINE]));
});

test("the chat's list draws an unknown undo's reads, for a change no journal row reaches (#5968)", async () => {
  const unknownUndo = { ...unknownWrite, cause: "undo" } as const;
  const { routes } = undoHost([
    listing(
      [],
      [
        { ...unknownUndo, reads: [declinedRead("get_thread")] },
        { ...unknownUndo, inverseId: "inv-2", callId: "call-2" },
      ],
    ),
  ]);
  const panel = render(
    <BrainUiProvider root={withGoogleRow(journalRoot({}, routes))}>
      <GoogleUnknownChangesPanel />
    </BrainUiProvider>,
  );
  await waitFor(() =>
    expect(panel.container.querySelectorAll("[data-google-unknown-change]")).toHaveLength(2),
  );
  expect(
    [...panel.container.querySelectorAll("[data-google-unknown-change]")].map((el) =>
      [...el.querySelectorAll("[data-google-answered-toggle]")].map((line) => line.textContent),
    ),
    "CHAT_UNKNOWN_READS",
  ).toEqual([[THREAD_LINE], []]);
});

const approvalId = "00000000-0000-4000-8000-000000000001";
function compensation(remove: boolean) {
  const card = calendarApproval(remove ? "delete" : "update");
  const { previousAttendees: _previous, ...payload } = card.payload;
  return {
    ...card,
    payload: { ...payload, attendees: [], notification: "none", compensation: true },
  };
}
function recorded(operation: string) {
  return {
    ...entry("call-1", "inv-1", unavailable("separate_approval"), operation),
    compensation: true,
    expiresAt: Date.now() + 60000,
  };
}
for (const remove of [true, false]) {
  test(`Calendar journal ${remove ? "removal" : "restoration"} needs a fresh approval, never direct Undo`, async () => {
    const operation = remove ? "calendar.event.create" : "calendar.event.update";
    const card = compensation(remove);
    const posts: unknown[] = [];
    let direct = 0;
    const inverse = recorded(operation);
    const { view } = await journal(
      { outwardActions: [outward(1, "approved", operation, operation)] },
      {
        list: () =>
          Response.json(
            listing([
              posts.length < 3
                ? inverse
                : { ...inverse, compensation: false, undo: unavailable("undone") },
            ]),
          ),
        undo: () => {
          direct++;
          return Response.json({});
        },
        compensate: (body) => {
          posts.push(body);
          return Response.json(
            posts.length < 3
              ? { ok: true, approvalId, card }
              : { ok: true, operation: card.operation },
          );
        },
      },
    );
    const preview = () => view.getByRole("button", { name: /Review separate change/ });
    await waitFor(() =>
      expect(view.container.textContent, "CALENDAR_JOURNAL").toContain("Review separate change"),
    );
    expect(view.queryByRole("button", { name: /^Undo/ })).toBeNull();
    expect(view.container.textContent).toContain("Confirmed");
    fireEvent.click(preview());
    const controls = () =>
      view.container.querySelectorAll(
        "[data-google-calendar-approval] [data-kit-approval-actions] :is(button, [role=button])",
      );
    await waitFor(() => expect(controls().length).toBe(2));
    expect(posts).toEqual([{ inverseId: "inv-1" }]);
    expect(view.container.querySelector("[data-kit-approval-always]")).toBeNull();
    expect(view.container.textContent).toContain("separate approval");
    expect(view.container.textContent, "CALENDAR_JOURNAL_TARGET").toContain('Event ID "raft"');
    expect(view.container.textContent).toContain("Ramla Bay");
    if (!remove) expect(view.container.textContent).toContain("The cave");
    fireEvent.click(controls()[1]!);
    expect(posts.length).toBe(1);
    fireEvent.click(preview());
    await waitFor(() => expect(controls().length).toBe(2));
    const allow = controls()[0]!;
    fireEvent.click(allow);
    fireEvent.click(allow);
    await waitFor(() => expect(view.container.textContent).toContain("Separate change confirmed"));
    expect(posts, "CALENDAR_SEPARATE_CHANGE").toEqual([
      { inverseId: "inv-1" },
      { inverseId: "inv-1" },
      { inverseId: "inv-1", approvalId, channel: "card", card },
    ]);
    expect(direct).toBe(0);
    expect(view.queryByRole("button", { name: /Review separate change/ })).toBeNull();
  });
}
test("Calendar journal separates uncertain changes from Gmail and withholds unsafe actions", async () => {
  const operation = "calendar.event.delete";
  const unknown = { ...unknownWrite, operation, messageIds: [] };
  const { routes, host } = undoHost([
    listing(
      [
        { ...recorded(operation), undo: unavailable("outcome_unknown"), compensation: false },
        { ...recorded("calendar.event.respond"), callId: "call-2", inverseId: "inv-2" },
        {
          ...recorded("calendar.event.update"),
          callId: "call-3",
          inverseId: "inv-3",
          turnId: "other",
        },
        { ...recorded("calendar.event.create"), callId: "call-4", inverseId: "inv-4", undo: LIVE },
      ],
      [unknown],
    ),
  ]);
  const { view, root } = await journal(
    {
      outwardActions: [
        operation,
        "calendar.event.respond",
        "calendar.event.update",
        "calendar.event.create",
      ].map((op, i) => outward(i + 1, "approved", op, op)),
    },
    routes,
  );
  await waitFor(() =>
    expect(view.container.textContent, "CALENDAR_UNKNOWN").toContain("Check Calendar"),
  );
  expect(view.queryByRole("button", { name: /Undo|Review separate change/ })).toBeNull();
  expect(host.undos).toEqual([]);
  const { panel, heading } = unknownChanges(root);
  await waitFor(() =>
    expect(panel.container.textContent).toContain("Calendar changes that may have happened"),
  );
  expect(heading()).toHaveLength(0);
});
test("Calendar journal rejects a preview for the wrong action", async () => {
  const operation = "calendar.event.create";
  const { view } = await journal(
    { outwardActions: [outward(1, "approved", operation, operation)] },
    {
      list: () => Response.json(listing([recorded(operation)])),
      undo: () => Response.json({}),
      compensate: () => Response.json({ ok: true, approvalId, card: compensation(false) }),
    },
  );
  fireEvent.click(await view.findByRole("button", { name: /Review separate change/ }));
  await waitFor(() => expect(view.container.textContent).toContain("Could not verify"));
  expect(view.container.querySelector("[data-google-calendar-approval]")).toBeNull();
});

test("Calendar submission is held across journal remounts until its outcome is checked", async () => {
  const operation = "calendar.event.create";
  const inverse = recorded(operation);
  const { routes, host } = undoHost([listing([inverse])]);
  let finish!: (value: Response) => void;
  let submissions = 0;
  routes.compensate = (body) => {
    if (!Object.hasOwn(body as object, "approvalId"))
      return Response.json({ ok: true, approvalId, card: compensation(true) });
    submissions++;
    return new Promise<Response>((resolve) => {
      finish = resolve;
    });
  };
  const { view, root } = await journal(
    { outwardActions: [outward(1, "approved", operation, operation)] },
    routes,
  );
  fireEvent.click(await view.findByRole("button", { name: /Review separate change/ }));
  const allow = await waitFor(() => {
    const button = view.container.querySelector(
      "[data-google-calendar-approval] [data-kit-approval-actions] :is(button, [role=button])",
    );
    expect(button).not.toBeNull();
    return button!;
  });
  fireEvent.click(allow);
  await waitFor(() => expect(submissions).toBe(1));
  cleanup();
  const again = await openJournals(root, [turnId]);
  await waitFor(() => expect(host.reads).toBeGreaterThanOrEqual(2));
  expect(
    again.queryByRole("button", { name: /Review separate change/ }),
    "CALENDAR_HELD",
  ).toBeNull();
  routes.list = () =>
    Response.json(
      listing([{ ...inverse, compensation: false, undo: unavailable("undo_outcome_unknown") }]),
    );
  finish(new Response(null, { status: 503 }));
  await waitFor(() =>
    expect(again.container.textContent).toContain("Separate change uncertain. Check Calendar."),
  );
  expect(submissions).toBe(1);
  expect(again.queryByRole("button", { name: /Review separate change/ })).toBeNull();
});

test("Calendar preview expires without submitting or silently extending its ticket", async () => {
  const clock = ownClock();
  const operation = "calendar.event.update";
  const inverse = { ...recorded(operation), expiresAt: Date.now() + 600000 };
  const { routes } = undoHost([listing([inverse])]);
  const posts: unknown[] = [];
  routes.compensate = (body) => {
    posts.push(body);
    return Response.json({ ok: true, approvalId, card: compensation(false) });
  };
  const view = await openOnClock(
    journalRoot({ outwardActions: [outward(1, "approved", operation, operation)] }, routes),
  );
  fireEvent.click(view.getByRole("button", { name: /Review separate change/ }));
  await settle();
  const card = () => view.container.querySelector("[data-google-calendar-approval]");
  expect(card()).not.toBeNull();
  await clock.pass(300000);
  expect(card(), "CALENDAR_EXPIRED").toBeNull();
  expect(view.container.textContent).toContain("expired");
  expect(posts).toEqual([{ inverseId: "inv-1" }]);
});

test("an unreadable Google write counts once without naming a service", async () => {
  const at = "2026-07-12T09:30:00.000Z";
  const { routes } = undoHost([
    listing(
      [],
      [
        {
          ...unknownWrite,
          operation: "unknown",
          messageIds: [],
          setAside: { reason: "write_record_unreadable", at: Date.parse(at) },
        },
      ],
    ),
  ]);
  const { panel, heading } = unknownChanges(journalRoot({}, routes));
  await settle();
  expect(heading(), "GOOGLE_UNIDENTIFIED_SERVICE").toHaveLength(0);
  expect(panel.container.textContent).toContain("1 Google change may have happened");
  expect(panel.container.textContent).toContain("Unreadable change record");
  expect(panel.container.querySelector("time")?.dateTime).toBe(at);
  expect(panel.container.textContent).not.toMatch(/Gmail|Calendar|0 items/);
  expect(panel.queryByRole("button")).toBeNull();
});

test("unidentified Google changes stay separate from both Calendar and Gmail totals", async () => {
  const at = "2026-07-12T11:00:00.000Z";
  const { routes } = undoHost([
    listing(
      [],
      [
        unknownWrite,
        {
          ...unknownWrite,
          inverseId: "inv-2",
          callId: "call-2",
          operation: "calendar.event.respond",
          messageIds: [],
        },
        {
          ...unknownWrite,
          inverseId: "inv-3",
          callId: "call-3",
          operation: "unknown",
          messageIds: [],
          cause: "undo",
          setAside: { reason: "undo_record_unreadable", at: Date.parse(at) },
        },
        {
          ...unknownWrite,
          inverseId: "inv-4",
          callId: "call-4",
          operation: "future.change",
          messageIds: [],
        },
      ],
    ),
  ]);
  const { panel, heading } = unknownChanges(journalRoot({}, routes));
  await settle();
  const mail = heading()[0]?.closest("section");
  expect(mail?.querySelectorAll("[data-google-unknown-change]"), "GOOGLE_MAIL_ONLY").toHaveLength(
    1,
  );
  expect(mail?.textContent).toContain("1 message or draft");
  expect(panel.container.querySelector("[data-calendar-unknown]")?.textContent).toContain(
    "Calendar RSVP",
  );
  const other = panel
    .getByRole("heading", { name: "2 Google changes may have happened" })
    .closest("section")!;
  expect(other.querySelectorAll("li")).toHaveLength(2);
  expect(other.textContent).toContain("Unreadable undo record");
  expect(other.querySelector("time")?.dateTime).toBe(at);
  expect(other.textContent).not.toMatch(/Gmail|Calendar|future.change/);
  expect(panel.queryByRole("button")).toBeNull();
});

test("unidentified receipts and inverses cannot borrow Gmail Undo", async () => {
  const { routes } = undoHost([
    listing([
      entry("call-1", "inv-1", LIVE, "unknown"),
      entry("call-2", "inv-2", LIVE),
      { ...entry("call-3", "inv-3", LIVE), operation: undefined } as unknown as GoogleUndoEntry,
      { ...entry("call-4", "inv-4", LIVE), operation: null } as unknown as GoogleUndoEntry,
    ]),
  ]);
  const { view } = await journal(
    {
      outwardActions: [
        outward(1, "approved", draft, "gmail.draft.save"),
        outward(2, "approved", null, "unknown"),
        outward(4, "approved", draft, "gmail.draft.save"),
      ],
      googleActions: [reversible(3, "gmail.modify", "allowed", "gmail.modify")],
    },
    routes,
  );
  await settle();
  expect(undoLines(view, "Reversible Google calls")).toEqual(["available"]);
  expect(undoLines(view, "Outward actions"), "GOOGLE_ONLY_GMAIL_UNDO").toEqual([null, null, null]);
});

test("a Calendar result refreshes the open chat and keeps uncertain Gmail changes separate", async () => {
  const { routes, host } = undoHost([
    listing([], [unknownWrite]),
    listing(
      [],
      [
        unknownWrite,
        {
          ...unknownWrite,
          operation: "calendar.event.respond",
          messageIds: [],
          callId: "call-2",
          inverseId: "inv-2",
        },
      ],
    ),
  ]);
  const root = journalRoot({}, routes);
  const { panel, heading } = unknownChanges(root);
  await waitFor(() => expect(heading()).toHaveLength(1));
  const result = { ...gmailWrite("{}"), name: "mcp__brain-ui__brain_google_calendar_respond" };
  act(() => root.stores.chat.getState().setMessages(sessionId, [chatTurn(result)]));
  await waitFor(() => expect(panel.container.textContent).toContain("Calendar RSVP"));
  expect(heading()).toHaveLength(1);
  expect(heading()[0]?.closest("section")?.textContent).not.toContain("Calendar RSVP");
  expect(host.reads).toBe(2);
});

test("a Gmail trash result refreshes the open chat's undo list", async () => {
  const { routes, host } = undoHost([
    listing([], [unknownWrite]),
    listing([], [unknownWrite, { ...unknownWrite, operation: "gmail.trash", callId: "call-2" }]),
  ]);
  const root = journalRoot({}, routes);
  const { heading } = unknownChanges(root);
  await waitFor(() => expect(heading()).toHaveLength(1));
  const before = host.reads;
  const result = { ...gmailWrite("{}"), name: "mcp__brain-ui__brain_google_gmail_trash" };
  act(() => root.stores.chat.getState().setMessages(sessionId, [chatTurn(result)]));
  await waitFor(() => expect(host.reads, "TRASH_RESULT_REREADS").toBe(before + 1));
});

test("Calendar journal identifies the separate permission and reports the result on its original entry", async () => {
  const operation = "calendar.event.create";
  const { routes } = undoHost([
    listing([{ ...recorded(operation), compensation: false, undo: unavailable("undone") }]),
  ]);
  const { rows, view } = await journal(
    {
      outwardActions: [
        outward(1, "approved", operation, operation),
        outward(2, "approved", "call-1", "calendar.event.delete"),
      ],
    },
    routes,
  );
  await waitFor(() => expect(rows("Outward actions")[0]).toContain("Separate change confirmed."));
  expect(rows("Outward actions")[1], "CALENDAR_COMPENSATION_RECEIPT").toBe(
    "Calendar event deletion · Irreversible · Separate approval · Approved",
  );
  expect(view.queryByRole("button", { name: /Undo|Review separate change/ })).toBeNull();
});

for (const damage of [
  { compensation: "yes" },
  { inverseId: "" },
  { callId: "" },
  { inverseId: null },
  { expiresAt: "unknown" },
  { undo: null },
]) {
  test(`incomplete Calendar evidence ${JSON.stringify(damage)} leaves unrelated journal actions usable`, async () => {
    const operation = "calendar.event.update";
    const { view } = await journal(
      {
        outwardActions: [
          outward(1, "approved", operation, operation),
          outward(3, "approved", operation, operation),
        ],
        googleActions: [reversible(2, "gmail.modify", "allowed", "gmail.modify")],
      },
      {
        list: () =>
          Response.json(
            listing([
              { ...recorded(operation), ...damage } as unknown as GoogleUndoEntry,
              entry("call-2", "inv-2", LIVE),
              { ...recorded(operation), callId: "call-3", inverseId: "inv-3" },
            ]),
          ),
        undo: () => Response.json({}),
      },
    );
    await settle();
    expect(
      view.queryAllByRole("button", { name: /^Undo this/ }),
      "CALENDAR_ISOLATION",
    ).toHaveLength(1);
    const receipts = view.container.querySelectorAll<HTMLElement>("[data-calendar-receipt]");
    expect(within(receipts[0]!).queryByRole("button"), "CALENDAR_DAMAGED_INACTIVE").toBeNull();
    expect(receipts[0]?.textContent).toContain("Outcome unverified.");
    expect(
      within(receipts[1]!).queryByRole("button", { name: "Review separate change" }),
      "CALENDAR_VALID_REVIEW",
    ).not.toBeNull();
  });
}

test("an uncertain Calendar change with an unreadable inverse ID retains its warning and call match", async () => {
  const operation = "calendar.event.update";
  const { routes } = undoHost([
    listing(
      [recorded(operation), entry("call-2", "inv-2", LIVE)],
      [
        {
          ...unknownWrite,
          operation,
          messageIds: [],
          inverseId: null,
        } as unknown as typeof unknownWrite,
      ],
    ),
  ]);
  const { view, root } = await journal(
    {
      outwardActions: [outward(1, "approved", operation, operation)],
      googleActions: [reversible(2, "gmail.modify", "allowed", "gmail.modify")],
    },
    routes,
  );
  const { panel } = unknownChanges(root);
  await settle();
  expect(panel.container.textContent, "CALENDAR_DAMAGED_WARNING").toContain("Calendar event edit");
  expect(view.container.textContent).toContain("Outcome unknown. Check Calendar.");
  expect(view.queryByRole("button", { name: /Review separate change/ })).toBeNull();
  expect(view.queryAllByRole("button", { name: /^Undo this/ })).toHaveLength(1);
});

test("a damaged Calendar row still prevents ambiguous reviews on either identifier", async () => {
  const operation = "calendar.event.update";
  const { routes } = undoHost([
    listing([
      recorded(operation),
      { ...recorded(operation), inverseId: "" },
      { ...recorded(operation), callId: "call-2", inverseId: "inv-2" },
      { ...recorded(operation), callId: "", inverseId: "inv-2" },
      entry("call-3", "inv-3", LIVE),
    ]),
  ]);
  const { view } = await journal(
    {
      outwardActions: [
        outward(1, "approved", operation, operation),
        outward(2, "approved", operation, operation),
      ],
      googleActions: [reversible(3, "gmail.modify", "allowed", "gmail.modify")],
    },
    routes,
  );
  await settle();
  expect(view.queryAllByRole("button", { name: /^Undo this/ })).toHaveLength(1);
  expect(
    view.queryAllByRole("button", { name: /Review separate change/ }),
    "CALENDAR_AMBIGUOUS_ID",
  ).toHaveLength(0);
});

test("the Calendar review closes at the earlier journal deadline even with a stale listing", async () => {
  const clock = ownClock();
  const operation = "calendar.event.update";
  const { routes } = undoHost([
    listing([{ ...recorded(operation), expiresAt: Date.now() + 10000 }]),
  ]);
  const view = await openOnClock(
    journalRoot({ outwardActions: [outward(1, "approved", operation, operation)] }, routes),
  );
  const review = () => view.queryByRole("button", { name: /Review separate change/ });
  expect(review()).not.toBeNull();
  await clock.pass(10000);
  expect(review(), "CALENDAR_JOURNAL_EXPIRY").toBeNull();
});

test("a damaged Google receipt leaves the rest of the journal usable", async () => {
  const damaged = [undefined, 42, {}].map((operation, i) => {
    const row = outward(i + 1, "approved", null, "calendar.event.delete");
    return { ...row, google: { ...row.google!, operation } } as JournalOutwardAction;
  });
  const { routes } = undoHost([listing([entry("call-4", "inv-4", LIVE)])]);
  const { view, rows } = await journal(
    {
      outwardActions: damaged,
      googleActions: [reversible(4, "gmail.modify", "allowed", "gmail.modify")],
    },
    routes,
  );
  await settle();
  expect(rows("Outward actions"), "CALENDAR_BROKEN_RECEIPT").toEqual(
    Array(3).fill("Google write · Approved · Details unavailable"),
  );
  expect(view.queryAllByRole("button", { name: /^Undo this/ })).toHaveLength(1);
});

test("an uncertain Calendar submission stays visible when disconnect purges the record", async () => {
  const operation = "calendar.event.update";
  const { routes, host } = undoHost([listing([recorded(operation)]), listing([])]);
  const posts: unknown[] = [];
  routes.compensate = (body) => {
    posts.push(body);
    return Response.json(
      posts.length === 1
        ? { ok: true, approvalId, card: compensation(false) }
        : {
            ok: false,
            error: { code: "outcome_unknown", reason: "cancelled", message: "Check Calendar." },
          },
    );
  };
  const { view, root } = await journal(
    { outwardActions: [outward(1, "approved", operation, operation)] },
    routes,
  );
  fireEvent.click(await view.findByRole("button", { name: /Review separate change/ }));
  await settle();
  fireEvent.click(
    view.container.querySelector(
      "[data-google-calendar-approval] [data-kit-approval-actions] :is(button, [role=button])",
    )!,
  );
  await settle();
  expect(host.reads).toBe(2);
  expect(view.container.textContent, "CALENDAR_PURGED_CHANGE").toContain(
    "Separate change uncertain. Check Calendar.",
  );
  cleanup();
  const again = await openJournals(root, [turnId]);
  await settle();
  expect(again.container.textContent).toContain("Separate change uncertain. Check Calendar.");
  expect(again.queryByRole("button", { name: /Undo|Review separate change/ })).toBeNull();
  expect(posts).toHaveLength(2);
});

test.each([200, 400, 403])(
  "a definite Calendar refusal (%i) consumes the card but allows a fresh review",
  async (status) => {
    const operation = "calendar.event.update";
    const { routes } = undoHost([listing([recorded(operation)])]);
    const posts: unknown[] = [];
    routes.compensate = (body) => {
      posts.push(body);
      if (posts.length > 1 && status !== 200)
        return Response.json({ error: "Refused." }, { status });
      return Response.json(
        posts.length === 1
          ? { ok: true, approvalId, card: compensation(false) }
          : { ok: false, error: { code: "unavailable", reason: "account_busy", message: "Busy." } },
      );
    };
    const { view } = await journal(
      { outwardActions: [outward(1, "approved", operation, operation)] },
      routes,
    );
    fireEvent.click(await view.findByRole("button", { name: /Review separate change/ }));
    await settle();
    fireEvent.click(
      view.container.querySelector(
        "[data-google-calendar-approval] [data-kit-approval-actions] :is(button, [role=button])",
      )!,
    );
    await settle();
    expect(view.container.textContent, "CALENDAR_DEFINITE_REFUSAL").toContain(
      "Separate change refused.",
    );
    expect(view.queryByRole("button", { name: /Review separate change/ })).not.toBeNull();
    expect(view.container.querySelector("[data-google-calendar-approval]")).toBeNull();
    expect(posts).toHaveLength(2);
  },
);

test("a confirmed Calendar change stays confirmed while its review is held back, and the open journal offers the review again by itself (#5974)", async () => {
  const clock = ownClock();
  const operation = "calendar.event.create";
  const inverse = { ...recorded(operation), expiresAt: Date.now() + 7 * 86_400_000 };
  const held = {
    ...listing([{ ...inverse, compensation: false }]),
    withheld: true as const,
  };
  let reads = 0;
  let connected = true;
  const root = journalRoot(
    { outwardActions: [outward(1, "approved", operation, operation)] },
    {
      list: () => {
        reads++;
        return Response.json(connected ? listing([inverse]) : held);
      },
      undo: () => {
        throw new Error("No write expected");
      },
      compensate: () => {
        throw new Error("No review expected");
      },
    },
  );
  const open = await openOnClock(root);
  expect(open.container.textContent, "CALENDAR_REVIEW_CONTROL").toContain("Review separate change");
  open.unmount();
  connected = false;
  const view = await openOnClock(root);
  const receipt = () => view.container.querySelector("[data-calendar-receipt]")!.textContent;
  expect(receipt(), "CALENDAR_WITHHELD_STAYS_CONFIRMED").toBe(
    "Calendar event creation · Irreversible · Approved · Confirmed.",
  );
  expect(view.queryByRole("button", { name: /Review|Undo/ }), "CALENDAR_WITHHELD_NO_REVIEW").toBe(
    null,
  );
  const initial = reads;
  await clock.pass(999);
  expect(reads, "CALENDAR_WITHHELD_WAITS").toBe(initial);
  await clock.pass(1);
  expect(reads, "CALENDAR_WITHHELD_READS_AGAIN").toBe(initial + 1);
  connected = true;
  await clock.pass(2000);
  expect(
    view.queryByRole("button", { name: /Review separate change/ }),
    "CALENDAR_RECOVERED",
  ).not.toBeNull();
  // Offered again, the listing is left alone until the review expires.
  const recovered = reads;
  await clock.pass(120_000);
  expect(reads, "CALENDAR_RECOVERED_STOPS_READING").toBe(recovered);
});

test("an open journal offers a Gmail undo again by itself once the host no longer holds it back (#5974)", async () => {
  const clock = ownClock();
  let reads = 0;
  let answer: GoogleUndoListing = { ...listing([]), withheld: true };
  const view = await openOnClock(
    journalRoot(
      { googleActions: [reversible(1, "gmail.modify", "allowed", "gmail.modify")] },
      {
        list: () => {
          reads++;
          return Response.json(answer);
        },
        undo: () => {
          throw new Error("no undo was pressed");
        },
      },
    ),
  );
  expect(view.queryByRole("button", { name: /^Undo/ }), "GMAIL_WITHHELD_NOT_OFFERED").toBeNull();
  answer = listing([future("call-1", "inv-1")]);
  await clock.pass(1000);
  expect(view.queryByRole("button", { name: /^Undo/ }), "GMAIL_RECOVERED").not.toBeNull();
  expect(reads, "GMAIL_RECOVERED_READS").toBe(2);
});

/* An Undo pressed in a journal that was open before the host held the change back (#5974). */
const DISCONNECTED_REFUSAL =
  "Google was disconnected on this host, so this call did nothing and nothing from it was kept. Reconnect the account to use Google tools.";
/** A row the listing leaves out says only that no undo runs now: not that the change survives, nor that it is gone. */
const LEFT_OUT_WORDS = "No undo.";
const LOST_WORDS =
  "Brain lost this undo's answer, so it may have run. This row now shows where the host says it stands.";
const heldListing = (...inverses: GoogleUndoEntry[]): GoogleUndoListing => ({
  ...listing(inverses),
  withheld: true,
});
const refusedAs = (message: string, reads: GoogleUndoResult["reads"] = []) =>
  Response.json({
    ok: false,
    inverseId: "inv-1",
    error: { code: "unavailable", reason: "disconnected", message },
    reads,
  } satisfies GoogleUndoResult);
/** What a change's row says of its undo: its state, words, refusal and answered reads. */
const undoOf = (scope: ParentNode, row = 0) => {
  const li = [...scope.querySelectorAll("[data-google-row-words]")][row]?.closest("li");
  const line = li?.querySelector("[data-google-undo]");
  return {
    state: line?.getAttribute("data-google-undo") ?? null,
    words: line?.textContent ?? null,
    refusal: li?.querySelector("[data-google-undo-refusal]")?.textContent ?? null,
    reads: li?.querySelectorAll("[data-google-undo-reads] > *").length ?? 0,
  };
};
const NOTHING = { state: null, words: null, refusal: null, reads: 0 };
/** A host whose listing and undo answer the test changes as it goes. */
function changingHost(first: GoogleUndoListing) {
  const host = {
    listed: first,
    reads: 0,
    undos: [] as string[],
    answer: (): Response | Promise<Response> => refusedAs(DISCONNECTED_REFUSAL),
  };
  const routes: UndoRoutes = {
    list: () => {
      host.reads++;
      return Response.json(host.listed);
    },
    undo: (inverseId) => {
      host.undos.push(inverseId);
      return host.answer();
    },
  };
  return { host, routes };
}
/** `count` journals of the chat on the test's clock; `openNext` adds one more, which reads as it opens. */
async function openEach(root: BrainUiRoot, count: number) {
  const journals = (turns: number) => (
    <BrainUiProvider root={root}>
      {Array.from({ length: turns }, (_, turn) => (
        <div key={turn} data-turn={turn}>
          <TurnJournal turnId={`odysseus-${turn}`} summary={summary} />
        </div>
      ))}
    </BrainUiProvider>
  );
  const view = render(journals(count));
  const open = async (from: number) => {
    for (const trigger of view.getAllByRole("button", { name: /changed file/ }).slice(from))
      fireEvent.click(trigger);
    await settle();
  };
  await open(0);
  const openNext = async () => {
    view.rerender(journals(count + 1));
    await open(count);
  };
  return { container: view.container, openNext };
}
const twoModifies = {
  googleActions: [
    reversible(1, "gmail.modify", "allowed", "gmail.modify"),
    reversible(2, "gmail.modify", "allowed", "gmail.modify"),
  ],
};
const pressUndo = async (scope: ParentNode) => {
  const undo = [...scope.querySelectorAll<HTMLButtonElement>("button")].find((el) =>
    el.getAttribute("aria-label")?.startsWith("Undo this"),
  )!;
  undo.focus();
  fireEvent.click(undo);
  await settle();
};

test.each<[string, Partial<TurnJournalDetails>, string]>([
  ["a label change", oneModify, "gmail.modify"],
  [
    "a move to trash",
    { googleActions: [reversible(1, "gmail.trash", "allowed", "gmail.trash")] },
    "gmail.trash",
  ],
  [
    "a draft update's outward receipt",
    { outwardActions: [outward(1, "approved", draft, "gmail.draft.save")] },
    "gmail.draft.save",
  ],
])(
  "an Undo of %s refused because Google was disconnected keeps the refusal on its row while the host holds the change back (#5974)",
  async (_name, details, operation) => {
    const clock = ownClock();
    const live = future("call-1", "inv-1", operation);
    const { host, routes } = changingHost(listing([live]));
    const root = journalRoot({ ...details }, routes);
    const view = await openOnClock(root);
    expect(undoOf(view.container).state, "HELD_CONTROL").toBe("available");
    // Disconnected in another tab: this journal still offers Undo.
    host.listed = heldListing();
    await pressUndo(view.container);
    const held = {
      state: "unavailable",
      words: LEFT_OUT_WORDS,
      refusal: DISCONNECTED_REFUSAL,
      reads: 0,
    };
    expect(undoOf(view.container), "HELD_KEEPS_REFUSAL").toEqual(held);
    expect(view.queryByRole("button", { name: /^Undo/ }), "HELD_OFFERS_NO_UNDO").toBeNull();
    expect(document.activeElement?.textContent, "HELD_KEEPS_FOCUS").toBe(LEFT_OUT_WORDS);
    // The open journal keeps asking for the listing, and only that.
    const reads = host.reads;
    await clock.pass(1_000);
    expect(host.reads, "HELD_READS_AGAIN").toBe(reads + 1);
    expect(undoOf(view.container), "HELD_SURVIVES_READS").toEqual(held);
    // Closed and opened again, it still says so.
    view.unmount();
    const again = await openOnClock(root);
    expect(undoOf(again.container), "HELD_SURVIVES_REOPEN").toEqual(held);
    // Reconnected: offered again by itself, as after any refused undo, and never posted again.
    host.listed = listing([live]);
    await clock.pass(5_000);
    expect(undoOf(again.container), "HELD_RECONNECTS").toEqual({
      state: "available",
      words: "Undo",
      refusal: DISCONNECTED_REFUSAL,
      reads: 0,
    });
    expect(host.undos, "HELD_POSTS_ONCE").toEqual(["inv-1"]);
    // The next press is answered on its own.
    host.answer = () => {
      host.listed = listing([{ ...live, undo: unavailable("undone") }]);
      return Response.json({ ok: true, inverseId: "inv-1", operation, restored: [] });
    };
    await pressUndo(again.container);
    expect(undoOf(again.container), "HELD_THEN_UNDONE").toEqual({
      ...NOTHING,
      state: "undone",
      words: "Undone",
    });
  },
);

test("only the change whose Undo was pressed says anything while the host holds changes back (#5974)", async () => {
  ownClock();
  const live = [future("call-1", "inv-1"), future("call-2", "inv-2")];
  const { host, routes } = changingHost(listing(live));
  const root = journalRoot(twoModifies, routes);
  const { container } = await openEach(root, 2);
  const [one, two] = [...container.querySelectorAll("[data-turn]")] as [Element, Element];
  host.listed = heldListing();
  await pressUndo(one);
  expect(undoOf(one).refusal, "PRESSED_HERE").toBe(DISCONNECTED_REFUSAL);
  expect(undoOf(two).refusal, "PRESSED_SEEN_BY_OTHER_JOURNAL").toBe(DISCONNECTED_REFUSAL);
  expect(undoOf(one, 1), "NOT_PRESSED_STAYS_LEFT_OUT").toEqual(NOTHING);
  expect(undoOf(two, 1), "NOT_PRESSED_STAYS_LEFT_OUT").toEqual(NOTHING);
});

test("a refusal and a lost answer stay while the listing leaves the change out, and the reads the answer named do not (#5974)", async () => {
  for (const [answer, refusal] of [
    [() => refusedAs("Nothing was changed.", [declinedRead("get_thread")]), "Nothing was changed."],
    [() => Response.json({ error: "Unavailable" }, { status: 502 }), LOST_WORDS],
    [() => Response.json({ error: "Too many" }, { status: 429 }), "Too many"],
  ] as const) {
    ownClock();
    const { host, routes } = changingHost(listing([future("call-1", "inv-1")]));
    host.answer = answer;
    const view = await openOnClock(journalRoot(oneModify, routes));
    host.listed = heldListing();
    await pressUndo(view.container);
    expect(undoOf(view.container), `HELD_ANSWER ${refusal}`).toEqual({
      state: "unavailable",
      words: LEFT_OUT_WORDS,
      refusal,
      reads: 0,
    });
    view.unmount();
    vi.useRealTimers();
  }
});

test.each(["at once", "after it was held back"])(
  "a change deleted %s after its refused Undo says so without its reads, then nothing once listed again (#5974)",
  async (when) => {
    const clock = ownClock();
    const { host, routes } = changingHost(listing([future("call-1", "inv-1")]));
    host.answer = () => refusedAs(DISCONNECTED_REFUSAL, [declinedRead("get_thread")]);
    const root = journalRoot(oneModify, routes);
    const view = await openOnClock(root);
    if (when === "at once") host.listed = listing([]);
    else host.listed = heldListing();
    await pressUndo(view.container);
    if (when !== "at once") {
      expect(undoOf(view.container).refusal, "GONE_CONTROL").toBe(DISCONNECTED_REFUSAL);
      host.listed = listing([]);
      await clock.pass(1_000);
    }
    expect(undoOf(view.container), "GONE_KEEPS_REFUSAL_ONLY").toEqual({
      state: "unavailable",
      words: "No undo.",
      refusal: DISCONNECTED_REFUSAL,
      reads: 0,
    });
    view.unmount();
    const again = await openOnClock(root);
    expect(undoOf(again.container), "GONE_ENDS_AT_NEXT_LISTING").toEqual(NOTHING);
    // Nothing kept in memory brings it back, whatever the host lists later.
    again.unmount();
    host.listed = heldListing();
    const later = await openOnClock(root);
    expect(undoOf(later.container), "GONE_STAYS_GONE").toEqual(NOTHING);
    later.unmount();
    host.listed = listing([future("call-1", "inv-1")]);
    const listed = await openOnClock(root);
    expect(undoOf(listed.container), "GONE_DROPS_REFUSAL").toEqual({
      ...NOTHING,
      state: "available",
      words: "Undo",
    });
  },
);

test("a refusal the host's own listing already answered leaves with the change's record (#5974)", async () => {
  ownClock();
  const live = future("call-1", "inv-1");
  const { host, routes } = changingHost(listing([live]));
  host.answer = () => refusedAs("Nothing was changed.");
  const root = journalRoot(oneModify, routes);
  const first = await openOnClock(root);
  await pressUndo(first.container);
  expect(undoOf(first.container).refusal, "SETTLED_CONTROL").toBe("Nothing was changed.");
  first.unmount();
  host.listed = listing([]);
  const again = await openOnClock(root);
  expect(undoOf(again.container), "SETTLED_LEAVES_WITH_RECORD").toEqual(NOTHING);
});

test("an undo still running keeps its row when a listing leaves the change out, and is answered there (#5974)", async () => {
  ownClock();
  const { host, routes } = changingHost(listing([future("call-1", "inv-1")]));
  let answer!: (response: Response) => void;
  host.answer = () => new Promise<Response>((resolve) => (answer = resolve));
  const root = journalRoot(oneModify, routes);
  const { container, openNext } = await openEach(root, 1);
  const first = container.querySelector("[data-turn='0']")!;
  await pressUndo(first);
  host.listed = heldListing();
  // Another journal of the chat opens and reads while the undo runs.
  await openNext();
  const second = container.querySelector("[data-turn='1']")!;
  expect(host.reads, "RUNNING_READ_AGAIN").toBe(2);
  expect(undoOf(first), "RUNNING_KEEPS_ITS_UNDOING").toEqual({
    ...NOTHING,
    state: "available",
    words: "Undoing…",
  });
  expect(undoOf(second), "RUNNING_SEEN_ELSEWHERE").toEqual({
    ...NOTHING,
    state: "undo_running",
    words: "Undo running…",
  });
  await pressUndo(first);
  expect(host.undos, "RUNNING_POSTS_ONCE").toEqual(["inv-1"]);
  answer(refusedAs(DISCONNECTED_REFUSAL));
  await settle();
  for (const row of [first, second])
    expect(undoOf(row), "RUNNING_ANSWERED").toEqual({
      state: "unavailable",
      words: LEFT_OUT_WORDS,
      refusal: DISCONNECTED_REFUSAL,
      reads: 0,
    });
});

test("an undo answered after its change's record is deleted still says how; one that ran says nothing (#5974)", async () => {
  const ran = () =>
    Response.json({ ok: true, inverseId: "inv-1", operation: "gmail.modify", restored: [] });
  for (const [answer, expected, listed] of [
    [
      refusedAs(DISCONNECTED_REFUSAL),
      { state: "unavailable", words: "No undo.", refusal: DISCONNECTED_REFUSAL, reads: 0 },
      listing([]),
    ],
    [ran(), NOTHING, listing([])],
    // The host holds another change back: this one, undone, is not among those.
    [ran(), NOTHING, heldListing()],
  ] as const) {
    ownClock();
    const { host, routes } = changingHost(listing([future("call-1", "inv-1")]));
    let settleUndo!: (response: Response) => void;
    host.answer = () => new Promise<Response>((resolve) => (settleUndo = resolve));
    const { container, openNext } = await openEach(journalRoot(oneModify, routes), 1);
    await pressUndo(container);
    host.listed = listed;
    await openNext();
    expect(host.reads, "DELETED_WHILE_RUNNING_READ").toBe(2);
    settleUndo(answer);
    await settle();
    for (const journal of container.querySelectorAll("[data-turn]"))
      expect(undoOf(journal), "DELETED_WHILE_RUNNING").toEqual(expected);
    cleanup();
    vi.useRealTimers();
  }
});

test("an answer kept for a change held back is not drawn after the sign-in it was given under (#5974)", async () => {
  ownClock();
  const { host, routes } = changingHost(listing([future("call-1", "inv-1")]));
  const root = journalRoot(oneModify, routes);
  root.localWork = {
    snapshotNow: async () => {},
    lock() {},
    resume: async () => true,
    dispose() {},
  } as unknown as LocalWork;
  root.stores.connection.getState().setVpnStatus("connected", "odysseus-key");
  const first = await openOnClock(root);
  host.listed = heldListing();
  await pressUndo(first.container);
  expect(undoOf(first.container).refusal, "SIGN_IN_CONTROL").toBe(DISCONNECTED_REFUSAL);
  first.unmount();
  await act(async () => {
    await root.authLock.expire();
  });
  act(() => root.authLock.dropContext());
  expect(await root.authLock.signedIn("odysseus-key"), "SIGNED_IN_AGAIN").toBe(true);
  act(() => root.stores.chat.getState().setActiveSession(sessionId));
  const again = await openOnClock(root);
  expect(undoOf(again.container), "SIGN_IN_DROPS_ANSWER").toEqual(NOTHING);
});

test.each(["before the press", "while the undo runs", "after the refusal was listed"])(
  "a purge of one account %s takes its change's reads at once, though another account's change keeps the listing withheld (#5974)",
  async (when) => {
    const clock = ownClock();
    // Two accounts' changes in one chat. The purge deletes the first and keeps the second, which the disconnected host
    // holds back: `withheld` is true, and it is not about the first.
    const live = future("call-1", "inv-1");
    const other = future("call-2", "inv-2");
    const { host, routes } = changingHost(listing([live, other]));
    let answer!: (response: Response) => void;
    host.answer = () => new Promise<Response>((resolve) => (answer = resolve));
    const root = journalRoot(twoModifies, routes);
    const { container, openNext } = await openEach(root, 1);
    if (when === "before the press") host.listed = heldListing();
    await pressUndo(container);
    if (when === "while the undo runs") {
      host.listed = heldListing();
      await openNext();
      expect(host.reads, "PURGED_WHILE_RUNNING_READ").toBe(2);
    }
    answer(refusedAs(DISCONNECTED_REFUSAL, [declinedRead("get_thread")]));
    await settle();
    if (when === "after the refusal was listed") {
      expect(undoOf(container), "PURGE_CONTROL").toEqual({
        state: "available",
        words: "Undo",
        refusal: DISCONNECTED_REFUSAL,
        reads: 1,
      });
      host.listed = heldListing();
      await openNext();
    }
    const left = {
      state: "unavailable",
      words: LEFT_OUT_WORDS,
      refusal: DISCONNECTED_REFUSAL,
      reads: 0,
    };
    for (const pass of [0, 1_000, 5_000]) {
      await clock.pass(pass);
      for (const journal of container.querySelectorAll("[data-turn]")) {
        expect(undoOf(journal), "PURGED_KEEPS_ONLY_REFUSAL").toEqual(left);
        expect(undoOf(journal, 1), "OTHER_ACCOUNT_SAYS_NOTHING").toEqual(NOTHING);
      }
    }
    // The other account is connected: its own change is offered again, and the purged one's refusal has had its listing.
    host.listed = listing([other]);
    await clock.pass(9_000);
    expect(undoOf(container, 1), "OTHER_ACCOUNT_OFFERED").toEqual({
      ...NOTHING,
      state: "available",
      words: "Undo",
    });
    expect(undoOf(container), "PURGED_KNOWN_KEEPS_ONLY_REFUSAL").toEqual(left);
    cleanup();
    const again = await openOnClock(root);
    expect(undoOf(again.container), "PURGED_THEN_NOTHING").toEqual(NOTHING);
    expect(host.undos, "PURGED_POSTS_ONCE").toEqual(["inv-1"]);
  },
);

test("a change listed again after it was left out offers Undo with its refusal, and none of the reads dropped meanwhile (#5974)", async () => {
  const clock = ownClock();
  const live = future("call-1", "inv-1");
  const { host, routes } = changingHost(listing([live]));
  host.answer = () => refusedAs("Nothing was changed.", [declinedRead("get_thread")]);
  const view = await openOnClock(journalRoot(oneModify, routes));
  host.listed = heldListing();
  await pressUndo(view.container);
  host.listed = listing([live]);
  await clock.pass(1_000);
  expect(undoOf(view.container), "LISTED_AGAIN_WITHOUT_READS").toEqual({
    state: "available",
    words: "Undo",
    refusal: "Nothing was changed.",
    reads: 0,
  });
});

/* A change refused here and used since, by another tab's undo, then purged while another account keeps `withheld` (#6840). */
const NO_CHANGE = "Nothing was changed.";
const usedAs = (reason: NonNullable<GoogleUndoEntry["undo"]["reason"]>) => ({
  ...future("call-1", "inv-1"),
  undo: unavailable(reason),
});
const rowOf = (scope: ParentNode, row: number) =>
  [...scope.querySelectorAll("[data-google-row-words]")][row]!.closest("li")!;
const LEFT_OUT = { state: "unavailable", words: LEFT_OUT_WORDS, reads: 0 };

test.each<[string, GoogleUndoEntry[], boolean]>([
  ["undone", [usedAs("undone")], false],
  ["partly undone", [usedAs("undone_partly")], false],
  ["uncertain", [usedAs("undo_outcome_unknown")], false],
  ["being undone", [usedAs("undo_running")], false],
  ["being undone, then undone", [usedAs("undo_running"), usedAs("undone")], false],
  ["undone, then unreadable", [usedAs("undone"), usedAs("record_unreadable")], false],
  ["partly undone, then unreadable", [usedAs("undone_partly"), usedAs("record_unreadable")], false],
  // No undo used it: this screen's refusal still says what became of its press.
  ["being undone, then offered again", [usedAs("undo_running"), future("call-1", "inv-1")], true],
  ["expired", [usedAs("expired")], true],
  ["unreadable", [usedAs("record_unreadable")], true],
])(
  "a refusal kept here ends with a change listed as %s, unless no undo used it, though another change keeps the listing withheld (#6840)",
  async (name, listed, kept) => {
    const clock = ownClock();
    const other = future("call-2", "inv-2");
    const { host, routes } = changingHost(listing([future("call-1", "inv-1"), other]));
    const root = journalRoot(twoModifies, routes);
    const { container, openNext } = await openEach(root, 1);
    host.answer = () => refusedAs(NO_CHANGE, [declinedRead("get_thread")]);
    await pressUndo(rowOf(container, 0));
    // The other change's own refusal is independent of the first's.
    host.answer = () => refusedAs(DISCONNECTED_REFUSAL);
    await pressUndo(rowOf(container, 1));
    expect(undoOf(container), "USED_CONTROL").toEqual({
      state: "available",
      words: "Undo",
      refusal: NO_CHANGE,
      reads: 1,
    });
    for (const [index, entry] of listed.entries()) {
      host.listed = listing([entry, other]);
      if (index === 0) await openNext();
      else {
        cleanup();
        await openOnClock(root);
      }
      const shown = undoOf(document);
      expect(shown.state, `USED_LISTED ${name}`).toBe(entry.undo.reason ?? "available");
      expect(shown.refusal, `USED_LISTED_REFUSAL ${name}`).toBe(
        name.startsWith("undone") || entry.undo.reason === "undone" ? null : NO_CHANGE,
      );
    }
    cleanup();
    host.listed = heldListing();
    await openOnClock(root);
    for (const pass of [0, 1_000, 5_000]) {
      await clock.pass(pass);
      expect(undoOf(document), `USED_THEN_PURGED ${name}`).toEqual(
        kept ? { ...LEFT_OUT, refusal: NO_CHANGE } : NOTHING,
      );
      expect(undoOf(document, 1), `OTHER_KEEPS_ITS_REFUSAL ${name}`).toEqual({
        ...LEFT_OUT,
        refusal: DISCONNECTED_REFUSAL,
      });
    }
    expect(host.undos, "USED_POSTS_NOTHING_MORE").toEqual(["inv-1", "inv-2"]);
  },
);

test.each(["with the refusal", "while the listing is withheld"])(
  "a change first listed as undone %s never shows that refusal again (#6840)",
  async (when) => {
    const clock = ownClock();
    const { host, routes } = changingHost(listing([future("call-1", "inv-1")]));
    host.answer = () => refusedAs(NO_CHANGE);
    const root = journalRoot(oneModify, routes);
    const view = await openOnClock(root);
    // Undone in another tab before the listing that follows the refusal, or disconnected first.
    host.listed = when === "with the refusal" ? listing([usedAs("undone")]) : heldListing();
    await pressUndo(view.container);
    if (when !== "with the refusal") {
      expect(undoOf(view.container).refusal, "FIRST_UNDONE_CONTROL").toBe(NO_CHANGE);
      host.listed = heldListing(usedAs("undone"));
      await clock.pass(1_000);
    }
    const undone = { ...NOTHING, state: "undone", words: "Undone" };
    expect(undoOf(view.container), "FIRST_UNDONE_LISTED").toEqual(undone);
    view.unmount();
    host.listed = heldListing();
    const again = await openOnClock(root);
    expect(undoOf(again.container), "FIRST_UNDONE_THEN_PURGED").toEqual(NOTHING);
  },
);

test("a lost answer outlives a running undo, which may be its own, and ends once the listing says how it went (#6840)", async () => {
  for (const [seen, kept] of [
    [["undo_running"], true],
    [["undo_running", "undone"], false],
    [["undo_running", "undone_partly"], false],
    [["undo_outcome_unknown"], false],
  ] as const) {
    ownClock();
    const { host, routes } = changingHost(listing([future("call-1", "inv-1")]));
    host.answer = () => Response.json({ error: "Unavailable" }, { status: 502 });
    const root = journalRoot(oneModify, routes);
    const view = await openOnClock(root);
    host.listed = listing([usedAs(seen[0])]);
    await pressUndo(view.container);
    expect(undoOf(document).refusal, "LOST_CONTROL").toBe(LOST_WORDS);
    for (const reason of [...seen.slice(1), null]) {
      cleanup();
      host.listed = reason ? listing([usedAs(reason)]) : heldListing();
      await openOnClock(root);
    }
    expect(undoOf(document), `LOST_THEN_PURGED ${seen.join()}`).toEqual(
      kept ? { ...LEFT_OUT, refusal: LOST_WORDS } : NOTHING,
    );
    cleanup();
    vi.useRealTimers();
  }
});

test.each(["undone", "expired"] as const)(
  "a refusal that arrives after the change was listed as %s and then purged adds nothing, whatever is listed later (#6840)",
  async (reason) => {
    for (const purged of ["before the answer", "after the answer"]) {
      ownClock();
      const { host, routes } = changingHost(listing([future("call-1", "inv-1")]));
      let answer!: (response: Response) => void;
      host.answer = () => new Promise<Response>((resolve) => (answer = resolve));
      const root = journalRoot(oneModify, routes);
      const { container, openNext } = await openEach(root, 1);
      await pressUndo(container);
      host.listed = listing([usedAs(reason)]);
      await openNext();
      expect(undoOf(container).state, "LATE_LISTED").toBe(reason);
      const reopen = async (listed: GoogleUndoListing) => {
        cleanup();
        host.listed = listed;
        await openOnClock(root);
      };
      if (purged === "before the answer") await reopen(heldListing());
      answer(refusedAs(NO_CHANGE, [declinedRead("get_thread")]));
      await settle();
      if (purged === "after the answer") await reopen(heldListing());
      expect(undoOf(document), `LATE_PURGED ${purged}`).toEqual(NOTHING);
      // Nothing of the answer is left in memory to draw.
      await reopen(listing([future("call-1", "inv-1")]));
      expect(undoOf(document), `LATE_KEPT_NOTHING ${purged}`).toEqual({
        ...NOTHING,
        state: "available",
        words: "Undo",
      });
      cleanup();
      vi.useRealTimers();
    }
  },
);

test("a Calendar review open when its change is held back closes, and a submitted one stays uncertain (#5974)", async () => {
  const operation = "calendar.event.update";
  const clock = ownClock();
  const inverse = { ...recorded(operation), expiresAt: Date.now() + 7 * 86_400_000 };
  let connected = true;
  let posts = 0;
  const root = journalRoot(
    { outwardActions: [outward(1, "approved", operation, operation)] },
    {
      list: () =>
        Response.json(
          connected
            ? listing([inverse])
            : { ...listing([{ ...inverse, compensation: false }]), withheld: true },
        ),
      undo: () => {
        throw new Error("No direct undo expected");
      },
      compensate: () => {
        posts++;
        if (posts === 1 || posts === 2)
          return Response.json({ ok: true, approvalId, card: compensation(false) });
        connected = false;
        throw new Error("The reply was lost.");
      },
    },
  );
  const view = await openOnClock(root);
  const card = () => view.container.querySelector("[data-google-calendar-approval]");
  const review = async () => {
    fireEvent.click(view.getByRole("button", { name: /Review separate change/ }));
    await settle();
    expect(card(), "CALENDAR_OPEN_REVIEW").not.toBeNull();
  };
  await review();
  // The chat's list of uncertain changes appears, which reads the listing again.
  connected = false;
  const { panel } = unknownChanges(root);
  await settle();
  expect(card(), "CALENDAR_WITHHELD_CLOSES_REVIEW").toBeNull();
  expect(view.container.textContent).toContain("Confirmed.");
  connected = true;
  await clock.pass(1000);
  await review();
  fireEvent.click(card()!.querySelector<HTMLButtonElement>("[data-kit-approval-actions] button")!);
  await settle();
  await clock.pass(1000);
  expect(posts).toBe(3);
  expect(view.container.textContent, "CALENDAR_WITHHELD_KEEPS_UNCERTAIN").toContain(
    "Separate change uncertain. Check Calendar.",
  );
  expect(panel.container.textContent).toBe("");
});

for (const uncertain of [true, false]) {
  test(`pending Calendar write refreshes until ${uncertain ? "unknown" : "confirmed"} without a second write`, async () => {
    const clock = ownClock();
    const operation = "calendar.event.create";
    const inverse = recorded(operation);
    const pending = listing([
      entry("call-1", "inv-1", unavailable("write_in_progress"), operation),
    ]);
    const settled = uncertain
      ? listing(
          [entry("call-1", "inv-1", unavailable("outcome_unknown"), operation)],
          [{ ...unknownWrite, operation, messageIds: [] }],
        )
      : listing([inverse]);
    let reads = 0;
    let done = false;
    const root = journalRoot(
      { outwardActions: [outward(1, "approved", operation, operation)] },
      {
        list: () => {
          reads++;
          return Response.json(done ? settled : pending);
        },
        undo: () => {
          throw new Error("No write expected");
        },
      },
    );
    const view = await openOnClock(root);
    const { panel } = unknownChanges(root);
    await settle();
    expect(view.container.textContent).toContain("Awaiting confirmation.");
    expect(panel.container.textContent).toBe("");
    const initial = reads;
    await clock.pass(1000);
    expect(reads, "CALENDAR_PENDING_REFRESH").toBe(initial + 1);
    done = true;
    await clock.pass(1999);
    expect(reads).toBe(initial + 1);
    await clock.pass(1);
    expect(reads).toBe(initial + 2);
    expect(view.container.textContent).toContain(
      uncertain ? "Outcome unknown. Check Calendar." : "Confirmed.",
    );
    expect(panel.container.textContent?.includes("Check Calendar")).toBe(uncertain);
    expect(view.queryByRole("button", { name: /Review separate change/ }) === null).toBe(uncertain);
    await clock.pass(10000);
    expect(reads).toBe(initial + 2);
  });
}

for (const result of ["child", "parent", "turn"] as const) {
  test(`a nested Calendar change warns the open chat on the ${result} result`, async () => {
    const operation = "calendar.event.create";
    let settled = false;
    const root = journalRoot(
      {},
      {
        list: () =>
          Response.json(
            listing([], settled ? [{ ...unknownWrite, operation, messageIds: [] }] : []),
          ),
        undo: () => {
          throw new Error("No write expected");
        },
      },
    );
    const { panel } = unknownChanges(root);
    const frame = (msg: Record<string, unknown>) =>
      act(() => {
        root.connection.handleServerMessage({ sessionId, turnId, ...msg } as never);
        root.connection.flushChatDeltas();
      });
    await settle();
    const toolName = "mcp__brain-ui__brain_google_calendar_event";
    frame({ type: "text_delta", text: "Checking the voyage." });
    frame({ type: "tool_use_start", toolUseId: "parent", toolName: "Agent" });
    frame({ type: "tool_use_complete", toolUseId: "parent", toolName: "Agent", input: {} });
    if (result === "child") {
      const nested = { toolUseId: "child", parentToolUseId: "parent", toolName };
      frame({ type: "tool_use_start", ...nested });
      frame({ type: "tool_use_complete", ...nested, input: {} });
    }
    frame({
      type: "tool_approval_request",
      toolUseId: "calendar-card",
      toolName,
      input: calendarApproval("create"),
      kind: "google",
    });
    act(() => root.stores.chat.getState().resolveToolApproval(sessionId, "calendar-card", true));
    await settle();
    expect(panel.container.textContent).toBe("");
    settled = true;
    if (result === "turn")
      frame({ type: "result", costUsd: 0, durationMs: 1, numTurns: 1, isError: false });
    else
      frame({
        type: "tool_result",
        toolUseId: result,
        output: '{"ok":false,"error":{"code":"outcome_unknown"}}',
        isError: true,
      });
    await settle();
    const tools = root.stores.chat
      .getState()
      .buffers[sessionId]!.messages.flatMap((m) => m.toolCalls);
    expect(tools.some((t) => t.id === "child")).toBe(false);
    expect(tools.find((t) => t.id === "calendar-card")?.output).toBeUndefined();
    expect(panel.container.textContent, "CALENDAR_NESTED_OUTCOME").toContain("Check Calendar");
  });
}

for (const evidence of [
  "confirmed",
  "other inverse",
  "other turn",
  "ambiguous",
  "early",
] as const) {
  test(`Calendar reconciles a lost separate reply with ${evidence} evidence before purge`, async () => {
    const operation = "calendar.event.update";
    const inverse = recorded(operation);
    const undone = { ...inverse, compensation: false, undo: unavailable("undone") };
    const later =
      evidence === "other inverse"
        ? [{ ...undone, inverseId: "inv-2" }]
        : evidence === "other turn"
          ? [{ ...undone, turnId: "scheria" }]
          : evidence === "ambiguous"
            ? [undone, { ...undone, callId: "call-2" }]
            : [undone];
    const { routes, host } = undoHost([listing([inverse]), listing(later), listing([])]);
    const held = Promise.withResolvers<Response>();
    let posts = 0;
    routes.compensate = () =>
      ++posts === 1
        ? Response.json({ ok: true, approvalId, card: compensation(false) })
        : held.promise;
    const { root, view } = await journal(
      { outwardActions: [outward(1, "approved", operation, operation)] },
      routes,
    );
    fireEvent.click(await view.findByRole("button", { name: /Review separate change/ }));
    await settle();
    fireEvent.click(
      view.container.querySelector(
        "[data-google-calendar-approval] [data-kit-approval-actions] :is(button, [role=button])",
      )!,
    );
    await settle();
    if (evidence === "early") {
      unknownChanges(root);
      await settle();
    }
    await act(async () => held.resolve(new Response(null, { status: 503 })));
    await settle();
    const expected =
      evidence === "confirmed" || evidence === "early"
        ? "Separate change confirmed."
        : "Separate change uncertain. Check Calendar.";
    expect(host.reads).toBe(2);
    expect(view.container.textContent, "CALENDAR_MATCHED_CONFIRMATION").toContain(expected);
    cleanup();
    const again = await openJournals(root, [turnId]);
    await settle();
    expect(host.reads).toBe(3);
    expect(again.container.textContent, "CALENDAR_RETAINED_CONFIRMATION").toContain(expected);
    expect(again.queryByRole("button", { name: /Review separate change/ })).toBeNull();
    expect(posts).toBe(2);
  });
}

for (const outcome of ["busy", "success", "lost", "timeout"] as const) {
  test(`Calendar confirmation waits through account contention (${outcome}) and never resubmits`, async () => {
    const clock = ownClock();
    const operation = "calendar.event.update";
    const inverse = { ...recorded(operation), expiresAt: Date.now() + 600000 };
    let finished = false;
    let posts = 0;
    const held = Promise.withResolvers<Response>();
    const signals: (AbortSignal | null | undefined)[] = [];
    const root = journalRoot(
      { outwardActions: [outward(1, "approved", operation, operation)] },
      {
        list: () =>
          Response.json(
            listing([
              finished ? { ...inverse, compensation: false, undo: unavailable("undone") } : inverse,
            ]),
          ),
        undo: () => {
          throw new Error("No Gmail undo expected");
        },
        compensate: (_, init) => {
          signals.push(init?.signal);
          return ++posts === 1
            ? Response.json({ ok: true, approvalId, card: compensation(false) })
            : held.promise;
        },
      },
    );
    const view = await openOnClock(root);
    const review = () => view.queryByRole("button", { name: /Review separate change/ });
    fireEvent.click(review()!);
    await settle();
    fireEvent.click(
      view.container.querySelector(
        "[data-google-calendar-approval] [data-kit-approval-actions] :is(button, [role=button])",
      )!,
    );
    await settle();
    if (outcome === "lost" || outcome === "timeout") {
      if (outcome === "timeout") {
        await clock.pass(180000);
        expect(signals[1]?.aborted).toBe(true);
      } else await act(async () => held.reject(new Error("Lost connection")));
      await settle();
      expect(view.container.textContent).toContain("Separate change uncertain.");
      finished = true;
      await clock.pass(1000);
    } else {
      await clock.pass(31000);
      expect(signals[1]?.aborted, "CALENDAR_LOCK_WAIT").toBe(false);
      finished = outcome === "success";
      await act(async () =>
        held.resolve(
          Response.json(
            finished
              ? { ok: true, operation }
              : {
                  ok: false,
                  error: { code: "unavailable", reason: "account_busy", message: "Busy." },
                },
          ),
        ),
      );
      await settle();
    }
    expect(view.container.textContent, "CALENDAR_LATE_SETTLEMENT").toContain(
      finished ? "Separate change confirmed." : "Separate change refused.",
    );
    expect(review() === null).toBe(finished);
    expect(posts).toBe(2);
  });
}

test("Calendar refresh recovers after a transient listing failure with no earlier rows", async () => {
  const clock = ownClock();
  let reads = 0;
  const root = journalRoot(
    {},
    {
      list: () => {
        reads++;
        if (reads === 1) return Response.json(listing([]));
        if (reads < 4) return new Response(null, { status: 503 });
        return Response.json(
          listing([], [{ ...unknownWrite, operation: "calendar.event.respond", messageIds: [] }]),
        );
      },
      undo: () => {
        throw new Error("No write expected");
      },
    },
  );
  const { panel } = unknownChanges(root);
  await settle();
  const result = { ...gmailWrite("{}"), name: "brain_google_calendar_respond" };
  act(() => root.stores.chat.getState().setMessages(sessionId, [chatTurn(result)]));
  await settle();
  expect(reads).toBe(2);
  await clock.pass(1000);
  expect(reads, "CALENDAR_LIST_RECOVERY").toBe(3);
  await clock.pass(1999);
  expect(reads).toBe(3);
  await clock.pass(1);
  expect(panel.container.textContent).toContain("Calendar RSVP");
  await clock.pass(60000);
  expect(reads).toBe(4);
});

test("Calendar listing recovery stops after access is refused or the chat closes", async () => {
  const clock = ownClock();
  for (const status of [403, 503]) {
    let reads = 0;
    const root = journalRoot(
      {},
      {
        list: () => {
          reads++;
          return new Response(null, { status });
        },
        undo: () => {
          throw new Error("No write expected");
        },
      },
    );
    const { panel } = unknownChanges(root);
    await settle();
    expect(reads).toBe(1);
    if (status === 503) panel.unmount();
    await clock.pass(60000);
    expect(reads).toBe(1);
    cleanup();
  }
});
