/**
 * Gmail reads in pages within one result budget (#6012) against the fake MCP
 * server: a thread over the transport's response cap reads completely, page by
 * page, from a light listing; a cut body continues at `next_body_offset`; no
 * read or search result is over the budget; a size limit refuses as one, and
 * says which call can still help; a thread cursor is bound to its
 * conversation, thread, view, account and connection generation.
 *
 * Keyless and offline: the fake MCP server from packages/common/tests/support only.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GOOGLE_GENERATION_FILE } from "@schlessera/brain-common/internal/google-token";
import {
  contentGmailDraft,
  contentGmailMessageResult,
  gmailResultChars,
  resolveGooglePolicy,
  type GooglePolicy,
} from "@schlessera/brain-common/internal/google-operations";
import type { McpDraft, McpMessage } from "@schlessera/brain-common/internal/google-mcp";
import {
  GOOGLE_RESULT_SCHEMAS,
  type GoogleToolCall,
  type GoogleToolResult,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { fakeMcp, type Step } from "../../common/tests/support/google-mcp.ts";
import { createGoogleToolsHost, type GoogleToolsTurn } from "../src/google/host.js";
import { TRAINING_CONFIRMED } from "./fixtures/google-host-fixture.js";

/** The budget every Gmail read and search result is held to, JSON-encoded with its envelope (#6012). */
const BUDGET = 40_000;
/** The transport's default response cap. */
const CAP = 8 * 1024 * 1024;
/** How far a cut body's next slice reaches back into the one before (#6012 review F3). */
const OVERLAP = 2_000;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const POLICY = (hidden: string[] = [], account = "odysseus@example.com"): GooglePolicy =>
  resolveGooglePolicy({
    enabled: true,
    account,
    services: ["gmail"],
    gmail: { hidden_labels: hidden },
  });

const VOYAGE = "19a0c3d2e4f50800";
const HARBOR = "19a0c3d2e4f50900";
const id = (thread: string, index: number) =>
  `${thread.slice(0, 14)}${(index + 1).toString(16).padStart(2, "0")}`;

/** One letter of Odysseus's voyage: `chars` long, its start and end naming it. */
function letter(index: number, chars: number): string {
  const head = `Letter ${index + 1} from the voyage.\n`;
  const tail = `\nThe end of letter ${index + 1}.`;
  const line = "Day by day the ship holds its course for Pylos.\n";
  return (
    head +
    line.repeat(Math.ceil(chars / line.length)).slice(0, chars - head.length - tail.length) +
    tail
  );
}

interface Mail {
  thread: string;
  messages: McpMessage[];
}

/** A thread of `count` messages, each with a body of `chars` characters. */
function voyage(
  thread: string,
  count: number,
  chars: number,
  labels: (i: number) => string[] = () => ["INBOX"],
): Mail {
  return {
    thread,
    messages: Array.from({ length: count }, (_, i) => ({
      id: id(thread, i),
      threadId: thread,
      labelIds: labels(i),
      sender: "Penelope <penelope@example.com>",
      toRecipients: ["odysseus@example.com"],
      subject: "The voyage home",
      date: `Sun, 12 Jul 2026 0${i % 10}:00:00 +0000`,
      internalDate: String(1_783_843_200_000 + i * 60_000),
      sizeEstimate: chars + 1_024,
      snippet: "The ship holds its course.",
      plaintextBody: letter(i, chars),
    })),
  };
}

/** Google's answers for these threads: a listing without bodies for `MINIMAL`, every body for `FULL_CONTENT`. */
function gmail(
  threads: Mail[],
  extra: (name: string, args: Record<string, unknown>) => Step | undefined = () => undefined,
) {
  const requests: { name: string; args: Record<string, unknown> }[] = [];
  const fake = fakeMcp({
    respond: (name, args) => {
      requests.push({ name, args });
      const own = extra(name, args);
      if (own) return own;
      if (name === "list_labels")
        return {
          data: { labels: [{ labelId: "Label_12", name: "Ithaca/Household", labelType: "USER" }] },
        };
      if (name === "get_thread") {
        const mail = threads.find((t) => t.thread === args.threadId);
        if (!mail) return { result: { isError: true } };
        const messages =
          args.messageFormat === "FULL_CONTENT"
            ? mail.messages
            : mail.messages.map(
                ({ plaintextBody: _body, sizeEstimate: _size, internalDate: _date, ...listed }) =>
                  listed,
              );
        return { data: { id: mail.thread, messages, messageCount: messages.length } };
      }
      if (name === "get_message") {
        const message = threads.flatMap((t) => t.messages).find((m) => m.id === args.messageId);
        return message ? { data: message } : { result: { isError: true } };
      }
      return undefined;
    },
  });
  cleanups.push(() => void fake.stop());
  return { fake, requests };
}

function generation(home: string, value: string) {
  const temporary = join(home, ".generation.tmp");
  writeFileSync(temporary, `${value}\n`, { mode: 0o600 });
  renameSync(temporary, join(home, GOOGLE_GENERATION_FILE));
}

function harness(mail: ReturnType<typeof gmail>) {
  const temp = join(import.meta.dir, "../../../tmp");
  mkdirSync(temp, { recursive: true });
  const home = mkdtempSync(join(temp, "brain-gmail-pages-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  generation(home, "11111111111111111111111111111111");
  const account = { email: "odysseus@example.com", subject: "ithaca-owner" as string | null };
  const host = createGoogleToolsHost({
    training: TRAINING_CONFIRMED,
    fetch: mail.fake.fetch,
    credential: {
      status: async () => ({
        state: "available",
        reason: null,
        detail: null,
        home: { path: home, check: "ok" },
        token: { present: true, opens: true },
        account: { ...account },
        scopes: [],
        writeScope: false,
        connectedAt: "2026-07-12T09:00:00Z",
        revoked: false,
      }),
      accessToken: async () => "loom",
      onInvalidToken: async () => true,
    },
    principal: () => "owner",
    untrusted: async () => {},
  });
  const turn = (overrides: { policy?: GooglePolicy; session?: string } = {}): GoogleToolsTurn => ({
    turnId: "turn-voyage",
    principalId: "odysseus",
    sessionId: () => overrides.session ?? "sess-voyage",
    posture: "interactive",
    policy: () => overrides.policy ?? POLICY(),
    routing: async () => null,
    tainted: () => false,
  });
  const call = (tool: string, input: unknown, at = turn()) =>
    host.call(at, { tool, input } as GoogleToolCall);
  const read = (input: Record<string, unknown>, at = turn()) =>
    call("brain_google_gmail_read", input, at);
  return { host, home, account, turn, call, read, sent: () => mail.fake.calls.length };
}

/** The result's length as a backend hands it to the model (`packages/ui-sdk/src/server/bridge-tools/google.ts`). */
const chars = (result: GoogleToolResult) => JSON.stringify(result).length;
const valid = (result: GoogleToolResult) =>
  (
    GOOGLE_RESULT_SCHEMAS[result.tool] as { safeParse(value: unknown): { success: boolean } }
  ).safeParse(result).success;

type Page = {
  messages: {
    message_id: string;
    untrusted?: {
      body_text: string | null;
      next_body_offset?: number | null;
      body_truncated: boolean;
    };
  }[];
  messages_listed?: { message_id: string }[];
  message_refusals?: {
    message_id: string;
    error: { code: string; reason: string | null; message: string };
  }[];
  next_cursor?: string | null;
};
const page = (result: GoogleToolResult): Page => (result as unknown as { result: Page }).result;

test("a thread whose whole answer is over the transport cap reads completely in pages within the budget", async () => {
  // Eight letters of 1.1 MB: the thread's FULL_CONTENT answer is over 8 MiB.
  const mail = voyage(VOYAGE, 8, 1_100_000);
  expect(JSON.stringify(mail.messages).length, "GMAIL_FIXTURE_OVER_CAP").toBeGreaterThan(CAP);
  const google = gmail([mail]);
  const h = harness(google);
  const pages: GoogleToolResult[] = [];
  let cursor: string | null | undefined;
  do {
    const result = await h.read({ target: "thread", id: VOYAGE, ...(cursor ? { cursor } : {}) });
    expect(result, "GMAIL_THREAD_OVER_CAP_PAGE_READS").toMatchObject({
      ok: true,
      result: { kind: "thread" },
    });
    expect(chars(result), "GMAIL_THREAD_PAGE_WITHIN_BUDGET").toBeLessThanOrEqual(BUDGET);
    expect(valid(result), "GMAIL_THREAD_PAGE_SCHEMA").toBe(true);
    pages.push(result);
    cursor = page(result).next_cursor;
    expect(pages.length, "GMAIL_THREAD_PAGES_END").toBeLessThanOrEqual(8);
  } while (cursor);
  const ids = mail.messages.map((message) => message.id);
  expect(pages.length, "GMAIL_THREAD_SEVERAL_PAGES").toBeGreaterThan(1);
  expect(
    pages.flatMap((result) => page(result).messages.map((message) => message.message_id)),
    "GMAIL_THREAD_EVERY_MESSAGE_ONCE_IN_ORDER",
  ).toEqual(ids);
  for (const result of pages)
    expect(
      page(result).messages_listed?.map((entry) => entry.message_id),
      "GMAIL_THREAD_EVERY_PAGE_LISTS_EVERY_MESSAGE",
    ).toEqual(ids);
  // Each body starts where Google's does and says where it goes on.
  for (const result of pages)
    for (const message of page(result).messages) {
      const body = mail.messages.find((m) => m.id === message.message_id)!.plaintextBody!;
      expect(body.startsWith(message.untrusted!.body_text!), "GMAIL_THREAD_BODY_IS_ITS_START").toBe(
        true,
      );
      // The next slice reaches back into this one (#6012 review F3).
      expect(message.untrusted!.next_body_offset, "GMAIL_THREAD_BODY_SAYS_WHERE_IT_GOES_ON").toBe(
        message.untrusted!.body_text!.length - OVERLAP,
      );
    }
  expect(
    google.requests.filter((r) => r.name === "get_thread").map((r) => r.args.messageFormat),
    "GMAIL_THREAD_LISTING_IS_LIGHT",
  ).toEqual(pages.map(() => "MINIMAL"));
});

test("a cut body's rest is reached by message reads from next_body_offset, each within the budget", async () => {
  const mail = voyage(VOYAGE, 2, 140_000);
  const h = harness(gmail([mail]));
  const target = mail.messages[1]!;
  let text = "";
  let offset: number | null = 0;
  let reads = 0;
  while (offset !== null) {
    const result = await h.read({ target: "message", id: target.id, body_offset: offset });
    expect(result, "GMAIL_BODY_OFFSET_READ_OK").toMatchObject({
      ok: true,
      result: { kind: "message" },
    });
    expect(chars(result), "GMAIL_MESSAGE_WITHIN_BUDGET").toBeLessThanOrEqual(BUDGET);
    const untrusted = (
      result as unknown as {
        result: {
          message: {
            untrusted: {
              body_text: string;
              body_offset: number;
              next_body_offset: number | null;
              body_length: number;
            };
          };
        };
      }
    ).result.message.untrusted;
    expect(untrusted.body_offset, "GMAIL_BODY_OFFSET_ECHOED").toBe(offset);
    expect(untrusted.body_length, "GMAIL_BODY_LENGTH_IS_WHOLE").toBe(target.plaintextBody!.length);
    // Consecutive slices overlap (#6012 review F3): this one's text up to where the next starts.
    const next = untrusted.next_body_offset;
    if (next !== null)
      expect(offset + untrusted.body_text.length - next, "GMAIL_BODY_SLICES_OVERLAP").toBe(OVERLAP);
    text += next === null ? untrusted.body_text : untrusted.body_text.slice(0, next - offset);
    offset = next;
    expect(++reads, "GMAIL_BODY_OFFSET_ENDS").toBeLessThanOrEqual(20);
  }
  expect(reads, "GMAIL_BODY_TAKES_SEVERAL_READS").toBeGreaterThan(1);
  expect(text, "GMAIL_BODY_OFFSET_REACHES_END").toBe(target.plaintextBody!);
});

test("a message with every header at its cap, in characters JSON escapes long, fits one result", async () => {
  // Quotes, backslashes, controls and unpaired surrogates escape to two or six characters each.
  const hostile = '"\\\u0001\ud800'.repeat(3_000);
  const message: McpMessage = {
    ...voyage(VOYAGE, 1, 100_000).messages[0]!,
    sender: hostile,
    toRecipients: [hostile],
    ccRecipients: [hostile],
    bccRecipients: [hostile],
    subject: hostile,
    date: hostile,
    snippet: hostile,
    plaintextBody: hostile.repeat(10),
    viewUrl: `https://mail.google.com/mail/u/0/#inbox/${"a".repeat(1_900)}`,
    attachments: [{ id: "a1", filename: hostile, mimeType: hostile }],
  };
  const h = harness(gmail([{ thread: VOYAGE, messages: [message] }]));
  for (const view of ["content", "structured"]) {
    const result = await h.read({ target: "message", id: message.id, view });
    expect(result, `GMAIL_HOSTILE_MESSAGE_READS ${view}`).toMatchObject({ ok: true });
    expect(chars(result), `GMAIL_HOSTILE_MESSAGE_WITHIN_BUDGET ${view}`).toBeLessThanOrEqual(
      BUDGET,
    );
    expect(valid(result), `GMAIL_HOSTILE_MESSAGE_SCHEMA ${view}`).toBe(true);
  }
  const thread = await h.read({ target: "thread", id: VOYAGE });
  expect(chars(thread), "GMAIL_HOSTILE_THREAD_WITHIN_BUDGET").toBeLessThanOrEqual(BUDGET);
  expect(
    page(thread).messages.length + (page(thread).message_refusals?.length ?? 0),
    "GMAIL_HOSTILE_THREAD_SHOWS_IT",
  ).toBe(1);
});

test("a worst-case content search page stays within the budget and its cursor reaches every hit", async () => {
  const hostile = (n: number) => `${n}"\u0001`.repeat(2_000);
  const threads = Array.from({ length: 25 }, (_, i) => {
    const thread = `19a0c3d2e4f5${(0x1000 + i).toString(16)}`;
    return {
      id: thread,
      messageCount: 1,
      messages: [
        {
          id: thread,
          threadId: thread,
          labelIds: ["INBOX", "UNREAD"],
          sender: hostile(i),
          toRecipients: [hostile(i)],
          ccRecipients: [hostile(i)],
          subject: hostile(i),
          snippet: hostile(i),
          internalDate: "1783843200000",
          sizeEstimate: 4_096,
        },
      ],
    };
  });
  const google = gmail([], (name, args) => {
    if (name === "search_threads") return { data: { threads, resultCountEstimate: "25" } };
    if (name === "get_thread") {
      const hit = threads.find((thread) => thread.id === args.threadId);
      return hit ? { data: hit } : undefined;
    }
    return undefined;
  });
  const h = harness(google);
  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const result = await h.call("brain_google_gmail_search", {
      query: "from:penelope",
      limit: 25,
      ...(cursor ? { cursor } : {}),
    });
    expect(result, "GMAIL_SEARCH_PAGE_OK").toMatchObject({ ok: true });
    expect(chars(result), "GMAIL_SEARCH_WITHIN_BUDGET").toBeLessThanOrEqual(BUDGET);
    expect(valid(result), "GMAIL_SEARCH_PAGE_SCHEMA").toBe(true);
    const body = (
      result as unknown as {
        result: { threads: { thread_id: string }[]; next_cursor: string | null };
      }
    ).result;
    expect(body.threads.length, "GMAIL_SEARCH_PAGE_HAS_HITS").toBeGreaterThan(0);
    seen.push(...body.threads.map((thread) => thread.thread_id));
    cursor = body.next_cursor;
    expect(++pages, "GMAIL_SEARCH_PAGES_END").toBeLessThanOrEqual(25);
  } while (cursor);
  expect(pages, "GMAIL_SEARCH_CUT_EARLY").toBeGreaterThan(1);
  expect(seen, "GMAIL_SEARCH_EVERY_HIT_ONCE_IN_ORDER").toEqual(threads.map((thread) => thread.id));
  // One search_threads request: the hits a page left out are read again as that search's own reads.
  expect(
    google.requests.filter((r) => r.name === "search_threads"),
    "GMAIL_SEARCH_ONE_GOOGLE_PAGE",
  ).toHaveLength(1);
});

test("a hidden label hides the thread on every page, the first and any later one", async () => {
  const mail = voyage(VOYAGE, 3, 30_000, (i) => (i === 2 ? ["INBOX", "Label_12"] : ["INBOX"]));
  const h = harness(gmail([mail]));
  const hidden = h.turn({ policy: POLICY(["Label_12"]) });
  // The hidden message is on a later page than the first: the listing decides before any body is read.
  expect(
    await h.read({ target: "thread", id: VOYAGE }, hidden),
    "GMAIL_HIDDEN_FIRST_PAGE",
  ).toMatchObject({
    ok: false,
    error: { code: "not_found", reason: null },
  });
  const first = await h.read({ target: "thread", id: VOYAGE });
  expect(first, "GMAIL_HIDDEN_UNHIDDEN_FIRST_PAGE").toMatchObject({ ok: true });
  const cursor = page(first).next_cursor;
  expect(String(cursor).startsWith("gc_"), "GMAIL_HIDDEN_FIRST_PAGE_HAS_CURSOR").toBe(true);
  expect(
    await h.read({ target: "thread", id: VOYAGE, cursor }, hidden),
    "GMAIL_HIDDEN_LATER_PAGE",
  ).toMatchObject({ ok: false, error: { code: "not_found", reason: null } });
});

test("a message over the transport cap refuses as a size limit in either view, and a thread page shows it as its own refusal", async () => {
  const mail = voyage(VOYAGE, 3, 20_000);
  const huge = { ...mail.messages[1]!, plaintextBody: "The suitors feast. ".repeat(500_000) };
  mail.messages[1] = huge;
  const h = harness(gmail([mail]));
  for (const view of ["content", "structured"]) {
    const result = await h.read({ target: "message", id: huge.id, view });
    expect(result, `GMAIL_MESSAGE_TOO_LARGE_CODE ${view}`).toMatchObject({
      ok: false,
      error: { code: "too_large", reason: "output_too_large" },
    });
    expect(
      (result as { error: { message: string } }).error.message,
      `GMAIL_TOO_LARGE_SAYS_ANOTHER_VIEW_FAILS_TOO ${view}`,
    ).toContain("in either view");
  }
  const pages: Page[] = [];
  let cursor: string | null | undefined;
  do {
    const result = await h.read({ target: "thread", id: VOYAGE, ...(cursor ? { cursor } : {}) });
    expect(result, "GMAIL_PAGE_WITH_TOO_LARGE_MESSAGE_READS").toMatchObject({ ok: true });
    pages.push(page(result));
    cursor = page(result).next_cursor;
  } while (cursor && pages.length < 5);
  expect(
    pages.flatMap((p) => p.message_refusals ?? []).map((r) => [r.message_id, r.error.code]),
    "GMAIL_PAGE_REFUSES_ONE_MESSAGE",
  ).toEqual([[huge.id, "too_large"]]);
  expect(
    pages.flatMap((p) => p.messages.map((m) => m.message_id)),
    "GMAIL_PAGE_SHOWS_THE_OTHERS",
  ).toEqual([mail.messages[0]!.id, mail.messages[2]!.id]);
});

test("a thread whose listing is over the transport cap refuses as a size limit naming the message reads", async () => {
  const google = gmail([], (name, args) =>
    name === "get_thread" && args.threadId === HARBOR
      ? {
          stream: [
            `{"jsonrpc":"2.0","id":0,"result":{"structuredContent":{"id":"${HARBOR}","messages":[`,
            " ".repeat(CAP),
            "]}}}",
          ],
        }
      : undefined,
  );
  const h = harness(google);
  for (const view of ["content", "structured"]) {
    const result = await h.read({ target: "thread", id: HARBOR, view });
    expect(result, `GMAIL_THREAD_TOO_LARGE_CODE ${view}`).toMatchObject({
      ok: false,
      error: { code: "too_large", reason: "output_too_large" },
    });
    const message = (result as { error: { message: string } }).error.message;
    expect(message, `GMAIL_THREAD_TOO_LARGE_NAMES_NEXT_CALL ${view}`).toContain("target message");
    expect(message, `GMAIL_THREAD_TOO_LARGE_NAMES_LISTING ${view}`).toContain("messages_listed");
  }
});

test("a thread cursor refuses on another thread, view, chat, tool, account or connection generation, before any request", async () => {
  const google = gmail([voyage(VOYAGE, 3, 30_000), voyage(HARBOR, 3, 30_000)]);
  const h = harness(google);
  const first = await h.read({ target: "thread", id: VOYAGE });
  const cursor = page(first).next_cursor;
  expect(String(cursor).startsWith("gc_"), "GMAIL_THREAD_CURSOR_MINTED").toBe(true);
  const sent = h.sent();
  const refused = { ok: false, error: { code: "invalid_input", reason: "cursor" } };
  // Each refusal comes before any request: the binding, not the thread's own list, refuses it.
  for (const [label, refusal] of [
    ["OTHER_THREAD", () => h.read({ target: "thread", id: HARBOR, cursor })],
    ["OTHER_VIEW", () => h.read({ target: "thread", id: VOYAGE, view: "structured", cursor })],
    [
      "OTHER_CHAT",
      () => h.read({ target: "thread", id: VOYAGE, cursor }, h.turn({ session: "sess-ithaca" })),
    ],
    ["NO_SEARCH_CURSOR", () => h.call("brain_google_gmail_search", { query: "in:inbox", cursor })],
  ] as const) {
    expect(await refusal(), `GMAIL_THREAD_CURSOR_${label}`).toMatchObject(refused);
    expect(h.sent(), `GMAIL_THREAD_CURSOR_${label}_SENDS_NOTHING`).toBe(sent);
  }
  // The same cursor still reads its own next page.
  expect(
    await h.read({ target: "thread", id: VOYAGE, cursor }),
    "GMAIL_THREAD_CURSOR_OWN_PAGE",
  ).toMatchObject({ ok: true });

  const again = page(await h.read({ target: "thread", id: VOYAGE })).next_cursor;
  generation(h.home, "22222222222222222222222222222222");
  const changed = { ok: false, error: { code: "unavailable", reason: "connection_changed" } };
  const beforeGeneration = h.sent();
  const generationRefusal = await h.read({ target: "thread", id: VOYAGE, cursor: again });
  expect(generationRefusal, "GMAIL_THREAD_CURSOR_OTHER_GENERATION").toMatchObject(changed);
  expect(
    (generationRefusal as { error: { message: string } }).error.message,
    "GMAIL_THREAD_CURSOR_CHANGED_SAYS_READ_AGAIN",
  ).toContain("Read the thread again");
  expect(h.sent(), "GMAIL_THREAD_CURSOR_GENERATION_SENDS_NOTHING").toBe(beforeGeneration);

  const third = page(await h.read({ target: "thread", id: VOYAGE })).next_cursor;
  h.account.email = "penelope@example.com";
  h.account.subject = "ithaca-queen";
  const penelope = h.turn({ policy: POLICY([], "penelope@example.com") });
  const beforeAccount = h.sent();
  expect(
    await h.read({ target: "thread", id: VOYAGE, cursor: third }, penelope),
    "GMAIL_THREAD_CURSOR_OTHER_ACCOUNT",
  ).toMatchObject(changed);
  expect(h.sent(), "GMAIL_THREAD_CURSOR_ACCOUNT_SENDS_NOTHING").toBe(beforeAccount);
});

test("a page message that carries a hidden label when it is read hides the thread, though the listing did not show it", async () => {
  const mail = voyage(VOYAGE, 2, 1_000);
  const google = gmail([mail], (name, args) =>
    name === "get_message" && args.messageId === mail.messages[0]!.id
      ? { data: { ...mail.messages[0]!, labelIds: ["INBOX", "Label_12"] } }
      : undefined,
  );
  const h = harness(google);
  expect(
    await h.read({ target: "thread", id: VOYAGE }, h.turn({ policy: POLICY(["Label_12"]) })),
    "GMAIL_HIDDEN_ON_THE_PAGE_READ",
  ).toMatchObject({ ok: false, error: { code: "not_found", reason: null } });
});

// #6039 item 1: a page message too large to read has labels the page never saw. While anything is hidden they are read
// alone (`MINIMAL`) before the page names it: a hidden one hides the thread, as it does when the read succeeds.
test("a page message too large to read is named only once its labels are read, and a hidden label hides the thread", async () => {
  const mail = voyage(VOYAGE, 2, 1_000);
  const huge = { ...mail.messages[0]!, plaintextBody: "The suitors feast. ".repeat(500_000) };
  mail.messages[0] = huge;
  // The listing is clean: the message gained the hidden label after it.
  let labels: Step = { data: { id: huge.id, threadId: VOYAGE, labelIds: ["INBOX", "Label_12"] } };
  const google = gmail([mail], (name, args) =>
    name === "get_message" && args.messageId === huge.id && args.messageFormat === "MINIMAL"
      ? labels
      : undefined,
  );
  const h = harness(google);
  const hidden = h.turn({ policy: POLICY(["Label_12"]) });
  const reads = () =>
    google.requests
      .filter((r) => r.name === "get_message" && r.args.messageId === huge.id)
      .map((r) => r.args.messageFormat);
  expect(
    await h.read({ target: "thread", id: VOYAGE }, hidden),
    "GMAIL_TOO_LARGE_HIDDEN_LABEL_HIDES_THE_THREAD",
  ).toMatchObject({ ok: false, error: { code: "not_found", reason: null } });
  expect(reads(), "GMAIL_TOO_LARGE_LABELS_READ_ALONE").toEqual(["FULL_CONTENT", "MINIMAL"]);
  // Its labels cannot be read, or it shows none: a miss, as a failed read whose labels cannot be shown is.
  for (const [label, step] of [
    ["UNREADABLE", { status: 403 }],
    ["NO_LABELS", { data: { id: huge.id, threadId: VOYAGE } }],
  ] as const) {
    labels = step;
    expect(
      await h.read({ target: "thread", id: VOYAGE }, hidden),
      `GMAIL_TOO_LARGE_LABELS_${label}_HIDE_THE_THREAD`,
    ).toMatchObject({ ok: false, error: { code: "not_found", reason: null } });
  }
  // Labels it still shows clean: the page names it as its own refusal, and shows the other message.
  labels = { data: { id: huge.id, threadId: VOYAGE, labelIds: ["INBOX"] } };
  const clean = await h.read({ target: "thread", id: VOYAGE }, hidden);
  expect(clean, "GMAIL_TOO_LARGE_CLEAN_PAGE_READS").toMatchObject({ ok: true });
  expect(
    page(clean).message_refusals?.map((r) => [r.message_id, r.error.code, r.error.reason]),
    "GMAIL_TOO_LARGE_CLEAN_LABELS_NAMED",
  ).toEqual([[huge.id, "too_large", "output_too_large"]]);
  expect(
    page(clean).messages.map((m) => m.message_id),
    "GMAIL_TOO_LARGE_CLEAN_SHOWS_THE_OTHER",
  ).toEqual([mail.messages[1]!.id]);
  // Nothing hidden: nothing to establish, and no read of its labels.
  const before = reads().length;
  expect(
    await h.read({ target: "thread", id: VOYAGE }),
    "GMAIL_TOO_LARGE_UNHIDDEN_READS",
  ).toMatchObject({ ok: true });
  expect(reads().slice(before), "GMAIL_TOO_LARGE_UNHIDDEN_NO_LABEL_READ").toEqual(["FULL_CONTENT"]);
});

// #6039 item 6: a message read whose headers, labels and attachment list leave no room for one character of its body
// refuses as a size limit and names the narrower read that still returns the message. It never answers an offset it
// did not move past, which a model would pass back for the same answer.
test("a message read with no room for any of its body refuses too_large, and never answers an offset that stands still", async () => {
  const base = voyage(VOYAGE, 1, 1_000).messages[0]!;
  // Each body character escapes to six: a result with less than six characters to spare shows none of it.
  const body = "\u0001".repeat(1_000);
  const record = (attachments: number, subject: number): McpMessage => ({
    ...base,
    subject: "a".repeat(subject),
    plaintextBody: body,
    attachments: Array.from({ length: attachments }, (_, i) => ({
      id: `shroud-${i}`,
      filename: "a".repeat(255),
    })),
  });
  // The result with an empty body, as the host measures it (`gmailResultChars`): the room left is the budget less it.
  const bare = (attachments: number, subject: number) =>
    gmailResultChars("brain_google_gmail_read", {
      kind: "message",
      ...contentGmailMessageResult(record(attachments, subject), {}, { chars: 0 }),
    });
  // As many whole attachments as leave a subject of at least six characters, then the subject that fills the rest.
  let attachments = 0;
  while (bare(attachments + 1, 6) <= BUDGET - 2) attachments++;
  const subject = BUDGET - 2 - bare(attachments, 0);
  const full = record(attachments, subject);
  expect([subject >= 6, bare(attachments, subject)], "GMAIL_NO_ROOM_FIXTURE_LEAVES_TWO").toEqual([
    true,
    BUDGET - 2,
  ]);
  const roomy = { ...record(attachments, subject - 6), id: id(HARBOR, 0), threadId: HARBOR };
  const h = harness(
    gmail([
      { thread: VOYAGE, messages: [full] },
      { thread: HARBOR, messages: [roomy] },
    ]),
  );
  const result = await h.read({ target: "message", id: full.id });
  const shown = (result as { result?: { message?: { untrusted?: Record<string, unknown> } } })
    .result?.message?.untrusted;
  expect(
    shown !== undefined && shown.next_body_offset === shown.body_offset,
    "GMAIL_NO_ROOM_NEVER_STANDS_STILL",
  ).toBe(false);
  expect(result, "GMAIL_NO_ROOM_REFUSES_TOO_LARGE").toMatchObject({
    ok: false,
    error: { code: "too_large", reason: "result_budget" },
  });
  const message = (result as { error: { message: string } }).error.message;
  expect(message, "GMAIL_NO_ROOM_SAYS_THE_HEADERS_FILL_IT").toContain("headers");
  expect(message, "GMAIL_NO_ROOM_NAMES_THE_NARROWER_READ").toContain("view structured");
  // The narrower read it names returns the message.
  const structured = await h.read({ target: "message", id: full.id, view: "structured" });
  expect(structured, "GMAIL_NO_ROOM_STRUCTURED_READS").toMatchObject({
    ok: true,
    result: { kind: "message", view: "structured" },
  });
  expect(chars(structured), "GMAIL_NO_ROOM_STRUCTURED_WITHIN_BUDGET").toBeLessThanOrEqual(BUDGET);
  // Room for one body character: it shows, and the read says where the body goes on, past where it started.
  const one = await h.read({ target: "message", id: roomy.id });
  const some = (
    one as unknown as {
      result: {
        message: {
          untrusted: { body_text: string; body_offset: number; next_body_offset: number };
        };
      };
    }
  ).result.message.untrusted;
  expect(
    [some.body_text, some.body_offset, some.next_body_offset],
    "GMAIL_SOME_ROOM_ADVANCES",
  ).toEqual(["\u0001", 0, 1]);
  expect(chars(one), "GMAIL_SOME_ROOM_WITHIN_BUDGET").toBeLessThanOrEqual(BUDGET);
});

// #6057 item 1: a draft read whose headers and labels leave no room for one character of its body refuses as a
// message read does (#6039). A draft read takes no body_offset, so an empty slice of it could never be continued.
test("a draft read with no room for any of its body refuses too_large, and never answers an empty slice", async () => {
  const base = voyage(VOYAGE, 1, 1_000).messages[0]!;
  // Each body character escapes to six: a result with less than six characters to spare shows none of it.
  const body = "\u0001".repeat(1_000);
  const record = (draftId: string, labels: number, subject: number): McpDraft => ({
    id: draftId,
    messageId: base.id,
    threadId: VOYAGE,
    sender: "Odysseus <odysseus@example.com>",
    toRecipients: ["penelope@example.com"],
    subject: "a".repeat(subject),
    plaintextBody: body,
    labelIds: ["DRAFT", ...Array.from({ length: labels }, (_, i) => `Label_${1_000 + i}`)],
  });
  const SHROUD = "r-1207202600000000001";
  const LOOM = "r-1207202600000000002";
  // The result with an empty body, as the host measures it (`gmailResultChars`): the room left is the budget less it.
  const bare = (labels: number, subject: number) =>
    gmailResultChars("brain_google_gmail_read", {
      kind: "draft",
      ...contentGmailDraft(record(SHROUD, labels, subject), {}, { chars: 0 }),
    });
  // As many labels as leave a subject of at least six characters, then the subject that fills the rest.
  let labels = 0;
  while (bare(labels + 1, 6) <= BUDGET - 2) labels++;
  const subject = BUDGET - 2 - bare(labels, 0);
  const full = record(SHROUD, labels, subject);
  expect(
    [subject >= 6, subject <= 2_000, bare(labels, subject)],
    "GMAIL_DRAFT_NO_ROOM_FIXTURE_LEAVES_TWO",
  ).toEqual([true, true, BUDGET - 2]);
  const roomy = record(LOOM, labels, subject - 6);
  const drafts = new Map([
    [SHROUD, full],
    [LOOM, roomy],
  ]);
  const h = harness(
    gmail([], (name, args) =>
      name === "get_draft" ? { data: drafts.get(String(args.draftId)) } : undefined,
    ),
  );
  const result = await h.read({ target: "draft", id: SHROUD });
  const shown = (result as { result?: { message?: { untrusted?: Record<string, unknown> } } })
    .result?.message?.untrusted;
  expect(
    shown !== undefined && shown.next_body_offset === shown.body_offset,
    "GMAIL_DRAFT_NO_ROOM_NEVER_STANDS_STILL",
  ).toBe(false);
  expect(result, "GMAIL_DRAFT_NO_ROOM_REFUSES_TOO_LARGE").toMatchObject({
    ok: false,
    error: { code: "too_large", reason: "result_budget" },
  });
  const message = (result as { error: { message: string } }).error.message;
  expect(message, "GMAIL_DRAFT_NO_ROOM_NAMES_THE_DRAFT").toContain("This draft's headers");
  expect(message, "GMAIL_DRAFT_NO_ROOM_NAMES_THE_NARROWER_READ").toContain("view structured");
  // The narrower read it names returns the draft.
  const structured = await h.read({ target: "draft", id: SHROUD, view: "structured" });
  expect(structured, "GMAIL_DRAFT_NO_ROOM_STRUCTURED_READS").toMatchObject({
    ok: true,
    result: { kind: "draft", view: "structured", draft_id: SHROUD },
  });
  expect(chars(structured), "GMAIL_DRAFT_NO_ROOM_STRUCTURED_WITHIN_BUDGET").toBeLessThanOrEqual(
    BUDGET,
  );
  // Room for one body character: it shows, from the body's start, and the read says where the body goes on.
  const one = await h.read({ target: "draft", id: LOOM });
  const some = (
    one as unknown as {
      result: {
        message: {
          untrusted: { body_text: string; body_offset: number; next_body_offset: number };
        };
      };
    }
  ).result.message.untrusted;
  expect(
    [some.body_text, some.body_offset, some.next_body_offset],
    "GMAIL_DRAFT_SOME_ROOM_SHOWS_ONE",
  ).toEqual(["\u0001", 0, 1]);
  expect(chars(one), "GMAIL_DRAFT_SOME_ROOM_WITHIN_BUDGET").toBeLessThanOrEqual(BUDGET);
});

test("a thread cursor whose message the thread no longer lists refuses, and says to read the thread again", async () => {
  const mail = voyage(VOYAGE, 3, 30_000);
  const h = harness(gmail([mail]));
  const cursor = page(await h.read({ target: "thread", id: VOYAGE })).next_cursor;
  expect(String(cursor).startsWith("gc_"), "GMAIL_STALE_CURSOR_MINTED").toBe(true);
  // The message the next page starts at leaves the thread.
  mail.messages.splice(1, 1);
  const stale = await h.read({ target: "thread", id: VOYAGE, cursor });
  expect(stale, "GMAIL_THREAD_CURSOR_STALE").toMatchObject({
    ok: false,
    error: { code: "invalid_input", reason: "cursor" },
  });
  expect(
    (stale as { error: { message: string } }).error.message,
    "GMAIL_THREAD_CURSOR_STALE_SAYS_READ_AGAIN",
  ).toContain("Read the thread again");
});
