// Google reads the host answered without a card, and the chat's read grants,
// in the open chat (#5215): every answered record is exactly one line or one
// entry in a grouped line, at the end of its turn; a search's reads offer no
// end; Google's words stay inert; nothing of the dialog reaches what this
// client sends. Then, against the host's real grant store, relay and routes
// (#4207) behind a loopback MCP fixture: ending a grant from a line or from
// the list sends one end per press, and the next read for that operation
// raises the card again. Keyless; nothing leaves 127.0.0.1.
//
// The DOM module import MUST stay first (./dom.ts explains why).
import {
  nativeFetch,
  registerGoogleReadAnsweredDom,
  unregisterGoogleReadAnsweredDom,
} from "./google-read-answered-dom.js";
registerGoogleReadAnsweredDom();

import {
  installSmokeHarness,
  PageSocket,
  deferred,
  flushPromises,
  render,
} from "./smoke-harness.js";
import { afterEach, describe, expect, test, vi } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { Hono } from "hono";
import { clearTimeout as nodeClearTimeout, setTimeout as nodeSetTimeout } from "node:timers";
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import { resolveGooglePolicy } from "@schlessera/brain-common/internal/google-operations";
import type { PermissionDecision, PermissionRequest } from "@schlessera/brain-ui-sdk/server";
import {
  GOOGLE_READ_APPROVAL_SCHEMA,
  type GoogleReadAnswered,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { fakeMcp, prompt } from "../../../common/tests/support/google-mcp.js";
import type { AppEnv } from "../../../ui-server/src/app-env.js";
import { createUiDb } from "../../../ui-server/src/db/client.js";
import { createPrincipal } from "../../../ui-server/src/db/principals.js";
import type { GoogleAvailabilityStatus } from "../../../ui-server/src/google/credential.js";
import { createGoogleToolsHost, type GoogleToolsTurn } from "../../../ui-server/src/google/host.js";
import {
  createGoogleReadApprovals,
  googleThreadReads,
  type GoogleReadApprovalStorage,
} from "../../../ui-server/src/google/read-approvals.js";
import { createGoogleReadGrants } from "../../../ui-server/src/google/read-grants.js";
import { createGoogleReadGrantRoutes } from "../../../ui-server/src/routes/google-read-grants.js";
import {
  HALL,
  HALL_REPLY,
  TRAINING_CONFIRMED,
  ithacaMail,
} from "../../../ui-server/tests/fixtures/google-host-fixture.js";
import { drawnText } from "../../../ui-kit/tests/_drawn-text.js";
import { GoogleReadApprovalCard } from "@schlessera/brain-ui-kit";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { ConnectionGate } from "../../src/components/connectivity/connection-gate.js";
import { GoogleReadGrantsPanel } from "../../src/components/chat/google-read-answered.js";
import { AppShell } from "../../src/components/layout/app-shell.js";
import { PageBoundary } from "../../src/components/layout/page-boundary.js";
import { ApiRequestError, createBrainApi, type BrainApi } from "../../src/lib/api-client.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import type { GoogleReadGrantsView } from "../../src/stores/chat-store.js";

installSmokeHarness(unregisterGoogleReadAnsweredDom);

const SESSION = "ithaca-loom";
const AT = Date.parse("2026-07-12T09:00:00Z");
const CHOICES = ["ALLOW_ONCE", "ALLOW_RESOURCE_ALWAYS", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"];
const LABELS = ["Allow", "Always allow this thread", "Always allow", "Don't allow"];

/** One answered record, as the host's `google_read_answered` frame carries it. */
function record(
  id: string,
  turnId: string,
  at: number,
  subject: string,
  answeredBy: GoogleReadAnswered["answeredBy"],
  search = false,
): GoogleReadAnswered {
  const operation = search ? "gmail.search" : "gmail.thread.get";
  return {
    id,
    sessionId: SESSION,
    turnId,
    at,
    operation,
    tool: "get_thread",
    choice: "ALLOW_ONCE",
    answeredBy,
    approval: {
      request: "read",
      operation,
      tool: "get_thread",
      arguments: { threadId: `19a1c0de0f2b${id.length}a0${at % 10}`, messageFormat: "full" },
      choices: CHOICES,
      labels: LABELS,
      message: `Read the thread **${subject}** · Penelope · 12 Jul`,
      question: "Allow Brain to run get_thread?",
      sessionGrant: false,
    },
  };
}

const GRANT = { kind: "grant", id: "grant-threads" } as const;
const SEARCH = { kind: "search" } as const;
const HOSTILE =
  "Wool for the shroud \u202Etxt.exe** · see [the ledger](https://ithaca-steward.example/ledger) **";

/**
 * A root whose read-grant routes answer as `grants` says, every other route with an empty page, and every
 * request recorded. A request's cache mode is kept beside it, for `readCaches` (#5395's C4).
 */
function pageRoot(grants: (url: URL, init?: RequestInit) => Promise<Response> | Response) {
  const requests: { method: string; path: string; body?: unknown; cache?: RequestCache }[] = [];
  const root = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const at = new URL(String(url), "http://localhost");
      if (!at.pathname.includes("/google/read-grants"))
        return Response.json({
          entries: [],
          providers: [],
          backends: {},
          slugs: {},
          models: [],
          sessions: [],
        });
      requests.push({
        method: init?.method ?? "GET",
        path: at.pathname,
        ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) } : {}),
        ...(init?.cache ? { cache: init.cache } : {}),
      });
      return grants(at, init ?? undefined);
    },
  });
  return {
    root,
    requests,
    ends: () => requests.filter((r) => r.method === "POST").map((r) => r.body),
    gets: () => requests.filter((r) => r.method === "GET").length,
    /** Each list read's cache mode, in order: `"none"` for a read sent without one. */
    readCaches: () => requests.filter((r) => r.method === "GET").map((r) => r.cache ?? "none"),
  };
}

/**
 * The open chat, on a connected page socket, drawn by the public ChatPage. With `boundary`, inside the
 * page boundary the app shell draws every page in, so an error out of the page is answered by its fallback.
 */
function openChat(
  root: ReturnType<typeof createBrainUiRoot>,
  { boundary = false }: { boundary?: boolean } = {},
) {
  globalThis.WebSocket = PageSocket as unknown as typeof WebSocket;
  const chat = root.stores.chat.getState();
  chat.setMessages(SESSION, []);
  chat.setActiveSession(SESSION);
  const release = root.connection.connect();
  const socket = PageSocket.instances.at(-1)!;
  let view: ReturnType<typeof render>;
  // Nothing is returned to tear down until the page is drawn, so a throw before then releases the connection here.
  try {
    act(() => socket.open());
    view = render(
      <BrainUiProvider root={root}>
        {boundary ? (
          <PageBoundary>
            <ChatPage />
          </PageBoundary>
        ) : (
          <ChatPage />
        )}
      </BrainUiProvider>,
    );
  } catch (error) {
    release();
    throw error;
  }
  const say = (turnId: string, text: string) =>
    act(() => {
      socket.deliver({ type: "text_delta", text, sessionId: SESSION, turnId });
      root.connection.flushChatDeltas();
    });
  const end = (turnId: string) =>
    act(() =>
      socket.deliver({
        type: "result",
        sessionId: SESSION,
        turnId,
        costUsd: 0,
        durationMs: 1,
        numTurns: 1,
        isError: false,
      }),
    );
  const answered = (answer: GoogleReadAnswered) =>
    act(() =>
      socket.deliver({
        type: "google_read_answered",
        sessionId: answer.sessionId,
        turnId: answer.turnId,
        answer,
      }),
    );
  const lines = () => [
    ...view.container.querySelectorAll<HTMLElement>("[data-google-read-answered]"),
  ];
  const done = () => {
    view.unmount();
    release();
    root.dispose();
  };
  return { socket, view, say, end, answered, lines, done };
}

const END = "End this chat's grant for reading threads";
/** The end controls drawn on the transcript's lines. */
const lineEnds = (page: ReturnType<typeof openChat>) =>
  page.lines().flatMap((line) => within(line).queryAllByRole("button", { name: END }));

/** Opens every line and returns the record id of each dialog drawn, in order. */
function openAll(container: HTMLElement): string[] {
  for (const toggle of container.querySelectorAll<HTMLElement>(
    "[data-google-answered-toggle][aria-expanded='false']",
  ))
    fireEvent.click(toggle);
  return [...container.querySelectorAll<HTMLElement>("[data-google-answered-dialog]")].map((el) =>
    el.getAttribute("data-google-answered-dialog")!,
  );
}

test("Calendar displays a one-time answer as an inert receipt once even after replay", async () => {
  const { root } = pageRoot(() => Response.json({ grants: [] }));
  const page = openChat(root);
  try {
    page.say("t1", "Calling Calendar.");
    page.end("t1");
    const answer = {
      id: "calendar-write:loom",
      sessionId: SESSION,
      turnId: "t1",
      at: AT,
      separate: false,
      tool: "create_event",
      choice: "ALLOW_ONCE",
      choices: ["ALLOW_ONCE", "ALLOW_AUDIENCE_ALWAYS", "DENY_ONCE"],
      labels: ["Allow all future changes", "Always for these guests", "Decline"],
      message: "**Assembly** <img src='loom'> [Open](https://ithaca.example/loom)",
      question: "Allow create_event?\u202e",
    };
    const deliver = (data: typeof answer) =>
      act(() =>
        page.socket.deliver({
          type: "google_calendar_answered",
          sessionId: SESSION,
          turnId: data.turnId,
          answer: data,
        }),
      );
    deliver(answer);
    deliver(answer);
    deliver({ ...answer, id: "calendar-write:wrong", sessionId: "other" });
    deliver({ ...answer, id: "calendar-write:invalid", choice: "ALLOW_AUDIENCE_ALWAYS" });
    deliver({
      ...answer,
      id: "calendar-write:journal",
      turnId: "separate",
      separate: true,
      tool: "delete_event",
      question: "Allow delete_event?",
    });
    await act(flushPromises);
    const receipts = page.view.container.querySelectorAll<HTMLElement>("[data-calendar-answered]");
    expect(receipts, "CALENDAR_DIALOG_OWNER").toHaveLength(2);
    const first = receipts[0]!;
    expect(first.querySelector("summary")?.textContent).toContain("Allowed once");
    expect(first.textContent).toContain("Allow all future changes");
    expect(first.textContent).toContain("Allow create_event?");
    expect(first.textContent).not.toContain("\u202e");
    expect(first.textContent).toContain("Assembly");
    for (const choice of answer.choices) expect(first.textContent).toContain(choice);
    expect(first.querySelector("img, a, button, input")).toBeNull();
    expect(receipts[1]!.textContent).toContain("Separate change");
    expect(page.lines()).toHaveLength(0);
  } finally {
    page.done();
  }
});

describe("answered Google reads in the open chat (#5215)", () => {
  const LIVE = [
    {
      id: "grant-threads",
      operation: "gmail.thread.get",
      grantedAt: AT - 60_000,
      expiresAt: AT + 86_340_000,
      answeredCount: 3,
      limit: 100,
    },
  ];

  test("every answered record is exactly one line, at the end of its turn, and a replay adds nothing", async () => {
    const { root } = pageRoot(() => Response.json({ grants: LIVE }));
    const page = openChat(root);
    try {
      page.say("t1", "Reading the loom thread.");
      const records = [
        record("a1", "t1", AT + 1, "The loom, again", GRANT),
        record("h1", "t1", AT + 2, "The loom, again", SEARCH, true),
        record("h2", "t1", AT + 3, "Wool for the shroud", SEARCH, true),
        record("h3", "t1", AT + 4, "Suitors at supper, a count", SEARCH, true),
        record("a2", "t1", AT + 5, HOSTILE, GRANT),
        // A read answered before its turn drew anything.
        record("o1", "t2", AT + 6, "Suitors at supper, a count", GRANT),
      ];
      for (const answer of records) page.answered(answer);
      // Session resume replays records by id.
      page.answered(records[0]!);
      page.answered(records[2]!);
      await act(flushPromises);
      const ids = records.map((r) => r.id).sort();

      expect(
        page.lines().map((line) => [line.dataset.answeredBy, line.dataset.entries]),
        "ONE_LINE_PER_RECORD",
      ).toEqual([
        ["grant", "1"],
        ["search", "1"],
        ["search", "1"],
        ["search", "1"],
        ["grant", "1"],
        ["grant", "1"],
      ]);
      const t1 = page.view.container.querySelector<HTMLElement>(
        "[data-google-read-answered-turn='t1']",
      )!;
      expect(
        t1.querySelectorAll("[data-google-read-answered]"),
        "t1's lines close t1's turn",
      ).toHaveLength(5);
      expect(
        page.view.container
          .querySelector("[data-google-read-answered-turn='']")!
          .querySelectorAll("[data-google-read-answered]"),
        "a record whose turn drew nothing yet is drawn after the transcript",
      ).toHaveLength(1);
      expect(openAll(page.view.container).sort(), "EXACTLY_ONE_ENTRY_EACH").toEqual(ids);

      // Its turn starts drawing: the record moves into it, still once.
      page.end("t1");
      page.say("t2", "Counting the suitors.");
      expect(
        page.view.container.querySelector("[data-google-read-answered-turn='']"),
        "no record left without its turn",
      ).toBeNull();
      expect(
        page.view.container
          .querySelector("[data-google-read-answered-turn='t2']")!
          .querySelectorAll("[data-google-read-answered]"),
      ).toHaveLength(1);
      expect(openAll(page.view.container).sort(), "EXACTLY_ONE_ENTRY_EACH_AFTER_MOVE").toEqual(ids);
    } finally {
      page.done();
    }
  });

  test("a grant's lines offer its end once the list names it live; a search's line never does", async () => {
    const { root } = pageRoot(() => Response.json({ grants: LIVE }));
    const page = openChat(root);
    try {
      page.say("t1", "Reading the loom thread.");
      for (const answer of [
        record("a1", "t1", AT + 1, "The loom, again", GRANT),
        record("h1", "t1", AT + 2, "Wool for the shroud", SEARCH, true),
      ])
        page.answered(answer);
      await waitFor(() =>
        expect(
          page.view.getAllByRole("button", { name: "End this chat's grant for reading threads" })
            .length,
        ).toBeGreaterThan(0),
      );
      const [grantLine, searchLine] = page.lines();
      expect(
        grantLine!.querySelectorAll("[data-bk-button]"),
        "the grant's line ends it",
      ).toHaveLength(1);
      expect(searchLine!.querySelectorAll("[data-bk-button]"), "SEARCH_LINE_NO_END").toHaveLength(
        0,
      );
      expect(searchLine!.dataset.answeredBy, "the search's line names the search").toBe("search");
      expect(
        page.view.container.querySelector("[data-google-read-grants]"),
        "the list sits with the chat's grants",
      ).not.toBeNull();
    } finally {
      page.done();
    }
  });

  test("a read a change answered for itself (#5517) is the change's line: its own words, and no end", async () => {
    const { root } = pageRoot(() => Response.json({ grants: LIVE }));
    const page = openChat(root);
    try {
      page.say("t1", "Archiving the loom thread.");
      page.answered(record("w1", "t1", AT + 1, "The loom, again", { kind: "write" }));
      await act(flushPromises);
      const [line] = page.lines();
      expect(line!.dataset.answeredBy, "WRITE_LINE_NAMES_THE_CHANGE").toBe("write");
      expect(
        line!.querySelector("[data-google-answered-summary]")!.textContent,
        "WRITE_LINE_WORDS",
      ).toBe(
        "Google asked to read a thread: allowed with the change · Read the thread The loom, again · Penelope · 12 Jul",
      );
      expect(line!.querySelectorAll("[data-bk-button]"), "WRITE_LINE_NO_END").toHaveLength(0);
      fireEvent.click(line!.querySelector<HTMLElement>("[data-google-answered-toggle]")!);
      expect(line!.querySelector("[data-google-answered-why]")!.textContent, "WRITE_LINE_WHY").toBe(
        "Brain answered Allow once for you: these reads belong to a change you allowed.",
      );
    } finally {
      page.done();
    }
  });

  test("a thread page's read its listing answered (#6038) is the thread read's line: its own words, and no end", async () => {
    const { root } = pageRoot(() => Response.json({ grants: LIVE }));
    const page = openChat(root);
    try {
      page.say("t1", "Reading the loom thread.");
      const listed = record("p1", "t1", AT + 1, "The loom, again", { kind: "thread" });
      page.answered({
        ...listed,
        operation: "gmail.message.get",
        tool: "get_message",
        approval: {
          ...listed.approval,
          operation: "gmail.message.get",
          tool: "get_message",
          arguments: { messageId: "19a1c0de0f2b4a11", messageFormat: "full" },
          message: "Read the message **The loom, again** · Penelope · 12 Jul",
        },
      });
      await act(flushPromises);
      const [line] = page.lines();
      expect(line!.dataset.answeredBy, "THREAD_LINE_NAMES_THE_THREAD_READ").toBe("thread");
      expect(
        line!.querySelector("[data-google-answered-summary]")!.textContent,
        "THREAD_LINE_WORDS",
      ).toBe(
        "Google asked to read an email: allowed with the thread read · Read the message The loom, again · Penelope · 12 Jul",
      );
      expect(line!.querySelectorAll("[data-bk-button]"), "THREAD_LINE_NO_END").toHaveLength(0);
    } finally {
      page.done();
    }
  });

  test("a record the host marks withheld (#5576) takes its line's place as withheld; a replay without the mark never undoes it", async () => {
    const { root } = pageRoot(() => Response.json({ grants: LIVE }));
    const page = openChat(root);
    try {
      page.say("t1", "Archiving the loom thread.");
      const shown = record("w1", "t1", AT + 1, "The loom, again", { kind: "write" });
      page.answered(shown);
      await act(flushPromises);
      const outcome = () =>
        page
          .lines()
          .map((line) => line.querySelector("[data-google-answered-summary]")!.textContent);
      expect(outcome(), "ANSWERED_FIRST").toEqual([
        "Google asked to read a thread: allowed with the change · Read the thread The loom, again · Penelope · 12 Jul",
      ]);
      // Its answer never left: the host sends the record again under its id, marked.
      page.answered({ ...shown, withheld: { reason: "recipient_restricted" } });
      await act(flushPromises);
      expect(outcome(), "WITHHELD_REPLACES_ANSWERED").toEqual([
        "Google asked to read a thread: withheld · Read the thread The loom, again · Penelope · 12 Jul",
      ]);
      expect(
        page.lines().map((line) => line.dataset.withheld),
        "WITHHELD_ONE_LINE",
      ).toEqual(["1"]);
      // A replay of the record as it was first sent changes nothing.
      page.answered(shown);
      await act(flushPromises);
      expect(outcome(), "WITHHELD_STAYS").toEqual([
        "Google asked to read a thread: withheld · Read the thread The loom, again · Penelope · 12 Jul",
      ]);
      fireEvent.click(
        page.lines()[0]!.querySelector<HTMLElement>("[data-google-answered-toggle]")!,
      );
      expect(
        page.lines()[0]!.querySelector("[data-google-answered-withheld]")!.textContent,
        "WITHHELD_CAUSE_DRAWN",
      ).toBe("recipient_restricted");
    } finally {
      page.done();
    }
  });

  test("records never share a line by inference: two calls in one turn, and two grants, are separate lines", async () => {
    const { root } = pageRoot(() => Response.json({ grants: LIVE }));
    const page = openChat(root);
    try {
      page.say("t1", "Searching twice.");
      const records = [
        // Two searches in one turn, two hit reads each, back to back: nothing says which search a read belongs to.
        record("s1a", "t1", AT + 1, "The loom, again", SEARCH, true),
        record("s1b", "t1", AT + 2, "Wool for the shroud", SEARCH, true),
        record("s2a", "t1", AT + 3, "Suitors at supper, a count", SEARCH, true),
        record("s2b", "t1", AT + 4, "The bow of Eurytus", SEARCH, true),
        // The same operation answered by two grants, one after the other.
        record("g1", "t1", AT + 5, "The loom, again", GRANT),
        record("g2", "t1", AT + 6, "Wool for the shroud", {
          kind: "grant",
          id: "grant-threads-again",
        }),
      ];
      for (const answer of records) page.answered(answer);
      await act(flushPromises);
      const drawn = [
        ...page.view.container.querySelectorAll<HTMLElement>("[data-google-read-answered-record]"),
      ].map((el) => el.dataset.googleReadAnsweredRecord);
      expect(drawn, "SEPARATE_CALLS_SEPARATE_LINES").toEqual(records.map((r) => r.id));
      expect(
        page.lines().map((line) => line.dataset.entries),
        "no line holds two records",
      ).toEqual(records.map(() => "1"));
    } finally {
      page.done();
    }
  });

  // #5343: a record that names its causing call shares a line with that call's other records, by that id alone.
  const ofCall = (call: string, answer: GoogleReadAnswered): GoogleReadAnswered => ({
    ...answer,
    sourceToolUseId: call,
  });
  const drawnRecords = (page: ReturnType<typeof openChat>) =>
    [
      ...page.view.container.querySelectorAll<HTMLElement>("[data-google-read-answered-record]"),
    ].map((el) => el.dataset.googleReadAnsweredRecord);

  test("a search's hit reads that name the search's call are one line naming the count, each read still in it once (#5343)", async () => {
    const { root } = pageRoot(() => Response.json({ grants: LIVE }));
    const page = openChat(root);
    try {
      page.say("t1", "Searching the hall's mail.");
      const records = [
        ofCall("toolu-search", record("h1", "t1", AT + 1, "The loom, again", SEARCH, true)),
        ofCall("toolu-search", record("h2", "t1", AT + 2, "Wool for the shroud", SEARCH, true)),
        ofCall(
          "toolu-search",
          record("h3", "t1", AT + 3, "Suitors at supper, a count", SEARCH, true),
        ),
      ];
      for (const answer of records) page.answered(answer);
      page.answered(records[1]!);
      await act(flushPromises);
      expect(
        page.lines().map((line) => [line.dataset.answeredBy, line.dataset.entries]),
        "SEARCH_READS_ONE_LINE",
      ).toEqual([["search", "3"]]);
      expect(
        page.lines()[0]!.querySelector("[data-google-answered-summary]")!.textContent,
        "SEARCH_LINE_NAMES_COUNT",
      ).toBe("Google asked to read 3 threads: allowed with the search");
      expect(
        page.lines()[0]!.querySelectorAll("[data-bk-button]"),
        "a search's line offers no end",
      ).toHaveLength(0);
      expect(drawnRecords(page), "the line holds the call's records, oldest first").toEqual([
        "h1 h2 h3",
      ]);
      expect(openAll(page.view.container), "SEARCH_LINE_EACH_READ_ONCE").toEqual([
        "h1",
        "h2",
        "h3",
      ]);
    } finally {
      page.done();
    }
  });

  test("two calls in one turn with the same tool and grant are two lines, and a record that names no call is its own (#5343)", async () => {
    const { root } = pageRoot(() => Response.json({ grants: LIVE }));
    const page = openChat(root);
    try {
      page.say("t1", "Reading two threads twice.");
      const records = [
        ofCall("toolu-first", record("f1", "t1", AT + 1, "The loom, again", GRANT)),
        ofCall("toolu-second", record("s1", "t1", AT + 2, "Wool for the shroud", GRANT)),
        ofCall("toolu-first", record("f2", "t1", AT + 3, "Suitors at supper, a count", GRANT)),
        record("n1", "t1", AT + 4, "The bow of Eurytus", GRANT),
        ofCall("toolu-second", record("s2", "t1", AT + 5, "The loom, again", GRANT)),
        // The same call answered by another grant: the kit's line holds one answerer.
        ofCall(
          "toolu-second",
          record("s3", "t1", AT + 6, "Wool for the shroud", {
            kind: "grant",
            id: "grant-threads-again",
          }),
        ),
        record("n2", "t1", AT + 7, "Suitors at supper, a count", GRANT),
      ];
      for (const answer of records) page.answered(answer);
      await act(flushPromises);
      expect(drawnRecords(page), "TWO_CALLS_TWO_LINES").toEqual([
        "f1 f2",
        "s1 s2",
        "n1",
        "s3",
        "n2",
      ]);
      expect(
        page.lines().map((line) => line.dataset.entries),
        "NO_CALL_OWN_LINE",
      ).toEqual(["2", "2", "1", "1", "1"]);
      expect(page.lines()[0]!.querySelector("[data-google-answered-summary]")!.textContent).toBe(
        "Google asked to read 2 threads: allowed for this session",
      );
      expect(openAll(page.view.container).sort(), "every record is drawn exactly once").toEqual(
        records.map((r) => r.id).sort(),
      );
      await waitFor(() => expect(lineEnds(page), "each grant line ends the grant").toHaveLength(4));
    } finally {
      page.done();
    }
  });

  test("a failed read after a success shows the listed grants unconfirmed, an empty list is not stale, and the next success recovers", async () => {
    let answer: "live" | "fail" | "empty" = "live";
    const SEARCHES = {
      id: "grant-search",
      operation: "gmail.search",
      grantedAt: AT - 120_000,
      expiresAt: AT + 86_280_000,
      answeredCount: 7,
      limit: 100,
    };
    const { root } = pageRoot((_url, init) =>
      init?.method === "POST"
        ? Response.json({ ended: true })
        : answer === "fail"
          ? Response.json(
              { error: "Google read grant storage is temporarily unavailable." },
              { status: 503 },
            )
          : Response.json({ grants: answer === "live" ? [...LIVE, SEARCHES] : [] }),
    );
    const page = openChat(root);
    const row = () =>
      page.view.container.querySelector<HTMLElement>("[data-google-read-grant='grant-threads']");
    const searches = () =>
      page.view.container.querySelector<HTMLElement>("[data-google-read-grant='grant-search']");
    try {
      page.say("t1", "Reading the loom thread.");
      page.answered(record("a1", "t1", AT + 1, "The loom, again", GRANT));
      await act(flushPromises);
      await waitFor(() => expect(row()?.dataset.state).toBe("live"));
      expect(lineEnds(page)).toHaveLength(1);
      // The search grant is ended here first: that end is this screen's own evidence.
      fireEvent.click(
        within(searches()!).getByRole("button", {
          name: "End this chat's grant for searching your mail",
        }),
      );
      await waitFor(() => expect(searches()?.dataset.state).toBe("ended"));
      await act(flushPromises);

      answer = "fail";
      page.answered(record("a2", "t1", AT + 2, "Wool for the shroud", GRANT));
      await act(flushPromises);
      await waitFor(() =>
        expect(row()?.dataset.state, "FAILED_READ_UNVERIFIED").toBe("unverified"),
      );
      expect(row()!.querySelector("[data-bk-button]"), "FAILED_READ_NO_LIST_END").toBeNull();
      expect(lineEnds(page), "FAILED_READ_NO_LINE_END").toHaveLength(0);
      expect(
        page.view.container.querySelector("[data-google-grants-unverified]"),
        "the list says it could not check",
      ).not.toBeNull();
      expect(searches()?.dataset.state, "FAILED_READ_KEEPS_ENDED").toBe("ended");

      answer = "live";
      page.answered(record("a3", "t1", AT + 3, "Suitors at supper, a count", GRANT));
      await act(flushPromises);
      await waitFor(() => expect(row()?.dataset.state, "NEXT_SUCCESS_RECOVERS").toBe("live"));
      expect(page.view.container.querySelector("[data-google-grants-unverified]")).toBeNull();
      expect(lineEnds(page)).toHaveLength(3);

      expect(searches()?.dataset.state, "an ended grant is not listed live again").toBe("ended");
      // An authoritative empty list is the host's word: no listed row, no stale claim; the ended row stays.
      answer = "empty";
      page.answered(record("a4", "t1", AT + 4, "The bow of Eurytus", GRANT));
      await act(flushPromises);
      await waitFor(() => expect(row(), "AUTHORITATIVE_EMPTY_NO_ROW").toBeNull());
      expect(
        page.view.container.querySelector("[data-google-grants-unverified]"),
        "AUTHORITATIVE_EMPTY_NOT_STALE",
      ).toBeNull();
      expect(searches()?.dataset.state).toBe("ended");
      expect(lineEnds(page)).toHaveLength(0);
    } finally {
      page.done();
    }
  });

  test("an idle resume with the same answer ids reads the list again and keeps every line", async () => {
    let grants: typeof LIVE = LIVE;
    const { root, gets } = pageRoot(() => Response.json({ grants }));
    const page = openChat(root);
    try {
      page.say("t1", "Reading the loom thread.");
      const a1 = record("a1", "t1", AT + 1, "The loom, again", GRANT);
      page.answered(a1);
      page.end("t1");
      await waitFor(() => expect(lineEnds(page)).toHaveLength(1));
      await act(flushPromises);
      const before = gets();
      // Ended on another device while this screen was away; the resume replays the same history and the same record.
      grants = [];
      act(() => {
        page.socket.deliver({
          type: "session_history",
          sessionId: SESSION,
          messages: [
            { role: "assistant", content: "Reading the loom thread.", toolCalls: [], turnId: "t1" },
          ],
        });
        page.socket.deliver({
          type: "google_read_answered",
          sessionId: SESSION,
          turnId: "t1",
          answer: a1,
        });
      });
      await waitFor(() => expect(gets(), "RESUME_READS_LIST").toBeGreaterThan(before));
      await waitFor(() => expect(lineEnds(page), "RESUME_DROPS_STALE_END").toHaveLength(0));
      expect(page.lines(), "the replaced history keeps the line, once").toHaveLength(1);
      expect(page.view.container.querySelector("[data-google-read-grants]")).toBeNull();
    } finally {
      page.done();
    }
  });

  test("a reconnect reads the list again", async () => {
    let grants: typeof LIVE = LIVE;
    const { root, gets } = pageRoot(() => Response.json({ grants }));
    const page = openChat(root);
    try {
      page.say("t1", "Reading the loom thread.");
      page.answered(record("a1", "t1", AT + 1, "The loom, again", GRANT));
      page.end("t1");
      await waitFor(() => expect(lineEnds(page)).toHaveLength(1));
      grants = [];
      const sockets = PageSocket.instances.length;
      act(() => page.socket.close(1006));
      await waitFor(() => expect(PageSocket.instances.length).toBeGreaterThan(sockets), {
        timeout: 5_000,
      });
      await act(flushPromises);
      const before = gets();
      act(() => PageSocket.instances.at(-1)!.open());
      await waitFor(() => expect(gets(), "RECONNECT_READS_LIST").toBeGreaterThan(before));
      await waitFor(() => expect(lineEnds(page), "RECONNECT_DROPS_STALE_END").toHaveLength(0));
    } finally {
      page.done();
    }
  });

  test("Google's words in a line are inert, and none of the dialog reaches the transcript's messages or anything sent", async () => {
    const { root } = pageRoot(() => Response.json({ grants: [] }));
    const page = openChat(root);
    try {
      page.say("t1", "Reading the shroud thread.");
      page.answered(record("a2", "t1", AT + 1, HOSTILE, GRANT));
      await act(flushPromises);
      const summary = page
        .lines()[0]!
        .querySelector<HTMLElement>("[data-google-answered-summary]")!;
      expect(summary.querySelectorAll("a, img").length, "TRANSCRIPT_LINE_NO_LINK").toBe(0);
      // The chip's name, which says nothing about what the chip draws.
      expect(
        summary.querySelector("[data-hidden-char]")?.getAttribute("data-hidden-char"),
        "TRANSCRIPT_LINE_BIDI_VISIBLE",
      ).toBe("‹U+202E›");
      // What a sighted reader sees of Google's words: the first line of `record`'s message, without its bold marks,
      // the marker drawn where the override was. The subject's own trailing space stays, so two spaces come before " · Penelope".
      expect(
        drawnText(summary.querySelector("[data-untrusted-field]")!),
        "TRANSCRIPT_LINE_BIDI_DRAWN: Google's words as drawn",
      ).toBe(
        "Read the thread Wool for the shroud ‹U+202E›txt.exe · see [the ledger](https://ithaca-steward.example/ledger)  · Penelope · 12 Jul",
      );
      expect(summary.textContent).not.toContain("\u202E");
      openAll(page.view.container);
      const messages = JSON.stringify(root.stores.chat.getState().buffers[SESSION]!.messages);
      const sent = page.socket.sent.join("\n");
      for (const words of [
        "Wool for the shroud",
        "Allow Brain to run get_thread?",
        "ithaca-steward.example",
      ]) {
        expect(messages, `NOT_IN_MESSAGES: ${words}`).not.toContain(words);
        expect(sent, `NOT_SENT: ${words}`).not.toContain(words);
      }
    } finally {
      page.done();
    }
  });
});

describe("the grant list reads the host again without a new line (#5215)", () => {
  /** The panel alone, for the open chat, over `pageRoot`'s routes. */
  function panel(root: ReturnType<typeof createBrainUiRoot>) {
    const chat = root.stores.chat.getState();
    chat.setMessages(SESSION, []);
    chat.setActiveSession(SESSION);
    const view = render(
      <BrainUiProvider root={root}>
        <GoogleReadGrantsPanel />
      </BrainUiProvider>,
    );
    const row = () =>
      view.container.querySelector<HTMLElement>("[data-google-read-grant='grant-threads']");
    return {
      view,
      row,
      done: () => {
        view.unmount();
        root.dispose();
      },
    };
  }
  const grant = (over: { expiresAt?: number; answeredCount?: number } = {}) => ({
    id: "grant-threads",
    operation: "gmail.thread.get",
    grantedAt: AT - 60_000,
    expiresAt: AT + 86_340_000,
    answeredCount: 3,
    limit: 100,
    ...over,
  });

  test("the 501st answer of a turn reads the list again, though the kept records stay at 500", async () => {
    let grants = [grant({ answeredCount: 99 })];
    const { root, gets } = pageRoot(() => Response.json({ grants }));
    const p = panel(root);
    try {
      act(() => {
        for (let i = 0; i < 500; i++)
          root.stores.chat
            .getState()
            .addGoogleReadAnswer(
              SESSION,
              record(`r${String(i).padStart(3, "0")}`, "t1", AT + i, "The loom, again", GRANT),
            );
      });
      await waitFor(() => expect(p.row()?.dataset.state).toBe("live"));
      await act(flushPromises);
      expect(root.stores.chat.getState().buffers[SESSION]!.googleReadAnswers).toHaveLength(500);
      const before = gets();
      // The 501st answer used the grant's last request: the host no longer lists it.
      grants = [];
      act(() =>
        root.stores.chat
          .getState()
          .addGoogleReadAnswer(
            SESSION,
            record("r500", "t1", AT + 500, "Wool for the shroud", GRANT),
          ),
      );
      expect(root.stores.chat.getState().buffers[SESSION]!.googleReadAnswers).toHaveLength(500);
      await waitFor(() => expect(gets(), "ANSWER_501_READS_LIST").toBeGreaterThan(before));
      await waitFor(() =>
        expect(
          p.view.container.querySelector("[data-google-read-grants]"),
          "the spent grant is gone",
        ).toBeNull(),
      );
    } finally {
      p.done();
    }
  });

  /** Read-grant routes whose every read waits for the test to answer it, in any order; an End is answered at once. */
  function heldRoutes() {
    const reads: ((response: Response) => void)[] = [];
    const { root, ends } = pageRoot((_url, init) =>
      init?.method === "POST"
        ? Response.json({ ended: true })
        : new Promise<Response>((resolve) => {
            reads.push(resolve);
          }),
    );
    const answer = async (index: number, response: Response) => {
      await act(async () => {
        reads[index]!(response);
        await flushPromises();
      });
    };
    return { root, ends, reads, answer };
  }
  const unavailable = () =>
    Response.json(
      { error: "Google read grant storage is temporarily unavailable." },
      { status: 503 },
    );
  const answerArrives = (root: ReturnType<typeof createBrainUiRoot>, id: string) =>
    act(() =>
      root.stores.chat
        .getState()
        .addGoogleReadAnswer(SESSION, record(id, "t1", AT + id.length, "The loom, again", GRANT)),
    );

  /**
   * A clock the test owns (#5359): it stands at `AT` and no timer fires until the test moves it, so a
   * lapse is exactly as far ahead as the test set it, however long rendering and the first answer take,
   * and the lapse timer's read comes when the test says. `waitFor` polls on timers, so a step under
   * this clock settles inside `act` instead. `advanceTo` moves it to an exact instant, for a timing the
   * panel keeps to the millisecond (#5364).
   */
  function ownClock() {
    vi.useFakeTimers({ now: AT });
    return {
      pastLapse: (lapse: number) =>
        act(() => {
          vi.advanceTimersByTime(lapse - Date.now() + 1_000);
        }),
      advanceTo: (instant: number) =>
        act(() => {
          vi.advanceTimersByTime(instant - Date.now());
        }),
    };
  }
  /**
   * Back to real time (#5385). happy-dom runs every zero-delay `setTimeout` from one batch timer of its
   * own, and clearing a zero-delay timer only takes it out of the batch: the batch timer stays armed. On
   * this clock that timer is fake, and restoring real time alone drops it unrun, so the batch never
   * empties and every later zero-delay timer in the file joins it, `waitFor`'s last step included. So
   * the test's components are unmounted first (its own `finally` has usually done that already), then
   * the timers pending at that moment run once, inside `act`: the batch's included, and none that a
   * mounted component could arm again. Real time comes back whatever that throws. Two limits, neither
   * reached by a test here: a zero-delay timer armed during the run starts a batch the run does not
   * reach, and if unmounting or a timer throws, the batch can stay armed. The teardown then fails, and
   * so do the canaries at the end of this block.
   */
  afterEach(() => {
    if (!vi.isFakeTimers()) return;
    try {
      cleanup();
      act(() => {
        vi.runOnlyPendingTimers();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("an older success from the main read does not undo a newer empty list from the lapse timer", async () => {
    const clock = ownClock();
    const lapse = AT + 300;
    const held = heldRoutes();
    const p = panel(held.root);
    try {
      expect(held.reads).toHaveLength(1);
      await held.answer(0, Response.json({ grants: [grant({ expiresAt: lapse })] }));
      expect(p.row()?.dataset.state).toBe("live");
      // A new answer starts the main read; the host snapshots the still-live grant, and its answer is held.
      answerArrives(held.root, "a1");
      expect(held.reads).toHaveLength(2);
      // The grant lapses: the lapse timer's read, issued later, is answered first and the host lists nothing.
      clock.pastLapse(lapse);
      expect(held.reads).toHaveLength(3);
      await held.answer(2, Response.json({ grants: [] }));
      expect(
        p.view.container.querySelector("[data-google-read-grants]"),
        "the newer read: no grant",
      ).toBeNull();
      await held.answer(1, Response.json({ grants: [grant({ expiresAt: lapse })] }));
      expect(
        p.view.container.querySelector("[data-google-read-grants]"),
        "STALE_SUCCESS_AFTER_EMPTY",
      ).toBeNull();
    } finally {
      p.done();
    }
  });

  test("an older success does not undo a newer failed read", async () => {
    const clock = ownClock();
    const lapse = AT + 300;
    const held = heldRoutes();
    const p = panel(held.root);
    try {
      expect(held.reads).toHaveLength(1);
      await held.answer(0, Response.json({ grants: [grant({ expiresAt: lapse })] }));
      answerArrives(held.root, "a1");
      expect(held.reads).toHaveLength(2);
      clock.pastLapse(lapse);
      expect(held.reads).toHaveLength(3);
      await held.answer(2, unavailable());
      expect(p.row()?.dataset.state, "the newer read failed: unconfirmed").toBe("unverified");
      await held.answer(1, Response.json({ grants: [grant({ expiresAt: lapse })] }));
      expect(p.row()?.dataset.state, "STALE_SUCCESS_AFTER_FAILURE").toBe("unverified");
      expect(
        p.row()!.querySelector("[data-bk-button]"),
        "no end on an unconfirmed grant",
      ).toBeNull();
    } finally {
      p.done();
    }
  });

  test("an older failure does not undo a newer success", async () => {
    const clock = ownClock();
    const lapse = AT + 300;
    const later = AT + 3_600_000;
    const held = heldRoutes();
    const p = panel(held.root);
    try {
      expect(held.reads).toHaveLength(1);
      await held.answer(0, Response.json({ grants: [grant({ expiresAt: lapse })] }));
      // The main read is issued first, then the lapse timer's.
      answerArrives(held.root, "a1");
      expect(held.reads).toHaveLength(2);
      clock.pastLapse(lapse);
      expect(held.reads).toHaveLength(3);
      // The newer read confirms the grant, renewed; the older one then fails.
      await held.answer(
        2,
        Response.json({ grants: [grant({ expiresAt: later, answeredCount: 4 })] }),
      );
      expect(p.row()?.dataset.state).toBe("live");
      await held.answer(1, unavailable());
      expect(p.row()?.dataset.state, "STALE_FAILURE_AFTER_SUCCESS").toBe("live");
      expect(p.view.container.querySelector("[data-google-grants-unverified]")).toBeNull();
    } finally {
      p.done();
    }
  });

  /** The thread read's card as the host relays it, naming the call that caused it (#5288). */
  const CARD_INPUT = {
    request: "read",
    operation: "gmail.thread.get",
    tool: "get_thread",
    arguments: { threadId: "19a1c0de0f2b4a01", messageFormat: "full" },
    choices: CHOICES,
    labels: LABELS,
    message: "Read the thread **The loom, again** · Penelope · 12 Jul",
    question: "Allow Brain to run get_thread?",
    sessionGrant: true,
  };
  const LIVE_GRANT = () => ({ ...grant({ expiresAt: Date.now() + 3_600_000 }) });

  /**
   * A turn whose read is a call `cause` names, answered "Allow for this session" on its card, with the
   * early read on pressing answered empty (the host has not stored the grant yet). `step` frames the call.
   */
  async function sessionGrantFromStep(step: "subagent" | "flat") {
    const held = heldRoutes();
    const p = panel(held.root);
    const frame = (msg: Record<string, unknown>) =>
      act(() => {
        held.root.connection.handleServerMessage({
          sessionId: SESSION,
          turnId: "t1",
          ...msg,
        } as never);
        held.root.connection.flushChatDeltas();
      });
    const cause = step === "subagent" ? "toolu-child-read" : "toolu-read";
    const input = { target: "thread", id: "19a1c0de0f2b4a01", view: "structured" };
    await waitFor(() => expect(held.reads).toHaveLength(1));
    await held.answer(0, Response.json({ grants: [] }));
    frame({
      type: "text_delta",
      text: step === "subagent" ? "Sending a researcher to the loom." : "Reading the loom thread.",
    });
    await waitFor(() => expect(held.reads).toHaveLength(2));
    await held.answer(1, Response.json({ grants: [] }));
    if (step === "subagent") {
      frame({ type: "tool_use_start", toolUseId: "toolu-agent", toolName: "Agent" });
      frame({
        type: "tool_use_complete",
        toolUseId: "toolu-agent",
        toolName: "Agent",
        input: { description: "Read the loom thread" },
      });
      frame({
        type: "tool_use_start",
        toolUseId: cause,
        toolName: "brain_google_gmail_read",
        parentToolUseId: "toolu-agent",
      });
      frame({
        type: "tool_use_complete",
        toolUseId: cause,
        toolName: "brain_google_gmail_read",
        input,
        parentToolUseId: "toolu-agent",
      });
    } else {
      frame({ type: "tool_use_start", toolUseId: cause, toolName: "brain_google_gmail_read" });
      frame({
        type: "tool_use_complete",
        toolUseId: cause,
        toolName: "brain_google_gmail_read",
        input,
      });
    }
    frame({
      type: "tool_approval_request",
      toolUseId: "google-read-hall",
      toolName: "brain_google_gmail_read",
      input: CARD_INPUT,
      kind: "google",
      description: "Allow Google to complete this mail read?",
      sourceToolUseId: cause,
    });
    act(() =>
      held.root.stores.chat.getState().resolveToolApproval(SESSION, "google-read-hall", true, {
        choice: "ALLOW_ONCE",
        forSession: true,
      }),
    );
    await waitFor(() => expect(held.reads).toHaveLength(3));
    await held.answer(2, Response.json({ grants: [] }));
    expect(p.row(), "the early read found no grant yet").toBeNull();
    return { held, p, frame, cause };
  }
  const flatCall = (root: ReturnType<typeof createBrainUiRoot>, id: string) =>
    root.stores.chat
      .getState()
      .buffers[SESSION]!.messages.flatMap((m) => m.toolCalls)
      .find((t) => t.id === id);

  test("a session grant made on a subagent step's card is listed when that step's result arrives, while the Agent still runs", async () => {
    const { held, p, frame, cause } = await sessionGrantFromStep("subagent");
    try {
      expect(
        flatCall(held.root, cause),
        "the step stays out of the flat transcript",
      ).toBeUndefined();
      frame({ type: "tool_result", toolUseId: cause, output: '{"ok":true}', isError: false });
      await waitFor(() => expect(held.reads.length, "SUBAGENT_RESULT_READS_LIST").toBe(4));
      await held.answer(3, Response.json({ grants: [LIVE_GRANT()] }));
      expect(p.row()?.dataset.state, "SUBAGENT_GRANT_LISTED").toBe("live");
      expect(
        flatCall(held.root, "toolu-agent")?.output,
        "the Agent has no result yet",
      ).toBeUndefined();
      expect(
        held.root.stores.chat.getState().buffers[SESSION]!.googleReadAnswers,
        "no automatic answer arrived",
      ).toBeUndefined();
      expect(flatCall(held.root, cause), "still out of the flat transcript").toBeUndefined();
      expect(
        flatCall(held.root, "google-read-hall")?.googleAnswer,
        "the card keeps its own id for its answer",
      ).toEqual({ choice: "ALLOW_ONCE", forSession: true });
    } finally {
      p.done();
    }
  });

  test("a subagent step known only to the activity store settles the same way when its span closes", async () => {
    const { held, p, cause } = await sessionGrantFromStep("subagent");
    const span = (seq: number, extra: Record<string, unknown>) =>
      act(() =>
        held.root.connection.handleServerMessage({
          type: "activity_delta",
          runId: "loom-run",
          seq,
          span: {
            runId: "loom-run",
            sessionId: SESSION,
            origin: "session",
            startedAt: AT,
            ...extra,
          },
        } as never),
      );
    try {
      span(1, { spanId: "toolu-agent", kind: "subagent", name: "Agent" });
      span(2, {
        spanId: cause,
        parentSpanId: "toolu-agent",
        kind: "tool",
        name: "brain_google_gmail_read",
      });
      await act(flushPromises);
      expect(held.reads, "a running step reads nothing").toHaveLength(3);
      span(3, {
        spanId: cause,
        parentSpanId: "toolu-agent",
        kind: "tool",
        name: "brain_google_gmail_read",
        outcome: "success",
        endedAt: AT + 900,
      });
      await waitFor(() => expect(held.reads.length, "ACTIVITY_CLOSE_READS_LIST").toBe(4));
      await held.answer(3, Response.json({ grants: [LIVE_GRANT()] }));
      expect(p.row()?.dataset.state, "ACTIVITY_GRANT_LISTED").toBe("live");
    } finally {
      p.done();
    }
  });

  test("a session grant made on a flat call's card, named as its source, is listed when that call's result arrives", async () => {
    const { held, p, frame, cause } = await sessionGrantFromStep("flat");
    try {
      frame({ type: "tool_result", toolUseId: cause, output: '{"ok":true}', isError: false });
      await waitFor(() => expect(held.reads.length, "FLAT_RESULT_READS_LIST").toBe(4));
      await held.answer(3, Response.json({ grants: [LIVE_GRANT()] }));
      expect(p.row()?.dataset.state, "FLAT_GRANT_LISTED").toBe("live");
    } finally {
      p.done();
    }
  });

  test("the 101st settled named cause still reads the list again: no settled cause is forgotten", async () => {
    const held = heldRoutes();
    const p = panel(held.root);
    const chat = () => held.root.stores.chat.getState();
    const frame = (msg: Record<string, unknown>) =>
      act(() => {
        held.root.connection.handleServerMessage({
          sessionId: SESSION,
          turnId: "t1",
          ...msg,
        } as never);
        held.root.connection.flushChatDeltas();
      });
    const description = "Allow Google to complete this mail read?";
    try {
      await waitFor(() => expect(held.reads).toHaveLength(1));
      await held.answer(0, Response.json({ grants: [] }));
      frame({ type: "text_delta", text: "Sending researchers through the mail." });
      await waitFor(() => expect(held.reads).toHaveLength(2));
      await held.answer(1, Response.json({ grants: [] }));
      // A hundred earlier session-grant cards, each named after a subagent step, and each step settled.
      act(() => {
        for (let i = 0; i < 100; i++) {
          chat().requestToolApproval(
            SESSION,
            `google-read-${i}`,
            "brain_google_gmail_read",
            CARD_INPUT,
            description,
            "google",
            undefined,
            "t1",
            undefined,
            { sourceToolUseId: `toolu-step-${i}` },
          );
          chat().resolveToolApproval(SESSION, `google-read-${i}`, true, {
            choice: "ALLOW_ONCE",
            forSession: true,
          });
          chat().noteGoogleGrantCallResult(SESSION, `toolu-step-${i}`);
        }
      });
      await waitFor(() => expect(held.reads).toHaveLength(3));
      await held.answer(2, Response.json({ grants: [] }));
      expect(chat().buffers[SESSION]!.googleGrantCallsSettled).toHaveLength(100);
      // The next named card, answered for the session; its early read finds no grant yet.
      frame({
        type: "tool_approval_request",
        toolUseId: "google-read-new",
        toolName: "brain_google_gmail_read",
        input: CARD_INPUT,
        kind: "google",
        description,
        sourceToolUseId: "toolu-step-new",
      });
      act(() =>
        chat().resolveToolApproval(SESSION, "google-read-new", true, {
          choice: "ALLOW_ONCE",
          forSession: true,
        }),
      );
      await waitFor(() => expect(held.reads).toHaveLength(4));
      await held.answer(3, Response.json({ grants: [] }));
      // Its step's result, with no activity frame at all.
      frame({
        type: "tool_result",
        toolUseId: "toolu-step-new",
        output: '{"ok":true}',
        isError: false,
      });
      await waitFor(() => expect(held.reads.length, "CAUSE_101_READS_LIST").toBe(5));
      await held.answer(4, Response.json({ grants: [LIVE_GRANT()] }));
      expect(p.row()?.dataset.state, "CAUSE_101_GRANT_LISTED").toBe("live");
    } finally {
      p.done();
    }
  });

  for (const order of ["result first", "span first"] as const) {
    test(`one cause settling in both stores reads the list once (${order})`, async () => {
      const { held, p, frame, cause } = await sessionGrantFromStep("subagent");
      const span = (seq: number, extra: Record<string, unknown>) =>
        act(() =>
          held.root.connection.handleServerMessage({
            type: "activity_delta",
            runId: "loom-run",
            seq,
            span: {
              runId: "loom-run",
              sessionId: SESSION,
              origin: "session",
              startedAt: AT,
              ...extra,
            },
          } as never),
        );
      const result = () =>
        frame({ type: "tool_result", toolUseId: cause, output: '{"ok":true}', isError: false });
      const close = () =>
        span(3, {
          spanId: cause,
          parentSpanId: "toolu-agent",
          kind: "tool",
          name: "brain_google_gmail_read",
          outcome: "success",
          endedAt: AT + 900,
        });
      try {
        span(1, { spanId: "toolu-agent", kind: "subagent", name: "Agent" });
        span(2, {
          spanId: cause,
          parentSpanId: "toolu-agent",
          kind: "tool",
          name: "brain_google_gmail_read",
        });
        await act(flushPromises);
        expect(held.reads, "a running step reads nothing").toHaveLength(3);
        (order === "result first" ? result : close)();
        await waitFor(() =>
          expect(held.reads, "the first report of the cause reads the list").toHaveLength(4),
        );
        await held.answer(3, Response.json({ grants: [LIVE_GRANT()] }));
        expect(p.row()?.dataset.state).toBe("live");
        // The same cause, reported by the other store after a render and an effect flush.
        (order === "result first" ? close : result)();
        await act(flushPromises);
        await act(flushPromises);
        expect(held.reads.length, `ONE_READ_PER_CAUSE: ${order}`).toBe(4);
        expect(p.row()?.dataset.state, "the list stays as the one read left it").toBe("live");
      } finally {
        p.done();
      }
    });
  }

  test("another chat's closed span under a reused id never settles this chat's cause: its own result still reads the list", async () => {
    const OTHER = "ithaca-swine";
    const reads: { session: string; resolve: (response: Response) => void }[] = [];
    const sessionOf = (url: URL) =>
      decodeURIComponent(url.pathname.split("/sessions/")[1]!.split("/")[0]!);
    const { root } = pageRoot((url, init) =>
      init?.method === "POST"
        ? Response.json({ ended: true })
        : new Promise<Response>((resolve) => {
            reads.push({ session: sessionOf(url), resolve });
          }),
    );
    const p = panel(root);
    const answer = async (index: number, session: string, response: Response) => {
      await waitFor(() => expect(reads.length).toBeGreaterThan(index));
      expect(reads[index]!.session).toBe(session);
      await act(async () => {
        reads[index]!.resolve(response);
        await flushPromises();
      });
    };
    const frame = (sessionId: string, msg: Record<string, unknown>) =>
      act(() => {
        root.connection.handleServerMessage({ sessionId, turnId: "t1", ...msg } as never);
        root.connection.flushChatDeltas();
      });
    try {
      await answer(0, SESSION, Response.json({ grants: [] }));
      // Chat A's own step under the id `toolu-cause` has closed, and its span stays in the activity store.
      act(() =>
        root.connection.handleServerMessage({
          type: "activity_delta",
          runId: "run-loom",
          seq: 1,
          span: {
            spanId: "toolu-cause",
            runId: "run-loom",
            sessionId: SESSION,
            origin: "session",
            kind: "tool",
            name: "brain_google_gmail_read",
            startedAt: AT,
            outcome: "success",
            endedAt: AT + 900,
          },
        } as never),
      );
      // Chat B reuses that id for its own step.
      act(() => {
        root.stores.chat.getState().setMessages(OTHER, []);
        root.stores.chat.getState().setActiveSession(OTHER);
      });
      await answer(1, OTHER, Response.json({ grants: [] }));
      frame(OTHER, { type: "text_delta", text: "Reading the swineherd's thread." });
      await answer(2, OTHER, Response.json({ grants: [] }));
      frame(OTHER, {
        type: "tool_approval_request",
        toolUseId: "google-read-swine",
        toolName: "brain_google_gmail_read",
        input: CARD_INPUT,
        kind: "google",
        description: "Allow Google to complete this mail read?",
        sourceToolUseId: "toolu-cause",
      });
      act(() =>
        root.stores.chat.getState().resolveToolApproval(OTHER, "google-read-swine", true, {
          choice: "ALLOW_ONCE",
          forSession: true,
        }),
      );
      // B's early read, before the host stores its grant.
      await answer(3, OTHER, Response.json({ grants: [] }));
      // B's own step result arrives, with no activity frame of B's.
      frame(OTHER, {
        type: "tool_result",
        toolUseId: "toolu-cause",
        output: '{"ok":true}',
        isError: false,
      });
      await waitFor(() => expect(reads.length, "REUSED_CAUSE_OWN_RESULT_READS_LIST").toBe(5));
      await answer(4, OTHER, Response.json({ grants: [{ ...LIVE_GRANT(), id: "grant-swine" }] }));
      expect(
        p.view.container
          .querySelector("[data-google-read-grant='grant-swine']")
          ?.getAttribute("data-state"),
        "REUSED_CAUSE_GRANT_LISTED",
      ).toBe("live");
    } finally {
      p.done();
    }
  });

  test("an activity-only settled cause pruned by unrelated terminal runs reads nothing", async () => {
    const { held, p, cause } = await sessionGrantFromStep("subagent");
    const span = (runId: string, seq: number, extra: Record<string, unknown>) =>
      act(() =>
        held.root.connection.handleServerMessage({
          type: "activity_delta",
          runId,
          seq,
          span: { runId, sessionId: SESSION, origin: "session", startedAt: AT, ...extra },
        } as never),
      );
    try {
      span("loom-run", 1, { spanId: "toolu-agent", kind: "subagent", name: "Agent" });
      span("loom-run", 2, {
        spanId: cause,
        parentSpanId: "toolu-agent",
        kind: "tool",
        name: "brain_google_gmail_read",
      });
      span("loom-run", 3, {
        spanId: cause,
        parentSpanId: "toolu-agent",
        kind: "tool",
        name: "brain_google_gmail_read",
        outcome: "success",
        endedAt: AT + 900,
      });
      await waitFor(() =>
        expect(held.reads, "the cause settles through activity alone").toHaveLength(4),
      );
      await held.answer(3, Response.json({ grants: [LIVE_GRANT()] }));
      expect(p.row()?.dataset.state).toBe("live");
      // The Agent's run ends, then fifty later runs in other chats end too: the mirror prunes the oldest terminal run.
      span("loom-run", 4, {
        spanId: "toolu-agent",
        kind: "subagent",
        name: "Agent",
        outcome: "success",
        endedAt: AT + 1_000,
      });
      act(() => {
        for (let i = 0; i < 50; i++) {
          held.root.connection.handleServerMessage({
            type: "activity_delta",
            runId: `harbour-run-${i}`,
            seq: 1,
            span: {
              spanId: `harbour-agent-${i}`,
              runId: `harbour-run-${i}`,
              sessionId: `harbour-chat-${i}`,
              origin: "session",
              kind: "subagent",
              name: "Agent",
              startedAt: AT + 10_000 + i,
              outcome: "success",
              endedAt: AT + 20_000 + i,
            },
          } as never);
        }
      });
      expect(
        held.root.stores.activity.getState().spans["loom-run"],
        "the cause's run was pruned",
      ).toBeUndefined();
      await act(flushPromises);
      await act(flushPromises);
      expect(held.reads.length, "EVICTION_NO_READ").toBe(4);
      expect(p.row()?.dataset.state, "the list stays as it was").toBe("live");
    } finally {
      p.done();
    }
  });

  test("returning to a chat from no open chat reads its list again, once", async () => {
    const { root, gets } = pageRoot(() => Response.json({ grants: [LIVE_GRANT()] }));
    const p = panel(root);
    try {
      await waitFor(() => expect(p.row()?.dataset.state).toBe("live"));
      await act(flushPromises);
      expect(gets()).toBe(1);
      // The owner leaves the chat with the panel still mounted; nothing about the chat changes meanwhile.
      act(() => root.stores.chat.getState().setActiveSession(null));
      await act(flushPromises);
      expect(gets(), "no open chat, no read").toBe(1);
      act(() => root.stores.chat.getState().setActiveSession(SESSION));
      await waitFor(() => expect(gets(), "RETURN_FROM_NO_CHAT_READS_LIST").toBe(2));
      await act(flushPromises);
      await act(flushPromises);
      expect(gets(), "one read on return").toBe(2);
    } finally {
      p.done();
    }
  });

  test("an End's read for one chat never discards another chat's read", async () => {
    const OTHER = "ithaca-swine";
    const reads: { session: string; resolve: (response: Response) => void }[] = [];
    const posts: { session: string; resolve: (response: Response) => void }[] = [];
    const sessionOf = (url: URL) =>
      decodeURIComponent(url.pathname.split("/sessions/")[1]!.split("/")[0]!);
    const { root, ends } = pageRoot(
      (url, init) =>
        new Promise<Response>((resolve) =>
          (init?.method === "POST" ? posts : reads).push({ session: sessionOf(url), resolve }),
        ),
    );
    const p = panel(root);
    const settle = async (entry: { resolve: (response: Response) => void }, response: Response) => {
      await act(async () => {
        entry.resolve(response);
        await flushPromises();
      });
    };
    const swineGrant = {
      id: "grant-swine",
      operation: "gmail.search" as const,
      grantedAt: AT - 30_000,
      expiresAt: Date.now() + 3_600_000,
      answeredCount: 2,
      limit: 100,
    };
    const views = () => root.stores.chat.getState().googleReadGrants;
    try {
      await waitFor(() => expect(reads).toHaveLength(1));
      await settle(reads[0]!, Response.json({ grants: [LIVE_GRANT()] }));
      // Chat A: the owner ends its grant; the End stays pending.
      fireEvent.click(within(p.row()!).getByRole("button", { name: END }));
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(ends()).toEqual([{ id: "grant-threads" }]);
      // The owner opens chat B, whose read starts.
      act(() => {
        root.stores.chat.getState().setMessages(OTHER, []);
        root.stores.chat.getState().setActiveSession(OTHER);
      });
      await waitFor(() => expect(reads.map((r) => r.session)).toEqual([SESSION, OTHER]));
      // A's End completes, and its own read starts.
      await settle(posts[0]!, Response.json({ ended: true }));
      await waitFor(() => expect(reads.map((r) => r.session)).toEqual([SESSION, OTHER, SESSION]));
      // B's read answers: it is still B's latest, whatever A did since.
      await settle(reads[1]!, Response.json({ grants: [swineGrant] }));
      expect(views()[OTHER]?.grants, "SESSION_B_APPLIED").toEqual([swineGrant]);
      expect(
        p.view.container
          .querySelector("[data-google-read-grant='grant-swine']")
          ?.getAttribute("data-state"),
        "B's list draws its grant",
      ).toBe("live");
      // A's read answers into A alone.
      await settle(reads[2]!, Response.json({ grants: [] }));
      expect(views()[SESSION]?.grants, "SESSION_A_STAYS_IN_A").toEqual([]);
      expect(
        views()[SESSION]?.ended.map((r) => r.id),
        "A keeps its ended grant",
      ).toEqual(["grant-threads"]);
      expect(views()[OTHER]?.grants, "B is untouched by A's read").toEqual([swineGrant]);
    } finally {
      p.done();
    }
  });

  test("the read after an End does not undo a newer read", async () => {
    const searchGrant = {
      id: "grant-search",
      operation: "gmail.search",
      grantedAt: AT - 120_000,
      expiresAt: Date.now() + 3_600_000,
      answeredCount: 7,
      limit: 100,
    };
    const held = heldRoutes();
    const p = panel(held.root);
    const searches = () =>
      p.view.container.querySelector<HTMLElement>("[data-google-read-grant='grant-search']");
    try {
      await waitFor(() => expect(held.reads).toHaveLength(1));
      await held.answer(
        0,
        Response.json({ grants: [grant({ expiresAt: Date.now() + 3_600_000 }), searchGrant] }),
      );
      fireEvent.click(within(p.row()!).getByRole("button", { name: END }));
      // The End is answered, and the read after it starts and is held.
      await waitFor(() => expect(held.reads).toHaveLength(2));
      expect(held.ends()).toEqual([{ id: "grant-threads" }]);
      // A newer read, from a new answer, finds the search grant ended elsewhere.
      answerArrives(held.root, "a1");
      await waitFor(() => expect(held.reads).toHaveLength(3));
      await held.answer(2, Response.json({ grants: [] }));
      expect(searches(), "the newer read: the search grant is gone").toBeNull();
      await held.answer(1, Response.json({ grants: [searchGrant] }));
      expect(searches(), "STALE_END_REFRESH").toBeNull();
      expect(p.row()?.dataset.state, "the ended grant stays ended").toBe("ended");
    } finally {
      p.done();
    }
  });

  test("a listed lapse reads the list again with no frame at all", async () => {
    const clock = ownClock();
    const lapse = AT + 400;
    // The host lists only grants that have not lapsed, by the test's clock.
    const { root, gets } = pageRoot(() =>
      Response.json({ grants: Date.now() < lapse ? [grant({ expiresAt: lapse })] : [] }),
    );
    const p = panel(root);
    try {
      await act(flushPromises);
      expect(p.row()?.dataset.state).toBe("live");
      const before = gets();
      clock.pastLapse(lapse);
      await act(flushPromises);
      expect(
        p.view.container.querySelector("[data-google-read-grants]"),
        "LAPSE_READS_LIST",
      ).toBeNull();
      expect(gets()).toBeGreaterThan(before);
    } finally {
      p.done();
    }
  });

  // The lapse timer's two promises, on the owned clock (#5364): it follows the earliest listed lapse,
  // and it waits 250 ms past it. Time moves to the millisecond and the reads are counted, so a timer
  // armed for another grant, or early, is a different count at the instant it is checked.
  test("the lapse timer follows the earliest listed grant, wherever the list puts it", async () => {
    const clock = ownClock();
    const earliest = AT + 1_000;
    // Out of lapse order: the earliest is neither first nor last, and the others lapse long after its margin.
    const listed = [
      {
        id: "grant-search",
        operation: "gmail.search",
        grantedAt: AT - 120_000,
        expiresAt: AT + 2_000,
        answeredCount: 7,
        limit: 100,
      },
      grant({ expiresAt: earliest }),
      {
        id: "grant-emails",
        operation: "gmail.message.get",
        grantedAt: AT - 30_000,
        expiresAt: AT + 3_000,
        answeredCount: 1,
        limit: 100,
      },
    ];
    // The host lists only grants that have not lapsed, by the test's clock.
    const { root, gets } = pageRoot(() =>
      Response.json({ grants: listed.filter((g) => Date.now() < g.expiresAt) }),
    );
    const p = panel(root);
    const rows = () =>
      [...p.view.container.querySelectorAll<HTMLElement>("[data-google-read-grant]")].map((el) => [
        el.dataset.googleReadGrant,
        el.dataset.state,
      ]);
    try {
      await act(flushPromises);
      expect(rows(), "all three are listed live").toEqual([
        ["grant-search", "live"],
        ["grant-threads", "live"],
        ["grant-emails", "live"],
      ]);
      expect(gets(), "the panel's own read").toBe(1);
      clock.advanceTo(earliest + 249);
      await act(flushPromises);
      expect(gets(), "NO_READ_BEFORE_EARLIEST_LAPSE_MARGIN").toBe(1);
      clock.advanceTo(earliest + 250);
      await act(flushPromises);
      expect(gets(), "EARLIEST_LAPSE_READS_ONCE").toBe(2);
      // That read came before either later grant lapsed: the host still lists both, live.
      expect(rows(), "LATER_GRANTS_STILL_LISTED").toEqual([
        ["grant-search", "live"],
        ["grant-emails", "live"],
      ]);
    } finally {
      p.done();
    }
  });

  test("the lapse timer waits 250 ms past the lapse: no read at 249 ms, one read at 250 ms", async () => {
    const clock = ownClock();
    const lapse = AT + 1_000;
    const { root, gets } = pageRoot(() =>
      Response.json({ grants: Date.now() < lapse ? [grant({ expiresAt: lapse })] : [] }),
    );
    const p = panel(root);
    try {
      await act(flushPromises);
      expect(p.row()?.dataset.state, "the grant is listed live").toBe("live");
      expect(gets(), "the panel's own read").toBe(1);
      clock.advanceTo(lapse + 249);
      await act(flushPromises);
      expect(gets(), "NO_READ_WITHIN_LAPSE_MARGIN").toBe(1);
      clock.advanceTo(lapse + 250);
      await act(flushPromises);
      expect(gets(), "READ_AT_LAPSE_MARGIN").toBe(2);
    } finally {
      p.done();
    }
  });

  // The rest of the lapse timer, on the owned clock (#5372): a lapse already past, or exactly at now, is
  // read again only after 60 s; a lapse further ahead than the largest delay waits that delay; nothing
  // reads without a verified, non-empty list for an open chat; a timer never outlives its panel, its
  // chat or its list; and after each read it moves to the next deadline. Every deadline is reached by
  // moving the clock, and the reads are counted at the millisecond each promise names.
  /** The recheck after a lapse already past, and the largest delay a timer takes, written out here. */
  const RECHECK_MS = 60_000;
  const LARGEST_DELAY_MS = 2_147_483_647;
  /** Moves the owned clock to `instant`, then settles whatever its timers started. */
  const step = async (clock: ReturnType<typeof ownClock>, instant: number) => {
    clock.advanceTo(instant);
    await act(flushPromises);
  };

  test("an already lapsed grant waits for visibility before rechecking the host", async () => {
    const clock = ownClock();
    const { root, gets } = pageRoot(() =>
      Response.json({ grants: [grant({ expiresAt: AT - 1_000 })] }),
    );
    const previous = Object.getOwnPropertyDescriptor(document, "visibilityState");
    const visible = (value: string) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    const p = panel(root);
    try {
      await act(flushPromises);
      expect(gets()).toBe(1);
      visible("hidden");
      await step(clock, AT + RECHECK_MS);
      await step(clock, AT + 2 * RECHECK_MS);
      expect(gets()).toBe(1);
      visible("visible");
      await step(clock, AT + 2 * RECHECK_MS + 1);
      expect(gets()).toBe(2);
    } finally {
      p.done();
      if (previous) Object.defineProperty(document, "visibilityState", previous);
      else Reflect.deleteProperty(document, "visibilityState");
    }
  });

  test("a lapse already past is read again after exactly 60 s, never sooner, and 60 s after each read that still lists it", async () => {
    const clock = ownClock();
    // The host still lists the grant a second after its lapse: a late list, or this clock ahead of the host's.
    const { root, gets } = pageRoot(() =>
      Response.json({ grants: [grant({ expiresAt: AT - 1_000 })] }),
    );
    const p = panel(root);
    try {
      await act(flushPromises);
      expect(p.row()?.dataset.state, "the lapsed grant is listed live").toBe("live");
      expect(gets(), "the panel's own read").toBe(1);
      await step(clock, AT + RECHECK_MS - 1);
      expect(gets(), "NO_RECHECK_BEFORE_60_S").toBe(1);
      await step(clock, AT + RECHECK_MS);
      expect(gets(), "RECHECK_AT_60_S").toBe(2);
      // That read lists the grant again: the next recheck is 60 s after it, not sooner.
      await step(clock, AT + 2 * RECHECK_MS - 1);
      expect(gets(), "NO_NEXT_RECHECK_BEFORE_60_S").toBe(2);
      await step(clock, AT + 2 * RECHECK_MS);
      expect(gets(), "NEXT_RECHECK_AT_60_S").toBe(3);
    } finally {
      p.done();
    }
  });

  test("a lapse exactly at now takes the 60 s recheck, not the 250 ms margin", async () => {
    const clock = ownClock();
    // The list is answered at the instant the grant lapses: the timer is armed with no time to wait.
    const { root, gets } = pageRoot(() => Response.json({ grants: [grant({ expiresAt: AT })] }));
    const p = panel(root);
    try {
      await act(flushPromises);
      expect(p.row()?.dataset.state, "the grant lapsing now is listed live").toBe("live");
      expect(gets(), "the panel's own read").toBe(1);
      await step(clock, AT + 250);
      expect(gets(), "LAPSE_AT_NOW_NO_MARGIN_READ").toBe(1);
      await step(clock, AT + RECHECK_MS - 1);
      expect(gets(), "LAPSE_AT_NOW_NO_RECHECK_BEFORE_60_S").toBe(1);
      await step(clock, AT + RECHECK_MS);
      expect(gets(), "LAPSE_AT_NOW_RECHECK_AT_60_S").toBe(2);
    } finally {
      p.done();
    }
  });

  test("a lapse further ahead than the largest delay waits that delay, not firing at once, and then the rest", async () => {
    const clock = ownClock();
    const lapse = AT + 3_000_000_000;
    const { root, gets } = pageRoot(() =>
      Response.json({ grants: Date.now() < lapse ? [grant({ expiresAt: lapse })] : [] }),
    );
    const p = panel(root);
    try {
      await act(flushPromises);
      expect(p.row()?.dataset.state, "the far grant is listed live").toBe("live");
      expect(gets(), "the panel's own read").toBe(1);
      // A delay past the largest overflows, and an overflowed timer fires at once.
      await step(clock, AT + 1_000);
      expect(gets(), "FAR_LAPSE_NO_READ_AT_ONCE").toBe(1);
      await step(clock, AT + LARGEST_DELAY_MS - 1);
      expect(gets(), "FAR_LAPSE_NO_READ_BEFORE_LARGEST_DELAY").toBe(1);
      await step(clock, AT + LARGEST_DELAY_MS);
      expect(gets(), "FAR_LAPSE_READS_AT_LARGEST_DELAY").toBe(2);
      expect(p.row()?.dataset.state, "that read came before the lapse: still listed").toBe("live");
      // The lapse is now within one delay: the timer waits the rest, and the margin.
      await step(clock, lapse + 249);
      expect(gets(), "FAR_LAPSE_NO_READ_BEFORE_MARGIN").toBe(2);
      await step(clock, lapse + 250);
      expect(gets(), "FAR_LAPSE_READS_AT_MARGIN").toBe(3);
    } finally {
      p.done();
    }
  });

  test("no lapse timer reads while the list is unconfirmed after a failed read", async () => {
    const clock = ownClock();
    const lapse = AT + 1_000;
    let failing = false;
    const { root, gets } = pageRoot(() =>
      failing ? unavailable() : Response.json({ grants: [grant({ expiresAt: lapse })] }),
    );
    const p = panel(root);
    try {
      await act(flushPromises);
      expect(p.row()?.dataset.state, "the grant is listed live").toBe("live");
      // A new answer's read fails: what the list said stays, unconfirmed.
      failing = true;
      answerArrives(root, "a1");
      await act(flushPromises);
      expect(p.row()?.dataset.state, "the failed read leaves the grant unconfirmed").toBe(
        "unverified",
      );
      expect(gets(), "the panel's read and the answer's").toBe(2);
      await step(clock, lapse + 250);
      expect(gets(), "NO_LAPSE_READ_WHILE_UNVERIFIED").toBe(2);
      await step(clock, AT + 2 * RECHECK_MS);
      expect(gets(), "NO_RECHECK_WHILE_UNVERIFIED").toBe(2);
    } finally {
      p.done();
    }
  });

  const UNLISTED: {
    list: string;
    answer: () => Response;
    view: GoogleReadGrantsView | undefined;
  }[] = [
    {
      list: "empty",
      answer: () => Response.json({ grants: [] }),
      view: { grants: [], verified: true, ending: [], ended: [] },
    },
    { list: "absent, its first read failed", answer: unavailable, view: undefined },
  ];
  for (const { list, answer, view } of UNLISTED) {
    test(`no lapse timer reads while the list is ${list}`, async () => {
      const clock = ownClock();
      const { root, gets } = pageRoot(answer);
      const p = panel(root);
      try {
        await act(flushPromises);
        expect(gets(), "the panel's own read").toBe(1);
        expect<GoogleReadGrantsView | undefined>(
          root.stores.chat.getState().googleReadGrants[SESSION],
          `the list is ${list}`,
        ).toEqual(view);
        await step(clock, AT + 2 * RECHECK_MS);
        expect(gets(), `NO_RECHECK_WITHOUT_A_LISTED_GRANT: ${list}`).toBe(1);
        await step(clock, AT + LARGEST_DELAY_MS + 1_000);
        expect(gets(), `NO_LARGEST_DELAY_READ_WITHOUT_A_LISTED_GRANT: ${list}`).toBe(1);
      } finally {
        p.done();
      }
    });
  }

  test("no lapse timer reads while no chat is open", async () => {
    const clock = ownClock();
    const lapse = AT + 1_000;
    const { root, gets } = pageRoot(() =>
      Response.json({ grants: Date.now() < lapse ? [grant({ expiresAt: lapse })] : [] }),
    );
    const p = panel(root);
    try {
      await act(flushPromises);
      expect(p.row()?.dataset.state, "the grant is listed live, its lapse timer armed").toBe(
        "live",
      );
      act(() => root.stores.chat.getState().setActiveSession(null));
      await act(flushPromises);
      expect(
        p.view.container.querySelector("[data-google-read-grants]"),
        "no chat open: no list",
      ).toBeNull();
      await step(clock, lapse + 250);
      expect(gets(), "NO_LAPSE_READ_WITHOUT_AN_OPEN_CHAT").toBe(1);
      await step(clock, AT + 2 * RECHECK_MS);
      expect(gets(), "NO_RECHECK_WITHOUT_AN_OPEN_CHAT").toBe(1);
    } finally {
      p.done();
    }
  });

  test("a lapse timer armed before the panel unmounts never reads afterwards", async () => {
    const clock = ownClock();
    const lapse = AT + 1_000;
    const { root, gets } = pageRoot(() =>
      Response.json({ grants: Date.now() < lapse ? [grant({ expiresAt: lapse })] : [] }),
    );
    const p = panel(root);
    try {
      await act(flushPromises);
      expect(p.row()?.dataset.state, "the grant is listed live, its lapse timer armed").toBe(
        "live",
      );
      p.view.unmount();
      expect(
        p.view.container.querySelector("[data-google-read-grants]"),
        "the panel is gone",
      ).toBeNull();
      await step(clock, lapse + 250);
      expect(gets(), "NO_READ_AFTER_UNMOUNT").toBe(1);
    } finally {
      p.done();
    }
  });

  test("a lapse timer armed before the open chat changes never reads for the chat left", async () => {
    const clock = ownClock();
    const OTHER = "ithaca-swine";
    const lapse = AT + 1_000;
    // This chat lists one grant until it lapses; the other chat lists none.
    const { root, requests } = pageRoot((url) =>
      Response.json({
        grants:
          url.pathname.includes(`/sessions/${SESSION}/`) && Date.now() < lapse
            ? [grant({ expiresAt: lapse })]
            : [],
      }),
    );
    const readsOf = (session: string) =>
      requests.filter((r) => r.method === "GET" && r.path.includes(`/sessions/${session}/`)).length;
    const p = panel(root);
    try {
      await act(flushPromises);
      expect(p.row()?.dataset.state, "the grant is listed live, its lapse timer armed").toBe(
        "live",
      );
      expect(readsOf(SESSION), "this chat's own read").toBe(1);
      act(() => {
        root.stores.chat.getState().setMessages(OTHER, []);
        root.stores.chat.getState().setActiveSession(OTHER);
      });
      await act(flushPromises);
      expect(readsOf(OTHER), "the other chat's own read").toBe(1);
      expect(p.row(), "the other chat lists no grant").toBeNull();
      await step(clock, lapse + 250);
      expect(readsOf(SESSION), "NO_READ_FOR_THE_CHAT_LEFT").toBe(1);
    } finally {
      p.done();
    }
  });

  test("a lapse timer replaced by a new list's timer never reads as well: one read at the margin", async () => {
    const clock = ownClock();
    const lapse = AT + 1_000;
    const { root, gets } = pageRoot(() =>
      Response.json({ grants: Date.now() < lapse ? [grant({ expiresAt: lapse })] : [] }),
    );
    const p = panel(root);
    try {
      await act(flushPromises);
      expect(p.row()?.dataset.state, "the grant is listed live, its lapse timer armed").toBe(
        "live",
      );
      const first = root.stores.chat.getState().googleReadGrants[SESSION];
      // Halfway to the lapse, a new answer's read lists the same grant: a new list, the same deadline.
      await step(clock, AT + 500);
      answerArrives(root, "a1");
      await act(flushPromises);
      expect(gets(), "the panel's read and the answer's").toBe(2);
      expect(
        root.stores.chat.getState().googleReadGrants[SESSION],
        "the answer's read replaced the list",
      ).not.toBe(first);
      expect(p.row()?.dataset.state, "the new list names the grant live").toBe("live");
      await step(clock, lapse + 249);
      expect(gets(), "NO_READ_BEFORE_MARGIN_AFTER_NEW_LIST").toBe(2);
      await step(clock, lapse + 250);
      expect(gets(), "NEW_LIST_ONE_LAPSE_READ").toBe(3);
    } finally {
      p.done();
    }
  });

  test("after the earliest grant lapses and leaves the list, the timer moves to the next grant's lapse", async () => {
    const clock = ownClock();
    const earliest = AT + 1_000;
    const next = AT + 5_000;
    const listed = [
      grant({ expiresAt: earliest }),
      {
        id: "grant-search",
        operation: "gmail.search",
        grantedAt: AT - 120_000,
        expiresAt: next,
        answeredCount: 7,
        limit: 100,
      },
    ];
    // The host lists only grants that have not lapsed, by the test's clock.
    const { root, gets } = pageRoot(() =>
      Response.json({ grants: listed.filter((g) => Date.now() < g.expiresAt) }),
    );
    const p = panel(root);
    const rows = () =>
      [...p.view.container.querySelectorAll<HTMLElement>("[data-google-read-grant]")].map((el) => [
        el.dataset.googleReadGrant,
        el.dataset.state,
      ]);
    try {
      await act(flushPromises);
      expect(rows(), "both are listed live").toEqual([
        ["grant-threads", "live"],
        ["grant-search", "live"],
      ]);
      await step(clock, earliest + 250);
      expect(gets(), "the earliest lapse's read").toBe(2);
      expect(rows(), "the host no longer lists the earliest").toEqual([["grant-search", "live"]]);
      await step(clock, next + 249);
      expect(gets(), "NO_READ_BEFORE_NEXT_LAPSE_MARGIN").toBe(2);
      await step(clock, next + 250);
      expect(gets(), "NEXT_LAPSE_READS_ONCE").toBe(3);
      expect(rows(), "the next grant has lapsed too").toEqual([]);
    } finally {
      p.done();
    }
  });

  test("after a renewal moves the lapse, the timer reads at the new lapse's margin and not at the old one's", async () => {
    const clock = ownClock();
    const renewed = AT + 3_000;
    let lapse = AT + 1_000;
    const { root, gets } = pageRoot(() =>
      Response.json({ grants: Date.now() < lapse ? [grant({ expiresAt: lapse })] : [] }),
    );
    const p = panel(root);
    try {
      await act(flushPromises);
      expect(p.row()?.dataset.state, "the grant is listed live, its lapse timer armed").toBe(
        "live",
      );
      // Before it lapses, the grant is renewed, and a new answer's read lists the later lapse.
      await step(clock, AT + 500);
      lapse = renewed;
      answerArrives(root, "a1");
      await act(flushPromises);
      expect(gets(), "the panel's read and the answer's").toBe(2);
      expect(
        root.stores.chat.getState().googleReadGrants[SESSION]?.grants?.map((g) => g.expiresAt),
        "the list names the renewed lapse",
      ).toEqual([renewed]);
      await step(clock, AT + 1_000 + 250);
      expect(gets(), "NO_READ_AT_THE_OLD_LAPSE_MARGIN").toBe(2);
      await step(clock, renewed + 249);
      expect(gets(), "NO_READ_BEFORE_THE_RENEWED_LAPSE_MARGIN").toBe(2);
      await step(clock, renewed + 250);
      expect(gets(), "RENEWED_LAPSE_READS_ONCE").toBe(3);
    } finally {
      p.done();
    }
  });

  // The teardown's canary (#5385), two tests that run in this order: the first leaves happy-dom's
  // zero-delay batch armed on the owned clock, as a cleared zero-delay lapse timer would, and the
  // second, on real time, needs a zero-delay timer and a `waitFor` to complete. Run alone, the second
  // proves nothing.
  test("a zero-delay timer cleared on the owned clock leaves happy-dom's batch timer armed", () => {
    ownClock();
    let ran = false;
    const timer = setTimeout(() => {
      ran = true;
    }, 0);
    clearTimeout(timer);
    expect(vi.getTimerCount(), "BATCH_TIMER_STILL_ARMED").toBe(1);
    expect(ran, "the cleared timer has not run").toBe(false);
  });

  test("after a test on the owned clock, a zero-delay timer and a waitFor complete on real time", async () => {
    expect(vi.isFakeTimers(), "the clock is real again").toBe(false);
    // Bounded by Node's own timer, which happy-dom does not batch: a batch left unrun fails here, by name.
    let watchdog: ReturnType<typeof nodeSetTimeout> | undefined;
    const stranded = new Promise<"stranded">((resolve) => {
      watchdog = nodeSetTimeout(() => resolve("stranded"), watchdogMs(5_000));
    });
    const outcome = (work: Promise<unknown>) =>
      Promise.race([work.then(() => "completed" as const), stranded]);
    try {
      const [zeroDelay, waited] = await Promise.all([
        outcome(
          new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          }),
        ),
        outcome(waitFor(() => {})),
      ]);
      expect({ zeroDelay, waitFor: waited }, "ZERO_DELAY_TIMER_AND_WAITFOR_COMPLETE").toEqual({
        zeroDelay: "completed",
        waitFor: "completed",
      });
    } finally {
      nodeClearTimeout(watchdog);
    }
  });
});

describe("the list holds every End on the End's own promise (#5584)", () => {
  // An hour from the real clock: the lapse timer stays far off, so no read of its own comes between the presses.
  const live = (id: string, operation: string) => ({
    id,
    operation,
    grantedAt: AT - 60_000,
    expiresAt: Date.now() + 3_600_000,
    answeredCount: 3,
    limit: 100,
  });
  /** Runs every queued microtask: one turn of Bun's own `setImmediate`, not happy-dom's batched zero-delay timer. */
  const settle = () =>
    act(
      () =>
        new Promise<void>((resolve) => {
          setImmediate(resolve);
        }),
    );
  const SEARCH_END = "End this chat's grant for searching your mail";

  test("LIST_END_HOLDS_UNTIL_SETTLED: a read that no longer lists the grant being ended releases no other End; the End's answer does", async () => {
    const answers: (() => void)[] = [];
    let listed = [live("grant-threads", "gmail.thread.get"), live("grant-search", "gmail.search")];
    const { root, ends } = pageRoot((_url, init) => {
      if (init?.method !== "POST") return Response.json({ grants: listed });
      // Each End stays on its way until the test answers it.
      return new Promise<Response>((resolve) => {
        answers.push(() => resolve(Response.json({ ended: true })));
      });
    });
    const page = openChat(root);
    const list = () => page.view.container.querySelector<HTMLElement>("[data-google-read-grants]");
    const rows = () =>
      [...(list()?.querySelectorAll<HTMLElement>("[data-google-read-grant]") ?? [])].map(
        (row) => `${row.dataset.googleReadGrant} ${row.dataset.state}`,
      );
    try {
      page.say("t1", "Reading the loom thread.");
      page.answered(record("a1", "t1", AT + 1, "The loom, again", GRANT));
      await waitFor(() => expect(rows()).toEqual(["grant-threads live", "grant-search live"]));
      await settle();
      fireEvent.click(within(list()!).getByRole("button", { name: END }));
      expect(ends(), "one End is on its way").toEqual([{ id: "grant-threads" }]);
      // The host ended it before answering, and a read sent meanwhile lists it no more: no row says an End
      // is on its way, so only the hold on the End's own promise stands between the owner and a second End.
      listed = [live("grant-search", "gmail.search")];
      page.answered(record("a2", "t1", AT + 2, "The suitors' feast", SEARCH, true));
      await waitFor(() =>
        expect(rows(), "the read drew the host's list").toEqual(["grant-search live"]),
      );
      await settle();
      const search = within(list()!).getByRole("button", { name: SEARCH_END });
      fireEvent.click(search);
      fireEvent.keyDown(search, { key: "Enter" });
      expect(
        [ends(), search.getAttribute("aria-disabled")],
        "LIST_END_HOLDS_UNTIL_SETTLED",
      ).toEqual([[{ id: "grant-threads" }], "true"]);
      await act(async () => {
        answers.shift()!();
      });
      await settle();
      await waitFor(() =>
        expect(
          within(list()!).getByRole("button", { name: SEARCH_END }).getAttribute("aria-disabled"),
          "the answer releases the hold",
        ).toBeNull(),
      );
      fireEvent.click(within(list()!).getByRole("button", { name: SEARCH_END }));
      expect(ends(), "LIST_END_RELEASED_BY_ANSWER: the next press is a new End").toEqual([
        { id: "grant-threads" },
        { id: "grant-search" },
      ]);
      await act(async () => {
        answers.shift()?.();
      });
      await settle();
    } finally {
      page.done();
    }
  });
});

describe("a failed End leaves the grant live and its End ready to press again (#5377)", () => {
  // An hour from the real clock these tests run on: the grant's lapse timer stays far off, so no read of
  // its own comes between a press and what the test checks after it.
  const liveThreads = () => ({
    id: "grant-threads",
    operation: "gmail.thread.get",
    grantedAt: AT - 60_000,
    expiresAt: Date.now() + 3_600_000,
    answeredCount: 3,
    limit: 100,
  });
  /**
   * Runs every queued microtask, an End's answer and all that follows it included: none of it waits
   * on a timer or the network, so one macrotask turn sees it through, and a step the code never takes
   * is absent at once rather than late. The turn is Bun's own `setImmediate`, not happy-dom's zero-delay
   * `setTimeout`, which batches its callers behind one shared timer.
   */
  const settle = () =>
    act(
      () =>
        new Promise<void>((resolve) => {
          setImmediate(resolve);
        }),
    );
  const FAILURES = [
    [
      "a non-2xx answer",
      () =>
        Response.json(
          { error: "Google read grant storage is temporarily unavailable." },
          { status: 503 },
        ),
    ],
    ["a rejected fetch", () => Promise.reject(new TypeError("Failed to fetch"))],
  ] as const;

  for (const control of ["line", "list"] as const) {
    for (const [failure, fail] of FAILURES) {
      test(`the ${control}'s End, failed by ${failure}, leaves the grant live and the End ready; the next press ends it`, async () => {
        let posts = 0;
        const threads = liveThreads();
        // The first End fails; the second is answered, and the host lists the grant no more.
        const { root, ends } = pageRoot((_url, init) => {
          if (init?.method !== "POST") return Response.json({ grants: posts > 1 ? [] : [threads] });
          posts += 1;
          return posts === 1 ? fail() : Response.json({ ended: true });
        });
        const page = openChat(root);
        const row = () =>
          page.view.container.querySelector<HTMLElement>(
            "[data-google-read-grant='grant-threads']",
          );
        // Where the pressed End is drawn: on the answered line, or on the grant's row in the list.
        const place = () => (control === "line" ? page.lines()[0] : row()) ?? null;
        /** The grant as the list, the pressed control's place and the store each say it stands. */
        const standing = () => {
          const at = place();
          const view = root.stores.chat.getState().googleReadGrants[SESSION];
          return {
            row: row()?.dataset.state,
            end: at
              ? within(at)
                  .queryAllByRole("button", { name: END })
                  .map((el) =>
                    el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true"
                      ? "disabled"
                      : "enabled",
                  )
              : [],
            shown: at?.querySelector("[data-google-grant-ended]")?.textContent ?? null,
            ending: view?.ending,
            ended: view?.ended.map((r) => r.id),
          };
        };
        const press = () => fireEvent.click(within(place()!).getByRole("button", { name: END }));
        try {
          page.say("t1", "Reading the loom thread.");
          page.answered(record("a1", "t1", AT + 1, "The loom, again", GRANT));
          await waitFor(() => expect(row()?.dataset.state).toBe("live"));
          await settle();
          expect(standing(), "the grant is listed live, its End ready").toEqual({
            row: "live",
            end: ["enabled"],
            shown: null,
            ending: [],
            ended: [],
          });

          press();
          expect(ends(), "ONE_POST_PER_PRESS").toEqual([{ id: "grant-threads" }]);
          expect(standing(), "the End is on its way").toEqual({
            row: "ending",
            end: ["disabled"],
            shown: null,
            ending: ["grant-threads"],
            ended: [],
          });
          await settle();
          expect(standing(), "FAILED_END_LEAVES_GRANT_LIVE_AND_END_READY").toEqual({
            row: "live",
            end: ["enabled"],
            shown: null,
            ending: [],
            ended: [],
          });
          expect(ends(), "FAILED_END_SENDS_NOTHING_MORE").toEqual([{ id: "grant-threads" }]);

          press();
          expect(ends(), "SECOND_PRESS_SENDS_ONE_MORE_POST").toEqual([
            { id: "grant-threads" },
            { id: "grant-threads" },
          ]);
          await settle();
          expect(standing(), "SECOND_END_ENDS_THE_GRANT").toEqual({
            row: "ended",
            end: [],
            shown: control === "line" ? "Grant ended" : "Ended",
            ending: [],
            ended: ["grant-threads"],
          });
          expect(ends(), "NO_POST_AFTER_THE_END").toEqual([
            { id: "grant-threads" },
            { id: "grant-threads" },
          ]);
        } finally {
          page.done();
        }
      });
    }
  }
});

describe("the grant list's other answers from the host (#5384)", () => {
  // An hour from the real clock these tests run on, as in #5377's block: no lapse read of the grants'
  // own comes between a step and what the test checks after it.
  const threads = () => ({
    id: "grant-threads",
    operation: "gmail.thread.get",
    grantedAt: AT - 60_000,
    expiresAt: Date.now() + 3_600_000,
    answeredCount: 3,
    limit: 100,
  });
  const searches = () => ({
    id: "grant-search",
    operation: "gmail.search",
    grantedAt: AT - 120_000,
    expiresAt: Date.now() + 3_600_000,
    answeredCount: 7,
    limit: 100,
  });
  /** One macrotask turn on Bun's own `setImmediate`: every read and End answer here settles in microtasks. */
  const settle = () =>
    act(
      () =>
        new Promise<void>((resolve) => {
          setImmediate(resolve);
        }),
    );
  /** A real 2xx answer cut off mid-body, and a real proxy error page: `.json()` rejects on both. */
  const cutOff = (text: string) =>
    new Response(text, { status: 200, headers: { "Content-Type": "application/json" } });
  const proxyPage = () =>
    new Response("<html><title>502 Bad Gateway</title></html>", {
      status: 502,
      headers: { "Content-Type": "text/html" },
    });
  const decodes = (response: Response) =>
    response.json().then(
      () => "decoded",
      () => "undecodable",
    );

  /** Each End drawn in `at`, for whichever grant it names. */
  const endsOn = (at: HTMLElement | undefined): string[] =>
    at
      ? within(at)
          .queryAllByRole("button", { name: /^End this chat's grant for / })
          .map((el) =>
            el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true"
              ? "disabled"
              : "enabled",
          )
      : [];
  type Standing = {
    list: boolean;
    unconfirmed: boolean;
    rows: { id: string | undefined; state: string | undefined; end: string[] }[];
    lines: { by: string | undefined; end: string[]; ended: boolean }[];
    store:
      | { verified: boolean; grants: string[] | null; ending: readonly string[]; ended: string[] }
      | undefined;
  };
  /** The grants as the root's store holds them. */
  function grantsStore(root: ReturnType<typeof createBrainUiRoot>): Standing["store"] {
    const view = root.stores.chat.getState().googleReadGrants[SESSION];
    return (
      view && {
        verified: view.verified,
        grants: view.grants?.map((g) => g.id) ?? null,
        ending: view.ending,
        ended: view.ended.map((r) => r.id),
      }
    );
  }
  /** The grants as the list, every answered line and the store each draw or hold them. */
  function standing(
    page: ReturnType<typeof openChat>,
    root: ReturnType<typeof createBrainUiRoot>,
  ): Standing {
    const { container } = page.view;
    return {
      list: container.querySelector("[data-google-read-grants]") !== null,
      unconfirmed: container.querySelector("[data-google-grants-unverified]") !== null,
      rows: [...container.querySelectorAll<HTMLElement>("[data-google-read-grant]")].map((el) => ({
        id: el.dataset.googleReadGrant,
        state: el.dataset.state,
        end: endsOn(el),
      })),
      lines: page.lines().map((line) => ({
        by: line.dataset.answeredBy,
        end: endsOn(line),
        ended: line.querySelector("[data-google-grant-ended]") !== null,
      })),
      store: grantsStore(root),
    };
  }
  const LINE_LIVE = { by: "grant", end: ["enabled"], ended: false };
  const LINE_UNKNOWN = { by: "grant", end: [], ended: false };
  const LINE_ENDED = { by: "grant", end: [], ended: true };
  const THREADS_LIVE = {
    list: true,
    unconfirmed: false,
    rows: [{ id: "grant-threads", state: "live", end: ["enabled"] }],
    lines: [LINE_LIVE],
    store: { verified: true, grants: ["grant-threads"], ending: [], ended: [] },
  };
  const row = (page: ReturnType<typeof openChat>, id: string) =>
    page.view.container.querySelector<HTMLElement>(`[data-google-read-grant='${id}']`);

  /** One line answered by `grant-threads` in the open chat, then the wait until the list names it live. */
  async function answeredLive(page: ReturnType<typeof openChat>) {
    page.say("t1", "Reading the loom thread.");
    page.answered(record("a1", "t1", AT + 1, "The loom, again", GRANT));
    await waitFor(() =>
      expect(row(page, "grant-threads")?.dataset.state, "the list names the grant").toBe("live"),
    );
    await settle();
  }

  // #5384's cases 1, 2 and 6, for a read: each takes the failed read's path, as a 503 does.
  const FAILED_READS: {
    answer: string;
    fail: () => Response | Promise<Response>;
    undecodable?: true;
  }[] = [
    {
      answer: "rejected by the network",
      fail: () => Promise.reject(new TypeError("Failed to fetch")),
    },
    { answer: "answered 2xx with no grants array", fail: () => Response.json({}) },
    {
      answer: "answered 2xx with a body that cannot be decoded",
      fail: () => cutOff('{"grants":[{"id":"grant-thr'),
      undecodable: true,
    },
    {
      answer: "answered non-2xx with a body that cannot be decoded",
      fail: proxyPage,
      undecodable: true,
    },
  ];
  for (const { answer, fail, undecodable } of FAILED_READS) {
    test(`a read after a success ${answer} leaves the listed grant unconfirmed, with no End on the list or the line`, async () => {
      if (undecodable)
        expect(await decodes(await fail()), "the body cannot be decoded").toBe("undecodable");
      let failing = false;
      const { root, gets } = pageRoot(() =>
        failing ? fail() : Response.json({ grants: [threads()] }),
      );
      const page = openChat(root);
      try {
        await answeredLive(page);
        expect(
          standing(page, root),
          "the grant is listed live, its End ready on the list and the line",
        ).toEqual(THREADS_LIVE);
        const before = gets();
        failing = true;
        page.answered(record("a2", "t1", AT + 2, "Wool for the shroud", GRANT));
        await settle();
        expect(standing(page, root), `FAILED_READ_LEAVES_THE_GRANT_UNCONFIRMED: ${answer}`).toEqual(
          {
            list: true,
            unconfirmed: true,
            rows: [{ id: "grant-threads", state: "unverified", end: [] }],
            lines: [LINE_UNKNOWN, LINE_UNKNOWN],
            store: { verified: false, grants: ["grant-threads"], ending: [], ended: [] },
          },
        );
        expect(gets(), `ONE_FAILED_READ: ${answer}`).toBe(before + 1);
      } finally {
        page.done();
      }
    });
  }

  test("a first read that fails before any success draws no list, and the line offers no End until a read succeeds", async () => {
    // An older host, with no grant routes: every read is refused until it has them.
    let failing = true;
    const { root, gets } = pageRoot(() =>
      failing
        ? Response.json({ error: "Not found" }, { status: 404 })
        : Response.json({ grants: [threads()] }),
    );
    const page = openChat(root);
    try {
      page.say("t1", "Reading the loom thread.");
      page.answered(record("a1", "t1", AT + 1, "The loom, again", GRANT));
      await waitFor(() => expect(page.lines(), "the answered line is drawn").toHaveLength(1));
      await settle();
      expect(gets(), "the panel's first read and the answer's, both refused").toBe(2);
      expect(standing(page, root), "FIRST_READ_FAILED_DRAWS_NO_LIST_AND_NO_END").toEqual({
        list: false,
        unconfirmed: false,
        rows: [],
        lines: [LINE_UNKNOWN],
        store: undefined,
      });
      failing = false;
      page.answered(record("a2", "t1", AT + 2, "Wool for the shroud", GRANT));
      await settle();
      expect(standing(page, root), "FIRST_SUCCESS_DRAWS_THE_GRANT_LIVE").toEqual({
        ...THREADS_LIVE,
        lines: [LINE_LIVE, LINE_LIVE],
      });
    } finally {
      page.done();
    }
  });

  test("an End whose own read then fails keeps the ended grant ended and leaves the rest unconfirmed", async () => {
    let posted = false;
    const { root, gets, ends } = pageRoot((_url, init) => {
      if (init?.method === "POST") {
        posted = true;
        return Response.json({ ended: true });
      }
      return posted
        ? Response.json(
            { error: "Google read grant storage is temporarily unavailable." },
            { status: 503 },
          )
        : Response.json({ grants: [threads(), searches()] });
    });
    const page = openChat(root);
    try {
      await answeredLive(page);
      expect(standing(page, root), "both grants are listed live").toEqual({
        list: true,
        unconfirmed: false,
        rows: [
          { id: "grant-threads", state: "live", end: ["enabled"] },
          { id: "grant-search", state: "live", end: ["enabled"] },
        ],
        lines: [LINE_LIVE],
        store: { verified: true, grants: ["grant-threads", "grant-search"], ending: [], ended: [] },
      });
      const before = gets();
      fireEvent.click(within(row(page, "grant-threads")!).getByRole("button", { name: END }));
      expect(ends(), "END_SENT_ONCE").toEqual([{ id: "grant-threads" }]);
      await settle();
      expect(
        standing(page, root),
        "FAILED_READ_AFTER_END_KEEPS_IT_ENDED_AND_THE_REST_UNCONFIRMED",
      ).toEqual({
        list: true,
        unconfirmed: true,
        rows: [
          { id: "grant-search", state: "unverified", end: [] },
          { id: "grant-threads", state: "ended", end: [] },
        ],
        lines: [LINE_ENDED],
        store: { verified: false, grants: ["grant-search"], ending: [], ended: ["grant-threads"] },
      });
      expect(gets(), "THE_END_READS_THE_LIST_ONCE").toBe(before + 1);
    } finally {
      page.done();
    }
  });

  test("an End answered ended: false, a grant that had already lapsed, ends it all the same", async () => {
    let posted = false;
    // The grant lapsed between the host's last list and the End: it answers that it ended nothing, and lists nothing after.
    const { root, gets, ends } = pageRoot((_url, init) => {
      if (init?.method === "POST") {
        posted = true;
        return Response.json({ ended: false });
      }
      return Response.json({ grants: posted ? [] : [threads()] });
    });
    const page = openChat(root);
    try {
      await answeredLive(page);
      expect(
        standing(page, root),
        "the grant is listed live, its End ready on the list and the line",
      ).toEqual(THREADS_LIVE);
      const before = gets();
      fireEvent.click(within(page.lines()[0]!).getByRole("button", { name: END }));
      expect(ends(), "END_SENT_ONCE").toEqual([{ id: "grant-threads" }]);
      await settle();
      expect(standing(page, root), "ENDED_FALSE_ENDS_THE_GRANT").toEqual({
        list: true,
        unconfirmed: false,
        rows: [{ id: "grant-threads", state: "ended", end: [] }],
        lines: [LINE_ENDED],
        store: { verified: true, grants: [], ending: [], ended: ["grant-threads"] },
      });
      expect(gets(), "THE_END_READS_THE_LIST_ONCE").toBe(before + 1);
    } finally {
      page.done();
    }
  });

  // #5384's case 6, for an End: the End's failure path, as a 503 or a rejected fetch takes it (#5377).
  const UNDECODABLE_ENDS = [
    ["a 2xx answer", () => cutOff('{"ended":')],
    ["a non-2xx answer", proxyPage],
  ] as const;
  for (const [answer, undecodable] of UNDECODABLE_ENDS) {
    test(`an End given ${answer} with a body that cannot be decoded leaves the grant live and its End ready`, async () => {
      expect(await decodes(undecodable()), "the body cannot be decoded").toBe("undecodable");
      const { root, gets, ends } = pageRoot((_url, init) =>
        init?.method === "POST" ? undecodable() : Response.json({ grants: [threads()] }),
      );
      const page = openChat(root);
      try {
        await answeredLive(page);
        expect(
          standing(page, root),
          "the grant is listed live, its End ready on the list and the line",
        ).toEqual(THREADS_LIVE);
        const before = gets();
        fireEvent.click(within(row(page, "grant-threads")!).getByRole("button", { name: END }));
        expect(ends(), `UNDECODABLE_END_SENT_ONCE: ${answer}`).toEqual([{ id: "grant-threads" }]);
        await settle();
        expect(standing(page, root), `UNDECODABLE_END_LEAVES_THE_GRANT_LIVE: ${answer}`).toEqual(
          THREADS_LIVE,
        );
        // Either End may have ended the grant: a 2xx whose body cannot be decoded (#5439), and a proxy's 502, which
        // may have given up while the host ended it (#5454). The list is read again, and names it still held.
        expect(gets(), `UNDECODABLE_END_READS_THE_LIST_ONCE: ${answer}`).toBe(before + 1);
        expect(ends(), `UNDECODABLE_END_SENDS_NOTHING_MORE: ${answer}`).toEqual([
          { id: "grant-threads" },
        ]);
      } finally {
        page.done();
      }
    });
  }

  /** How a failed list read is reported (#5401). */
  type Failure = "refused" | "unreadable" | "unreachable";
  // Each kind's code and words, spelled out: a kind reported under another's code or words fails here.
  const REPORT: Record<Failure, { code: string; message: string }> = {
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
  /**
   * Every report the root's connection store takes, in order. Each `reportError` call sets a new `lastError`
   * object, so a repeat of the same report is a change of its own and none is missed.
   */
  function reportsOf(root: ReturnType<typeof createBrainUiRoot>) {
    const seen: { code: string; message: string }[] = [];
    const stop = root.stores.connection.subscribe((state, prev) => {
      if (state.lastError && state.lastError !== prev.lastError)
        seen.push({ code: state.lastError.code, message: state.lastError.message });
    });
    return { seen, codes: () => seen.map((report) => report.code), stop };
  }

  type Opened = {
    root: ReturnType<typeof createBrainUiRoot>;
    reads: () => number;
    ends: () => number;
  };
  /**
   * A root whose list is read over HTTP, through the default client, answered with `answer()`: a `Response` is
   * sent as it is and any other value as its JSON. A promise is waited for first, and one that throws or rejects
   * is a request that got no answer, as the network fails one. An End is answered by `end()` the same way, and
   * by `answer()` when no `end` is given.
   */
  const overHttp = (answer: () => unknown, end: () => unknown = answer): Opened => {
    const { root, gets, ends } = pageRoot(async (_url, init) => {
      const sent = await (init?.method === "POST" ? end : answer)();
      return sent instanceof Response ? sent : Response.json(sent);
    });
    return { root, reads: gets, ends: () => ends().length };
  };
  /**
   * A root given an api of an embedder's own, through the root's `api` option: its list answers `answer()`
   * as it is, unchecked, as a hand-built client may, and rejects with what `answer()` throws. An End answers
   * `end()` the same way when `end` is given. Every other call goes to a client that answers an empty page.
   */
  const throughAnInjectedApi = (answer: () => unknown, end?: () => unknown): Opened => {
    let reads = 0;
    let ends = 0;
    const request = async () =>
      Response.json({
        entries: [],
        providers: [],
        backends: {},
        slugs: {},
        models: [],
        sessions: [],
      });
    const client = createBrainApi(() => "/api", request);
    const api: BrainApi = {
      ...client,
      listGoogleReadGrants: async () => {
        reads += 1;
        return answer() as Awaited<ReturnType<BrainApi["listGoogleReadGrants"]>>;
      },
      endGoogleReadGrant: async (sessionId, id) => {
        ends += 1;
        return (end ? end() : client.endGoogleReadGrant(sessionId, id)) as Awaited<
          ReturnType<BrainApi["endGoogleReadGrant"]>
        >;
      },
    };
    return {
      root: createBrainUiRoot({ storage: null, request, api }),
      reads: () => reads,
      ends: () => ends,
    };
  };

  describe("a 2xx list with a malformed entry leaves the chat drawn and the list unconfirmed (#5394)", () => {
    const without = (row: Record<string, unknown>, key: string) =>
      Object.fromEntries(Object.entries(row).filter(([name]) => name !== key));
    // The live threads grant, broken one way each. A well-formed search grant rides in the same answer, so
    // an answer applied with only its bad entry dropped would show that grant live. The last case is past
    // the issue's list: a finite time later than any a date can hold fails the same render.
    // `throwsInHandler`: an unchecked answer of this kind throws in the list's answer handler, before anything is drawn.
    const MALFORMED: {
      entry: string;
      broken: (row: ReturnType<typeof threads>) => unknown;
      throwsInHandler?: true;
    }[] = [
      { entry: "no expiresAt", broken: (row) => without(row, "expiresAt") },
      {
        entry: "expiresAt as a string",
        broken: (row) => ({ ...row, expiresAt: String(row.expiresAt) }),
      },
      { entry: "no grantedAt", broken: (row) => without(row, "grantedAt") },
      {
        entry: "an unknown operation",
        broken: (row) => ({ ...row, operation: "gmail.loom.unravel" }),
      },
      { entry: "a null entry", broken: () => null, throwsInHandler: true },
      { entry: "no id", broken: (row) => without(row, "id") },
      {
        entry: "expiresAt past the latest time a date can hold",
        broken: (row) => ({ ...row, expiresAt: 8.64e15 + 1 }),
      },
    ];
    const BOTH_LIVE = {
      list: true,
      unconfirmed: false,
      rows: [
        { id: "grant-threads", state: "live", end: ["enabled"] },
        { id: "grant-search", state: "live", end: ["enabled"] },
      ],
      store: { verified: true, grants: ["grant-threads", "grant-search"], ending: [], ended: [] },
    };
    const STORE_UNCONFIRMED = { verified: false, grants: ["grant-threads"], ending: [], ended: [] };
    /** What the page boundary draws in place of the chat, if anything, and how many answered lines the chat draws. */
    const drawn = (page: ReturnType<typeof openChat>) => ({
      fallback: page.view.container.querySelector("[data-page-fallback]")?.textContent ?? null,
      lines: page.lines().length,
    });

    /**
     * One case, inside the app shell's own page boundary: a live list, then `malformed`, then a valid list of both
     * grants. No rejection may go unhandled: Bun's runner fails the test on one itself, with its error, and no
     * listener a test adds sees it first.
     */
    async function malformedThenValid(
      name: string,
      { malformed, throwsInHandler }: { malformed: () => unknown; throwsInHandler?: true },
      open: (answer: () => unknown) => Opened,
    ) {
      let answer: "threads" | "malformed" | "both" = "threads";
      const { root, reads } = open(() =>
        answer === "threads"
          ? { grants: [threads()] }
          : answer === "malformed"
            ? malformed()
            : { grants: [threads(), searches()] },
      );
      const reports = reportsOf(root);
      let page: ReturnType<typeof openChat> | undefined;
      try {
        page = openChat(root, { boundary: true });
        await answeredLive(page);
        expect(
          standing(page, root),
          `the grant is listed live, its End ready on the list and the line: ${name}`,
        ).toEqual(THREADS_LIVE);
        const before = reads();
        answer = "malformed";
        page.answered(record("a2", "t1", AT + 2, "Wool for the shroud", GRANT));
        await settle();
        // Unchecked, an answer that throws in the handler fails the runner's unhandled-rejection check, and the runner
        // unmounts the page before this line runs: the page can no longer show what the answer did. This test's own
        // root, kept until `done`, still holds the store, so it is checked first.
        if (throwsInHandler)
          expect(grantsStore(root), `MALFORMED_LIST_LEAVES_THE_STORE_UNCONFIRMED: ${name}`).toEqual(
            STORE_UNCONFIRMED,
          );
        expect(drawn(page), `MALFORMED_LIST_LEAVES_THE_CHAT_DRAWN: ${name}`).toEqual({
          fallback: null,
          lines: 2,
        });
        expect(
          standing(page, root),
          `MALFORMED_LIST_LEAVES_THE_GRANT_UNCONFIRMED: ${name}`,
        ).toEqual({
          list: true,
          unconfirmed: true,
          rows: [{ id: "grant-threads", state: "unverified", end: [] }],
          lines: [LINE_UNKNOWN, LINE_UNKNOWN],
          store: STORE_UNCONFIRMED,
        });
        expect(reads(), `ONE_MALFORMED_READ: ${name}`).toBe(before + 1);
        expect(reports.seen, `MALFORMED_LIST_REPORTS_UNREADABLE_ONCE: ${name}`).toEqual([
          REPORT.unreadable,
        ]);

        answer = "both";
        page.answered(record("a3", "t1", AT + 3, "The suitors' tally", GRANT));
        await settle();
        expect(
          standing(page, root),
          `VALID_LIST_AFTER_A_MALFORMED_ONE_DRAWS_THE_GRANTS_LIVE: ${name}`,
        ).toEqual({ ...BOTH_LIVE, lines: [LINE_LIVE, LINE_LIVE, LINE_LIVE] });
        expect(drawn(page), `THE_CHAT_STAYS_DRAWN: ${name}`).toEqual({ fallback: null, lines: 3 });
        expect(reports.seen, `A_VALID_LIST_REPORTS_NOTHING_MORE: ${name}`).toEqual([
          REPORT.unreadable,
        ]);
      } finally {
        reports.stop();
        if (page) page.done();
        else root.dispose();
      }
    }

    for (const { entry, broken, ...rest } of MALFORMED) {
      test(`a list with ${entry}, after a live list, leaves the chat drawn and the grant unconfirmed; the next valid list draws the grants live`, () =>
        malformedThenValid(
          entry,
          { ...rest, malformed: () => ({ grants: [searches(), broken(threads())] }) },
          overHttp,
        ));
    }

    // The same check holds for an api an embedder passes to the root, which the default client's code never sees.
    const INJECTED: { answer: string; malformed: () => unknown; throwsInHandler?: true }[] = [
      { answer: "{}", malformed: () => ({}), throwsInHandler: true },
      { answer: "null", malformed: () => null, throwsInHandler: true },
      {
        answer: "a row with no expiresAt",
        malformed: () => ({ grants: [searches(), without(threads(), "expiresAt")] }),
      },
      // An embedder's answer may be any object, and reading it may run its own code.
      {
        answer: "grants behind a getter that throws",
        malformed: () => ({
          get grants(): unknown {
            throw new Error("The loom ledger cannot be read");
          },
        }),
        throwsInHandler: true,
      },
      {
        answer: "a row whose expiresAt getter throws",
        malformed: () => ({
          grants: [
            searches(),
            Object.defineProperty(without(threads(), "expiresAt"), "expiresAt", {
              enumerable: true,
              get() {
                throw new Error("The loom ledger cannot be read");
              },
            }),
          ],
        }),
        throwsInHandler: true,
      },
    ];
    for (const { answer, ...malformed } of INJECTED) {
      test(`an api passed to the root whose list answers ${answer}, after a live list, leaves the chat drawn and the grant unconfirmed; the next valid answer draws the grants live`, () =>
        malformedThenValid(`an injected api answering ${answer}`, malformed, throughAnInjectedApi));
    }

    test("an api passed to the root whose older list answer throws as it is read, arriving after a newer answer, changes nothing", async () => {
      let answer: "threads" | "held" | "both" = "threads";
      let release: (value: unknown) => void = () => {};
      const { root } = throughAnInjectedApi(() =>
        answer === "threads"
          ? { grants: [threads()] }
          : answer === "held"
            ? new Promise((resolve) => {
                release = resolve;
              })
            : { grants: [threads(), searches()] },
      );
      let page: ReturnType<typeof openChat> | undefined;
      try {
        page = openChat(root, { boundary: true });
        await answeredLive(page);
        answer = "held";
        page.answered(record("a2", "t1", AT + 2, "Wool for the shroud", GRANT));
        await settle();
        answer = "both";
        page.answered(record("a3", "t1", AT + 3, "The suitors' tally", GRANT));
        await settle();
        const live = { ...BOTH_LIVE, lines: [LINE_LIVE, LINE_LIVE, LINE_LIVE] };
        expect(standing(page, root), "NEWER_ANSWER_DRAWS_THE_GRANTS_LIVE").toEqual(live);
        // Unchecked, reading the older answer throws in its handler, and Bun's runner fails the test on that alone.
        release({
          get grants(): unknown {
            throw new Error("The loom ledger cannot be read");
          },
        });
        await settle();
        expect(standing(page, root), "OLDER_UNREADABLE_ANSWER_CHANGES_NOTHING").toEqual(live);
        expect(drawn(page), "OLDER_UNREADABLE_ANSWER_LEAVES_THE_CHAT_DRAWN").toEqual({
          fallback: null,
          lines: 3,
        });
      } finally {
        if (page) page.done();
        else root.dispose();
      }
    });

    test("a list whose answer and rows carry fields this client does not know still lists the grant live, as a newer host may send it", async () => {
      const { root } = pageRoot(() =>
        Response.json({ grants: [{ ...threads(), scope: "inbox" }], cursor: null }),
      );
      const page = openChat(root);
      try {
        page.say("t1", "Reading the loom thread.");
        page.answered(record("a1", "t1", AT + 1, "The loom, again", GRANT));
        await waitFor(() => expect(page.lines(), "the answered line is drawn").toHaveLength(1));
        await settle();
        expect(standing(page, root), "UNKNOWN_FIELDS_STILL_LIST_THE_GRANT_LIVE").toEqual(
          THREADS_LIVE,
        );
      } finally {
        page.done();
      }
    });

    // Rows whose fields each pass, but that contradict each other or the host. The ordinary host never sends
    // one, so each means a broken or foreign host, and its list is refused whole, as a malformed entry's is.
    // A well-formed search grant rides in each answer, as above.
    describe("a 2xx list whose rows contradict each other or the host is refused whole (#5400)", () => {
      /** An id of `length` characters, past the threads grant's own name. */
      const idOf = (length: number) => "grant-threads-".padEnd(length, "w");
      const CONTRADICTORY: { shape: string; grants: () => unknown[] }[] = [
        { shape: "two rows with one id", grants: () => [searches(), threads(), threads()] },
        {
          shape: "an empty id, which the End route refuses",
          grants: () => [searches(), { ...threads(), id: "" }],
        },
        {
          shape: "an id of 201 characters, which the End route refuses",
          grants: () => [searches(), { ...threads(), id: idOf(201) }],
        },
        {
          shape: "a limit of 0",
          grants: () => [searches(), { ...threads(), answeredCount: 0, limit: 0 }],
        },
        {
          shape: "more requests answered than its limit",
          grants: () => [searches(), { ...threads(), answeredCount: 101, limit: 100 }],
        },
        {
          shape: "a grant time later than its lapse",
          grants: () => {
            const row = threads();
            return [searches(), { ...row, grantedAt: row.expiresAt + 1 }];
          },
        },
      ];
      for (const { shape, grants } of CONTRADICTORY) {
        test(`a list with ${shape}, after a live list, leaves the chat drawn and the grant unconfirmed; the next valid list draws the grants live`, () =>
          malformedThenValid(shape, { malformed: () => ({ grants: grants() }) }, overHttp));
      }

      test("a list at every boundary the rules allow still lists the grant live: as many answered as its limit, granted as it lapses, and an id of 200 characters", async () => {
        const id = idOf(200);
        expect(id, "the id is 200 characters").toHaveLength(200);
        const lapse = Date.now() + 3_600_000;
        const { root } = pageRoot(() =>
          Response.json({
            grants: [
              {
                id,
                operation: "gmail.thread.get",
                grantedAt: lapse,
                expiresAt: lapse,
                answeredCount: 100,
                limit: 100,
              },
            ],
          }),
        );
        const page = openChat(root, { boundary: true });
        try {
          page.say("t1", "Reading the loom thread.");
          page.answered(record("a1", "t1", AT + 1, "The loom, again", { kind: "grant", id }));
          await waitFor(() => expect(page.lines(), "the answered line is drawn").toHaveLength(1));
          await settle();
          expect(standing(page, root), "BOUNDARY_VALUES_STILL_LIST_THE_GRANT_LIVE").toEqual({
            list: true,
            unconfirmed: false,
            rows: [{ id, state: "live", end: ["enabled"] }],
            lines: [LINE_LIVE],
            store: { verified: true, grants: [id], ending: [], ended: [] },
          });
          expect(drawn(page), "BOUNDARY_VALUES_LEAVE_THE_CHAT_DRAWN").toEqual({
            fallback: null,
            lines: 1,
          });
        } finally {
          page.done();
        }
      });
    });
  });

  describe("the grant list's other End answers, and its read's cache mode (#5395)", () => {
    const LINE_ENDING = { by: "grant", end: ["disabled"], ended: false };
    const ENDED_AND_UNLISTED = {
      list: true,
      unconfirmed: false,
      rows: [{ id: "grant-threads", state: "ended", end: [] }],
      lines: [LINE_ENDED],
      store: { verified: true, grants: [], ending: [], ended: ["grant-threads"] },
    };

    test("C1: an End answered after a newer list dropped the grant draws no row for it, its lines say Grant ended, and the store keeps it with no operation", async () => {
      let listed = true;
      const heldEnds: ((response: Response) => void)[] = [];
      // Every End waits for the test to answer it; the host stops listing the grant when the test says.
      const { root, gets, ends } = pageRoot((_url, init) =>
        init?.method === "POST"
          ? new Promise<Response>((resolve) => {
              heldEnds.push(resolve);
            })
          : Response.json({ grants: listed ? [threads()] : [] }),
      );
      const page = openChat(root);
      try {
        await answeredLive(page);
        expect(
          standing(page, root),
          "C1: the grant is listed live, its End ready on the list and the line",
        ).toEqual(THREADS_LIVE);
        fireEvent.click(within(page.lines()[0]!).getByRole("button", { name: END }));
        expect(ends(), "C1_END_SENT_ONCE").toEqual([{ id: "grant-threads" }]);
        // While the End is on its way the grant lapses at the host, and a newer list, read for a new line, omits it.
        listed = false;
        const before = gets();
        page.answered(record("a2", "t1", AT + 2, "Wool for the shroud", GRANT));
        await settle();
        expect(gets(), "C1_NEWER_LIST_READ_WHILE_THE_END_IS_ON_ITS_WAY").toBe(before + 1);
        expect(
          standing(page, root),
          "C1_NEWER_LIST_DROPS_THE_GRANT_WHILE_ITS_END_IS_ON_ITS_WAY",
        ).toEqual({
          list: false,
          unconfirmed: false,
          rows: [],
          lines: [LINE_ENDING, LINE_ENDING],
          store: { verified: true, grants: [], ending: ["grant-threads"], ended: [] },
        });

        expect(heldEnds, "C1: one End is held").toHaveLength(1);
        heldEnds[0]!(Response.json({ ended: true }));
        await settle();
        expect(
          standing(page, root),
          "C1_ENDED_GRANT_WITH_NO_ROW_DRAWS_NO_ROW_AND_ITS_LINES_SAY_ENDED",
        ).toEqual({
          list: false,
          unconfirmed: false,
          rows: [],
          lines: [LINE_ENDED, LINE_ENDED],
          store: { verified: true, grants: [], ending: [], ended: ["grant-threads"] },
        });
        expect(
          page
            .lines()
            .map((line) => line.querySelector("[data-google-grant-ended]")?.textContent ?? null),
          "C1_EVERY_LINE_SAYS_GRANT_ENDED",
        ).toEqual(["Grant ended", "Grant ended"]);
        expect(
          root.stores.chat
            .getState()
            .googleReadGrants[SESSION]?.ended.map((r) => ({ id: r.id, operation: r.operation })),
          "C1_STORE_KEEPS_THE_ENDED_GRANT_WITH_NO_OPERATION",
        ).toEqual([{ id: "grant-threads", operation: null }]);
        expect(gets(), "C1_THE_END_READS_THE_LIST_ONCE").toBe(before + 2);
        expect(ends(), "C1_NO_END_AFTER_THE_END").toEqual([{ id: "grant-threads" }]);
      } finally {
        page.done();
      }
    });

    // The host's other refusals of an End (`createGoogleReadGrantRoutes`): the reader is not the Google owner, or the chat is not theirs.
    const REFUSED_ENDS = [
      [403, "Google read grants require owner access."],
      [404, "Session unavailable."],
    ] as const;
    for (const [status, error] of REFUSED_ENDS) {
      test(`C2: an End answered ${status} leaves the grant live with its End ready and reads nothing; the next press sends one more End`, async () => {
        const { root, gets, ends } = pageRoot((_url, init) =>
          init?.method === "POST"
            ? Response.json({ error }, { status })
            : Response.json({ grants: [threads()] }),
        );
        const page = openChat(root);
        try {
          await answeredLive(page);
          expect(
            standing(page, root),
            `C2: the grant is listed live, its End ready on the list and the line: ${status}`,
          ).toEqual(THREADS_LIVE);
          const before = gets();
          fireEvent.click(within(row(page, "grant-threads")!).getByRole("button", { name: END }));
          expect(ends(), `C2_END_SENT_ONCE: ${status}`).toEqual([{ id: "grant-threads" }]);
          await settle();
          expect(
            standing(page, root),
            `C2_REFUSED_END_LEAVES_THE_GRANT_LIVE_AND_ITS_END_READY: ${status}`,
          ).toEqual(THREADS_LIVE);
          expect(gets(), `C2_REFUSED_END_READS_NOTHING: ${status}`).toBe(before);
          fireEvent.click(within(row(page, "grant-threads")!).getByRole("button", { name: END }));
          expect(ends(), `C2_SECOND_PRESS_SENDS_ONE_MORE_END: ${status}`).toEqual([
            { id: "grant-threads" },
            { id: "grant-threads" },
          ]);
          await settle();
          expect(
            standing(page, root),
            `C2_SECOND_REFUSED_END_LEAVES_THE_GRANT_LIVE: ${status}`,
          ).toEqual(THREADS_LIVE);
          expect(gets(), `C2_SECOND_REFUSED_END_READS_NOTHING: ${status}`).toBe(before);
        } finally {
          page.done();
        }
      });
    }

    // A 2xx End decoded as JSON that is not `{ ended: boolean }`: its payload is ignored, as `{ ended: false }`'s is.
    const DECODED_MALFORMED_ENDS = [
      ["{}", {}],
      ["null", null],
      ['{ "ended": "yes" }', { ended: "yes" }],
    ] as const;
    for (const [shown, body] of DECODED_MALFORMED_ENDS) {
      test(`C3: an End answered 2xx with ${shown} ends the grant and reads the list once, as { ended: true } does`, async () => {
        let posted = false;
        const { root, gets, ends } = pageRoot((_url, init) => {
          if (init?.method === "POST") {
            posted = true;
            return Response.json(body);
          }
          return Response.json({ grants: posted ? [] : [threads()] });
        });
        const page = openChat(root);
        try {
          await answeredLive(page);
          expect(
            standing(page, root),
            `C3: the grant is listed live, its End ready on the list and the line: ${shown}`,
          ).toEqual(THREADS_LIVE);
          const before = gets();
          fireEvent.click(within(page.lines()[0]!).getByRole("button", { name: END }));
          expect(ends(), `C3_END_SENT_ONCE: ${shown}`).toEqual([{ id: "grant-threads" }]);
          await settle();
          expect(standing(page, root), `C3_DECODED_MALFORMED_END_ENDS_THE_GRANT: ${shown}`).toEqual(
            ENDED_AND_UNLISTED,
          );
          expect(gets(), `C3_THE_END_READS_THE_LIST_ONCE: ${shown}`).toBe(before + 1);
        } finally {
          page.done();
        }
      });
    }

    test("C4: every list read is sent with cache: no-store", async () => {
      let posted = false;
      const { root, gets, readCaches } = pageRoot((_url, init) => {
        if (init?.method === "POST") {
          posted = true;
          return Response.json({ ended: true });
        }
        return Response.json({ grants: posted ? [] : [threads()] });
      });
      const page = openChat(root);
      try {
        // The panel's first read and the answered line's, a second line's, and the read after an End.
        await answeredLive(page);
        page.answered(record("a2", "t1", AT + 2, "Wool for the shroud", GRANT));
        await settle();
        fireEvent.click(within(row(page, "grant-threads")!).getByRole("button", { name: END }));
        await settle();
        expect(standing(page, root), "C4: the End ended the grant").toEqual({
          ...ENDED_AND_UNLISTED,
          lines: [LINE_ENDED, LINE_ENDED],
        });
        expect(gets(), "C4: four list reads were sent").toBe(4);
        expect(readCaches(), "C4_EVERY_LIST_READ_IS_SENT_NO_STORE").toEqual([
          "no-store",
          "no-store",
          "no-store",
          "no-store",
        ]);
      } finally {
        page.done();
      }
    });
  });

  describe("a failed list read reports its cause once per chat and kind (#5401)", () => {
    const KINDS: Failure[] = ["refused", "unreadable", "unreachable"];
    const OTHER = "ithaca-swine";
    const live = () => ({ grants: [threads()] });
    /** The threads grant listed but unconfirmed, as a failed read leaves it today, with `lines` answered lines. */
    const unconfirmed = (lines: number): Standing => ({
      list: true,
      unconfirmed: true,
      rows: [{ id: "grant-threads", state: "unverified", end: [] }],
      lines: Array.from({ length: lines }, () => LINE_UNKNOWN),
      store: { verified: false, grants: ["grant-threads"], ending: [], ended: [] },
    });
    const fallback = (page: ReturnType<typeof openChat>) =>
      page.view.container.querySelector("[data-page-fallback]")?.textContent ?? null;

    /** How a read fails each way, as `answer()` for one way of reading the list. */
    type Transport = {
      name: string;
      open: (answer: () => unknown) => Opened;
      fail: Record<Failure, () => unknown>;
    };
    const TRANSPORTS: Transport[] = [
      {
        name: "over HTTP",
        open: overHttp,
        fail: {
          refused: () =>
            Response.json(
              { error: "Google read grant storage is temporarily unavailable." },
              { status: 503 },
            ),
          unreadable: () => ({}),
          unreachable: () => {
            throw new TypeError("Failed to fetch");
          },
        },
      },
      {
        name: "through an api passed to the root",
        open: throughAnInjectedApi,
        fail: {
          refused: () => {
            throw new ApiRequestError("Not the Google owner.", 403);
          },
          unreadable: () => ({
            get grants(): unknown {
              throw new Error("The loom ledger cannot be read");
            },
          }),
          unreachable: () => {
            throw new TypeError("Failed to fetch");
          },
        },
      },
    ];
    const [HTTP, INJECTED_API] = TRANSPORTS as [Transport, Transport];

    // Every shape of failure this client can meet, and the kind it is reported as, or null for one that ends
    // sign-in and so reports nothing (#5936). A rejection this client cannot place is never named more closely
    // than unreachable.
    const SHAPES: {
      shape: string;
      failure: Failure | null;
      open: (answer: () => unknown) => Opened;
      fail: () => unknown;
    }[] = [
      {
        shape: "over HTTP, a 503 with the host's own error",
        failure: "refused",
        open: overHttp,
        fail: HTTP.fail.refused,
      },
      {
        shape: "over HTTP, a 403 for someone who is not the Google owner",
        failure: "refused",
        open: overHttp,
        fail: () => Response.json({ error: "Not the Google owner." }, { status: 403 }),
      },
      {
        shape: "over HTTP, a proxy's 502 page that cannot be decoded",
        failure: "refused",
        open: overHttp,
        fail: proxyPage,
      },
      {
        shape: "over HTTP, a 2xx with no grants array",
        failure: "unreadable",
        open: overHttp,
        fail: HTTP.fail.unreadable,
      },
      {
        shape: "over HTTP, a 2xx with a row of an unknown operation",
        failure: "unreadable",
        open: overHttp,
        fail: () => ({ grants: [searches(), { ...threads(), operation: "gmail.loom.unravel" }] }),
      },
      {
        shape: "over HTTP, a 2xx body cut off mid-list",
        failure: "unreadable",
        open: overHttp,
        fail: () => cutOff('{"grants":[{"id":"grant-thr'),
      },
      {
        shape: "over HTTP, a request the network rejects",
        failure: "unreachable",
        open: overHttp,
        fail: HTTP.fail.unreachable,
      },
      // A root passes a transport's rejection on as it is: an embedder's `request` can reject with anything.
      {
        shape: "over HTTP, a transport rejection that throws as it is examined",
        failure: "unreachable",
        open: overHttp,
        fail: () =>
          Promise.reject(
            new Proxy(
              {},
              {
                getPrototypeOf() {
                  throw new Error("The loom ledger cannot be read");
                },
              },
            ),
          ),
      },
      {
        shape: "through an api passed to the root, a rejection with an error status",
        failure: "refused",
        open: throughAnInjectedApi,
        fail: INJECTED_API.fail.refused,
      },
      {
        shape: "through an api passed to the root, an answer of null",
        failure: "unreadable",
        open: throughAnInjectedApi,
        fail: () => null,
      },
      {
        shape: "through an api passed to the root, grants behind a getter that throws",
        failure: "unreadable",
        open: throughAnInjectedApi,
        fail: INJECTED_API.fail.unreadable,
      },
      // `createRoot` knows an error status by its name and status, not by its class, so an error that is not this
      // copy's `ApiRequestError` but carries that name and a status, as another copy of the client throws, is refused too.
      {
        shape: "through an api passed to the root, an Error named ApiRequestError with a status",
        failure: "refused",
        open: throughAnInjectedApi,
        fail: () => {
          throw Object.assign(new Error("Not the Google owner."), {
            name: "ApiRequestError",
            status: 403,
          });
        },
      },
      // A 401 ends sign-in: the root's request wrapper (`createRoot`, `root.ts`) expires it before the read
      // settles, and a read whose sign-in ended while it was on its way writes nothing, neither a report nor a view
      // of the earlier chat (#5936). A read cancelled while sign-in stays current is a failure like any other: the
      // list could not be checked, and its report claims no cause, since this client cannot place a cancellation.
      {
        shape: "over HTTP, a 401",
        failure: null,
        open: overHttp,
        fail: () => Response.json({ error: "Sign in again." }, { status: 401 }),
      },
      {
        shape: "through an api passed to the root, a 401",
        failure: null,
        open: throughAnInjectedApi,
        fail: () => {
          throw new ApiRequestError("Sign in again.", 401);
        },
      },
      {
        shape: "over HTTP, a request cancelled",
        failure: "unreachable",
        open: overHttp,
        fail: () => {
          throw new DOMException("Sign in again", "AbortError");
        },
      },
      {
        shape: "through an api passed to the root, a read cancelled",
        failure: "unreachable",
        open: throughAnInjectedApi,
        fail: () => {
          throw new DOMException("Account context changed", "AbortError");
        },
      },
      {
        shape: "through an api passed to the root, a rejection the network gives",
        failure: "unreachable",
        open: throughAnInjectedApi,
        fail: INJECTED_API.fail.unreachable,
      },
      {
        shape: "through an api passed to the root, a rejection this client cannot place",
        failure: "unreachable",
        open: throughAnInjectedApi,
        fail: () => {
          throw new Error("The loom ledger is locked.");
        },
      },
      {
        shape: "through an api passed to the root, a rejection that is not an error",
        failure: "unreachable",
        open: throughAnInjectedApi,
        fail: () => Promise.reject("The loom ledger is locked."),
      },
    ];
    for (const { shape, failure, open, fail } of SHAPES) {
      const outcome =
        failure === null
          ? "ends sign-in, and writes nothing: no report, and the list stays as it was"
          : `reports ${failure} once and leaves the list unconfirmed as before`;
      test(`a read that fails ${shape}, after a live list, ${outcome}`, async () => {
        let failing = false;
        const { root, reads } = open(() => (failing ? fail() : live()));
        const reports = reportsOf(root);
        let page: ReturnType<typeof openChat> | undefined;
        try {
          page = openChat(root, { boundary: true });
          await answeredLive(page);
          expect(
            standing(page, root),
            `the grant is listed live, its End ready on the list and the line: ${shape}`,
          ).toEqual(THREADS_LIVE);
          expect(reports.seen, `A_LIVE_LIST_REPORTS_NOTHING: ${shape}`).toEqual([]);
          const before = reads();
          failing = true;
          page.answered(record("a2", "t1", AT + 2, "Wool for the shroud", GRANT));
          await settle();
          expect(reads(), `ONE_FAILED_READ: ${shape}`).toBe(before + 1);
          if (failure === null) {
            // No gate is drawn here, so nothing drops the account's payloads: the list the chat held before the
            // read is the one it still holds.
            expect(
              root.authLock.state.getState().phase,
              `A_READ_ANSWERED_401_ENDS_SIGN_IN: ${shape}`,
            ).toBe("locked");
            expect(reports.seen, `A_READ_WHOSE_SIGN_IN_ENDED_REPORTS_NOTHING: ${shape}`).toEqual(
              [],
            );
            expect(
              root.stores.connection.getState().lastError,
              `A_READ_WHOSE_SIGN_IN_ENDED_LEAVES_NO_LAST_ERROR: ${shape}`,
            ).toBeNull();
            expect(
              standing(page, root),
              `A_READ_WHOSE_SIGN_IN_ENDED_LEAVES_THE_LIST_AS_IT_WAS: ${shape}`,
            ).toEqual({ ...THREADS_LIVE, lines: [LINE_LIVE, LINE_LIVE] });
          } else {
            expect(reports.seen, `FAILED_READ_REPORTS_ITS_KIND_ONCE: ${shape}`).toEqual([
              REPORT[failure],
            ]);
            expect(
              root.stores.connection.getState().lastError,
              `THE_REPORT_IS_THE_STORES_LAST_ERROR: ${shape}`,
            ).toMatchObject(REPORT[failure]);
            expect(
              standing(page, root),
              `FAILED_READ_STILL_LEAVES_THE_LIST_UNCONFIRMED: ${shape}`,
            ).toEqual(unconfirmed(2));
          }
          expect(fallback(page), `FAILED_READ_LEAVES_THE_CHAT_DRAWN: ${shape}`).toBeNull();
        } finally {
          reports.stop();
          if (page) page.done();
          else root.dispose();
        }
      });
    }

    test("a first read that fails before any list reports once, though no list is drawn", async () => {
      // An older host, with no grant routes: the panel's first read and the answer's are both refused.
      let failing = true;
      const { root, reads } = overHttp(() =>
        failing ? Response.json({ error: "Not found" }, { status: 404 }) : live(),
      );
      const reports = reportsOf(root);
      const page = openChat(root);
      try {
        page.say("t1", "Reading the loom thread.");
        page.answered(record("a1", "t1", AT + 1, "The loom, again", GRANT));
        await waitFor(() => expect(page.lines(), "the answered line is drawn").toHaveLength(1));
        await settle();
        expect(reads(), "the panel's first read and the answer's, both refused").toBe(2);
        expect(standing(page, root), "FIRST_FAILED_READ_STILL_DRAWS_NO_LIST").toEqual({
          list: false,
          unconfirmed: false,
          rows: [],
          lines: [LINE_UNKNOWN],
          store: undefined,
        });
        expect(reports.seen, "FIRST_FAILED_READS_REPORT_ONCE").toEqual([REPORT.refused]);
        failing = false;
        page.answered(record("a2", "t1", AT + 2, "Wool for the shroud", GRANT));
        await settle();
        expect(standing(page, root), "FIRST_SUCCESS_DRAWS_THE_GRANT_LIVE").toEqual({
          ...THREADS_LIVE,
          lines: [LINE_LIVE, LINE_LIVE],
        });
        expect(reports.seen, "A_SUCCESS_REPORTS_NOTHING").toEqual([REPORT.refused]);
      } finally {
        reports.stop();
        page.done();
      }
    });

    test("each root counts its own reports: a chat's report in one root suppresses nothing in another", async () => {
      // Neither root ever reads the list successfully, so nothing it reports is let go before the next root opens.
      for (const which of ["the first root", "a second root"]) {
        const { root, reads } = overHttp(HTTP.fail.refused);
        const reports = reportsOf(root);
        const page = openChat(root);
        try {
          page.say("t1", "Reading the loom thread.");
          page.answered(record("a1", "t1", AT + 1, "The loom, again", GRANT));
          await waitFor(() =>
            expect(page.lines(), `the answered line is drawn: ${which}`).toHaveLength(1),
          );
          await settle();
          expect(reads(), `the panel's first read and the answer's, both refused: ${which}`).toBe(
            2,
          );
          expect(reports.seen, `EACH_ROOT_REPORTS_ITS_OWN_FAILURE: ${which}`).toEqual([
            REPORT.refused,
          ]);
        } finally {
          reports.stop();
          page.done();
        }
      }
    });

    for (const { name, open, fail } of TRANSPORTS) {
      test(`${name}: a kind already reported for the chat reports nothing more, another kind reports once, and after a success each reports again`, async () => {
        let next: Failure | "live" = "live";
        const { root, reads } = open(() => (next === "live" ? live() : fail[next]()));
        const reports = reportsOf(root);
        let page: ReturnType<typeof openChat> | undefined;
        try {
          page = openChat(root, { boundary: true });
          await answeredLive(page);
          let line = 1;
          /** One more answered line, whose read answers as `outcome` says: the codes reported so far. */
          const readAs = async (outcome: Failure | "live") => {
            next = outcome;
            const before = reads();
            line += 1;
            page!.answered(record(`a${line}`, "t1", AT + line, "Wool for the shroud", GRANT));
            await settle();
            expect(reads(), `one read for line a${line}: ${name}`).toBe(before + 1);
            return reports.codes();
          };
          const [R, X, U] = [REPORT.refused.code, REPORT.unreadable.code, REPORT.unreachable.code];
          expect(await readAs("refused"), `A_FIRST_FAILURE_REPORTS: ${name}`).toEqual([R]);
          expect(await readAs("refused"), `THE_SAME_KIND_AGAIN_REPORTS_NOTHING: ${name}`).toEqual([
            R,
          ]);
          expect(await readAs("unreachable"), `ANOTHER_KIND_REPORTS_ONCE: ${name}`).toEqual([R, U]);
          expect(await readAs("unreachable"), `THAT_KIND_AGAIN_REPORTS_NOTHING: ${name}`).toEqual([
            R,
            U,
          ]);
          expect(await readAs("unreadable"), `A_THIRD_KIND_REPORTS_ONCE: ${name}`).toEqual([
            R,
            U,
            X,
          ]);
          expect(await readAs("refused"), `THE_FIRST_KIND_STILL_REPORTS_NOTHING: ${name}`).toEqual([
            R,
            U,
            X,
          ]);
          expect(standing(page, root), `THE_LIST_STAYS_UNCONFIRMED: ${name}`).toEqual(
            unconfirmed(7),
          );
          expect(await readAs("live"), `A_SUCCESS_REPORTS_NOTHING: ${name}`).toEqual([R, U, X]);
          expect(standing(page, root).store, `THE_SUCCESS_LISTS_THE_GRANT_LIVE: ${name}`).toEqual(
            THREADS_LIVE.store,
          );
          expect(await readAs("refused"), `AFTER_A_SUCCESS_REFUSED_REPORTS_AGAIN: ${name}`).toEqual(
            [R, U, X, R],
          );
          expect(
            await readAs("unreadable"),
            `AFTER_A_SUCCESS_UNREADABLE_REPORTS_AGAIN: ${name}`,
          ).toEqual([R, U, X, R, X]);
          expect(
            await readAs("unreachable"),
            `AFTER_A_SUCCESS_UNREACHABLE_REPORTS_AGAIN: ${name}`,
          ).toEqual([R, U, X, R, X, U]);
          expect(await readAs("refused"), `AND_ONCE_ONLY: ${name}`).toEqual([R, U, X, R, X, U]);
          expect(fallback(page), `THE_CHAT_STAYS_DRAWN: ${name}`).toBeNull();
        } finally {
          reports.stop();
          if (page) page.done();
          else root.dispose();
        }
      });
    }

    for (const { name, open, fail } of TRANSPORTS) {
      test(`${name}: an older read answered after a newer one reports nothing, failed or successful, and a late success lets no kind report again`, async () => {
        const held: ((outcome: () => unknown) => void)[] = [];
        let holding = false;
        let outcome: () => unknown = live;
        const { root } = open(() =>
          holding
            ? new Promise((resolve, reject) => {
                held.push((answer) => {
                  try {
                    resolve(answer());
                  } catch (error) {
                    reject(error);
                  }
                });
              })
            : outcome(),
        );
        const reports = reportsOf(root);
        let page: ReturnType<typeof openChat> | undefined;
        /** Answers held read `index` with `answer()`, or its throw, and lets it settle. */
        const answerHeld = async (index: number, answer: () => unknown) => {
          held[index]!(answer);
          await settle();
        };
        try {
          page = openChat(root, { boundary: true });
          await answeredLive(page);
          // Two reads, the older then the newer, both held.
          holding = true;
          page.answered(record("a2", "t1", AT + 2, "Wool for the shroud", GRANT));
          page.answered(record("a3", "t1", AT + 3, "The suitors' tally", GRANT));
          await settle();
          expect(held, `two reads are held: ${name}`).toHaveLength(2);
          await answerHeld(1, live);
          expect(standing(page, root), `the newer read lists the grant live: ${name}`).toEqual({
            ...THREADS_LIVE,
            lines: [LINE_LIVE, LINE_LIVE, LINE_LIVE],
          });
          // The older read then fails, as a kind never reported.
          await answerHeld(0, fail.unreachable);
          expect(reports.seen, `A_STALE_FAILURE_REPORTS_NOTHING: ${name}`).toEqual([]);
          expect(standing(page, root), `A_STALE_FAILURE_CHANGES_NOTHING: ${name}`).toEqual({
            ...THREADS_LIVE,
            lines: [LINE_LIVE, LINE_LIVE, LINE_LIVE],
          });

          // Two more: the newer is refused, and the older then succeeds.
          page.answered(record("a4", "t1", AT + 4, "Wool for the shroud", GRANT));
          page.answered(record("a5", "t1", AT + 5, "The suitors' tally", GRANT));
          await settle();
          expect(held, `four reads are held: ${name}`).toHaveLength(4);
          await answerHeld(3, fail.refused);
          expect(reports.seen, `THE_NEWER_FAILURE_REPORTS_ONCE: ${name}`).toEqual([REPORT.refused]);
          await answerHeld(2, live);
          expect(reports.seen, `A_STALE_SUCCESS_REPORTS_NOTHING: ${name}`).toEqual([
            REPORT.refused,
          ]);
          expect(
            standing(page, root),
            `A_STALE_SUCCESS_LEAVES_THE_LIST_UNCONFIRMED: ${name}`,
          ).toEqual(unconfirmed(5));

          // The late success let nothing report again: a refused read reports nothing more, until a read succeeds.
          holding = false;
          outcome = fail.refused;
          page.answered(record("a6", "t1", AT + 6, "Wool for the shroud", GRANT));
          await settle();
          expect(reports.seen, `A_STALE_SUCCESS_LETS_NO_KIND_REPORT_AGAIN: ${name}`).toEqual([
            REPORT.refused,
          ]);
          outcome = live;
          page.answered(record("a7", "t1", AT + 7, "The suitors' tally", GRANT));
          await settle();
          outcome = fail.refused;
          page.answered(record("a8", "t1", AT + 8, "Wool for the shroud", GRANT));
          await settle();
          expect(reports.seen, `A_LATEST_SUCCESS_DOES: ${name}`).toEqual([
            REPORT.refused,
            REPORT.refused,
          ]);
        } finally {
          reports.stop();
          if (page) page.done();
          else root.dispose();
        }
      });
    }

    for (const { name, open, fail } of TRANSPORTS) {
      test(`${name}: two chats are counted apart, and one chat's success lets only its own kinds report again`, async () => {
        let outcome: Failure | "live" = "live";
        const { root, reads } = open(() => (outcome === "live" ? live() : fail[outcome]()));
        const reports = reportsOf(root);
        let page: ReturnType<typeof openChat> | undefined;
        /**
         * Opens `sessionId` with its list read answered as `as` says, and waits for that read to settle. The list is
         * drawn only in a chat with a message, so a chat opened for the first time is given one finished turn.
         */
        const openAs = async (sessionId: string, as: Failure | "live") => {
          outcome = as;
          const before = reads();
          act(() => {
            const chat = root.stores.chat.getState();
            if (!chat.buffers[sessionId]) chat.setMessages(sessionId, []);
            chat.setActiveSession(sessionId);
          });
          if (root.stores.chat.getState().buffers[sessionId]!.messages.length === 0) {
            act(() => {
              page!.socket.deliver({
                type: "text_delta",
                text: "Counting the swine.",
                sessionId,
                turnId: "s1",
              });
              root.connection.flushChatDeltas();
            });
            act(() =>
              page!.socket.deliver({
                type: "result",
                sessionId,
                turnId: "s1",
                costUsd: 0,
                durationMs: 1,
                numTurns: 1,
                isError: false,
              }),
            );
          }
          await waitFor(() => expect(reads(), `${sessionId} is read`).toBeGreaterThan(before));
          await settle();
          return reports.codes().length;
        };
        try {
          page = openChat(root, { boundary: true });
          await answeredLive(page);
          outcome = "refused";
          page.answered(record("a2", "t1", AT + 2, "Wool for the shroud", GRANT));
          await settle();
          expect(reports.codes(), `THE_FIRST_CHAT_REPORTS: ${name}`).toEqual([REPORT.refused.code]);
          expect(await openAs(OTHER, "refused"), `THE_OTHER_CHAT_IS_COUNTED_APART: ${name}`).toBe(
            2,
          );
          expect(
            await openAs(SESSION, "refused"),
            `THE_FIRST_CHAT_STILL_REPORTS_NOTHING_MORE: ${name}`,
          ).toBe(2);
          expect(await openAs(OTHER, "live"), `THE_OTHER_CHAT_SUCCEEDS: ${name}`).toBe(2);
          expect(
            await openAs(SESSION, "refused"),
            `ANOTHER_CHATS_SUCCESS_LETS_NOTHING_REPORT_HERE: ${name}`,
          ).toBe(2);
          expect(
            await openAs(OTHER, "refused"),
            `THE_OTHER_CHAT_REPORTS_AGAIN_AFTER_ITS_OWN_SUCCESS: ${name}`,
          ).toBe(3);
          expect(reports.codes(), `every report is refused: ${name}`).toEqual([
            REPORT.refused.code,
            REPORT.refused.code,
            REPORT.refused.code,
          ]);
        } finally {
          reports.stop();
          if (page) page.done();
          else root.dispose();
        }
      });
    }

    for (const { name, open, fail } of TRANSPORTS) {
      for (const failure of KINDS) {
        test(`${name}: when a read fails as ${failure}, a report that throws still leaves the list unconfirmed, and is not tried again`, async () => {
          let failing = false;
          const { root } = open(() => (failing ? fail[failure]() : live()));
          const report = root.stores.connection.getState().reportError;
          const tried: string[] = [];
          root.stores.connection.setState({
            reportError: (code) => {
              tried.push(code);
              throw new Error("The herald has lost his voice.");
            },
          });
          let page: ReturnType<typeof openChat> | undefined;
          try {
            page = openChat(root, { boundary: true });
            await answeredLive(page);
            expect(tried, `nothing is reported while the list reads: ${name}, ${failure}`).toEqual(
              [],
            );
            failing = true;
            page.answered(record("a2", "t1", AT + 2, "Wool for the shroud", GRANT));
            await settle();
            expect(tried, `THE_REPORT_IS_TRIED_ONCE: ${name}, ${failure}`).toEqual([
              REPORT[failure].code,
            ]);
            expect(
              standing(page, root),
              `A_THROWING_REPORT_STILL_LEAVES_THE_LIST_UNCONFIRMED: ${name}, ${failure}`,
            ).toEqual(unconfirmed(2));
            expect(
              fallback(page),
              `A_THROWING_REPORT_LEAVES_THE_CHAT_DRAWN: ${name}, ${failure}`,
            ).toBeNull();
            page.answered(record("a3", "t1", AT + 3, "The suitors' tally", GRANT));
            await settle();
            expect(tried, `A_REPORT_THAT_THREW_IS_NOT_TRIED_AGAIN: ${name}, ${failure}`).toEqual([
              REPORT[failure].code,
            ]);
            expect(
              standing(page, root),
              `THE_NEXT_FAILED_READ_LEAVES_IT_UNCONFIRMED: ${name}, ${failure}`,
            ).toEqual(unconfirmed(3));
          } finally {
            root.stores.connection.setState({ reportError: report });
            if (page) page.done();
            else root.dispose();
          }
        });
      }
    }
  });

  describe("a failed End reports its kind on every press (#5424)", () => {
    const KINDS: Failure[] = ["refused", "unreadable", "unreachable"];
    // Each kind's code and words, spelled out: a kind reported under another's code or words fails here.
    const END_REPORT: Record<Failure, { code: string; message: string }> = {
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
    const live = () => ({ grants: [threads()] });
    const fallback = (page: ReturnType<typeof openChat>) =>
      page.view.container.querySelector("[data-page-fallback]")?.textContent ?? null;
    /** The threads grant listed but unconfirmed, with no End on its way, and `lines` answered lines. */
    const unconfirmed = (lines: number): Standing => ({
      list: true,
      unconfirmed: true,
      rows: [{ id: "grant-threads", state: "unverified", end: [] }],
      lines: Array.from({ length: lines }, () => LINE_UNKNOWN),
      store: { verified: false, grants: ["grant-threads"], ending: [], ended: [] },
    });
    const ENDED = {
      list: true,
      unconfirmed: false,
      rows: [{ id: "grant-threads", state: "ended", end: [] }],
      lines: [LINE_ENDED],
      store: { verified: true, grants: [], ending: [], ended: ["grant-threads"] },
    };
    /** The threads grant with its End still on its way: no End to press on the list or the line. */
    const ENDING = {
      list: true,
      unconfirmed: false,
      rows: [{ id: "grant-threads", state: "ending", end: ["disabled"] }],
      lines: [{ by: "grant", end: ["disabled"], ended: false }],
      store: { verified: true, grants: ["grant-threads"], ending: ["grant-threads"], ended: [] },
    };

    type Control = "line" | "list";
    const CONTROLS: Control[] = ["line", "list"];
    /** The threads grant's End, on its first answered line or on its row in the list. */
    const endOn = (page: ReturnType<typeof openChat>, control: Control) =>
      within(control === "line" ? page.lines()[0]! : row(page, "grant-threads")!).getByRole(
        "button",
        { name: END },
      );

    /**
     * Every report the root's connection store takes, as `reportsOf` records them, and the grants the store
     * still held as ending at the moment of each: a report made before the grant is back to live shows it there.
     */
    function endReportsOf(root: ReturnType<typeof createBrainUiRoot>) {
      const reports = reportsOf(root);
      const endingAtEach: string[][] = [];
      const stop = root.stores.connection.subscribe((state, prev) => {
        if (state.lastError && state.lastError !== prev.lastError)
          endingAtEach.push([...(grantsStore(root)?.ending ?? [])]);
      });
      return {
        ...reports,
        endingAtEach,
        stop: () => {
          stop();
          reports.stop();
        },
      };
    }

    /** An End held until the test answers it with `answer()`, or rejects it with what `answer()` throws. */
    function heldEnds() {
      const held: ((answer: () => unknown) => void)[] = [];
      const end = () =>
        new Promise((resolve, reject) => {
          held.push((answer) => {
            try {
              resolve(answer());
            } catch (error) {
              reject(error);
            }
          });
        });
      return { held, end };
    }

    /** A rejection reason this client cannot examine: asking what it is throws. */
    const unexaminable = () =>
      new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error("The loom ledger cannot be read");
          },
        },
      );
    /** An error whose name throws as it is read. */
    const namelessError = () =>
      Object.defineProperty(new Error("The loom ledger is locked."), "name", {
        get() {
          throw new Error("The loom ledger cannot be read");
        },
      });

    /** How an End fails each kind of way, for one way of sending it. Each also fails a list read as that kind. */
    type Transport = {
      name: string;
      open: (answer: () => unknown, end?: () => unknown) => Opened;
      fail: Record<Failure, () => unknown>;
    };
    const TRANSPORTS: Transport[] = [
      {
        name: "over HTTP",
        open: overHttp,
        fail: {
          refused: () =>
            Response.json(
              { error: "Google read grant storage is temporarily unavailable." },
              { status: 503 },
            ),
          unreadable: () => cutOff('{"ended":'),
          unreachable: () => {
            throw new TypeError("Failed to fetch");
          },
        },
      },
      {
        name: "through an api passed to the root",
        open: throughAnInjectedApi,
        fail: {
          refused: () => {
            throw new ApiRequestError("Not the Google owner.", 403);
          },
          unreadable: () => {
            throw new SyntaxError("The loom ledger's answer ends mid-word.");
          },
          unreachable: () => {
            throw new TypeError("Failed to fetch");
          },
        },
      },
    ];

    /** A real proxy's timeout page: `.json()` rejects on it, as on `proxyPage`. */
    const gatewayTimeout = () =>
      new Response("<html><title>504 Gateway Timeout</title></html>", {
        status: 504,
        headers: { "Content-Type": "text/html" },
      });
    /**
     * An error that names itself `ApiRequestError` with a status of 403 the first time it is read, and that throws
     * when it is read again. The root's own check for a 401 (`createBrainUiRoot`, `root.ts`) reads it first, so
     * only the End's own read of it throws.
     */
    const unreadableStatus = () => {
      let reads = 0;
      return Object.defineProperty(
        Object.assign(new Error("The loom ledger is locked."), { name: "ApiRequestError" }),
        "status",
        {
          get() {
            reads += 1;
            if (reads > 1) throw new Error("The loom ledger cannot be read");
            return 403;
          },
        },
      );
    };

    // Every shape of failed End this client can meet, the kind it is reported as, and whether it leaves the End in
    // doubt. What a 2xx End decodes to is not checked (#5395's C3), so only a body that cannot be decoded is
    // unreadable. A 401 ends sign-in: the root's request wrapper (`createRoot`, `root.ts`) expires it before the
    // End settles, and an End whose sign-in ended while it was on its way writes nothing, neither a report nor a
    // view of the earlier chat, and stays on its way (#5936); its kind is null. An End cancelled while sign-in stays
    // current is a failure like any other, one this client cannot place. An End is in doubt when it may have
    // reached the host, and the host may have ended the grant: its answer could not be read or never arrived
    // (#5439), or its status is not a 4xx (#5454). A 5xx can come from a proxy that gave up waiting while the host
    // ended the grant, and the client cannot tell it from the host's own. Only a 4xx says the End was turned away.
    const END_SHAPES: {
      shape: string;
      failure: Failure | null;
      inDoubt: boolean;
      open: Transport["open"];
      fail: () => unknown;
    }[] = [
      {
        shape: "over HTTP, a 503 with the host's own error",
        failure: "refused",
        inDoubt: true,
        open: overHttp,
        fail: TRANSPORTS[0]!.fail.refused,
      },
      {
        shape: "over HTTP, a 500 with the host's own error",
        failure: "refused",
        inDoubt: true,
        open: overHttp,
        fail: () => Response.json({ error: "The loom ledger tore mid-entry." }, { status: 500 }),
      },
      {
        shape: "over HTTP, a 403 for someone who is not the Google owner",
        failure: "refused",
        inDoubt: false,
        open: overHttp,
        fail: () =>
          Response.json({ error: "Google read grants require owner access." }, { status: 403 }),
      },
      {
        shape: "over HTTP, a 404 for a chat that is not theirs",
        failure: "refused",
        inDoubt: false,
        open: overHttp,
        fail: () => Response.json({ error: "Session unavailable." }, { status: 404 }),
      },
      {
        shape: "over HTTP, a 401",
        failure: null,
        inDoubt: false,
        open: overHttp,
        fail: () => Response.json({ error: "Sign in again." }, { status: 401 }),
      },
      {
        shape: "over HTTP, a 400 for a body the host cannot read",
        failure: "refused",
        inDoubt: false,
        open: overHttp,
        fail: () => Response.json({ error: "Expected { id }." }, { status: 400 }),
      },
      {
        shape: "over HTTP, a 409",
        failure: "refused",
        inDoubt: false,
        open: overHttp,
        fail: () => Response.json({ error: "The loom ledger is being rewoven." }, { status: 409 }),
      },
      {
        shape: "over HTTP, a 499, the highest 4xx",
        failure: "refused",
        inDoubt: false,
        open: overHttp,
        fail: () => Response.json({ error: "The herald left before the answer." }, { status: 499 }),
      },
      {
        shape: "over HTTP, a proxy's 502 page that cannot be decoded",
        failure: "refused",
        inDoubt: true,
        open: overHttp,
        fail: proxyPage,
      },
      {
        shape: "over HTTP, a proxy's 504 page that cannot be decoded",
        failure: "refused",
        inDoubt: true,
        open: overHttp,
        fail: gatewayTimeout,
      },
      {
        shape: "over HTTP, a 2xx body cut off",
        failure: "unreadable",
        inDoubt: true,
        open: overHttp,
        fail: TRANSPORTS[0]!.fail.unreadable,
      },
      {
        shape: "over HTTP, a request the network rejects",
        failure: "unreachable",
        inDoubt: true,
        open: overHttp,
        fail: TRANSPORTS[0]!.fail.unreachable,
      },
      {
        shape: "over HTTP, a request cancelled",
        failure: "unreachable",
        inDoubt: true,
        open: overHttp,
        fail: () => {
          throw new DOMException("Sign in again", "AbortError");
        },
      },
      // A root passes a transport's rejection on as it is: an embedder's `request` can reject with anything.
      {
        shape: "over HTTP, a transport rejection that is not an error",
        failure: "unreachable",
        inDoubt: true,
        open: overHttp,
        fail: () => Promise.reject("The loom ledger is locked."),
      },
      {
        shape: "over HTTP, a transport rejection that throws as it is examined",
        failure: "unreachable",
        inDoubt: true,
        open: overHttp,
        fail: () => Promise.reject(unexaminable()),
      },
      {
        shape: "over HTTP, a transport rejection whose name throws as it is read",
        failure: "unreachable",
        inDoubt: true,
        open: overHttp,
        fail: () => Promise.reject(namelessError()),
      },
      {
        shape: "through an api passed to the root, a rejection with an error status",
        failure: "refused",
        inDoubt: false,
        open: throughAnInjectedApi,
        fail: TRANSPORTS[1]!.fail.refused,
      },
      {
        shape: "through an api passed to the root, a 401",
        failure: null,
        inDoubt: false,
        open: throughAnInjectedApi,
        fail: () => {
          throw new ApiRequestError("Sign in again.", 401);
        },
      },
      {
        shape: "through an api passed to the root, an Error named ApiRequestError with a status",
        failure: "refused",
        inDoubt: false,
        open: throughAnInjectedApi,
        fail: () => {
          throw Object.assign(new Error("Not the Google owner."), {
            name: "ApiRequestError",
            status: 403,
          });
        },
      },
      {
        shape: "through an api passed to the root, a 500",
        failure: "refused",
        inDoubt: true,
        open: throughAnInjectedApi,
        fail: () => {
          throw new ApiRequestError("The loom ledger tore mid-entry.", 500);
        },
      },
      {
        shape: "through an api passed to the root, a 499, the highest 4xx",
        failure: "refused",
        inDoubt: false,
        open: throughAnInjectedApi,
        fail: () => {
          throw new ApiRequestError("The herald left before the answer.", 499);
        },
      },
      // A status this client cannot place says nothing about whether the host acted: one below the 4xx, one that
      // is not a number, and one that cannot be read.
      {
        shape: "through an api passed to the root, a 399",
        failure: "refused",
        inDoubt: true,
        open: throughAnInjectedApi,
        fail: () => {
          throw new ApiRequestError("The loom ledger moved.", 399);
        },
      },
      {
        shape:
          "through an api passed to the root, an Error named ApiRequestError whose status is the text 404",
        failure: "refused",
        inDoubt: true,
        open: throughAnInjectedApi,
        fail: () => {
          throw Object.assign(new Error("Session unavailable."), {
            name: "ApiRequestError",
            status: "404",
          });
        },
      },
      {
        shape:
          "through an api passed to the root, an Error named ApiRequestError whose status throws when read again",
        failure: "refused",
        inDoubt: true,
        open: throughAnInjectedApi,
        fail: () => {
          throw unreadableStatus();
        },
      },
      {
        shape: "through an api passed to the root, a SyntaxError",
        failure: "unreadable",
        inDoubt: true,
        open: throughAnInjectedApi,
        fail: TRANSPORTS[1]!.fail.unreadable,
      },
      {
        shape: "through an api passed to the root, an End cancelled",
        failure: "unreachable",
        inDoubt: true,
        open: throughAnInjectedApi,
        fail: () => {
          throw new DOMException("Account context changed", "AbortError");
        },
      },
      {
        shape: "through an api passed to the root, a rejection the network gives",
        failure: "unreachable",
        inDoubt: true,
        open: throughAnInjectedApi,
        fail: TRANSPORTS[1]!.fail.unreachable,
      },
      {
        shape: "through an api passed to the root, a rejection this client cannot place",
        failure: "unreachable",
        inDoubt: true,
        open: throughAnInjectedApi,
        fail: () => {
          throw new Error("The loom ledger is locked.");
        },
      },
      {
        shape: "through an api passed to the root, a rejection that is not an error",
        failure: "unreachable",
        inDoubt: true,
        open: throughAnInjectedApi,
        fail: () => Promise.reject("The loom ledger is locked."),
      },
    ];
    for (const { shape, failure, inDoubt, open, fail } of END_SHAPES) {
      for (const control of CONTROLS) {
        const outcome =
          failure === null
            ? "ends sign-in, and writes nothing: no report, and the End is still on its way"
            : `reports ${failure} once, after the grant is back to live with its End ready`;
        test(`the ${control}'s End, failed ${shape}, ${outcome}`, async () => {
          const { root, reads, ends } = open(live, fail);
          const reports = endReportsOf(root);
          let page: ReturnType<typeof openChat> | undefined;
          try {
            page = openChat(root, { boundary: true });
            await answeredLive(page);
            expect(
              standing(page, root),
              `the grant is listed live, its End ready on the list and the line: ${shape}, ${control}`,
            ).toEqual(THREADS_LIVE);
            const before = reads();
            fireEvent.click(endOn(page, control));
            expect(ends(), `ONE_END_PER_PRESS: ${shape}, ${control}`).toBe(1);
            await settle();
            if (failure === null) {
              // No gate is drawn here, so nothing drops the account's payloads: the End the chat marked as on its
              // way is still marked so.
              expect(
                root.authLock.state.getState().phase,
                `AN_END_ANSWERED_401_ENDS_SIGN_IN: ${shape}, ${control}`,
              ).toBe("locked");
              expect(
                reports.seen,
                `AN_END_WHOSE_SIGN_IN_ENDED_REPORTS_NOTHING: ${shape}, ${control}`,
              ).toEqual([]);
              expect(
                root.stores.connection.getState().lastError,
                `AN_END_WHOSE_SIGN_IN_ENDED_LEAVES_NO_LAST_ERROR: ${shape}, ${control}`,
              ).toBeNull();
              expect(
                standing(page, root),
                `AN_END_WHOSE_SIGN_IN_ENDED_IS_STILL_ON_ITS_WAY: ${shape}, ${control}`,
              ).toEqual(ENDING);
            } else {
              expect(
                reports.seen,
                `A_FAILED_END_REPORTS_ITS_KIND_ONCE: ${shape}, ${control}`,
              ).toEqual([END_REPORT[failure]]);
              expect(
                root.stores.connection.getState().lastError,
                `THE_REPORT_IS_THE_STORES_LAST_ERROR: ${shape}, ${control}`,
              ).toMatchObject(END_REPORT[failure]);
              expect(
                reports.endingAtEach,
                `THE_REPORT_COMES_AFTER_THE_GRANT_IS_BACK_TO_LIVE: ${shape}, ${control}`,
              ).toEqual([[]]);
              expect(
                standing(page, root),
                `A_FAILED_END_STILL_LEAVES_THE_GRANT_LIVE_AND_ITS_END_READY: ${shape}, ${control}`,
              ).toEqual(THREADS_LIVE);
            }
            // An End in doubt reads the list once, and here it lists the grant still held (#5439, #5454); an End
            // turned away with a 4xx, or whose sign-in ended, reads nothing.
            if (inDoubt)
              expect(reads(), `A_LOST_END_READS_THE_LIST_ONCE: ${shape}, ${control}`).toBe(
                before + 1,
              );
            else expect(reads(), `A_REFUSED_END_READS_NOTHING: ${shape}, ${control}`).toBe(before);
            expect(ends(), `A_FAILED_END_SENDS_NOTHING_MORE: ${shape}, ${control}`).toBe(1);
            expect(
              fallback(page),
              `A_FAILED_END_LEAVES_THE_CHAT_DRAWN: ${shape}, ${control}`,
            ).toBeNull();
          } finally {
            reports.stop();
            if (page) page.done();
            else root.dispose();
          }
        });
      }
    }

    for (const { name, open, fail } of TRANSPORTS) {
      for (const failure of KINDS) {
        test(`${name}: two failed Ends of kind ${failure} report twice, and a press while the first is on its way sends and reports nothing`, async () => {
          const { held, end } = heldEnds();
          let holding = true;
          const { root, ends } = open(live, () => (holding ? end() : fail[failure]()));
          const reports = endReportsOf(root);
          let page: ReturnType<typeof openChat> | undefined;
          try {
            page = openChat(root, { boundary: true });
            await answeredLive(page);
            // Two presses in one batch: the second comes before the page draws the End as on its way.
            act(() => {
              const at = endOn(page!, "list");
              at.click();
              at.click();
            });
            expect(ends(), `TWO_PRESSES_IN_ONE_BATCH_SEND_ONE_END: ${name}, ${failure}`).toBe(1);
            // The End is drawn on its way on the list and the line: a press on either sends nothing.
            fireEvent.click(endOn(page, "line"));
            fireEvent.click(endOn(page, "list"));
            await settle();
            expect(
              ends(),
              `A_PRESS_WHILE_THE_END_IS_ON_ITS_WAY_SENDS_NOTHING: ${name}, ${failure}`,
            ).toBe(1);
            expect(
              reports.seen,
              `A_PRESS_WHILE_THE_END_IS_ON_ITS_WAY_REPORTS_NOTHING: ${name}, ${failure}`,
            ).toEqual([]);
            expect(held, `one End is held: ${name}, ${failure}`).toHaveLength(1);
            held[0]!(fail[failure]);
            await settle();
            expect(reports.seen, `THE_FIRST_FAILED_END_REPORTS_ONCE: ${name}, ${failure}`).toEqual([
              END_REPORT[failure],
            ]);
            expect(
              standing(page, root),
              `THE_FIRST_FAILED_END_LEAVES_THE_GRANT_LIVE: ${name}, ${failure}`,
            ).toEqual(THREADS_LIVE);
            holding = false;
            fireEvent.click(endOn(page, "line"));
            expect(ends(), `THE_NEXT_PRESS_SENDS_ONE_MORE_END: ${name}, ${failure}`).toBe(2);
            await settle();
            expect(
              reports.seen,
              `THE_SAME_KIND_REPORTS_AGAIN_ON_THE_NEXT_PRESS: ${name}, ${failure}`,
            ).toEqual([END_REPORT[failure], END_REPORT[failure]]);
            expect(
              reports.endingAtEach,
              `EACH_REPORT_COMES_AFTER_THE_GRANT_IS_BACK_TO_LIVE: ${name}, ${failure}`,
            ).toEqual([[], []]);
            expect(
              standing(page, root),
              `THE_SECOND_FAILED_END_LEAVES_THE_GRANT_LIVE: ${name}, ${failure}`,
            ).toEqual(THREADS_LIVE);
            expect(fallback(page), `THE_CHAT_STAYS_DRAWN: ${name}, ${failure}`).toBeNull();
          } finally {
            reports.stop();
            if (page) page.done();
            else root.dispose();
          }
        });
      }
    }

    // `ended: false` is a grant that had already lapsed: an End that succeeds all the same.
    for (const { name, open } of TRANSPORTS) {
      for (const control of CONTROLS) {
        for (const answered of [true, false]) {
          test(`${name}: the ${control}'s End answered ended: ${answered} reports nothing, and the grant ends`, async () => {
            let posted = false;
            const { root, reads, ends } = open(
              () => ({ grants: posted ? [] : [threads()] }),
              () => {
                posted = true;
                return { ended: answered };
              },
            );
            const reports = endReportsOf(root);
            let page: ReturnType<typeof openChat> | undefined;
            try {
              page = openChat(root, { boundary: true });
              await answeredLive(page);
              const before = reads();
              fireEvent.click(endOn(page, control));
              await settle();
              expect(ends(), `ONE_END_IS_SENT: ${name}, ${control}, ${answered}`).toBe(1);
              expect(reads(), `THE_END_READS_THE_LIST_ONCE: ${name}, ${control}, ${answered}`).toBe(
                before + 1,
              );
              expect(
                standing(page, root),
                `THE_GRANT_ENDS: ${name}, ${control}, ${answered}`,
              ).toEqual(ENDED);
              expect(
                reports.seen,
                `A_SUCCESSFUL_END_REPORTS_NOTHING: ${name}, ${control}, ${answered}`,
              ).toEqual([]);
            } finally {
              reports.stop();
              if (page) page.done();
              else root.dispose();
            }
          });
        }
      }
    }

    for (const { name, open, fail } of TRANSPORTS) {
      test(`${name}: an End that succeeds while a refused list read is reported lets it report nothing more`, async () => {
        const { held, end } = heldEnds();
        let list: Failure | "live" = "live";
        const { root } = open(() => (list === "live" ? live() : fail[list]()), end);
        const reports = endReportsOf(root);
        let page: ReturnType<typeof openChat> | undefined;
        try {
          page = openChat(root, { boundary: true });
          await answeredLive(page);
          fireEvent.click(endOn(page, "list"));
          // While the End is on its way, a read for a new line is refused, and reported.
          list = "refused";
          page.answered(record("a2", "t1", AT + 2, "Wool for the shroud", GRANT));
          await settle();
          expect(reports.seen, `THE_LIST_REPORTS_ITS_REFUSAL: ${name}`).toEqual([REPORT.refused]);
          // The End succeeds, and the read after it is refused again.
          held[0]!(() => ({ ended: true }));
          await settle();
          expect(grantsStore(root), `THE_GRANT_ENDS: ${name}`).toEqual({
            verified: false,
            grants: [],
            ending: [],
            ended: ["grant-threads"],
          });
          expect(
            reports.seen,
            `A_SUCCESSFUL_END_LETS_NO_REPORTED_LIST_FAILURE_REPORT_AGAIN: ${name}`,
          ).toEqual([REPORT.refused]);
        } finally {
          reports.stop();
          if (page) page.done();
          else root.dispose();
        }
      });
    }

    for (const { name, open, fail } of TRANSPORTS) {
      for (const failure of KINDS) {
        test(`${name}: when an End fails as ${failure}, a report that throws still puts the grant back to live, and the next failed press tries again`, async () => {
          const { root, ends } = open(live, fail[failure]);
          const report = root.stores.connection.getState().reportError;
          const tried: string[] = [];
          root.stores.connection.setState({
            reportError: (code) => {
              tried.push(code);
              throw new Error("The herald has lost his voice.");
            },
          });
          let page: ReturnType<typeof openChat> | undefined;
          try {
            page = openChat(root, { boundary: true });
            await answeredLive(page);
            fireEvent.click(endOn(page, "list"));
            await settle();
            expect(tried, `THE_REPORT_IS_TRIED_ONCE: ${name}, ${failure}`).toEqual([
              END_REPORT[failure].code,
            ]);
            expect(
              standing(page, root),
              `A_THROWING_REPORT_STILL_LEAVES_THE_GRANT_LIVE_AND_ITS_END_READY: ${name}, ${failure}`,
            ).toEqual(THREADS_LIVE);
            expect(
              fallback(page),
              `A_THROWING_REPORT_LEAVES_THE_CHAT_DRAWN: ${name}, ${failure}`,
            ).toBeNull();
            fireEvent.click(endOn(page, "line"));
            await settle();
            expect(ends(), `THE_NEXT_PRESS_SENDS_ONE_MORE_END: ${name}, ${failure}`).toBe(2);
            expect(
              tried,
              `THE_NEXT_FAILED_PRESS_TRIES_THE_REPORT_AGAIN: ${name}, ${failure}`,
            ).toEqual([END_REPORT[failure].code, END_REPORT[failure].code]);
            expect(
              standing(page, root),
              `THE_NEXT_FAILED_END_LEAVES_THE_GRANT_LIVE: ${name}, ${failure}`,
            ).toEqual(THREADS_LIVE);
          } finally {
            root.stores.connection.setState({ reportError: report });
            if (page) page.done();
            else root.dispose();
          }
        });
      }
    }

    for (const { name, open, fail } of TRANSPORTS) {
      test(`${name}: a failed End neither adds to nor clears the list's reports: a reported list failure stays quiet, and an unreported one still reports`, async () => {
        const { held, end } = heldEnds();
        let list: Failure | "live" = "live";
        const { root, reads } = open(() => (list === "live" ? live() : fail[list]()), end);
        const reports = endReportsOf(root);
        let page: ReturnType<typeof openChat> | undefined;
        let line = 1;
        /** One more answered line, whose read answers as `outcome` says: the codes reported so far. */
        const readAs = async (outcome: Failure | "live") => {
          list = outcome;
          const before = reads();
          line += 1;
          page!.answered(record(`a${line}`, "t1", AT + line, "Wool for the shroud", GRANT));
          await settle();
          expect(reads(), `one read for line a${line}: ${name}`).toBe(before + 1);
          return reports.codes();
        };
        try {
          page = openChat(root, { boundary: true });
          await answeredLive(page);
          // The End is pressed while the list reads live; while it is on its way a read is refused, and reported.
          fireEvent.click(endOn(page, "list"));
          const [LR, LU, EU] = [
            REPORT.refused.code,
            REPORT.unreachable.code,
            END_REPORT.unreachable.code,
          ];
          expect(await readAs("refused"), `THE_LIST_REPORTS_ITS_REFUSAL: ${name}`).toEqual([LR]);
          // The End then fails as unreachable: it reports its own code, and the list's reports are as they were.
          held[0]!(fail.unreachable);
          await settle();
          expect(reports.codes(), `THE_FAILED_END_REPORTS_ITS_OWN_KIND: ${name}`).toEqual([LR, EU]);
          expect(
            standing(page, root),
            `THE_FAILED_END_LEAVES_THE_LIST_UNCONFIRMED: ${name}`,
          ).toEqual(unconfirmed(2));
          expect(
            await readAs("refused"),
            `A_REPORTED_LIST_FAILURE_STAYS_QUIET_AFTER_A_FAILED_END: ${name}`,
          ).toEqual([LR, EU]);
          expect(
            await readAs("unreachable"),
            `AN_UNREPORTED_LIST_FAILURE_OF_THE_ENDS_KIND_STILL_REPORTS: ${name}`,
          ).toEqual([LR, EU, LU]);
          expect(await readAs("live"), `A_SUCCESS_REPORTS_NOTHING: ${name}`).toEqual([LR, EU, LU]);
          expect(standing(page, root), `THE_GRANT_IS_LIVE_AGAIN: ${name}`).toEqual({
            ...THREADS_LIVE,
            lines: Array.from({ length: 5 }, () => LINE_LIVE),
          });
        } finally {
          reports.stop();
          if (page) page.done();
          else root.dispose();
        }
      });
    }

    describe("an End that may have reached the host reads the list again (#5439, #5454)", () => {
      // An unreadable or unreachable End, or one answered with a status that is not a 4xx, may have reached the
      // host, which may have ended the grant: only its answer was lost. An End turned away with a 4xx did not end it.
      const LOST: Failure[] = ["unreadable", "unreachable"];
      // An End whose sign-in ended is never in doubt: it writes nothing, so it reads nothing either.
      const LOST_SHAPES = END_SHAPES.filter(
        (s): s is (typeof END_SHAPES)[number] & { failure: Failure } =>
          s.inDoubt && s.failure !== null,
      );
      const REFUSED_SHAPES = END_SHAPES.filter((s) => !s.inDoubt);

      /**
       * List reads that answer `live()` until `hold()`; after it, each read waits until the test answers it
       * with `answer()`, or rejects it with what `answer()` throws.
       */
      function heldReads() {
        const held: ((answer: () => unknown) => void)[] = [];
        let holding = false;
        const read = () =>
          holding
            ? new Promise((resolve, reject) => {
                held.push((answer) => {
                  try {
                    resolve(answer());
                  } catch (error) {
                    reject(error);
                  }
                });
              })
            : live();
        return {
          held,
          read,
          hold: () => {
            holding = true;
          },
        };
      }

      for (const { shape, failure, open, fail } of LOST_SHAPES) {
        for (const control of CONTROLS) {
          test(`the ${control}'s End, failed ${shape}, reads the list once, offers no End and shows nothing live until it answers, then shows what it answers`, async () => {
            const rereads = heldReads();
            const { root, reads, ends } = open(rereads.read, fail);
            const reports = endReportsOf(root);
            const label = `${shape}, ${control}`;
            let page: ReturnType<typeof openChat> | undefined;
            /** Presses the End for the `press`th time, lets it fail, and checks the grant while the list is read again. */
            const pressWhileReadsWait = async (press: number) => {
              const before = reads();
              fireEvent.click(endOn(page!, control));
              expect(ends(), `ONE_END_PER_PRESS: press ${press}, ${label}`).toBe(press);
              await settle();
              expect(reads(), `A_LOST_END_READS_THE_LIST_ONCE: press ${press}, ${label}`).toBe(
                before + 1,
              );
              expect(
                reports.seen,
                `A_LOST_END_REPORTS_ITS_KIND_ON_EVERY_PRESS: press ${press}, ${label}`,
              ).toEqual(Array.from({ length: press }, () => END_REPORT[failure]));
              const waiting = standing(page!, root);
              expect(
                {
                  row: waiting.rows[0]?.state,
                  unconfirmed: waiting.unconfirmed,
                  verified: waiting.store?.verified,
                },
                `NOT_LIVE_UNTIL_THE_READ_ANSWERS: press ${press}, ${label}`,
              ).toEqual({ row: "unverified", unconfirmed: true, verified: false });
              expect(
                { row: waiting.rows[0]?.end, line: waiting.lines[0]?.end },
                `NO_END_UNTIL_THE_READ_ANSWERS: press ${press}, ${label}`,
              ).toEqual({ row: [], line: [] });
              expect(waiting, `DRAWN_AS_A_FAILED_READ_LEAVES_IT: press ${press}, ${label}`).toEqual(
                unconfirmed(1),
              );
              expect(rereads.held, `the read is held: press ${press}, ${label}`).toHaveLength(
                press,
              );
            };
            try {
              page = openChat(root, { boundary: true });
              await answeredLive(page);
              expect(
                standing(page, root),
                `the grant is listed live, its End ready on the list and the line: ${label}`,
              ).toEqual(THREADS_LIVE);
              const before = reads();
              rereads.hold();
              // The first End never reached the host: the list still names the grant.
              await pressWhileReadsWait(1);
              rereads.held[0]!(live);
              await settle();
              expect(
                standing(page, root),
                `A_GRANT_THE_HOST_STILL_HOLDS_IS_LIVE_WITH_ITS_END_READY: ${label}`,
              ).toEqual(THREADS_LIVE);
              // The second End reached the host, and only its answer was lost: the list names the grant no more.
              await pressWhileReadsWait(2);
              rereads.held[1]!(() => ({ grants: [] }));
              await settle();
              expect(
                standing(page, root),
                `A_GRANT_THE_HOST_NO_LONGER_HOLDS_IS_ENDED: ${label}`,
              ).toEqual(ENDED);
              expect(reads(), `ONE_READ_PER_LOST_END: ${label}`).toBe(before + 2);
              expect(ends(), `ONE_END_PER_PRESS_IN_ALL: ${label}`).toBe(2);
              expect(reports.seen, `THE_READS_REPORT_NOTHING: ${label}`).toEqual([
                END_REPORT[failure],
                END_REPORT[failure],
              ]);
              expect(fallback(page), `THE_CHAT_STAYS_DRAWN: ${label}`).toBeNull();
            } finally {
              reports.stop();
              if (page) page.done();
              else root.dispose();
            }
          });
        }
      }

      for (const { shape, failure, open, fail } of REFUSED_SHAPES) {
        for (const control of CONTROLS) {
          const outcome =
            failure === null
              ? "ends sign-in with the End still on its way and nothing reported"
              : "the grant is live with its End ready at once";
          test(`the ${control}'s End, refused ${shape}, reads nothing, and ${outcome}`, async () => {
            const rereads = heldReads();
            const { root, reads, ends } = open(rereads.read, fail);
            const reports = endReportsOf(root);
            const label = `${shape}, ${control}`;
            let page: ReturnType<typeof openChat> | undefined;
            try {
              page = openChat(root, { boundary: true });
              await answeredLive(page);
              const before = reads();
              // A read sent now would wait, and the grant would wait unconfirmed with it.
              rereads.hold();
              fireEvent.click(endOn(page, control));
              expect(ends(), `ONE_END_PER_PRESS: ${label}`).toBe(1);
              await settle();
              expect(reads(), `A_REFUSED_END_READS_NOTHING: ${label}`).toBe(before);
              if (failure === null) {
                expect(
                  root.authLock.state.getState().phase,
                  `A_401_END_ENDS_SIGN_IN: ${label}`,
                ).toBe("locked");
                expect(standing(page, root), `A_401_END_IS_STILL_ON_ITS_WAY: ${label}`).toEqual(
                  ENDING,
                );
                expect(reports.seen, `A_401_END_REPORTS_NOTHING: ${label}`).toEqual([]);
              } else {
                expect(
                  standing(page, root),
                  `A_REFUSED_END_LEAVES_THE_GRANT_LIVE_WITH_ITS_END_READY: ${label}`,
                ).toEqual(THREADS_LIVE);
                expect(reports.seen, `A_REFUSED_END_REPORTS_ITS_KIND_ONCE: ${label}`).toEqual([
                  END_REPORT.refused,
                ]);
              }
            } finally {
              reports.stop();
              if (page) page.done();
              else root.dispose();
            }
          });
        }
      }

      for (const { name, open, fail } of TRANSPORTS) {
        for (const lost of LOST) {
          for (const failure of KINDS) {
            for (const control of CONTROLS) {
              test(`${name}: the ${control}'s End failed as ${lost}, then the list read again fails as ${failure}: the list is unconfirmed, reports its own failure once, and the next good read decides`, async () => {
                let list: Failure | "live" | "ended" = "live";
                const { root, reads } = open(
                  () =>
                    list === "live" ? live() : list === "ended" ? { grants: [] } : fail[list](),
                  fail[lost],
                );
                const reports = endReportsOf(root);
                const label = `${name}, ${lost}, ${failure}, ${control}`;
                let page: ReturnType<typeof openChat> | undefined;
                try {
                  page = openChat(root, { boundary: true });
                  await answeredLive(page);
                  const before = reads();
                  list = failure;
                  fireEvent.click(endOn(page, control));
                  await settle();
                  expect(reads(), `A_LOST_END_READS_THE_LIST_ONCE: ${label}`).toBe(before + 1);
                  expect(
                    standing(page, root),
                    `A_FAILED_READ_AFTER_A_LOST_END_LEAVES_THE_LIST_UNCONFIRMED: ${label}`,
                  ).toEqual(unconfirmed(1));
                  expect(
                    reports.seen,
                    `THE_FAILED_READ_REPORTS_THE_LISTS_FAILURE_ONCE: ${label}`,
                  ).toEqual([END_REPORT[lost], REPORT[failure]]);
                  // The next read that succeeds decides: the host lists the grant no more, so it is ended.
                  list = "ended";
                  page.answered(record("a2", "t1", AT + 2, "Wool for the shroud", GRANT));
                  await settle();
                  expect(reads(), `one more read for line a2: ${label}`).toBe(before + 2);
                  expect(standing(page, root), `THE_NEXT_GOOD_READ_DECIDES: ${label}`).toEqual({
                    ...ENDED,
                    lines: [LINE_ENDED, LINE_ENDED],
                  });
                  expect(reports.seen, `NOTHING_MORE_IS_REPORTED: ${label}`).toEqual([
                    END_REPORT[lost],
                    REPORT[failure],
                  ]);
                } finally {
                  reports.stop();
                  if (page) page.done();
                  else root.dispose();
                }
              });
            }
          }
        }
      }
    });
  });

  // A sign-in loss followed by a same-account restore starts the list's per-root bookkeeping over (#5966): nothing a
  // read or an End left behind before the loss decides anything about the first reads after it.
  describe("a sign-in loss and a same-account restore leave nothing of the list's earlier reads (#5966)", () => {
    const ACCOUNT = "ithaca-owner-0001";

    /**
     * Sign-in lost and dropped, as the gate drops it, then restored for the same account. Local work that saves
     * and resumes at once stands in for the root's only while the lock needs it: the page drew without any. The
     * lock dropped the connection's context, so the page's socket is opened again, and the same chat with it.
     * Returns what delivers an answered read on that socket, and what lets the connection go.
     */
    async function loseAndRestore(root: ReturnType<typeof createBrainUiRoot>) {
      root.stores.connection.getState().setVpnStatus("connected", ACCOUNT);
      root.localWork = {
        snapshotNow: async () => {},
        lock() {},
        resume: async () => true,
        dispose() {},
      } as unknown as NonNullable<typeof root.localWork>;
      try {
        await act(async () => {
          await root.authLock.expire();
        });
        act(() => root.authLock.dropContext());
        expect(await root.authLock.signedIn(ACCOUNT), "RESTORED_FOR_THE_SAME_ACCOUNT").toBe(true);
      } finally {
        root.localWork = null;
      }
      expect(root.authLock.state.getState().phase).toBe("active");
      act(() => {
        const chat = root.stores.chat.getState();
        chat.setMessages(SESSION, []);
        chat.setActiveSession(SESSION);
      });
      const release = root.connection.connect();
      const socket = PageSocket.instances.at(-1)!;
      act(() => socket.open());
      const deliver = (message: Record<string, unknown>) =>
        act(() => {
          socket.deliver({ sessionId: SESSION, ...message });
          root.connection.flushChatDeltas();
        });
      return {
        say: (turnId: string, text: string) => deliver({ type: "text_delta", text, turnId }),
        answered: (answer: GoogleReadAnswered) =>
          deliver({ type: "google_read_answered", turnId: answer.turnId, answer }),
        release,
      };
    }

    test("a failure reported before the loss does not suppress the same kind's first report after the restore", async () => {
      const { root, reads } = throughAnInjectedApi(() => {
        throw new TypeError("Failed to fetch");
      });
      const reports = reportsOf(root);
      const page = openChat(root);
      try {
        page.say("t1", "Reading the loom thread.");
        page.answered(record("a1", "t1", AT + 1, "The loom, again", GRANT));
        await waitFor(() => expect(page.lines(), "the answered line is drawn").toHaveLength(1));
        await settle();
        expect(reports.seen, "BEFORE_THE_LOSS_REPORTS_ONCE").toEqual([REPORT.unreachable]);

        const after = await loseAndRestore(root);
        const before = reads();
        after.say("t2", "Reading the loom thread again.");
        after.answered(record("a2", "t2", AT + 2, "Wool for the shroud", GRANT));
        await settle();
        after.release();
        expect(reads(), "AFTER_THE_RESTORE_THE_LIST_IS_READ").toBeGreaterThan(before);
        expect(reports.seen, "RESTORE_REPORTS_THE_FIRST_FAILURE_AFTER_IT").toEqual([
          REPORT.unreachable,
          REPORT.unreachable,
        ]);
      } finally {
        reports.stop();
        page.done();
      }
    });

    test("an End in doubt before the loss is not settled by the first list after the restore", async () => {
      let next: "live" | "unreachable" | "empty" = "live";
      const { root } = throughAnInjectedApi(
        () => {
          if (next === "unreachable") throw new TypeError("Failed to fetch");
          return next === "live" ? { grants: [threads()] } : { grants: [] };
        },
        () => {
          throw new TypeError("Failed to fetch");
        },
      );
      const page = openChat(root);
      try {
        await answeredLive(page);
        // The End loses its answer, and so does the read it starts: the grant stays in doubt.
        next = "unreachable";
        fireEvent.click(within(row(page, "grant-threads")!).getByRole("button", { name: END }));
        await settle();
        expect(grantsStore(root)?.verified, "THE_END_IS_IN_DOUBT").toBe(false);

        next = "empty";
        const after = await loseAndRestore(root);
        after.say("t2", "Reading the loom thread again.");
        after.answered(record("a2", "t2", AT + 2, "Wool for the shroud", GRANT));
        await settle();
        after.release();
        expect(
          grantsStore(root),
          "THE_FIRST_LIST_AFTER_THE_RESTORE_ENDS_NOTHING_FROM_BEFORE",
        ).toEqual({ verified: true, grants: [], ending: [], ended: [] });
      } finally {
        page.done();
      }
    });

    for (const outcome of ["ended", "failed"] as const)
      test(`an End from before the loss, ${outcome} after the restore, does not settle a new End of the same grant (#3231)`, async () => {
        const ends = [Promise.withResolvers<unknown>(), Promise.withResolvers<unknown>()];
        let pressed = 0;
        const { root } = throughAnInjectedApi(
          () => ({ grants: [threads()] }),
          () => ends[pressed++]!.promise,
        );
        const page = openChat(root);
        const press = () =>
          fireEvent.click(within(row(page, "grant-threads")!).getByRole("button", { name: END }));
        try {
          await answeredLive(page);
          press();
          await settle();
          expect(grantsStore(root)?.ending).toEqual(["grant-threads"]);
          const after = await loseAndRestore(root);
          after.say("t2", "Reading the loom thread again.");
          after.answered(record("a2", "t2", AT + 2, "Wool for the shroud", GRANT));
          await settle();
          expect(grantsStore(root)?.ending, "THE_LOSS_LEFT_NOTHING").toEqual([]);
          press();
          await settle();
          expect(pressed, "A_NEW_END_IS_SENT").toBe(2);

          if (outcome === "ended") ends[0]!.resolve({ ended: true });
          else ends[0]!.reject(new TypeError("Failed to fetch"));
          await settle();
          expect(grantsStore(root), "THE_NEW_END_IS_STILL_ON_ITS_WAY").toMatchObject({
            verified: true,
            ending: ["grant-threads"],
            ended: [],
          });
          ends[1]!.resolve({ ended: true });
          await settle();
          expect(grantsStore(root)?.ending).toEqual([]);
          expect(grantsStore(root)?.ended).toEqual(["grant-threads"]);
          after.release();
        } finally {
          page.done();
        }
      });

    test("an earlier read still on its way when sign-in is lost does not decide the first list after the restore", async () => {
      const held = deferred<unknown>();
      let call = 0;
      const { root } = throughAnInjectedApi(() => {
        call += 1;
        return call === 3 ? held.promise : { grants: [threads()] };
      });
      const page = openChat(root);
      try {
        await answeredLive(page);
        // A third read is held across the loss; after the restore the first read is the latest one.
        page.answered(record("a2", "t1", AT + 2, "Wool for the shroud", GRANT));
        await settle();
        expect(call, "THE_HELD_READ_WAS_SENT").toBe(3);
        const after = await loseAndRestore(root);
        after.say("t2", "Reading the loom thread again.");
        after.answered(record("a3", "t2", AT + 3, "The loom, unpicked", GRANT));
        await settle();
        after.release();
        expect(grantsStore(root)?.verified, "THE_FIRST_LIST_AFTER_THE_RESTORE_IS_APPLIED").toBe(
          true,
        );
        held.resolve({ grants: [] });
        await settle();
        expect(grantsStore(root), "THE_EARLIER_READ_CHANGES_NOTHING").toEqual({
          verified: true,
          grants: ["grant-threads"],
          ending: [],
          ended: [],
        });
      } finally {
        held.resolve({ grants: [] });
        page.done();
      }
    });
  });

  // What the owner sees in the shell they use, the connection gate and its auth lock included, when an End fails
  // because sign-in is lost. The root's request wrapper (`createRoot`, `root.ts`) expires sign-in on a 401; while
  // the lock saves the owner's work (`saving`), the shell still draws the chat, and the wrapper refuses every
  // request with "Sign in again", or one whose answer arrives after the lock moved on with "Account context
  // changed". Once the work is saved (`locked`), the gate draws the sign-in screen in place of the shell.
  describe("an End that fails because sign-in is lost, in the shell the owner uses (#5399)", () => {
    const ACCOUNT = "ithaca-owner-0001";
    /** A row with no End on its way, and the line it answered, with no End on either: the list is unconfirmed. */
    const UNCONFIRMED = {
      list: true,
      unconfirmed: true,
      rows: [{ id: "grant-threads", state: "unverified", end: [] }],
      lines: [LINE_UNKNOWN],
      store: { verified: false, grants: ["grant-threads"], ending: [], ended: [] },
    };

    /**
     * A signed-in root: the connection probe names the owner's account, the sign-in screen offers a password, the
     * grant routes answer as `grants` says, and every other route answers an empty page.
     */
    function shellRoot(grants: (init?: RequestInit) => Promise<Response> | Response) {
      const requests: { method: string; path: string; body?: unknown }[] = [];
      const root = createBrainUiRoot({
        storage: null,
        request: async (url, init) => {
          const at = new URL(String(url), "http://localhost");
          if (at.pathname.endsWith("/vpn-check")) return Response.json({ accountKey: ACCOUNT });
          if (at.pathname.endsWith("/auth/methods"))
            return Response.json({ password: true, passkey: false });
          if (!at.pathname.includes("/google/read-grants"))
            return Response.json({
              entries: [],
              providers: [],
              backends: {},
              slugs: {},
              models: [],
              sessions: [],
            });
          requests.push({
            method: init?.method ?? "GET",
            path: at.pathname,
            ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) } : {}),
          });
          return grants(init ?? undefined);
        },
      });
      return {
        root,
        ends: () => requests.filter((r) => r.method === "POST").map((r) => r.body),
        gets: () => requests.filter((r) => r.method === "GET").length,
      };
    }

    /**
     * The shell the owner uses, as the package's README composes it: the connection gate around the app shell
     * around the chat page. The chat page opens the socket once the gate's probe has connected.
     */
    async function openShell(root: ReturnType<typeof createBrainUiRoot>) {
      globalThis.WebSocket = PageSocket as unknown as typeof WebSocket;
      const chat = root.stores.chat.getState();
      chat.setMessages(SESSION, []);
      chat.setActiveSession(SESSION);
      const opened = PageSocket.instances.length;
      const view = render(
        <BrainUiProvider root={root}>
          <ConnectionGate>
            <AppShell>
              <ChatPage />
            </AppShell>
          </ConnectionGate>
        </BrainUiProvider>,
      );
      try {
        await waitFor(() =>
          expect(PageSocket.instances.length, "the chat page opened its socket").toBe(opened + 1),
        );
        const socket = PageSocket.instances.at(-1)!;
        act(() => socket.open());
        const page = {
          socket,
          view,
          say: (turnId: string, text: string) =>
            act(() => {
              socket.deliver({ type: "text_delta", text, sessionId: SESSION, turnId });
              root.connection.flushChatDeltas();
            }),
          end: () => {},
          answered: (answer: GoogleReadAnswered) =>
            act(() =>
              socket.deliver({
                type: "google_read_answered",
                sessionId: answer.sessionId,
                turnId: answer.turnId,
                answer,
              }),
            ),
          lines: () => [
            ...view.container.querySelectorAll<HTMLElement>("[data-google-read-answered]"),
          ],
          done: () => {
            view.unmount();
            root.dispose();
          },
        } satisfies ReturnType<typeof openChat>;
        return page;
      } catch (error) {
        view.unmount();
        root.dispose();
        throw error;
      }
    }

    /**
     * What the gate draws: the sign-in screen's title if it is drawn, whether the chat's grant list is, how many
     * answered lines are, and every End drawn anywhere.
     */
    const shellShows = (page: Awaited<ReturnType<typeof openShell>>) => ({
      title: page.view.container.querySelector("h1")?.textContent ?? null,
      list: page.view.container.querySelector("[data-google-read-grants-panel]") !== null,
      lines: page.lines().length,
      ends: endsOn(page.view.container),
    });
    const SIGNED_OUT = { title: "Your sign-in has expired", list: false, lines: 0, ends: [] };
    /**
     * Every grant the store still holds for any chat, listed, ending or ended, and every chat whose list it holds as
     * confirmed. The lock dropped the account's payloads; a failed End's own handling may still write an empty,
     * unconfirmed view after that, which holds nothing.
     */
    const grantsHeld = (root: ReturnType<typeof createBrainUiRoot>) => {
      const views = Object.entries(root.stores.chat.getState().googleReadGrants);
      return {
        grants: views.flatMap(([, view]) => [
          ...(view.grants ?? []).map((g) => g.id),
          ...view.ending,
          ...view.ended.map((r) => r.id),
        ]),
        confirmed: views.filter(([, view]) => view.verified).map(([chat]) => chat),
      };
    };
    const NONE_HELD = { grants: [], confirmed: [] };

    /** A stop the auth lock waits for before it locks: the owner's work still being saved. */
    function heldSave(root: ReturnType<typeof createBrainUiRoot>) {
      const save = deferred<void>();
      root.authLock.registerStop(() => save.promise);
      return save;
    }

    test("an End answered 401: while the work is saved the End is still on its way, and then the gate draws the sign-in screen and no grant list", async () => {
      const { root, ends, gets } = shellRoot((init) =>
        init?.method === "POST"
          ? Response.json({ error: "Authentication required." }, { status: 401 })
          : Response.json({ grants: [threads()] }),
      );
      const save = heldSave(root);
      const page = await openShell(root);
      try {
        await answeredLive(page);
        expect(standing(page, root), "SHELL_401: the grant is listed live, its End ready").toEqual(
          THREADS_LIVE,
        );
        const before = gets();
        fireEvent.click(within(row(page, "grant-threads")!).getByRole("button", { name: END }));
        await settle();
        expect(ends(), "SHELL_401_END_SENT_ONCE").toEqual([{ id: "grant-threads" }]);
        expect(root.authLock.state.getState().phase, "SHELL_401_EXPIRES_SIGN_IN").toBe("saving");
        expect(standing(page, root), "SHELL_401_WHILE_SAVING_THE_END_IS_STILL_ON_ITS_WAY").toEqual({
          list: true,
          unconfirmed: false,
          rows: [{ id: "grant-threads", state: "ending", end: ["disabled"] }],
          lines: [{ by: "grant", end: ["disabled"], ended: false }],
          store: {
            verified: true,
            grants: ["grant-threads"],
            ending: ["grant-threads"],
            ended: [],
          },
        });

        save.resolve();
        await settle();
        expect(root.authLock.state.getState().phase, "SHELL_401_LOCKS").toBe("locked");
        expect(shellShows(page), "SHELL_401_SHOWS_THE_SIGN_IN_SCREEN_AND_NO_GRANT_LIST").toEqual(
          SIGNED_OUT,
        );
        expect(grantsHeld(root), "SHELL_401_STORE_HOLDS_NO_GRANT").toEqual(NONE_HELD);
        expect(gets(), "SHELL_401_READS_NOTHING_MORE").toBe(before);
        expect(ends(), "SHELL_401_SENDS_NOTHING_MORE").toEqual([{ id: "grant-threads" }]);
      } finally {
        // A save still held is let go, so the lock's transition does not wait past the test.
        save.resolve();
        page.done();
      }
    });

    test("an End answered 401 with nothing holding the save: the gate draws the sign-in screen and no grant list at once", async () => {
      const { root, ends } = shellRoot((init) =>
        init?.method === "POST"
          ? Response.json({ error: "Authentication required." }, { status: 401 })
          : Response.json({ grants: [threads()] }),
      );
      const page = await openShell(root);
      try {
        await answeredLive(page);
        expect(
          standing(page, root),
          "SHELL_401_UNSAVED: the grant is listed live, its End ready",
        ).toEqual(THREADS_LIVE);
        fireEvent.click(within(page.lines()[0]!).getByRole("button", { name: END }));
        await settle();
        expect(ends(), "SHELL_401_UNSAVED_END_SENT_ONCE").toEqual([{ id: "grant-threads" }]);
        expect(
          shellShows(page),
          "SHELL_401_UNSAVED_SHOWS_THE_SIGN_IN_SCREEN_AND_NO_GRANT_LIST",
        ).toEqual(SIGNED_OUT);
        expect(grantsHeld(root), "SHELL_401_UNSAVED_STORE_HOLDS_NO_GRANT").toEqual(NONE_HELD);
      } finally {
        page.done();
      }
    });

    test('an End pressed while the work is saved is refused with "Sign in again": the list is unconfirmed with no End, and then the gate draws the sign-in screen', async () => {
      const { root, ends, gets } = shellRoot(() => Response.json({ grants: [threads()] }));
      const save = heldSave(root);
      const page = await openShell(root);
      try {
        await answeredLive(page);
        expect(
          standing(page, root),
          "SHELL_SIGN_IN_AGAIN: the grant is listed live, its End ready",
        ).toEqual(THREADS_LIVE);
        const before = gets();
        // Another request's 401 (the probe's, or a socket closed 1008) expires sign-in while the chat is drawn.
        act(() => {
          void root.authLock.expire();
        });
        expect(
          root.authLock.state.getState().phase,
          "SHELL_SIGN_IN_AGAIN: sign-in expired, work saving",
        ).toBe("saving");
        fireEvent.click(within(row(page, "grant-threads")!).getByRole("button", { name: END }));
        await settle();
        // Only the wrapper's "Sign in again" refuses an End before it reaches the transport.
        expect(ends(), "SHELL_SIGN_IN_AGAIN_SENDS_NO_END").toEqual([]);
        expect(gets(), "SHELL_SIGN_IN_AGAIN_SENDS_NO_READ").toBe(before);
        expect(
          standing(page, root),
          "SHELL_SIGN_IN_AGAIN_WHILE_SAVING_LEAVES_THE_LIST_UNCONFIRMED",
        ).toEqual(UNCONFIRMED);
        expect(shellShows(page).ends, "SHELL_SIGN_IN_AGAIN_WHILE_SAVING_DRAWS_NO_END").toEqual([]);

        save.resolve();
        await settle();
        expect(
          shellShows(page),
          "SHELL_SIGN_IN_AGAIN_THEN_SHOWS_THE_SIGN_IN_SCREEN_AND_NO_GRANT_LIST",
        ).toEqual(SIGNED_OUT);
        expect(grantsHeld(root), "SHELL_SIGN_IN_AGAIN_THEN_STORE_HOLDS_NO_GRANT").toEqual(
          NONE_HELD,
        );
      } finally {
        // A save still held is let go, so the lock's transition does not wait past the test.
        save.resolve();
        page.done();
      }
    });

    test('an End answered after sign-in expired is refused with "Account context changed": while the work is saved the End is still on its way, and then the gate draws the sign-in screen', async () => {
      const heldEnd = deferred<Response>();
      const { root, ends, gets } = shellRoot((init) =>
        init?.method === "POST" ? heldEnd.promise : Response.json({ grants: [threads()] }),
      );
      const save = heldSave(root);
      const page = await openShell(root);
      const reports = reportsOf(root);
      try {
        await answeredLive(page);
        expect(
          standing(page, root),
          "SHELL_ACCOUNT_CHANGED: the grant is listed live, its End ready",
        ).toEqual(THREADS_LIVE);
        const before = gets();
        fireEvent.click(within(row(page, "grant-threads")!).getByRole("button", { name: END }));
        await settle();
        expect(ends(), "SHELL_ACCOUNT_CHANGED_END_SENT_ONCE").toEqual([{ id: "grant-threads" }]);
        // While the End is on its way, another request's 401 expires sign-in; then the host's answer arrives.
        act(() => {
          void root.authLock.expire();
        });
        heldEnd.resolve(Response.json({ ended: true }));
        await settle();
        // The host ended the grant, yet the grant is not drawn ended: the wrapper refused its answer. The End's
        // sign-in ended while it was on its way (#5936), so it writes nothing, and it reads nothing either.
        expect(gets(), "SHELL_ACCOUNT_CHANGED_SENDS_NO_READ").toBe(before);
        expect(
          standing(page, root),
          "SHELL_ACCOUNT_CHANGED_WHILE_SAVING_THE_END_IS_STILL_ON_ITS_WAY",
        ).toEqual({
          list: true,
          unconfirmed: false,
          rows: [{ id: "grant-threads", state: "ending", end: ["disabled"] }],
          lines: [{ by: "grant", end: ["disabled"], ended: false }],
          store: {
            verified: true,
            grants: ["grant-threads"],
            ending: ["grant-threads"],
            ended: [],
          },
        });
        expect(reports.seen, "SHELL_ACCOUNT_CHANGED_REPORTS_NOTHING").toEqual([]);

        save.resolve();
        await settle();
        expect(
          shellShows(page),
          "SHELL_ACCOUNT_CHANGED_THEN_SHOWS_THE_SIGN_IN_SCREEN_AND_NO_GRANT_LIST",
        ).toEqual(SIGNED_OUT);
        expect(grantsHeld(root), "SHELL_ACCOUNT_CHANGED_THEN_STORE_HOLDS_NO_GRANT").toEqual(
          NONE_HELD,
        );
      } finally {
        reports.stop();
        // A save still held is let go, so the lock's transition does not wait past the test.
        save.resolve();
        page.done();
      }
    });

    /**
     * What the root's stores hold once the lock dropped the account's payloads: every report the connection store
     * took since `reports` began (the lock keeps that store, so a report outlives the sign-in), and every chat the
     * chat store holds a grant view for.
     */
    const writtenAfterReset = (
      root: ReturnType<typeof createBrainUiRoot>,
      reports: ReturnType<typeof reportsOf>,
    ) => ({
      reports: reports.seen,
      views: Object.keys(root.stores.chat.getState().googleReadGrants),
    });
    const NOTHING_WRITTEN = { reports: [], views: [] };

    // The wrapper waits for the lock before a 401's promise rejects, so the End's failure arrives after the lock
    // dropped the account's payloads. Its sign-in ended while it was on its way (#5936): it writes nothing.
    test("an End answered 401 writes nothing once sign-in is reset: no report of its failure, and no view of the earlier chat (#5936)", async () => {
      const { root, ends, gets } = shellRoot((init) =>
        init?.method === "POST"
          ? Response.json({ error: "Authentication required." }, { status: 401 })
          : Response.json({ grants: [threads()] }),
      );
      const save = heldSave(root);
      const page = await openShell(root);
      const reports = reportsOf(root);
      try {
        await answeredLive(page);
        expect(
          standing(page, root),
          "SHELL_401_RESET: the grant is listed live, its End ready",
        ).toEqual(THREADS_LIVE);
        const before = gets();
        fireEvent.click(within(row(page, "grant-threads")!).getByRole("button", { name: END }));
        await settle();
        expect(ends(), "SHELL_401_RESET_END_SENT_ONCE").toEqual([{ id: "grant-threads" }]);
        expect(root.authLock.state.getState().phase, "SHELL_401_RESET_EXPIRES_SIGN_IN").toBe(
          "saving",
        );

        save.resolve();
        await settle();
        expect(root.authLock.state.getState().phase, "SHELL_401_RESET_LOCKS").toBe("locked");
        expect(shellShows(page), "SHELL_401_RESET_SHOWS_THE_SIGN_IN_SCREEN").toEqual(SIGNED_OUT);
        expect(writtenAfterReset(root, reports), "SHELL_401_RESET_END_WRITES_NOTHING").toEqual(
          NOTHING_WRITTEN,
        );
        expect(gets(), "SHELL_401_RESET_READS_NOTHING_MORE").toBe(before);
      } finally {
        reports.stop();
        // A save still held is let go, so the lock's transition does not wait past the test.
        save.resolve();
        page.done();
      }
    });

    // The same for a read of the list (#5936): `createRoot`'s request wrapper refuses an answer that arrives under
    // a newer sign-in, but a refusal, and a 401 the wrapper waited on the lock for, still reach the read's failure.
    test("a read of the list answered 401 writes nothing once sign-in is reset: no report of its failure, and no view of the earlier chat (#5936)", async () => {
      let refuse = false;
      const { root, ends, gets } = shellRoot(() =>
        refuse
          ? Response.json({ error: "Authentication required." }, { status: 401 })
          : Response.json({ grants: [threads()] }),
      );
      const save = heldSave(root);
      const page = await openShell(root);
      const reports = reportsOf(root);
      try {
        await answeredLive(page);
        expect(
          standing(page, root),
          "SHELL_READ_401_RESET: the grant is listed live, its End ready",
        ).toEqual(THREADS_LIVE);
        const before = gets();
        refuse = true;
        // A new answered line reads the list again, and the host answers that read 401.
        page.answered(record("a2", "t1", AT + 2, "The loom, unpicked", GRANT));
        await settle();
        expect(gets(), "SHELL_READ_401_RESET_READ_SENT_ONCE").toBe(before + 1);
        expect(root.authLock.state.getState().phase, "SHELL_READ_401_RESET_EXPIRES_SIGN_IN").toBe(
          "saving",
        );

        save.resolve();
        await settle();
        expect(root.authLock.state.getState().phase, "SHELL_READ_401_RESET_LOCKS").toBe("locked");
        expect(shellShows(page), "SHELL_READ_401_RESET_SHOWS_THE_SIGN_IN_SCREEN").toEqual(
          SIGNED_OUT,
        );
        expect(
          writtenAfterReset(root, reports),
          "SHELL_READ_401_RESET_READ_WRITES_NOTHING",
        ).toEqual(NOTHING_WRITTEN);
        expect(gets(), "SHELL_READ_401_RESET_READS_NOTHING_MORE").toBe(before + 1);
        expect(ends(), "SHELL_READ_401_RESET_SENDS_NO_END").toEqual([]);
      } finally {
        reports.stop();
        // A save still held is let go, so the lock's transition does not wait past the test.
        save.resolve();
        page.done();
      }
    });

    // A request that starts while the lock saves the owner's work has a sign-in that already ended, though the
    // lock's epoch does not move again before the reset (#5966). Its failure reports nothing, so no report
    // outlives the sign-in in the connection store, which the lock keeps.
    test("an End pressed while the work is saved reports nothing, and nothing of it is left in the connection store after the reset (#5966)", async () => {
      const { root } = shellRoot(() => Response.json({ grants: [threads()] }));
      const save = heldSave(root);
      const page = await openShell(root);
      const reports = reportsOf(root);
      try {
        await answeredLive(page);
        expect(standing(page, root), "SHELL_SAVING_REPORTS: the grant is listed live").toEqual(
          THREADS_LIVE,
        );
        act(() => {
          void root.authLock.expire();
        });
        expect(root.authLock.state.getState().phase, "SHELL_SAVING_REPORTS: saving").toBe("saving");
        fireEvent.click(within(row(page, "grant-threads")!).getByRole("button", { name: END }));
        await settle();
        save.resolve();
        await settle();
        expect(root.authLock.state.getState().phase, "SHELL_SAVING_REPORTS_LOCKS").toBe("locked");
        expect(reports.codes(), "SHELL_SAVING_REPORTS_NOTHING").toEqual([]);
        expect(
          root.stores.connection.getState().lastError?.code ?? "",
          "SHELL_SAVING_LEAVES_NO_GOOGLE_READ_GRANT_REPORT",
        ).not.toMatch(/^GOOGLE_READ_GRANT/);
      } finally {
        reports.stop();
        save.resolve();
        page.done();
      }
    });
  });
});

/* ── Against the host's real grant store, relay and routes (#4207) ───────── */

const POLICY = resolveGooglePolicy({
  enabled: true,
  account: "odysseus@example.com",
  services: ["gmail"],
});
const HASH = "ithaca-policy";

/**
 * The host's Google read path as `createApp` wires it: the real relay, grant
 * store and owner routes over an in-memory session database, Google's MCP
 * server as the loopback fixture asking before every read. The relay's
 * answered records and cards reach the page as the host's frames.
 */
function googleHost(
  deliver: (frame: unknown) => void,
  decide: (request: PermissionRequest) => Promise<PermissionDecision>,
) {
  const db = createUiDb(":memory:");
  const owner = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 86400 * 365,
  });
  const store = createGoogleReadGrants(db);
  const status = {
    state: "available",
    reason: null,
    detail: null,
    home: { path: "/ithaca/google", check: "ok" },
    token: { present: true, opens: true },
    account: { email: "odysseus@example.com", subject: "ithaca-account" },
    scopes: [],
    writeScope: false,
    connectedAt: "2026-07-12T08:00:00Z",
    revoked: false,
  } as GoogleAvailabilityStatus;
  const credential = {
    status: async () => structuredClone(status),
    accessToken: async () => "loom",
    onInvalidToken: async () => false,
  };
  const mail = ithacaMail();
  const asked = new Map<string, number>();
  // Google asks before every mail read: the first call of each pair is the dialog, the answered one returns the mail.
  // The label names the structured view resolves are answered without a dialog, as in the host's own suite.
  const fake = fakeMcp({
    respond: (name, args) => {
      if (name === "list_labels") return mail.list_labels;
      const key = `${name}:${args.threadId ?? args.messageId ?? args.query}`;
      const n = asked.get(key) ?? 0;
      asked.set(key, n + 1);
      return n % 2 === 0
        ? { result: prompt(CHOICES, LABELS) }
        : (mail[`${name} ${args.threadId ?? args.messageId}`] ?? mail[name]);
    },
  });
  // A thread read lists its thread, then reads each message of its page (#6012). Google asks about every
  // get_message; here a thread read's own page reads are answered without a dialog, as on an account that always
  // allows reading a message, so a thread read raises the one card its listing asks for.
  const threadReads = new AsyncLocalStorage<true>();
  const pageRead = (init: RequestInit) => {
    if (!threadReads.getStore()) return;
    const { params } = JSON.parse(String(init.body)) as {
      params: { name?: string; arguments?: { messageId?: string }; requestState?: string };
    };
    if (params.name !== "get_message" || params.requestState !== undefined) return;
    const key = `get_message:${params.arguments?.messageId}`;
    asked.set(key, (asked.get(key) ?? 0) | 1);
  };
  const storage: GoogleReadApprovalStorage = {
    store,
    brainId: "ithaca",
    hostEpoch: "ithaca-host",
    policyHash: () => HASH,
    answered: (answer) =>
      deliver({
        type: "google_read_answered",
        sessionId: answer.sessionId,
        turnId: answer.turnId,
        answer,
      }),
  };
  // The fixture calls the global fetch: the host's calls take Bun's, not the page's happy-dom one.
  const hostFetch = (url: string, init: RequestInit) => {
    pageRead(init);
    const page = globalThis.fetch;
    globalThis.fetch = nativeFetch;
    try {
      return fake.fetch(url, init);
    } finally {
      globalThis.fetch = page;
    }
  };
  const tools = createGoogleToolsHost({
    training: TRAINING_CONFIRMED,
    credential,
    fetch: hostFetch,
    principal: () => "owner",
    now: () => AT,
    untrusted: async () => {},
    audit: () => {},
    readApprovals: storage,
  });
  const contexts = createGoogleReadApprovals({
    credential,
    principal: () => "owner",
    storage,
    now: () => AT,
  });
  const routes = createGoogleReadGrantRoutes({
    brainId: "ithaca",
    store,
    authorized: () => true,
    owns: (_principal, sessionId) => sessionId === SESSION,
    context: (principalId, sessionId) =>
      contexts.context({
        principalId,
        sessionId: () => sessionId,
        policy: () => POLICY,
        policyHash: () => HASH,
      }),
  });
  const app = new Hono<AppEnv>()
    .use("*", async (c, next) => {
      c.set("principal", owner);
      await next();
    })
    .route("/api", routes);
  const cards: PermissionRequest[] = [];
  const turn = (turnId: string): GoogleToolsTurn => ({
    turnId,
    sessionId: () => SESSION,
    principalId: owner.id,
    posture: "interactive",
    policy: () => POLICY,
    policyHash: () => HASH,
    routing: async () => null,
    tainted: () => false,
    isCurrent: () => true,
    requestPermission: async (request) => {
      cards.push(request);
      return decide(request);
    },
  });
  const read = (turnId: string) =>
    threadReads.run(true, () =>
      tools.call(turn(turnId), {
        tool: "brain_google_gmail_read",
        input: { target: "thread", id: HALL, view: "structured" },
      }),
    );
  const grants = () =>
    (db.query("SELECT id FROM google_read_grants").all() as { id: string }[]).map((row) => row.id);
  // The same read where Google also asks about each of the page's message reads (#6012 review F1).
  const readAsked = (turnId: string) =>
    tools.call(turn(turnId), {
      tool: "brain_google_gmail_read",
      input: { target: "thread", id: HALL, view: "structured" },
    });
  // A page read the host still asks the owner about (#6038): one of a message its call's listing did not return.
  const askPage = (turnId: string, messageId: string) =>
    contexts.approve(
      {
        operation: "gmail.message.get",
        owner: "gmail.thread.get",
        tool: "get_message",
        arguments: { messageId, messageFormat: "FULL_CONTENT" },
        choices: CHOICES,
        labels: LABELS,
        message: "Penelope waits at the loom",
        question: "Loom",
      },
      turn(turnId),
      [],
      new AbortController().signal,
      undefined,
      undefined,
      googleThreadReads(),
    );
  return {
    app,
    read,
    readAsked,
    askPage,
    cards,
    grants,
    close: async () => {
      await fake.stop();
      db.close();
    },
  };
}

describe("a thread page's message read card against the host (#6012 review F1)", () => {
  test("asks about reading the email, and its Always choice names emails, as Google applies it", async () => {
    const host = googleHost(
      () => {},
      async () => ({ behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } }),
    );
    try {
      expect(await host.readAsked("t1"), "PAGE_READ_CARD_READ").toMatchObject({ ok: true });
      const asked = () =>
        host.cards
          .map((card) => GOOGLE_READ_APPROVAL_SCHEMA.parse(card.input))
          .filter((card) => card.tool === "get_message");
      // The page's reads of the messages its listing returned are answered under the listing (#6038).
      expect(asked(), "PAGE_READ_NO_CARD_UNDER_ITS_LISTING").toHaveLength(0);
      expect(await host.askPage("t1", HALL_REPLY), "PAGE_READ_CARD_ANSWERED").toBe("ALLOW_ONCE");
      // The card as the page parses it off the frame.
      const page = asked();
      expect(page, "PAGE_READ_CARD_RAISED").toHaveLength(1);
      const view = render(<GoogleReadApprovalCard request={page[0]!} onAnswer={() => {}} />);
      expect(
        view.queryByRole("button", { name: "Always allow reading any email, Google account" }),
        "PAGE_READ_CARD_ALWAYS_NAMES_EMAILS",
      ).not.toBeNull();
      expect(
        view.queryByRole("group", { name: "Google asks: Read this email?" }),
        "PAGE_READ_CARD_ASKS_ABOUT_THE_EMAIL",
      ).not.toBeNull();
      expect(
        view.queryByRole("button", { name: "Always allow reading any thread, Google account" }),
        "PAGE_READ_CARD_ALWAYS_NOT_THREADS",
      ).toBeNull();
    } finally {
      await host.close();
    }
  });
});

describe("ending a read grant against the host (#5215, #4207)", () => {
  test("from a line and from the list: one end per press, and the next read raises the card again", async () => {
    let page: ReturnType<typeof openChat> | undefined;
    // A card the host raises reaches the page as its frame; the page's answer, read off the socket, ends the host's wait.
    const host = googleHost(
      (frame) => page!.socket.deliver(frame),
      (request) => {
        page!.socket.deliver({
          type: "tool_approval_request",
          sessionId: SESSION,
          turnId: "t1",
          toolUseId: request.toolUseId,
          toolName: request.toolName,
          input: request.input,
          kind: "google",
          description: request.description,
        });
        return new Promise((resolve) => {
          const poll = setInterval(() => {
            const reply = page!.socket.sent
              .map(
                (data) =>
                  JSON.parse(data) as {
                    type: string;
                    toolUseId?: string;
                    updatedInput?: Record<string, unknown>;
                    forSession?: boolean;
                  },
              )
              .find(
                (frame) =>
                  frame.toolUseId === request.toolUseId &&
                  (frame.type === "tool_approval" || frame.type === "tool_denial"),
              );
            if (!reply) return;
            clearInterval(poll);
            // The host learns the answer over the network: here after the page's own read on pressing, so a
            // grant the answer creates is stored only after that read, as it may be in production.
            setTimeout(
              () =>
                resolve(
                  reply.type === "tool_approval"
                    ? {
                        behavior: "allow",
                        updatedInput: reply.updatedInput!,
                        ...(reply.forSession ? { forSession: true } : {}),
                      }
                    : { behavior: "deny", message: "", userDenied: true },
                ),
              100,
            );
          }, 5);
        });
      },
    );
    const { root, ends } = pageRoot((url, init) => host.app.fetch(new Request(url, init)));
    page = openChat(root);
    const view = page.view;
    let calls = 0;
    /** The model's read call, framed as the host frames it: its start, then its result once the read completes. */
    async function modelRead(during: (pending: ReturnType<typeof host.read>) => Promise<void>) {
      const toolUseId = `toolu-read-${++calls}`;
      const input = { target: "thread", id: HALL, view: "structured" };
      act(() => {
        page!.socket.deliver({
          type: "tool_use_start",
          toolUseId,
          toolName: "brain_google_gmail_read",
          sessionId: SESSION,
          turnId: "t1",
        });
        page!.socket.deliver({
          type: "tool_use_complete",
          toolUseId,
          toolName: "brain_google_gmail_read",
          input,
          sessionId: SESSION,
          turnId: "t1",
        });
      });
      const pending = host.read("t1");
      await during(pending);
      const result = await pending;
      expect(result.ok).toBe(true);
      act(() =>
        page!.socket.deliver({
          type: "tool_result",
          toolUseId,
          output: JSON.stringify(result),
          isError: false,
          sessionId: SESSION,
          turnId: "t1",
        }),
      );
    }
    /** A read the host carries to a card: the card is drawn, the owner presses `choice`, the read completes. */
    async function readThroughCard(choice: string) {
      const before = host.cards.length;
      await modelRead(async () => {
        await waitFor(() => expect(host.cards.length).toBe(before + 1));
        await waitFor(() =>
          expect(view.queryAllByRole("button", { name: choice }).length).toBeGreaterThan(0),
        );
        fireEvent.click(view.getAllByRole("button", { name: choice }).at(-1)!);
      });
    }
    /** A read the host answers itself, through a grant: no card. */
    async function readThroughGrant() {
      const before = host.cards.length;
      await act(async () => {
        await modelRead(async () => {});
      });
      expect(host.cards.length, "the grant answered: no card").toBe(before);
    }
    const list = () => view.container.querySelector<HTMLElement>("[data-google-read-grants]");
    try {
      page.say("t1", "Reading the hall thread.");

      // The owner grants reading threads for the session; the next read is answered without a card, as one line.
      await readThroughCard("Allow for this session, Brain");
      const [first] = host.grants();
      expect(first, "the host keeps the session grant").toBeDefined();
      // Before any read is answered through it, the list names the new grant, ready to end.
      await waitFor(() =>
        expect(
          list()?.querySelector(`[data-google-read-grant='${first}'][data-state='live']`) ?? null,
          "LIST_SHOWS_NEW_GRANT",
        ).not.toBeNull(),
      );
      await readThroughGrant();
      await waitFor(() =>
        expect(
          within(page!.lines()[0]!).getByRole("button", {
            name: "End this chat's grant for reading threads",
          }),
        ).toBeTruthy(),
      );
      expect(page.lines()).toHaveLength(1);

      // Ended from the line: one press, one end; a second press while it is on its way sends nothing.
      const fromLine = within(page.lines()[0]!).getByRole("button", {
        name: "End this chat's grant for reading threads",
      });
      fireEvent.click(fromLine);
      fireEvent.click(fromLine);
      await waitFor(() => expect(ends(), "LINE_END_SENT_ONCE").toEqual([{ id: first }]));
      await waitFor(() =>
        expect(page!.lines()[0]!.querySelector("[data-google-grant-ended]")).not.toBeNull(),
      );
      await act(flushPromises);
      expect(ends(), "LINE_END_SENT_ONCE").toEqual([{ id: first }]);
      expect(host.grants(), "the host ended it").toEqual([]);

      // The next read for that operation raises the card again, with the session choice.
      await readThroughCard("Allow for this session, Brain");
      expect(host.cards, "NEXT_READ_RAISES_CARD").toHaveLength(2);
      const [second] = host.grants();
      expect(second).toBeDefined();
      expect(second).not.toBe(first);

      // Ended from the list: one press, one end.
      await readThroughGrant();
      await waitFor(() =>
        expect(
          list()!.querySelector(`[data-google-read-grant='${second}'][data-state='live']`),
        ).not.toBeNull(),
      );
      const row = list()!.querySelector<HTMLElement>(`[data-google-read-grant='${second}']`)!;
      fireEvent.click(
        within(row).getByRole("button", { name: "End this chat's grant for reading threads" }),
      );
      await waitFor(() =>
        expect(ends(), "LIST_END_SENT_ONCE").toEqual([{ id: first }, { id: second }]),
      );
      await waitFor(() =>
        expect(
          list()!.querySelector(`[data-google-read-grant='${second}'][data-state='ended']`),
        ).not.toBeNull(),
      );
      await act(flushPromises);
      expect(ends(), "LIST_END_SENT_ONCE").toEqual([{ id: first }, { id: second }]);
      expect(
        list()!.querySelector(`[data-google-read-grant='${first}']`)?.getAttribute("data-state"),
        "the first grant's row says it ended",
      ).toBe("ended");
      expect(host.grants()).toEqual([]);

      await readThroughCard("Allow once");
      expect(host.cards, "NEXT_READ_RAISES_CARD_AFTER_LIST_END").toHaveLength(3);
      expect(
        page.lines().filter((line) => line.dataset.answeredBy === "grant"),
        "two reads answered by grants: two lines",
      ).toHaveLength(2);
    } finally {
      page.done();
      await host.close();
    }
  });
});

for (const kind of ["network", "google", "calendar"]) {
  test(`paged chat places the older ${kind} receipt only when its answer is loaded`, async () => {
    const { root } = pageRoot(() => Response.json({ grants: [] }));
    const page = openChat(root);
    try {
      page.say("current", "The harbour is in sight.");
      page.end("current");
      const chat = root.stores.chat;
      const current = chat.getState().buffers[SESSION]!.messages;
      act(() =>
        chat.getState().setMessages(SESSION, current, {
          startIndex: 200,
          totalMessages: 300,
          rangeDigest: "a".repeat(64),
        }),
      );
      const turns = ["older", "current", "unplaced"];
      if (kind === "network")
        act(() =>
          page.socket.deliver({
            type: "network_turns",
            sessionId: SESSION,
            turns: turns.map((turnId) => ({
              turnId,
              sites: [{ host: "ithaca.example", once: 1 }],
              exceptions: [],
            })),
          }),
        );
      for (const turnId of turns) {
        if (kind === "google") page.answered(record(turnId, turnId, AT, "Voyage", GRANT));
        if (kind === "calendar")
          act(() =>
            page.socket.deliver({
              type: "google_calendar_answered",
              sessionId: SESSION,
              turnId,
              answer: {
                id: "calendar-write:" + turnId,
                sessionId: SESSION,
                turnId,
                at: AT,
                separate: false,
                tool: "create_event",
                choice: "ALLOW_ONCE",
                choices: ["ALLOW_ONCE", "DENY_ONCE"],
              },
            }),
          );
      }
      const rows = () =>
        [
          ...page.view.container.querySelectorAll(
            kind === "network"
              ? "[data-kit-network-turn]"
              : kind === "google"
                ? "[data-google-read-answered]"
                : "[data-calendar-answered]",
          ),
        ].map((r) => r.closest("[data-arrival-key]")?.textContent ?? "unplaced");
      await act(flushPromises);
      expect(rows()).toHaveLength(1);
      expect(rows()[0]).toContain("The harbour is in sight.");
      const early = {
        ...current[0]!,
        id: "early",
        turnId: "older",
        content: "Passing the Sirens.",
        parts: [{ kind: "text" as const, text: "Passing the Sirens." }],
      };
      act(() =>
        chat.getState().applyOlderHistory(SESSION, [early], false, {
          startIndex: 100,
          totalMessages: 300,
          rangeDigest: "b".repeat(64),
        }),
      );
      await act(flushPromises);
      expect(rows()).toHaveLength(2);
      expect(rows()[0]).toContain("Passing the Sirens.");
      act(() => chat.getState().applyOlderHistory(SESSION, [], false, undefined));
      await act(flushPromises);
      expect(rows()).toHaveLength(3);
      expect(rows().at(-1)).toBe("unplaced");
    } finally {
      page.done();
    }
  });
}
