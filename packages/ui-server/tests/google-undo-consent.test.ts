/**
 * The owner's Undo as consent (#4217): the two answers the undo gives Google
 * on the owner's behalf, as units. Google's confirmation of a write is
 * answered Allow once only for the undo's own request in flight, with the
 * same tool and arguments, once; Google's approval of a read only for a
 * precondition read of the undo's own target, once each, while the undo reads
 * its precondition, and for a draft update's read-back of its own draft, once,
 * while the undo runs (#5599). Everything else is declined. An answer is recorded as
 * given only once it is sent, and each request of an undo's read passes its
 * live checks as it leaves. The same answers against the fake MCP server are
 * in `google-undo.test.ts`.
 *
 * Keyless and offline.
 */
import { expect, test } from "bun:test";
import type {
  GmailUndoTarget,
  GoogleMcpClient,
  McpApproval,
} from "@schlessera/brain-common/internal/google-mcp";
import type { GoogleError } from "@schlessera/brain-common/internal/google-operations";
import type { GoogleCallAudit } from "../src/google/host.js";
import type { GoogleReadApprovalAudit } from "../src/google/read-approvals.js";
import {
  admitUndoRead,
  answerUndoRead,
  googleUndoConfirmations,
  googleUndoRead,
  googleUndoReads,
  namingTargetThreads,
  openUndoReadBack,
  openUndoReads,
  unsentUndoRead,
} from "../src/google/undo.js";
import { HALL, LOOM } from "../../common/tests/support/google-mcp-mailbox.js";

test("the undo confirms only the request in flight, with its own tool and input, once, and only while it is live", () => {
  const own = {
    tool: "update_message_labels" as const,
    arguments: { messageId: HALL, addLabelIds: ["INBOX"] },
  };
  const choices = ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"];
  const confirmations = (
    current: () => { index: number; request: typeof own } | null = () => ({
      index: 0,
      request: own,
    }),
  ) => {
    const audit: NonNullable<GoogleCallAudit["confirmations"]> = [];
    let live: GoogleError | null = null;
    return {
      audit,
      hooks: googleUndoConfirmations({ current, live: () => live, audit }),
      fail: (error: GoogleError | null) => {
        live = error;
      },
    };
  };
  const declined = { reason: "undo_confirmation_declined" };
  for (const [name, request] of [
    ["another message", { tool: own.tool, arguments: { messageId: LOOM, addLabelIds: ["INBOX"] } }],
    [
      "another label",
      { tool: own.tool, arguments: { messageId: HALL, addLabelIds: ["Label_12"] } },
    ],
    [
      "a label removed besides",
      {
        tool: own.tool,
        arguments: { messageId: HALL, addLabelIds: ["INBOX"], removeLabelIds: ["UNREAD"] },
      },
    ],
    // The same arguments under another tool: still not the undo's request.
    ["another tool", { tool: "trash_message" as const, arguments: own.arguments }],
  ] as const) {
    const c = confirmations();
    expect(
      c.hooks.confirm({ ...request, choices }),
      `UNDO_CONFIRM_OTHER_INPUT_DECLINED ${name}`,
    ).toMatchObject(declined);
    expect(c.hooks.answer(), `UNDO_CONFIRM_NOTHING_PENDING ${name}`).toMatchObject({
      reason: "missing_confirmation",
    });
    expect(c.audit, `UNDO_CONFIRM_OTHER_INPUT_AUDITED ${name}`).toEqual([
      { tool: request.tool, choices, answeredBy: "none", choice: null, reason: "not_undo_request" },
    ]);
  }
  // Its own request, key order aside, is confirmed once; asked again for the same request, it is declined.
  const c = confirmations();
  expect(
    c.hooks.confirm({
      tool: own.tool,
      arguments: { addLabelIds: ["INBOX"], messageId: HALL },
      choices,
    }),
    "UNDO_CONFIRM_OWN_ALLOWED",
  ).toBeNull();
  expect(c.audit[0], "UNDO_CONFIRM_NOT_YET_SENT").toMatchObject({
    answeredBy: "none",
    choice: null,
  });
  expect(c.hooks.answer(), "UNDO_CONFIRM_ANSWER_SENT").toBeNull();
  expect(c.audit[0], "UNDO_CONFIRM_ANSWER_RECORDED").toEqual({
    tool: own.tool,
    choices,
    answeredBy: "undo",
    choice: "ALLOW_ONCE",
    reason: null,
  });
  expect(c.hooks.confirm({ ...own, choices }), "UNDO_CONFIRM_ONCE").toMatchObject(declined);
  // No request in flight: nothing to confirm.
  expect(
    confirmations(() => null).hooks.confirm({ ...own, choices }),
    "UNDO_CONFIRM_NONE_IN_FLIGHT",
  ).toMatchObject(declined);
  // The live checks, before the decision and again before the answer leaves.
  const stale: GoogleError = {
    code: "policy_denied",
    reason: "policy_changed",
    message: "The Google policy changed.",
  };
  const d = confirmations();
  d.fail(stale);
  expect(d.hooks.confirm({ ...own, choices }), "UNDO_CONFIRM_LIVE_CHECKED").toEqual(stale);
  const e = confirmations();
  expect(e.hooks.confirm({ ...own, choices })).toBeNull();
  e.fail(stale);
  expect(e.hooks.answer(), "UNDO_CONFIRM_ANSWER_WITHHELD").toEqual(stale);
  // The Undo click's answer that never left is withheld, as its approvals' are (#5599 item 49).
  const g = confirmations();
  expect(g.hooks.confirm({ ...own, choices })).toBeNull();
  g.hooks.unsent({ code: "policy_denied", reason: "cancelled", message: "Cancelled." });
  expect([...e.audit, ...g.audit], "UNDO_CONFIRM_WITHHELD_AUDITED").toEqual([
    {
      tool: own.tool,
      choices,
      answeredBy: "undo",
      choice: null,
      reason: "policy_changed",
      withheld: true,
    },
    {
      tool: own.tool,
      choices,
      answeredBy: "undo",
      choice: null,
      reason: "cancelled",
      withheld: true,
    },
  ]);
});

test("the undo's read approval answers only its own targets' precondition reads, once each, while it is open and live", () => {
  const read = (
    operation: McpApproval["operation"],
    tool: McpApproval["tool"],
    args: Record<string, unknown>,
    choices = ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
  ): McpApproval => ({ operation, tool, arguments: args, choices });
  const own = read("gmail.message.get", "get_message", {
    messageId: HALL,
    messageFormat: "MINIMAL",
  });
  let live: GoogleError | null = null;
  const reads = googleUndoReads(),
    inFlight = googleUndoRead();
  const audit: GoogleReadApprovalAudit[] = [];
  expect(answerUndoRead(reads, own, audit, inFlight), "UNDO_READ_CLOSED_DECLINED").toBeNull();
  reads.live = () => live;
  openUndoReads(reads, {
    kind: "gmail.modify",
    changes: [{ message_id: HALL, add_label_ids: ["INBOX"], remove_label_ids: [] }],
  });
  // A read the host sends names itself to the approval it raises; one that does not cannot have its answer sent.
  expect(answerUndoRead(reads, own, audit, undefined), "UNDO_READ_UNADMITTED_DECLINED").toBeNull();
  for (const [name, request] of [
    [
      "another message",
      read("gmail.message.get", "get_message", { messageId: LOOM, messageFormat: "MINIMAL" }),
    ],
    [
      "its full content",
      read("gmail.message.get", "get_message", { messageId: HALL, messageFormat: "FULL_CONTENT" }),
    ],
    [
      "its thread, not named by its read",
      read("gmail.thread.get", "get_thread", { threadId: HALL, messageFormat: "MINIMAL" }),
    ],
    [
      "a search",
      read("gmail.search", "search_threads", {
        query: "from:penelope",
        pageSize: 10,
        view: "THREAD_VIEW_MINIMAL",
      }),
    ],
  ] as const)
    expect(
      answerUndoRead(reads, request, audit, inFlight),
      `UNDO_READ_OTHER_DECLINED ${name}`,
    ).toBeNull();
  expect(
    answerUndoRead(
      reads,
      read("gmail.message.get", "get_message", own.arguments, ["ALLOW_TOOL_ALWAYS", "DENY_ONCE"]),
      audit,
      inFlight,
    ),
    "UNDO_READ_NEEDS_ALLOW_ONCE",
  ).toBeNull();
  live = { code: "policy_denied", reason: "policy_changed", message: "The Google policy changed." };
  expect(answerUndoRead(reads, own, audit, inFlight), "UNDO_READ_LIVE_CHECKED").toBeNull();
  live = null;
  expect(answerUndoRead(reads, own, audit, inFlight), "UNDO_READ_OWN_ALLOWED").toBe("ALLOW_ONCE");
  // Decided, not sent: nothing is recorded as answered until the answer leaves.
  expect(audit.at(-1), "UNDO_READ_NOT_YET_SENT").toEqual({
    tool: "get_message",
    answeredBy: "none",
    choice: null,
    reason: null,
  });
  expect(admitUndoRead(reads, inFlight), "UNDO_READ_ANSWER_SENT").toBeNull();
  expect(audit.at(-1), "UNDO_READ_ANSWER_RECORDED").toEqual({
    tool: "get_message",
    answeredBy: "undo",
    choice: "ALLOW_ONCE",
    reason: null,
  });
  expect(answerUndoRead(reads, own, audit, inFlight), "UNDO_READ_ONCE").toBeNull();
  expect(
    audit.map((entry) => [entry.answeredBy, entry.choice, entry.reason]),
    "UNDO_READ_ANSWERS_AUDITED",
  ).toEqual([
    ["none", null, "undo_reads_closed"],
    ["none", null, "undo_reads_closed"],
    ...Array.from({ length: 4 }, () => ["none", null, "not_undo_target"]),
    ["none", null, "allow_once_not_offered"],
    ["none", null, "policy_changed"],
    ["undo", "ALLOW_ONCE", null],
    ["none", null, "not_undo_target"],
  ]);
});

test("while the undo runs, its read approval answers only a draft update's read-back of its own draft, once; a modify's undo answers none (#5599)", () => {
  const choices = ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"];
  const draftRead = (draftId: string, messageFormat = "FULL_CONTENT"): McpApproval => ({
    operation: "gmail.draft.get",
    tool: "get_draft",
    arguments: { draftId, messageFormat },
    choices,
  });
  const draft: GmailUndoTarget = {
    kind: "gmail.draft.restore",
    draft_id: "r-ithaca-voyage",
    created_by_brain_kit: true,
    fingerprint: "loom",
    snapshot: { to: [], cc: [], bcc: [], subject: "Ithaca", body: "The ship is ready." },
  };
  const reads = googleUndoReads(),
    audit: GoogleReadApprovalAudit[] = [];
  reads.live = () => null;
  openUndoReadBack(reads, draft);
  for (const [name, request] of [
    ["another draft", draftRead("r-sparta-voyage")],
    ["its draft in another format", draftRead("r-ithaca-voyage", "MINIMAL")],
    [
      "its thread",
      {
        operation: "gmail.thread.get",
        tool: "get_thread",
        arguments: { threadId: "ithaca-loom-thread", messageFormat: "MINIMAL" },
        choices,
      } as McpApproval,
    ],
    [
      "a message",
      {
        operation: "gmail.message.get",
        tool: "get_message",
        arguments: { messageId: HALL, messageFormat: "MINIMAL" },
        choices,
      } as McpApproval,
    ],
  ] as const)
    expect(
      answerUndoRead(reads, request, audit, googleUndoRead()),
      `UNDO_READBACK_OTHER_DECLINED ${name}`,
    ).toBeNull();
  expect(
    answerUndoRead(reads, draftRead("r-ithaca-voyage"), audit, googleUndoRead()),
    "UNDO_READBACK_OWN_ALLOWED",
  ).toBe("ALLOW_ONCE");
  expect(
    answerUndoRead(reads, draftRead("r-ithaca-voyage"), audit, googleUndoRead()),
    "UNDO_READBACK_ONCE",
  ).toBeNull();
  // A modify's undo reads nothing while it runs: its own message's precondition read is not approvable then.
  const modify = googleUndoReads();
  modify.live = () => null;
  openUndoReadBack(modify, {
    kind: "gmail.modify",
    changes: [{ message_id: HALL, add_label_ids: ["INBOX"], remove_label_ids: [] }],
  });
  expect(
    answerUndoRead(
      modify,
      {
        operation: "gmail.message.get",
        tool: "get_message",
        arguments: { messageId: HALL, messageFormat: "MINIMAL" },
        choices,
      },
      audit,
      googleUndoRead(),
    ),
    "UNDO_RUNNING_MODIFY_APPROVES_NONE",
  ).toBeNull();
  expect(
    audit.map((entry) => entry.reason),
    "UNDO_READBACK_ANSWERS_AUDITED",
  ).toEqual([
    ...Array.from({ length: 4 }, () => "not_undo_target"),
    null,
    "not_undo_target",
    "not_undo_target",
  ]);
});

test("a draft's read names its thread approvable while the precondition is read, never while the undo runs (#5599)", async () => {
  const draft: GmailUndoTarget = {
    kind: "gmail.draft.restore",
    draft_id: "r-ithaca-voyage",
    created_by_brain_kit: true,
    fingerprint: "loom",
    snapshot: { to: [], cc: [], bcc: [], subject: "Ithaca", body: "The ship is ready." },
  };
  const client = {
    start: async () => ({ ok: true }),
    write: async () => ({ ok: true }),
    execute: async () => ({
      ok: true,
      value: { id: "r-ithaca-voyage", threadId: "ithaca-loom-thread" },
    }),
  } as unknown as GoogleMcpClient;
  const threadRead: McpApproval = {
    operation: "gmail.thread.get",
    tool: "get_thread",
    arguments: { threadId: "ithaca-loom-thread", messageFormat: "MINIMAL" },
    choices: ["ALLOW_ONCE", "DENY_ONCE"],
  };
  const approvable = async (open: typeof openUndoReads) => {
    const reads = googleUndoReads(),
      audit: GoogleReadApprovalAudit[] = [];
    reads.live = () => null;
    open(reads, draft);
    await namingTargetThreads(client, reads, draft, true).execute("gmail.draft.get", {
      draftId: "r-ithaca-voyage",
      messageFormat: "FULL_CONTENT",
    });
    return answerUndoRead(reads, threadRead, audit, googleUndoRead());
  };
  expect(await approvable(openUndoReads), "UNDO_PRECONDITION_NAMES_THREAD").toBe("ALLOW_ONCE");
  expect(await approvable(openUndoReadBack), "UNDO_READBACK_NAMES_NO_THREAD").toBeNull();
});

test("each request of an undo's read passes its live checks as it leaves, and an approval answer is recorded only once it is sent", () => {
  const approval: McpApproval = {
    operation: "gmail.message.get",
    tool: "get_message",
    arguments: { messageId: HALL, messageFormat: "MINIMAL" },
    choices: ["ALLOW_ONCE", "DENY_ONCE"],
  };
  const stale: GoogleError = {
    code: "policy_denied",
    reason: "not_owner",
    message: "Undo is the brain's owner's only.",
  };
  // Before the undo has its live checks, nothing of it leaves.
  expect(
    admitUndoRead(googleUndoReads(), googleUndoRead()),
    "UNDO_READ_ADMIT_BEFORE_LIVE",
  ).toMatchObject({ code: "unavailable", reason: "state_unavailable" });
  const decided = () => {
    let live: GoogleError | null = null;
    const reads = googleUndoReads(),
      inFlight = googleUndoRead(),
      audit: GoogleReadApprovalAudit[] = [];
    reads.live = () => live;
    openUndoReads(reads, {
      kind: "gmail.modify",
      changes: [{ message_id: HALL, add_label_ids: ["INBOX"], remove_label_ids: [] }],
    });
    expect(answerUndoRead(reads, approval, audit, inFlight)).toBe("ALLOW_ONCE");
    return {
      reads,
      inFlight,
      audit,
      fail: (error: GoogleError) => {
        live = error;
      },
    };
  };
  // The answer's request: the undo stopped while it waited for its token. Withheld, with why, and the undo ends with it.
  // One rule for an answer that never left (#5576, #5599 item 7): the Undo click chose it, so it keeps `undo`.
  const a = decided();
  a.fail(stale);
  expect(admitUndoRead(a.reads, a.inFlight), "UNDO_READ_ANSWER_WITHHELD").toEqual(stale);
  expect(a.audit, "UNDO_READ_WITHHELD_AUDITED").toEqual([
    { tool: "get_message", answeredBy: "undo", choice: null, reason: "not_owner", withheld: true },
  ]);
  expect(a.reads.stopped, "UNDO_READ_STOP_KEPT").toEqual(stale);
  // A read with no answer waiting is stopped the same way, and the first stop is the one kept.
  expect(admitUndoRead(a.reads, googleUndoRead()), "UNDO_READ_REQUEST_STOPPED").toEqual(stale);
  // The answer's request failed before it left: withheld the same way, with the failure's reason.
  const b = decided();
  unsentUndoRead(b.inFlight, {
    code: "unavailable",
    reason: "credential",
    message: "The Google credential is unavailable.",
  });
  expect(b.audit, "UNDO_READ_UNSENT_RECORDED").toEqual([
    { tool: "get_message", answeredBy: "undo", choice: null, reason: "credential", withheld: true },
  ]);
  // Once sent, a later failure of the read changes nothing it recorded.
  const c = decided();
  expect(admitUndoRead(c.reads, c.inFlight)).toBeNull();
  unsentUndoRead(c.inFlight, {
    code: "upstream_error",
    reason: "connection",
    message: "Google did not complete the request.",
  });
  expect(c.audit, "UNDO_READ_SENT_STAYS_RECORDED").toEqual([
    { tool: "get_message", answeredBy: "undo", choice: "ALLOW_ONCE", reason: null },
  ]);
});
