import { afterEach, expect, spyOn, test } from "bun:test";
import { fakeMcp, prompt } from "../../common/tests/support/google-mcp.ts";
import { googleFixture, googlePolicy, fakeTokenFetch } from "./support/google.ts";
import type { McpApproval } from "@schlessera/brain-common/internal/google-mcp";
import { createGoogleTokenReader } from "@schlessera/brain-common/internal/google-token";
import { printedGoogleJson } from "../src/lib/google/standalone.ts";
import { googleApproval } from "../src/lib/google/approval.ts";
const dispose: (() => unknown)[] = [];
afterEach(() => {
  for (const close of dispose.splice(0).reverse()) close();
});
async function harness(scenario: Parameters<typeof fakeMcp>[0] = {}) {
  const f = googleFixture(),
    fake = fakeMcp(scenario);
  dispose.push(f.dispose, fake.stop);
  await f.token();
  return { ...f, fake };
}

test.each(
  ["structured", "content"].flatMap((view) =>
    [false, true].flatMap((mixed) =>
      [false, true].map(
        (forbidden) =>
          [
            `${view} ${mixed ? "mixed" : "only"} ${forbidden ? "forbidden" : "shape"}`,
            view,
            mixed,
            forbidden,
          ] as const,
      ),
    ),
  ),
)(
  "standalone search with hidden labels omits unreadable hits in the %s page",
  async (_name, view, mixed, forbidden) => {
    let threads: { id: string }[] = [];
    const h = await harness({
      respond: (name, args) =>
        name === "search_threads"
          ? { data: { threads, resultCountEstimate: "9" } }
          : name === "get_thread"
            ? args.threadId === "abc1"
              ? forbidden
                ? { status: 403 }
                : { data: { id: "abc1", messages: "Ithaca" } }
              : {
                  data: {
                    id: "abc3",
                    messageCount: 1,
                    messages: [{ id: "abc31", labelIds: ["INBOX"], subject: "The swine are fed" }],
                  },
                }
            : undefined,
    });
    googlePolicy(h.root, "  gmail:\n    hidden_labels: [Label_12]\n");
    const diagnostics: string[] = [];
    const service = h.service({
      fetch: h.fake.fetch,
      tokenFetch: fakeTokenFetch,
      stderr: (line) => diagnostics.push(line),
    });
    const search = () => service.read("gmail.search", { query: "from:penelope", view });
    const empty = await search();
    expect(empty).toMatchObject({
      ok: true,
      data: { threads: [], next_cursor: null, result_size_estimate: null },
    });
    threads = [{ id: "abc3" }];
    const visible = await search();
    expect(visible).toMatchObject({ ok: true, data: { threads: [{ thread_id: "abc3" }] } });
    threads = mixed ? [{ id: "abc1" }, { id: "abc3" }] : [{ id: "abc1" }];
    expect(JSON.stringify(await search())).toBe(JSON.stringify(mixed ? visible : empty));
    expect(diagnostics).toEqual([
      `Gmail search omitted 1 unreadable hit: ${forbidden ? "forbidden/http_403" : "transport_incompatible/unexpected_shape"}.`,
    ]);
  },
);

test.each([
  [429, "rate_limited", "http_429"],
  [401, "unavailable", "token_rejected"],
  [404, "transport_incompatible", "http_404"],
] as const)(
  "standalone search hidden labels preserve target-independent HTTP %i failures",
  async (status, code, reason) => {
    const h = await harness({
      respond: (name) => (name === "get_thread" ? { status } : undefined),
    });
    googlePolicy(h.root, "  gmail:\n    hidden_labels: [Label_12]\n");
    expect(
      await h
        .service({ fetch: h.fake.fetch, tokenFetch: fakeTokenFetch })
        .read("gmail.search", { query: "loom" }),
    ).toMatchObject({ ok: false, error: { code, reason } });
  },
);

test("standalone read: a reconnect between the command's admission and its token refuses connection_changed, with no request to Google (#5340)", async () => {
  const h = await harness();
  const reader = createGoogleTokenReader();
  let reads = 0,
    refreshes = 0;
  const service = h.service({
    fetch: h.fake.fetch,
    tokenFetch: async () => {
      refreshes++;
      return fakeTokenFetch();
    },
    tokenReader: {
      read: async (home, key) => {
        const answer = await reader.read(home, key);
        // The command's admission has read the connection: the same email is connected again with another subject.
        if (++reads === 1)
          await h.token({
            account: { email: "odysseus@example.com", subject: "ithaca-returned-owner" },
            connectedAt: "2026-07-12T10:00:00Z",
          });
        return answer;
      },
      forget: () => reader.forget(),
    },
  });
  expect(
    await service.read("gmail.search", { query: "loom" }),
    "STANDALONE_READ_RECONNECT_REFUSED",
  ).toMatchObject({
    ok: false,
    operation: "gmail.search",
    error: { code: "unavailable", reason: "connection_changed" },
  });
  expect([h.fake.requests.length, refreshes], "STANDALONE_READ_RECONNECT_SENDS_NOTHING").toEqual([
    0, 0,
  ]);
  // The next command is admitted under the connection the home holds now, and reads.
  expect(
    await h
      .service({ fetch: h.fake.fetch, tokenFetch: fakeTokenFetch })
      .read("gmail.search", { query: "loom" }),
    "STANDALONE_READ_NEXT_COMMAND_READS",
  ).toMatchObject({ ok: true });
});

test("standalone read: a token Google rejects after a reconnect refuses connection_changed without refreshing the new connection (#5340)", async () => {
  let reconnected: Promise<void> | undefined;
  const h = await harness({
    // Google rejects the admitted connection's token after the same email was connected again under another account.
    respond: (name) =>
      name === "search_threads"
        ? {
            status: 401,
            wait: (reconnected ??= h.token({
              account: { email: "odysseus@example.com", subject: "ithaca-returned-owner" },
              connectedAt: "2026-07-12T10:00:00Z",
            })),
          }
        : undefined,
  });
  let refreshes = 0;
  const result = await h
    .service({
      fetch: h.fake.fetch,
      tokenFetch: async () => {
        refreshes++;
        return fakeTokenFetch();
      },
    })
    .read("gmail.search", { query: "loom" });
  expect(result, "STANDALONE_REJECTED_AFTER_RECONNECT_REFUSED").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "connection_changed" },
  });
  // The admitted connection's own refresh only: none for the new connection, and the page is not sent again.
  expect(
    [
      refreshes,
      h.fake.requests.filter((request) => request.params.name === "search_threads").length,
    ],
    "STANDALONE_REJECTED_AFTER_RECONNECT_REFRESHES_AND_RETRIES_NOTHING",
  ).toEqual([1, 1]);
});

test("standalone search without hidden labels preserves the failure byte for byte", async () => {
  const h = await harness({
    respond: (name) => (name === "get_thread" ? { status: 403 } : undefined),
  });
  expect(
    JSON.stringify(
      await h
        .service({ fetch: h.fake.fetch, tokenFetch: fakeTokenFetch })
        .read("gmail.search", { query: "loom" }),
    ),
  ).toBe(
    JSON.stringify({
      ok: false,
      operation: "gmail.search",
      error: { code: "forbidden", reason: "http_403", message: "Google refused access." },
    }),
  );
});

test("Google terminal approval preserves display names and passes the selected value unchanged", async () => {
  const h = await harness({
    steps: {
      get_message: [
        { result: prompt(["ITHACA_ONCE", "DENY_ONCE"], ["Allow at the loom", "Decline"]) },
      ],
    },
  });
  const seen: McpApproval[] = [];
  const service = h.service({
    fetch: h.fake.fetch,
    tokenFetch: fakeTokenFetch,
    terminal: {
      answered() {},
      async choose(request) {
        seen.push(request);
        return "ITHACA_ONCE";
      },
    },
  });
  expect(
    await service.read("gmail.message.get", { target: "message", id: "abc2", view: "structured" }),
  ).toMatchObject({ ok: true, data: { kind: "message", view: "structured" } });
  expect(seen).toMatchObject([
    {
      message: "Penelope waits at the loom",
      question: "Loom",
      choices: ["ITHACA_ONCE", "DENY_ONCE"],
      labels: ["Allow at the loom", "Decline"],
    },
  ]);
  expect(
    h.fake.requests.find((request) => request.params.inputResponses)?.params.inputResponses,
  ).toEqual({ approval_choice: { action: "accept", content: { approval_choice: "ITHACA_ONCE" } } });
});

test("Google approval without a terminal declines with no retry", async () => {
  const h = await harness({ steps: { get_message: [{ result: prompt() }] } });
  const service = h.service({ fetch: h.fake.fetch, tokenFetch: fakeTokenFetch, terminal: null });
  expect(await service.read("gmail.message.get", { target: "message", id: "abc2" })).toMatchObject({
    ok: false,
    error: { code: "approval_denied" },
  });
  expect(h.fake.calls.filter((name) => name === "get_message")).toHaveLength(1);
  expect(h.fake.requests.filter((request) => request.params.inputResponses)).toEqual([]);
});

test("Google search thread approvals are auto-answered once and printed; no persistent cursor escapes", async () => {
  const h = await harness({
    steps: {
      search_threads: [
        { result: prompt() },
        { data: { threads: [{ id: "abc1" }], nextPageToken: "loom-page-token" } },
      ],
      get_thread: [{ result: prompt() }],
    },
  });
  const seen: McpApproval[] = [],
    lines: string[] = [];
  const service = h.service({
    fetch: h.fake.fetch,
    tokenFetch: fakeTokenFetch,
    stderr: () => {
      throw Error("approval leaked to stderr");
    },
    terminal: {
      answered: (line) => lines.push(line),
      async choose(request) {
        seen.push(request);
        return "ALLOW_ONCE";
      },
    },
  });
  expect(
    await service.read("gmail.search", { query: "from:penelope", view: "structured" }),
  ).toMatchObject({ ok: true, data: { kind: "search", next_cursor: null } });
  // The hit's read asks as a thread read the search owns (#6039), and the search answers it, off the terminal.
  expect(
    seen.map((request) => request.tool),
    "STANDALONE_SEARCH_HIT_READ_NOT_ASKED",
  ).toEqual(["search_threads"]);
  expect(lines, "STANDALONE_SEARCH_HIT_READ_ANSWERED_LINE").toEqual([
    "Google approval: gmail.search get_thread — answered Allow once.",
  ]);
  expect(
    h.fake.requests
      .filter((request) => request.params.inputResponses)
      .map((request) => request.params.inputResponses),
  ).toEqual(
    [1, 2].map(() => ({
      approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
    })),
  );
  const count = h.fake.requests.length;
  expect(
    await service.read("gmail.search", {
      query: "from:penelope",
      cursor: "gc_123456789012345678901234",
    }),
  ).toMatchObject({ ok: false, error: { code: "invalid_input", reason: "cursor" } });
  expect(h.fake.requests).toHaveLength(count);
});

test("standalone uses the host hidden-label and content projection path", async () => {
  const h = await harness();
  googlePolicy(h.root, "  gmail:\n    hidden_labels: [INBOX]\n");
  const service = h.service({ fetch: h.fake.fetch, tokenFetch: fakeTokenFetch });
  expect(await service.read("gmail.message.get", { target: "message", id: "abc2" })).toMatchObject({
    ok: false,
    error: { code: "not_found", reason: null },
  });
  expect(
    await service.read("gmail.search", { query: "from:penelope", view: "structured" }),
  ).toMatchObject({ ok: true, data: { threads: [] } });
  googlePolicy(h.root);
  expect(await service.read("gmail.message.get", { target: "message", id: "abc2" })).toMatchObject({
    ok: true,
    data: { kind: "message", view: "content" },
  });
});

test("standalone identity mismatch refuses the read before refresh or MCP discovery", async () => {
  const h = await harness();
  await h.token({ account: { email: "penelope@example.com" } });
  let refreshes = 0;
  const service = h.service({
    fetch: h.fake.fetch,
    tokenFetch: async () => {
      refreshes++;
      return fakeTokenFetch();
    },
  });
  expect(await service.read("gmail.labels.list", { target: "labels" })).toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "account_mismatch" },
  });
  expect([refreshes, h.fake.requests.length]).toEqual([0, 0]);
});

test("explicit thread approval reaches the terminal and is never auto-answered", async () => {
  const h = await harness({ steps: { get_thread: [{ result: prompt() }] } });
  const seen: McpApproval[] = [],
    lines: string[] = [];
  const service = h.service({
    fetch: h.fake.fetch,
    tokenFetch: fakeTokenFetch,
    terminal: {
      answered: (line) => lines.push(line),
      async choose(request) {
        seen.push(request);
        return null;
      },
    },
  });
  expect(await service.read("gmail.thread.get", { target: "thread", id: "abc1" })).toMatchObject({
    ok: false,
    error: { code: "approval_denied" },
  });
  expect(seen.map((request) => request.operation)).toEqual(["gmail.thread.get"]);
  expect(lines).toEqual([]);
});

test("a standalone thread read asks the terminal once, for its listing, which answers its page's message reads (#6038)", async () => {
  const letters = [1, 2, 3].map((n) => ({
    id: `abc${n}0`,
    threadId: "abc1",
    labelIds: ["INBOX"],
    sender: "penelope@example.com",
    date: "2026-07-12T09:30:00Z",
    plaintextBody: `Letter ${n}: the loom waits.`,
  }));
  // Google asks before every mail read: the first request of each prompts, its answer's request returns the mail.
  const asked = new Set<string>();
  const h = await harness({
    respond: (name, args) => {
      if (name !== "get_thread" && name !== "get_message") return undefined;
      const key = `${name}:${args.threadId ?? args.messageId}`;
      if (!asked.has(key)) {
        asked.add(key);
        return { result: prompt() };
      }
      return name === "get_thread"
        ? {
            data: {
              id: "abc1",
              messageCount: 3,
              messages: letters.map(({ plaintextBody: _body, ...listed }) => listed),
            },
          }
        : name === "get_message"
          ? { data: letters.find((letter) => letter.id === args.messageId) }
          : undefined;
    },
  });
  const seen: McpApproval[] = [],
    lines: string[] = [];
  const service = h.service({
    fetch: h.fake.fetch,
    tokenFetch: fakeTokenFetch,
    terminal: {
      answered: (line) => lines.push(line),
      async choose(request) {
        seen.push(request);
        return "ALLOW_ONCE";
      },
    },
  });
  expect(
    await service.read("gmail.thread.get", { target: "thread", id: "abc1" }),
    "STANDALONE_THREAD_PAGE_READ",
  ).toMatchObject({
    ok: true,
    data: { kind: "thread", messages: letters.map((letter) => ({ message_id: letter.id })) },
  });
  expect(
    seen.map((request) => [request.operation, request.tool]),
    "STANDALONE_THREAD_PAGE_ASKS_ONCE",
  ).toEqual([["gmail.thread.get", "get_thread"]]);
  expect(lines, "STANDALONE_THREAD_PAGE_ANSWERED_LINES").toEqual(
    letters.map(() => "Google approval: gmail.thread.get get_message — answered Allow once."),
  );
  expect(
    h.fake.requests
      .filter((request) => request.params.inputResponses)
      .map((request) => request.params.arguments?.threadId ?? request.params.arguments?.messageId),
    "STANDALONE_THREAD_PAGE_ALLOW_ONCE_SENT",
  ).toEqual(["abc1", ...letters.map((letter) => letter.id)]);
  // A message read of the same email in a later command has no listing of its own: it asks.
  asked.clear();
  expect(await service.read("gmail.message.get", { target: "message", id: "abc10" })).toMatchObject(
    { ok: true },
  );
  expect(seen.length, "STANDALONE_LATER_MESSAGE_READ_ASKS").toBe(2);
});

test("a standalone page read its read's listing did not return, or one with no listing at all, still reaches the terminal (#6038)", async () => {
  const lines: string[] = [];
  const terminal = {
    answered: (line: string) => lines.push(line),
    choose: async () => "DENY_ONCE",
  };
  const page = (messageId: string): McpApproval => ({
    operation: "gmail.message.get",
    owner: "gmail.thread.get",
    tool: "get_message",
    arguments: { messageId, messageFormat: "FULL_CONTENT" },
    choices: ["ALLOW_ONCE", "DENY_ONCE"],
  });
  const signal = new AbortController().signal;
  const listed = new Set(["abc10"]);
  expect(
    await googleApproval(terminal, listed)(page("abc20"), signal),
    "STANDALONE_UNLISTED_PAGE_READ_ASKS",
  ).toBe("DENY_ONCE");
  expect(await googleApproval(terminal)(page("abc10"), signal), "STANDALONE_NO_LISTING_ASKS").toBe(
    "DENY_ONCE",
  );
  expect(
    await googleApproval(terminal, listed)({ ...page("abc10"), owner: undefined }, signal),
    "STANDALONE_UNOWNED_MESSAGE_READ_ASKS",
  ).toBe("DENY_ONCE");
  expect(lines, "STANDALONE_NOTHING_ANSWERED").toEqual([]);
  expect(
    await googleApproval(terminal, listed)(page("abc10"), signal),
    "STANDALONE_LISTED_PAGE_READ_ANSWERED",
  ).toBe("ALLOW_ONCE");
});

test("automatic search approvals without a terminal emit no answered lines", async () => {
  const h = await harness({ steps: { get_thread: [{ result: prompt() }] } });
  const lines: string[] = [];
  const service = h.service({
    fetch: h.fake.fetch,
    tokenFetch: fakeTokenFetch,
    terminal: null,
    stderr: (line) => lines.push(line),
  });
  const stderr = spyOn(console, "error").mockImplementation(() => {}),
    stdout = spyOn(console, "log").mockImplementation(() => {});
  const rawErr = spyOn(process.stderr, "write").mockImplementation(() => true),
    rawOut = spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    expect(await service.read("gmail.search", { query: "from:penelope" })).toMatchObject({
      ok: true,
    });
    expect(h.fake.requests.some((request) => request.params.inputResponses)).toBe(true);
    expect(lines).toEqual([]);
    expect(stderr).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
    expect(rawErr).not.toHaveBeenCalled();
    expect(rawOut).not.toHaveBeenCalled();
  } finally {
    stderr.mockRestore();
    stdout.mockRestore();
    rawErr.mockRestore();
    rawOut.mockRestore();
  }
});

test("standalone refuses a parsed operation different from its caller before transport", async () => {
  const h = await harness();
  let refreshes = 0;
  const service = h.service({
    fetch: h.fake.fetch,
    tokenFetch: async () => {
      refreshes++;
      return fakeTokenFetch();
    },
  });
  for (const [operation, target, id] of [
    ["gmail.labels.list", "message", "abc2"],
    ["gmail.message.get", "thread", "abc1"],
  ] as const) {
    expect(await service.read(operation, { target, id })).toMatchObject({
      ok: false,
      error: { code: "invalid_input", reason: "operation_mismatch" },
    });
  }
  expect([refreshes, h.fake.requests.length]).toEqual([0, 0]);
});

test("standalone reads a thread's first page, refuses a cursor it cannot keep, and continues a body at next_body_offset (#6012)", async () => {
  const line = "The ship holds its course for Pylos.\n";
  const letters = [1, 2, 3].map((n) => ({
    id: `abc${n}0`,
    threadId: "abc1",
    labelIds: ["INBOX"],
    sender: "penelope@example.com",
    date: "2026-07-12T09:30:00Z",
    plaintextBody: `Letter ${n}.\n${line.repeat(1_000)}The end of letter ${n}.`,
  }));
  const h = await harness({
    respond: (name, args) =>
      name === "get_thread"
        ? {
            data: {
              id: "abc1",
              messageCount: 3,
              messages: letters.map(({ plaintextBody: _body, ...listed }) => listed),
            },
          }
        : name === "get_message"
          ? { data: letters.find((letter) => letter.id === args.messageId) }
          : undefined,
  });
  const service = h.service({ fetch: h.fake.fetch, tokenFetch: fakeTokenFetch });
  const page = await service.read("gmail.thread.get", { target: "thread", id: "abc1" });
  expect(page, "STANDALONE_THREAD_FIRST_PAGE").toMatchObject({
    ok: true,
    data: {
      kind: "thread",
      next_cursor: null,
      messages_listed: letters.map((letter) => ({ message_id: letter.id })),
      messages: [{ message_id: "abc10" }],
    },
  });
  expect(
    JSON.stringify({
      ok: true,
      tool: "brain_google_gmail_read",
      result: page.ok ? page.data : null,
    }).length,
    "STANDALONE_THREAD_PAGE_WITHIN_BUDGET",
  ).toBeLessThanOrEqual(40_000);
  const sent = h.fake.requests.length;
  const cursor = await service.read("gmail.thread.get", {
    target: "thread",
    id: "abc1",
    cursor: "gc_AAAAAAAAAAAAAAAAAAAAAAAA",
  });
  expect(cursor, "STANDALONE_THREAD_CURSOR_REFUSED").toMatchObject({
    ok: false,
    error: {
      code: "invalid_input",
      reason: "cursor",
      message: expect.stringContaining("read message"),
    },
  });
  expect(h.fake.requests.length, "STANDALONE_THREAD_CURSOR_SENDS_NOTHING").toBe(sent);
  const last = letters[2]!;
  // A body longer than one result's body cap (#6039 item 4): it takes a continuation to reach its end.
  expect(last.plaintextBody.length, "STANDALONE_BODY_FIXTURE_OVER_THE_CUT").toBeGreaterThan(24_000);
  let text = "";
  let offset: number | null = 0;
  let reads = 0;
  for (; offset !== null; reads++) {
    expect(reads, "STANDALONE_BODY_OFFSET_ENDS").toBeLessThan(5);
    const read = await service.read("gmail.message.get", {
      target: "message",
      id: last.id,
      body_offset: offset,
    });
    expect(read, "STANDALONE_BODY_OFFSET_READ").toMatchObject({ ok: true });
    // Each response within the budget, as the CLI prints it (the envelope, pretty, its escapes and line end).
    expect(
      printedGoogleJson(read).length + 1,
      "STANDALONE_BODY_OFFSET_READ_WITHIN_BUDGET",
    ).toBeLessThanOrEqual(40_000);
    const untrusted = (
      read as {
        data: { message: { untrusted: { body_text: string; next_body_offset: number | null } } };
      }
    ).data.message.untrusted;
    // Consecutive slices overlap (#6012 review F3): this one's text up to where the next starts.
    const next = untrusted.next_body_offset;
    // The first slice is cut, and says where the rest starts.
    if (reads === 0)
      expect(next !== null && next > 0, "STANDALONE_BODY_FIRST_SLICE_CONTINUES").toBe(true);
    text += next === null ? untrusted.body_text : untrusted.body_text.slice(0, next - offset);
    offset = next;
  }
  expect(reads, "STANDALONE_BODY_TAKES_SEVERAL_READS").toBeGreaterThanOrEqual(2);
  expect(text, "STANDALONE_BODY_OFFSET_REACHES_END").toBe(last.plaintextBody);
});
