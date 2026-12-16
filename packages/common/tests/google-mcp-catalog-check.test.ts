/**
 * The operator's catalog check (#5604, `checkGoogleMcpCatalog`): Google's live
 * tool list compared with the allow-list outside any call, through the same
 * discovery a call uses. Names only, and no tool is ever called.
 */
import { afterEach, expect, test } from "bun:test";
import {
  checkGoogleMcpCatalog,
  type McpServer,
} from "@schlessera/brain-common/internal/google-mcp";
import { accountCall } from "../src/google/mcp/concurrency.js";
import { fakeMcp, fixture, type Listed, type Scenario } from "./support/google-mcp.js";

const open: ReturnType<typeof fakeMcp>[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((fake) => fake.stop()));
});
function check(scenario?: Scenario, server: McpServer = "gmail") {
  const fake = fakeMcp(scenario);
  open.push(fake);
  return {
    fake,
    result: checkGoogleMcpCatalog({
      server,
      fetch: fake.fetch,
      accessToken: () => "loom",
      onInvalidToken: () => true,
    }),
  };
}
const tools = () => structuredClone(fixture.tools) as Listed[];
const SECRET_DESCRIPTION = "Penelope's suitors gather in the hall";

test("catalog check: Google's list matching the allow-list reports nothing, through tools/list alone", async () => {
  const { fake, result } = check();
  expect(await result, "MCP_CATALOG_CHECK_MATCHES").toEqual({
    ok: true,
    value: { missing: [], incompatible: [], unlisted: [] },
  });
  expect(
    fake.requests.map((request) => request.method),
    "MCP_CATALOG_CHECK_LISTS_ONLY",
  ).toEqual(["tools/list"]);
  expect(fake.calls, "MCP_CATALOG_CHECK_CALLS_NO_TOOL").toEqual([]);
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
  const answer = await check({ tools: listed }).result;
  expect(answer, "MCP_CATALOG_CHECK_DRIFT").toEqual({
    ok: true,
    value: {
      missing: ["send_message"],
      incompatible: ["get_thread", "trash_message"],
      unlisted: ["create_label", "delete_message"],
    },
  });
  expect(JSON.stringify(answer).includes("suitors"), "MCP_CATALOG_CHECK_NAMES_ONLY").toBe(false);
});

test("catalog check: every page of the list is read, as a call's discovery reads it", async () => {
  const all = tools();
  const { fake, result } = check({
    tools: [],
    list: [
      { result: { tools: all.slice(0, 4), nextCursor: "ithaca-2" } },
      { result: { tools: [...all.slice(4), { name: "list_filters", inputSchema: {} }] } },
    ],
  });
  expect(await result, "MCP_CATALOG_CHECK_PAGES").toEqual({
    ok: true,
    value: { missing: [], incompatible: [], unlisted: ["list_filters"] },
  });
  expect(
    fake.requests.map((request) => (request.params as { cursor?: string }).cursor ?? null),
    "MCP_CATALOG_CHECK_CURSOR_SENT",
  ).toEqual([null, "ithaca-2"]);
});

test("catalog check: a list that cannot be read fails with the transport's reason", async () => {
  expect(await check({ list: [{ status: 403 }] }).result, "MCP_CATALOG_CHECK_REFUSED").toEqual({
    ok: false,
    error: { code: "forbidden", reason: "http_403", message: expect.any(String) },
  });
  expect(
    await check({ list: [{ result: { tools: "the loom" } }] }).result,
    "MCP_CATALOG_CHECK_SHAPE",
  ).toMatchObject({
    ok: false,
    error: { code: "transport_incompatible", reason: "catalog_shape" },
  });
});

test("catalog check: Calendar reports missing reads and writes and unlisted Gmail tools separately", async () => {
  expect(
    await check({ tools: tools().slice(0, 2) }, "calendar").result,
    "MCP_CATALOG_CHECK_CALENDAR",
  ).toEqual({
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
  open.push(fake);
  const account = "odysseus@example.com";
  const releases: (() => void)[] = [];
  // The account's four read slots, each held by a read that has not finished.
  const held = Array.from({ length: 4 }, () =>
    accountCall(
      account,
      "read",
      new AbortController().signal,
      () => new Promise<void>((done) => releases.push(done)),
    ),
  );
  while (releases.length < 4) await Bun.sleep(1);
  const result = checkGoogleMcpCatalog({
    account,
    server: "gmail",
    fetch: fake.fetch,
    accessToken: () => "loom",
    onInvalidToken: () => true,
  });
  await Bun.sleep(20);
  expect(fake.requests.length, "MCP_CATALOG_CHECK_WAITS_FOR_A_READ_SLOT").toBe(0);
  releases.shift()!();
  expect((await result).ok, "MCP_CATALOG_CHECK_RUNS_ONCE_A_SLOT_FREES").toBe(true);
  expect(fake.requests.map((request) => request.method)).toEqual(["tools/list"]);
  for (const release of releases.splice(0)) release();
  await Promise.all(held);
});
