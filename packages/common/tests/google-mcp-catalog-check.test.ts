/**
 * The operator's catalog check (#5604, `checkGoogleMcpCatalog`): Google's live
 * tool list compared with the allow-list outside any call, through the same
 * discovery a call uses. Names only, and no tool is ever called.
 */
import { expect, test } from "bun:test";
import {
  checkGoogleMcpCatalog,
  type McpServer,
} from "@schlessera/brain-common/internal/google-mcp";
import { accountCall } from "../src/google/mcp/concurrency.js";
import {
  calendarCatalog,
  fakeMcp,
  fixture,
  type Listed,
  type Scenario,
} from "./support/google-mcp.js";

async function check(scenario?: Scenario, server: McpServer = "gmail") {
  const fake = fakeMcp(scenario);
  try {
    const result = await checkGoogleMcpCatalog({
      server,
      fetch: fake.fetch,
      accessToken: () => "loom",
      onInvalidToken: () => true,
    });
    return { result, requests: fake.requests, calls: fake.calls };
  } finally {
    await fake.stop();
  }
}
const tools = () => structuredClone(fixture.tools) as Listed[];
const SECRET_DESCRIPTION = "Penelope's suitors gather in the hall";

test("catalog check: Google's list matching the allow-list reports nothing, through tools/list alone", async () => {
  const { requests, calls, result } = await check();
  expect(result, "MCP_CATALOG_CHECK_MATCHES").toEqual({
    ok: true,
    value: { missing: [], incompatible: [], unlisted: [] },
  });
  expect(
    requests.map((request) => request.method),
    "MCP_CATALOG_CHECK_LISTS_ONLY",
  ).toEqual(["tools/list"]);
  expect(calls, "MCP_CATALOG_CHECK_CALLS_NO_TOOL").toEqual([]);
});

test("catalog check: a missing, an incompatible, a doubled and an unknown tool are each named, without Google's descriptions", async () => {
  const listed = tools().filter((tool) => tool.name !== "send_message");
  const thread = listed.find((tool) => tool.name === "get_thread")!;
  // A required argument the host never sends: readCatalog refuses the tool, so its operations answer catalog_mismatch.
  thread.inputSchema.required = ["threadId", "mailbox"];
  thread.inputSchema.properties = { ...thread.inputSchema.properties, mailbox: { type: "string" } };
  listed.push(structuredClone(listed.find((tool) => tool.name === "trash_message")!));
  listed.push(
    { name: "delete_message", inputSchema: { type: "object" }, description: SECRET_DESCRIPTION },
    { name: "create_label", inputSchema: { type: "object" }, description: SECRET_DESCRIPTION },
  );
  // Repeated unknown names should be reported only once, even across pages.
  const { result: answer } = await check({
    list: [
      { result: { tools: listed, nextCursor: "ithaca-2" } },
      { result: { tools: [{ name: "delete_message" }, null, { name: 42 }] } },
    ],
  });
  expect(answer, "MCP_CATALOG_CHECK_DRIFT").toEqual({
    ok: true,
    value: {
      missing: ["send_message"],
      incompatible: ["get_thread", "trash_message"],
      unlisted: ["create_label", "delete_message"],
    },
  });
  expect(JSON.stringify(answer), "MCP_CATALOG_CHECK_NAMES_ONLY").not.toContain("suitors");
});

test("catalog check: every page of the list is read, as a call's discovery reads it", async () => {
  const all = tools();
  const { requests, result } = await check({
    tools: [],
    list: [
      { result: { tools: all.slice(0, 4), nextCursor: "ithaca-2" } },
      { result: { tools: [...all.slice(4), { name: "list_filters", inputSchema: {} }] } },
    ],
  });
  expect(result, "MCP_CATALOG_CHECK_PAGES").toEqual({
    ok: true,
    value: { missing: [], incompatible: [], unlisted: ["list_filters"] },
  });
  expect(
    requests.map((request) => (request.params as { cursor?: string }).cursor ?? null),
    "MCP_CATALOG_CHECK_CURSOR_SENT",
  ).toEqual([null, "ithaca-2"]);
});

test("catalog check: a list that cannot be read fails with the transport's reason", async () => {
  expect((await check({ list: [{ status: 403 }] })).result, "MCP_CATALOG_CHECK_REFUSED").toEqual({
    ok: false,
    error: { code: "forbidden", reason: "http_403", message: expect.any(String) },
  });
  expect(
    (await check({ list: [{ result: { tools: "the loom" } }] })).result,
    "MCP_CATALOG_CHECK_SHAPE",
  ).toMatchObject({
    ok: false,
    error: { code: "transport_incompatible", reason: "catalog_shape" },
  });
});

test("catalog check: Calendar reports missing reads and writes and unlisted Gmail tools separately", async () => {
  const gmail = tools().filter(({ name }) => name === "search_threads" || name === "get_thread");
  const { result } = await check({ tools: gmail }, "calendar");
  expect(result, "MCP_CATALOG_CHECK_CALENDAR").toEqual({
    ok: true,
    value: {
      missing: [
        "create_event",
        "delete_event",
        "get_event",
        "list_calendars",
        "list_events",
        "respond_to_event",
        "search_events",
        "suggest_time",
        "update_event",
      ],
      incompatible: [],
      unlisted: ["get_thread", "search_threads"],
    },
  });
});

test("catalog check: given an account, the listing waits for one of its read slots, as a call's discovery does (#5604 item 39)", async () => {
  const fake = fakeMcp();
  const account = "odysseus@example.com";
  const slots = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
  const signal = new AbortController().signal;
  const held = slots.map((slot) => accountCall(account, "read", signal, () => slot.promise));
  // Observe the first step of a request. Counting arrivals at the loopback
  // server alone can miss an early start while the socket is still connecting.
  const starts: string[] = [];
  const list = (owner: string) =>
    checkGoogleMcpCatalog({
      account: owner,
      server: "gmail",
      fetch: fake.fetch,
      accessToken: () => {
        starts.push(owner);
        return "loom";
      },
      onInvalidToken: () => true,
    });
  const result = list(account);
  try {
    const other = "penelope@example.com";
    expect((await list(other)).ok).toBe(true);
    expect(starts, "MCP_CATALOG_CHECK_WAITS_FOR_A_READ_SLOT").toEqual([other]);
    expect(fake.requests.map((request) => request.method)).toEqual(["tools/list"]);
    slots[0]!.resolve();
    expect((await result).ok, "MCP_CATALOG_CHECK_RUNS_ONCE_A_SLOT_FREES").toBe(true);
    expect(starts).toEqual([other, account]);
    expect(fake.requests.map((request) => request.method)).toEqual(["tools/list", "tools/list"]);
  } finally {
    for (const slot of slots) slot.resolve();
    await Promise.all([...held, result]);
    await fake.stop();
  }
});

test("catalog check: repeated cursors stop discovery before a partial list can look complete", async () => {
  const page = { result: { tools: [], nextCursor: "ithaca-2" } };
  const { requests, result } = await check({ list: [page, page] });
  expect(result).toMatchObject({
    ok: false,
    error: { code: "transport_incompatible", reason: "catalog_pagination" },
  });
  expect(requests.map((request) => request.method)).toEqual(["tools/list", "tools/list"]);
});

test("catalog check: Calendar recognizes its full list and reports a duplicate across pages", async () => {
  const all = calendarCatalog();
  const duplicate = all.find((tool) => tool.name === "list_events")!;
  const { result } = await check(
    {
      list: [
        { result: { tools: all, nextCursor: "ithaca-2" } },
        { result: { tools: [duplicate] } },
      ],
    },
    "calendar",
  );
  expect(result).toEqual({
    ok: true,
    value: { missing: [], incompatible: ["list_events"], unlisted: [] },
  });
});
