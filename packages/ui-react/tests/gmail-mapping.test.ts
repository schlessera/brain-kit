/**
 * The Gmail payload mapping (#4210): every case of the pure pieces the cards
 * stand on. Dates in the reader's zone, structured items that carry nothing
 * a sender wrote, a draft and the account's labels in the kit's terms
 * (#6004), the prefix check on a full body, the route error each detail state
 * stands for and who answered it (#6004), and the tool row's class and view.
 */
import { describe, expect, test } from "bun:test";
import {
  GMAIL_TOOL_NAMES,
  GOOGLE_ERROR_CODES,
  GOOGLE_RESULT_SCHEMAS,
  type GoogleErrorCode,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import {
  accountLabels,
  beginsWithRead,
  contentMessage,
  contentThread,
  detailErrorState,
  detailFailure,
  gmailDate,
  gmailDraft,
  gmailRowMeta,
  restOfBody,
  structuredMessage,
  structuredThread,
  threadPaging,
} from "../src/components/chat/renderers/gmail-mapping.js";
import {
  CHART,
  DRAFT_ID,
  HERMES,
  HIDDEN_ON_A_THREAD,
  HOSTILE_LINE,
  RAFT_FULL,
  RAFT_SHOWN,
  UNSORTED_LABELS,
  contentHits,
  cutDraftRead,
  draftRead,
  draftWithoutMessage,
  hostileMessageRead,
  labelsRead,
  messageRead,
  pagedThreadRead,
  raftBody,
  raftMessages,
  refusal,
  searchPage,
  sliceRead,
  structuredDraftRead,
  threadRead,
} from "./gmail-fixtures.js";

/** UTC+2, the fixtures' Ogygia. */
const OGYGIA = "Etc/GMT-2";
const MORNING = Date.parse("2026-07-12T04:40:00Z");

describe("recorded payloads", () => {
  test("every fixture parses against its tool's result schema unchanged", () => {
    const fixtures = [
      ["search", searchPage("structured")],
      ["search", searchPage("content")],
      ["search", searchPage("content", null)],
      ["read", threadRead("structured")],
      ["read", threadRead("content")],
      ["read", messageRead("structured")],
      ["read", messageRead("content")],
      ["read", labelsRead()],
      ["read", labelsRead(HIDDEN_ON_A_THREAD)],
      ["read", labelsRead(UNSORTED_LABELS)],
      ["read", draftRead()],
      ["read", draftRead(HOSTILE_LINE)],
      ["read", structuredDraftRead()],
      ["read", draftWithoutMessage("structured")],
      ["read", draftWithoutMessage("content")],
      ["read", cutDraftRead()],
      ["read", hostileMessageRead()],
      ["read", pagedThreadRead("structured")],
      ["read", pagedThreadRead("content")],
      ["read", sliceRead("later")],
      ["read", sliceRead("last")],
      [
        "read",
        refusal("read", "not_found", null, "No such Gmail thread, message or draft was found."),
      ],
    ] as const;
    for (const [tool, fixture] of fixtures) {
      expect(
        GOOGLE_RESULT_SCHEMAS[GMAIL_TOOL_NAMES[tool]].parse(JSON.parse(JSON.stringify(fixture))),
        `${tool} ${JSON.stringify(fixture).slice(0, 60)}`,
      ).toEqual(fixture);
    }
  });
});

describe("gmailDate", () => {
  test.each([
    [
      "a message, with its time",
      "2026-07-11T16:02:00Z",
      true,
      { short: "Sat 11 Jul 18:02", full: "Saturday 11 July 2026, 18:02" },
    ],
    [
      "a search row, the day only",
      "2026-07-11T16:02:00Z",
      false,
      { short: "Sat 11 Jul", full: "Saturday 11 July 2026, 18:02" },
    ],
    [
      "late in UTC, the next day in the reader's zone",
      "2026-07-11T23:30:00Z",
      true,
      { short: "Sun 12 Jul 01:30", full: "Sunday 12 July 2026, 01:30" },
    ],
    [
      "just after midnight reads 00, never 24",
      "2026-07-08T22:05:00Z",
      true,
      { short: "Thu 9 Jul 00:05", full: "Thursday 9 July 2026, 00:05" },
    ],
    [
      "September in three letters",
      "2026-09-03T08:00:00Z",
      true,
      { short: "Thu 3 Sep 10:00", full: "Thursday 3 September 2026, 10:00" },
    ],
    [
      "last year's mail names its year",
      "2025-07-11T16:02:00Z",
      true,
      { short: "Fri 11 Jul 2025 18:02", full: "Friday 11 July 2025, 18:02" },
    ],
    [
      "an offset instant",
      "2026-07-11T18:02:00+02:00",
      false,
      { short: "Sat 11 Jul", full: "Saturday 11 July 2026, 18:02" },
    ],
  ] as const)("%s", (_label, iso, time, expected) => {
    expect(gmailDate(iso, { time, timeZone: OGYGIA, now: MORNING })).toEqual({ ...expected, iso });
  });

  test("the year is the reader's: on New Year's Eve in UTC, the reader is already in the next year", () => {
    const now = Date.parse("2026-12-31T23:30:00Z");
    expect(gmailDate("2027-01-01T00:10:00Z", { time: true, timeZone: OGYGIA, now })?.short).toBe(
      "Fri 1 Jan 02:10",
    );
    expect(gmailDate("2026-12-31T20:00:00Z", { time: true, timeZone: OGYGIA, now })?.short).toBe(
      "Thu 31 Dec 2026 22:00",
    );
  });

  test("no time, or one that does not parse, is absent", () => {
    expect(gmailDate(null, { time: true, timeZone: OGYGIA, now: MORNING })).toBeNull();
    expect(
      gmailDate("the eleventh of July", { time: true, timeZone: OGYGIA, now: MORNING }),
    ).toBeNull();
  });
});

describe("structured items carry nothing a sender wrote", () => {
  const dateFor = (iso: string | null) => (iso ? { short: iso, full: iso, iso } : null);

  test("a content hit's structured facts have no untrusted part; its content form keeps exactly the five fields", () => {
    const hit = contentHits[2]!;
    const structured = structuredThread(hit, dateFor);
    expect(Object.keys(structured).sort()).toEqual([
      "date",
      "hasAttachment",
      "labels",
      "messageCount",
      "sizeBucket",
      "starred",
      "threadId",
      "unread",
    ]);
    expect(structured).toMatchObject({
      threadId: hit.thread_id,
      messageCount: 1,
      hasAttachment: true,
      starred: false,
    });
    expect(contentThread(hit, dateFor).untrusted).toEqual(hit.untrusted);
  });

  test("a content message's structured facts have no untrusted part; its content form maps the body and attachments", () => {
    const message = {
      ...raftMessages[2]!,
      attachment_count: 1,
      has_attachment: true,
      untrusted: {
        ...raftMessages[2]!.untrusted,
        attachments: [{ filename: "raft.pdf", mime_type: "application/pdf", size: 2048 }],
      },
    };
    const structured = structuredMessage(message, dateFor);
    expect(Object.keys(structured).sort()).toEqual([
      "attachmentCount",
      "date",
      "hasAttachment",
      "labels",
      "messageId",
      "sizeBucket",
      "starred",
      "unread",
    ]);
    expect(contentMessage(message, dateFor).untrusted).toEqual({
      from: "Calypso <calypso@example.com>",
      to: "Odysseus <odysseus@example.com>",
      cc: null,
      bcc: null,
      subject: "Re: The raft",
      snippet: "Log 1: cut on the point, dried, and lashed to the raft.",
      body: RAFT_SHOWN,
      bodyTruncated: true,
      bodyLength: RAFT_FULL.length,
      attachments: [{ filename: "raft.pdf", mimeType: "application/pdf", size: 2048 }],
    });
  });

  test("an absent flag or count stays absent, never false or zero", () => {
    const message = {
      ...raftMessages[0]!,
      unread: null,
      starred: null,
      has_attachment: null,
      attachment_count: null,
      size_bucket: null,
      internal_date: null,
    };
    expect(structuredMessage(message, dateFor)).toMatchObject({
      unread: null,
      starred: null,
      hasAttachment: null,
      attachmentCount: null,
      sizeBucket: null,
      date: null,
    });
  });
});

describe("a thread page and a body slice (#6040)", () => {
  const dateFor = (iso: string | null) => (iso ? { short: iso, full: iso, iso } : null);
  /** A read result's payload, for the pure pieces that take one. */
  const read = (result: ReturnType<typeof pagedThreadRead>) => {
    if (!result.ok || result.tool !== GMAIL_TOOL_NAMES.read) throw new Error("not a read");
    return result.result;
  };
  const thread = (view: "structured" | "content") => {
    const page = read(pagedThreadRead(view));
    if (page.kind !== "thread") throw new Error("not a thread");
    return page;
  };
  const message = (result: ReturnType<typeof sliceRead>) => {
    const page = read(result);
    if (page.kind !== "message" || page.view !== "content")
      throw new Error("not a content message");
    return page.message;
  };

  test("a content page counts the thread's listing and names each refused message's sender from it", () => {
    expect(threadPaging(thread("content")), "GMAIL_PAGING_CONTENT").toEqual({
      listed: 4,
      refused: [{ messageId: CHART, from: HERMES, cause: "too_large" }],
    });
  });

  test("a message refused only for want of room in this read is told apart from one too large to read", () => {
    const page = pagedThreadRead("content");
    (page as any).result.message_refusals[0].error.reason = "result_budget";
    const mapped = read(page);
    if (mapped.kind !== "thread") throw new Error("not a thread");
    expect(threadPaging(mapped).refused, "GMAIL_PAGING_NO_ROOM").toEqual([
      { messageId: CHART, from: HERMES, cause: "no_room" },
    ]);
  });

  test("a structured page names no sender, the listing having none", () => {
    expect(threadPaging(thread("structured")), "GMAIL_PAGING_STRUCTURED_NO_SENDER").toEqual({
      listed: 4,
      refused: [{ messageId: CHART, cause: "too_large" }],
    });
  });

  test("a thread recorded before pages lists nothing: its page is the whole thread", () => {
    const recorded = read(threadRead("content"));
    if (recorded.kind !== "thread") throw new Error("not a thread");
    expect(threadPaging(recorded), "GMAIL_PAGING_RECORDED").toEqual({ listed: null, refused: [] });
  });

  test("a slice past the body's start carries its offset; one from the start carries none", () => {
    const later = contentMessage(message(sliceRead("later")), dateFor).untrusted;
    expect([later.bodyOffset, later.bodyTruncated], "GMAIL_SLICE_OFFSET_MAPPED").toEqual([
      20_000,
      true,
    ]);
    const last = contentMessage(message(sliceRead("last")), dateFor).untrusted;
    expect([last.bodyOffset, last.bodyTruncated], "GMAIL_LAST_SLICE_OFFSET_MAPPED").toEqual([
      30_768,
      false,
    ]);
    for (const body_offset of [undefined, 0]) {
      const first = {
        ...raftMessages[2]!,
        untrusted: { ...raftMessages[2]!.untrusted, body_offset },
      };
      expect(
        "bodyOffset" in contentMessage(first, dateFor).untrusted,
        "GMAIL_FIRST_SLICE_NO_OFFSET",
      ).toBe(false);
    }
  });

  test("a body the result says goes on is cut, whatever body_truncated says", () => {
    const goesOn = {
      ...raftMessages[2]!,
      untrusted: { ...raftMessages[2]!.untrusted, body_truncated: false, next_body_offset: 30_768 },
    };
    expect(
      contentMessage(goesOn, dateFor).untrusted.bodyTruncated,
      "GMAIL_NEXT_OFFSET_IS_CUT",
    ).toBe(true);
    const ends = {
      ...raftMessages[0]!,
      untrusted: { ...raftMessages[0]!.untrusted, next_body_offset: null },
    };
    expect(contentMessage(ends, dateFor).untrusted.bodyTruncated).toBe(false);
  });
});

describe("a draft and the account's labels (#6004)", () => {
  test("a draft is drawn by its own id", () => {
    expect(gmailDraft({ draft_id: DRAFT_ID })).toEqual({ draftId: DRAFT_ID });
  });

  test("every label stays, in the payload's order, and a count Gmail did not give stays null", () => {
    const labels = accountLabels(UNSORTED_LABELS);
    expect(
      labels.map((label) => label.id),
      "GMAIL_ACCOUNT_LABELS_EVERY_ENTRY",
    ).toEqual(["Label_3", "UNREAD", "Label_5", "STARRED", "Label_1"]);
    expect(labels[2], "GMAIL_ACCOUNT_LABELS_NULL_STAYS_NULL").toEqual({
      id: "Label_5",
      name: "Raft",
      type: "user",
      messagesTotal: null,
      messagesUnread: null,
      threadsTotal: null,
      threadsUnread: null,
    });
    expect(labels[0]).toEqual({
      id: "Label_3",
      name: "Voyage",
      type: "user",
      messagesTotal: 31,
      messagesUnread: 0,
      threadsTotal: 9,
      threadsUnread: 0,
    });
  });
});

describe("restOfBody", () => {
  test.each([
    [
      "the rest after what Brain read",
      RAFT_SHOWN,
      raftBody(),
      { rest: RAFT_FULL.slice(32_768), truncated: false },
    ],
    [
      "the whole body when Brain read none of it",
      "",
      raftBody(),
      { rest: RAFT_FULL, truncated: false },
    ],
    ["a null shown body counts as none", null, raftBody(), { rest: RAFT_FULL, truncated: false }],
    [
      "the display route's own cut is passed on",
      RAFT_SHOWN,
      raftBody({ body_truncated: true }),
      { rest: RAFT_FULL.slice(32_768), truncated: true },
    ],
    [
      "a different first character",
      RAFT_SHOWN,
      raftBody({ body_text: `x${RAFT_FULL.slice(1)}` }),
      null,
    ],
    [
      "a different last character of what Brain read",
      RAFT_SHOWN,
      raftBody({ body_text: `${RAFT_SHOWN.slice(0, -1)}#${RAFT_FULL.slice(32_768)}` }),
      null,
    ],
    ["a shorter body", RAFT_SHOWN, raftBody({ body_text: RAFT_SHOWN.slice(0, 100) }), null],
    [
      "the same body: nothing is left to show",
      RAFT_SHOWN,
      raftBody({ body_text: RAFT_SHOWN }),
      null,
    ],
    ["no text body", RAFT_SHOWN, raftBody({ body_text: null }), null],
  ] as const)("%s", (_label, shown, body, expected) => {
    expect(restOfBody(shown, body)).toEqual(expected);
  });
});

/** Calypso's tally read on from a later point (#6057): characters 20,001 to 36,000. */
const SLICE = RAFT_FULL.slice(20_000, 36_000);
/** The full body with one character changed at `at`. */
const changedAt = (at: number) => `${RAFT_FULL.slice(0, at)}#${RAFT_FULL.slice(at + 1)}`;

describe("restOfBody of a slice that starts past the body's start (#6057)", () => {
  test.each([
    ["what follows the slice", raftBody(), { rest: RAFT_FULL.slice(36_000), truncated: false }],
    [
      "the display route's own cut is passed on",
      raftBody({ body_truncated: true }),
      { rest: RAFT_FULL.slice(36_000), truncated: true },
    ],
    ["a different first character of the slice", raftBody({ body_text: changedAt(20_000) }), null],
    ["a different last character of the slice", raftBody({ body_text: changedAt(35_999) }), null],
    ["the slice's text moved later", raftBody({ body_text: `x${RAFT_FULL}` }), null],
    [
      "a body that ends with the slice: nothing is left to show",
      raftBody({ body_text: RAFT_FULL.slice(0, 36_000) }),
      null,
    ],
    [
      "a body that ends inside the slice",
      raftBody({ body_text: RAFT_FULL.slice(0, 30_000) }),
      null,
    ],
    ["no text body", raftBody({ body_text: null }), null],
  ] as const)("%s", (_label, body, expected) => {
    expect(restOfBody(SLICE, body, 20_000)).toEqual(expected);
  });
});

describe("beginsWithRead of a slice that starts past the body's start (#6057)", () => {
  test.each([
    ["the full body", raftBody(), true],
    ["a body that ends with the slice", raftBody({ body_text: RAFT_FULL.slice(0, 36_000) }), true],
    ["a different character in the slice", raftBody({ body_text: changedAt(30_000) }), false],
    ["a different character before the slice", raftBody({ body_text: changedAt(19_999) }), true],
    ["the slice's text moved later", raftBody({ body_text: `x${RAFT_FULL}` }), false],
    [
      "a body that ends inside the slice",
      raftBody({ body_text: RAFT_FULL.slice(0, 30_000) }),
      false,
    ],
    [
      "a display body the route cut inside the slice cannot tell",
      raftBody({ body_text: RAFT_FULL.slice(0, 30_000), body_truncated: true }),
      true,
    ],
    [
      "a display body the route cut inside the slice that already differs there has changed",
      raftBody({ body_text: changedAt(25_000).slice(0, 30_000), body_truncated: true }),
      false,
    ],
    [
      "a display body the route cut before the slice cannot tell",
      raftBody({ body_text: RAFT_FULL.slice(0, 10_000), body_truncated: true }),
      true,
    ],
    ["no text body", raftBody({ body_text: null }), false],
  ] as const)("%s", (_label, body, expected) => {
    expect(beginsWithRead(SLICE, body, 20_000)).toBe(expected);
  });
});

describe("beginsWithRead (#6004)", () => {
  test.each([
    ["the full body after what Brain read", RAFT_SHOWN, raftBody(), true],
    ["the same body", RAFT_SHOWN, raftBody({ body_text: RAFT_SHOWN }), true],
    [
      "a different first character",
      RAFT_SHOWN,
      raftBody({ body_text: `x${RAFT_FULL.slice(1)}` }),
      false,
    ],
    ["a shorter body", RAFT_SHOWN, raftBody({ body_text: RAFT_SHOWN.slice(0, 100) }), false],
    ["no text body, after Brain read some", RAFT_SHOWN, raftBody({ body_text: null }), false],
    ["no text body, when Brain read none", "", raftBody({ body_text: null }), true],
    ["a null shown body counts as none", null, raftBody({ body_text: "Ithaca" }), true],
  ] as const)("%s", (_label, shown, body, expected) => {
    expect(beginsWithRead(shown, body)).toBe(expected);
  });
});

describe("detailErrorState", () => {
  const expected: Record<GoogleErrorCode, ReturnType<typeof detailErrorState>> = {
    not_found: "gone",
    unavailable: "unavailable",
    transport_incompatible: "unavailable",
    policy_denied: "unavailable",
    rate_limited: "rate-limited",
    invalid_input: "error",
    approval_declined: "error",
    approval_denied: "error",
    forbidden: "error",
    upstream_error: "error",
    draft_not_displayable: "error",
    draft_locked: "error",
    recording_unavailable: "error",
    outcome_unknown: "error",
    already_sent: "error",
    too_large: "error",
  };

  test("every route code has its state", () => {
    expect(Object.keys(expected).sort()).toEqual([...GOOGLE_ERROR_CODES].sort());
    expect(
      Object.fromEntries(GOOGLE_ERROR_CODES.map((code) => [code, detailErrorState(code, null)])),
    ).toEqual(expected);
  });

  test("only approval_denied with reason no_session_grant waits on the session grant; every other code and reason keeps its state (#5542)", () => {
    const ungranted = Object.fromEntries(
      GOOGLE_ERROR_CODES.map((code) => [code, detailErrorState(code, "no_session_grant")]),
    );
    expect(ungranted, "GMAIL_DETAIL_ONLY_NO_SESSION_GRANT_NEEDS_GRANT").toEqual({
      ...expected,
      approval_denied: "needs-grant",
    });
    for (const reason of [null, "approval", "no_card", "no_session_grant_", "NO_SESSION_GRANT"]) {
      expect(
        detailErrorState("approval_denied", reason),
        `GMAIL_DETAIL_OTHER_APPROVAL_DENIED_IS_ERROR: ${reason}`,
      ).toBe("error");
    }
  });
});

describe("detailFailure (#6004)", () => {
  test.each([
    ["no answer at all", "upstream_error", "host_no_answer", { by: "none" }],
    [
      "a status from Brain's server with no typed error",
      "upstream_error",
      "host_http_504",
      { by: "host", status: 504 },
    ],
    [
      "an answer that is not this message's body",
      "upstream_error",
      "host_malformed",
      { by: "host" },
    ],
    ["Gmail's failure, passed on by the host", "upstream_error", "transient_http", { by: "gmail" }],
    ["Gmail's tool error", "upstream_error", "tool_error", { by: "gmail" }],
    ["a failed Gmail read with no reason", "upstream_error", null, { by: "gmail" }],
    ["Gmail's own 403", "forbidden", "http_403", { by: "gmail", status: "forbidden" }],
    // A message larger than Gmail's MCP server can return through the host is Gmail's side (#6012).
    ["a message too large for Gmail's server", "too_large", "output_too_large", { by: "gmail" }],
    ["the route's owner check", "forbidden", "not_owner", { by: "host", status: "forbidden" }],
    ["a forbidden with no reason", "forbidden", null, { by: "host", status: "forbidden" }],
    [
      "an id the route refuses",
      "invalid_input",
      "message",
      { by: "host", status: "invalid_input" },
    ],
    ["Google's approval, declined by the host", "approval_denied", "approval", { by: "host" }],
    [
      "Google disconnected on this host",
      "unavailable",
      "disconnected",
      { by: "host", reason: "not_connected" },
    ],
    ["no token file", "unavailable", "token_missing", { by: "host", reason: "not_connected" }],
    ["the kit's own word", "unavailable", "not_connected", { by: "host", reason: "not_connected" }],
    ["revoked access", "unavailable", "revoked", { by: "host", reason: "revoked" }],
    ["restricted access", "unavailable", "restricted", { by: "host", reason: "restricted" }],
    ["a reason with no words of its own", "unavailable", "token_key_unset", undefined],
    ["no reason", "unavailable", null, undefined],
    ["a reason named like an object's own key", "unavailable", "constructor", undefined],
    ["a policy refusal", "policy_denied", "disabled", undefined],
    ["a revoked reason under another code", "policy_denied", "revoked", undefined],
    ["a transport the host does not read", "transport_incompatible", "unexpected_shape", undefined],
    ["a miss", "not_found", null, undefined],
    ["the rate limit", "rate_limited", "http_429", undefined],
    ["no session grant", "approval_denied", "no_session_grant", undefined],
  ] as const)("%s", (_label, code, reason, expected) => {
    expect(detailFailure(code, reason)).toEqual(expected);
  });

  test("every code drawn as error says who answered, and no other state does without a reason", () => {
    for (const code of GOOGLE_ERROR_CODES)
      expect(
        detailFailure(code, null) !== undefined,
        `GMAIL_DETAIL_FAILURE_FOR_EVERY_ERROR: ${code}`,
      ).toBe(detailErrorState(code, null) === "error");
  });
});

describe("gmailRowMeta", () => {
  test.each([
    ["no result yet", null, "read"],
    ["a structured search", searchPage("structured"), "read · structured view"],
    ["a content thread", threadRead("content"), "read · content view"],
    ["the label list", labelsRead(), "read · structured view"],
    ["a content draft", draftRead(), "read · content view"],
    [
      "a refusal",
      refusal("search", "unavailable", "not_connected", "Gmail is not connected."),
      "read · no result",
    ],
    [
      "a refusal of input the host could not read, so never classified",
      refusal("read", "invalid_input", "id", "That is not a Gmail thread id."),
      "no result",
    ],
  ] as const)("%s", (_label, result, meta) => {
    expect(gmailRowMeta(result)).toBe(meta);
  });
});
