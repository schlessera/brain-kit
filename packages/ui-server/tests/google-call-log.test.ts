/**
 * A refused or failed host Google call writes one line to the host's `brain` logger (#6013): its tool, catalog
 * operation, code, reason and Google's HTTP status where the transport's reason names one, at INFO for a refusal the
 * policy, the owner or the input decided and at WARN otherwise. Nothing the call named reaches the line: no id,
 * subject, address, snippet, body, query, cursor or account.
 *
 * Through the host with the production write factories, against the fake MCP server and the Ithaca mailbox, and the
 * display route with stub dependencies. Keyless and offline.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Hono } from "hono";
import { GOOGLE_GENERATION_FILE } from "@schlessera/brain-common/internal/google-token";
import { openGoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import type { GooglePolicy } from "@schlessera/brain-common/internal/google-operations";
import type { GoogleToolCall } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { AppEnv } from "../src/app-env.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { createGoogleAllowances } from "../src/google/allowances.js";
import { createGoogleStateWrites, isDraftSendLocked } from "../src/google/state-writes.js";
import { createGoogleToolsHost, type GoogleToolsTurn } from "../src/google/host.js";
import { createGmailWriteFactories } from "../src/google/gmail-writes.js";
import type { GoogleWriteFactories } from "../src/google/write-engine.js";
import type { GoogleAvailabilityStatus } from "../src/google/credential.js";
import { createGoogleDetailRoutes } from "../src/routes/google-details.js";
import { createGoogleUndoRoutes } from "../src/routes/google-undo.js";
import { createRecordingObservability } from "../src/observability/index.js";
import type { CapturedLog } from "../src/observability/types.js";
import {
  googleCallSeverity,
  googleFailureClass,
  googleFailureFields,
  logGoogleCall,
} from "../src/google/call-log.js";
import { GOOGLE_ERROR_CODES } from "@schlessera/brain-common/internal/google-operations";
import { GOOGLE_SAFETY, googlePolicy } from "./helpers/google-write-fixture.js";
import { fakeMcp } from "../../common/tests/support/google-mcp.js";
import {
  ACCOUNT,
  BOW,
  HALL,
  LOOM,
  ithacaMailbox,
} from "../../common/tests/support/google-mcp-mailbox.js";
import { TRAINING_CONFIRMED } from "./fixtures/google-host-fixture.js";

/** The transport's default response cap. */
const CAP = 8 * 1024 * 1024;
const QUERY = "from:penelope@example.com subject:suitors loom";
const CURSOR = "gc_PenelopeWeavesByDay0123";
const SNIPPET = "Penelope unweaves the shroud by night";
/**
 * Every value a call here names, and Google's answers carry: ids, subjects, addresses, a snippet and a body, the
 * query and the cursor. None of them may reach a log line.
 */
const RECOGNISABLE = [
  HALL,
  LOOM,
  BOW,
  ACCOUNT,
  "penelope@example.com",
  "telemachus@example.com",
  "The suitors",
  "The loom",
  "The bow",
  "Nobody strings the bow",
  "suitors are still at the hall",
  SNIPPET,
  QUERY,
  "penelope",
  CURSOR,
  "PenelopeWeavesByDay",
  "Label_12",
];

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

function fixture(
  options: {
    factories?: (base: GoogleWriteFactories) => GoogleWriteFactories;
    sessionId?: () => string;
    /** Wire the host's free-text `report` to the same logger, as the app does. */
    report?: boolean;
    /** Wraps the fake's fetch, to observe what Google's answers declared (#6059). */
    fetch?: (base: typeof fetch) => typeof fetch;
  } = {},
) {
  const db = createUiDb(":memory:");
  cleanup.push(() => db.close());
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  db.query("UPDATE principals SET id='odysseus' WHERE id=?").run(principal.id);
  db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES ('ithaca',1,1)").run();
  mkdirSync(resolve("tmp"), { recursive: true });
  const root = mkdtempSync(resolve("tmp/google-call-log-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const ledger = openGoogleLedger(join(root, "approvals.db"));
  cleanup.push(() => ledger.close());
  const home = join(root, "google");
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(home, ".generation.tmp"), "11111111111111111111111111111111\n", {
    mode: 0o600,
  });
  renameSync(join(home, ".generation.tmp"), join(home, GOOGLE_GENERATION_FILE));
  const mailbox = ithacaMailbox();
  const fake = fakeMcp({ respond: (name, args) => mailbox.respond(name, args) });
  cleanup.push(() => {
    void fake.stop();
  });
  const observability = createRecordingObservability();
  const state = createGoogleStateWrites(db, undefined, "ithaca-epoch");
  // Reversible writes run without a card; the turn's policy may change per call.
  const base = googlePolicy("allow");
  let policy: GooglePolicy = base;
  const controller = new AbortController();
  const turn: GoogleToolsTurn = {
    turnId: "turn-ithaca",
    principalId: "odysseus",
    sessionId: options.sessionId ?? (() => "ithaca"),
    posture: "interactive",
    policy: () => policy,
    routing: async () => null,
    tainted: () => false,
    signal: controller.signal,
    isCurrent: () => true,
    write: {
      signal: controller.signal,
      toolName: (name) => name,
      isCurrent: () => true,
      safety: () => ({ ...GOOGLE_SAFETY, policyHash: JSON.stringify(policy) }),
      routingNow: () => "allowed",
      record: (...args) => state.commitGoogleDecision(...args),
      requestPermission: async () => ({ behavior: "allow" }),
    },
  };
  const status = {
    state: "available",
    reason: null,
    detail: null,
    home: { path: home, check: "ok" },
    token: { present: true, opens: true },
    account: { email: ACCOUNT, subject: null },
    scopes: [],
    connectedAt: "2026-07-12T09:00:00Z",
    revoked: false,
  } as unknown as GoogleAvailabilityStatus;
  const production = createGmailWriteFactories({ db, brainId: "brain", ledger: () => ledger });
  const host = createGoogleToolsHost({
    training: TRAINING_CONFIRMED,
    fetch: options.fetch ? options.fetch(fake.fetch as typeof fetch) : fake.fetch,
    log: observability.logger("brain"),
    ...(options.report
      ? {
          report: (message: string) =>
            observability.logger("brain").emit({ severityText: "WARN", body: message }),
        }
      : {}),
    principal: () => "owner",
    untrusted: async () => {},
    credential: {
      status: async () => structuredClone(status),
      accessToken: async (_signal, _account, issued) => {
        issued?.({ account: structuredClone(status.account!), connectedAt: status.connectedAt });
        return "loom";
      },
      onInvalidToken: async () => true,
    },
    writes: {
      brainId: "brain",
      hostEpoch: "ithaca-epoch",
      ledger: () => ledger,
      allowances: createGoogleAllowances(db),
      state,
      ready: () => true,
      resolveAccount: async () => ({ ok: true, value: ACCOUNT }),
      currentPolicyHash: () => JSON.stringify(policy),
      currentPolicy: () => policy,
      isDraftLocked: (account, draft, epoch, at) =>
        isDraftSendLocked(db, "brain", account, draft, epoch, at),
      preparedWrites: options.factories ? options.factories(production) : production,
    },
  });
  cleanup.unshift(() => host.close?.());
  return {
    mailbox,
    fake,
    base,
    policy: (next: GooglePolicy) => {
      policy = next;
    },
    call: (call: GoogleToolCall) => host.call(turn, call),
    /** The lines logged since the last call to `lines`. */
    lines: () => {
      const records = observability.logs.records();
      observability.logs.clear();
      return records;
    },
  };
}

/** The line as one string, everything it carries included. */
const whole = (line: CapturedLog) => JSON.stringify(line);
function expectNothingRecognisable(lines: CapturedLog[], label: string) {
  for (const line of lines)
    for (const value of RECOGNISABLE)
      expect(whole(line).includes(value), `${label} ${value}`).toBe(false);
}

test("a read over the size cap, a policy refusal and a refused write each log exactly one line of fixed fields, and nothing the call named (#6013)", async () => {
  const f = fixture();

  // A read Google answers over the transport's response cap.
  const stream = [
    `{"jsonrpc":"2.0","id":0,"result":{"structuredContent":{"id":"${BOW}","subject":"The bow","snippet":"${SNIPPET}","plaintextBody":"`,
    " ".repeat(CAP),
    '"}}}',
  ];
  const streamed = stream.reduce((bytes, chunk) => bytes + Buffer.byteLength(chunk), 0);
  f.mailbox.script(`get_message ${BOW}`, { stream });
  expect(
    await f.call({
      tool: "brain_google_gmail_read",
      input: { target: "message", id: BOW, view: "content" },
    }),
    "CALL_LOG_SIZE_REFUSED",
  ).toMatchObject({ ok: false, error: { code: "too_large", reason: "output_too_large" } });
  const sized = f.lines();
  expect(
    sized.map((line) => ({
      severity: line.severity,
      body: line.body,
      attributes: line.attributes,
    })),
    "CALL_LOG_SIZE_ONE_WARN_LINE",
  ).toEqual([
    {
      severity: "WARN",
      body: "Google call refused: brain_google_gmail_read too_large/output_too_large",
      attributes: {
        "google.tool": "brain_google_gmail_read",
        "google.operation": "gmail.message.get",
        "google.code": "too_large",
        "google.reason": "output_too_large",
        // The bytes read when the cap stopped the stream (#6059): past the cap, never more than Google sent. Where
        // loopback splits the chunks decides the exact count; the in-process count is exact in `google-mcp.test.ts`.
        "google.bytes": expect.any(Number),
      },
    },
  ]);
  const bytes = sized[0]?.attributes?.["google.bytes"] as number;
  expect([bytes > CAP, bytes <= streamed], "CALL_LOG_SIZE_BYTES_READ").toEqual([true, true]);
  expectNothingRecognisable(sized, "CALL_LOG_SIZE_NAMES_NOTHING");

  // A search the policy denies, with a query and a cursor.
  f.policy({ ...f.base, operations: { "gmail.search": "deny" } });
  expect(
    await f.call({
      tool: "brain_google_gmail_search",
      input: { query: QUERY, cursor: CURSOR, view: "content" },
    }),
    "CALL_LOG_POLICY_REFUSED",
  ).toMatchObject({ ok: false, error: { code: "policy_denied", reason: "operation_denied" } });
  const denied = f.lines();
  expect(
    denied.map((line) => ({
      severity: line.severity,
      body: line.body,
      attributes: line.attributes,
    })),
    "CALL_LOG_POLICY_ONE_INFO_LINE",
  ).toEqual([
    {
      severity: "INFO",
      body: "Google call refused: brain_google_gmail_search policy_denied/operation_denied",
      attributes: {
        "google.tool": "brain_google_gmail_search",
        "google.operation": "gmail.search",
        "google.code": "policy_denied",
        "google.reason": "operation_denied",
      },
    },
  ]);
  expectNothingRecognisable(denied, "CALL_LOG_POLICY_NAMES_NOTHING");
  f.policy(f.base);

  // A write Google refuses with HTTP 403: nothing was changed.
  f.mailbox.script(`update_message_labels ${HALL}`, { status: 403 });
  expect(
    await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [HALL], remove_label_ids: ["INBOX"], add_label_ids: ["Label_12"] },
    }),
    "CALL_LOG_WRITE_REFUSED",
  ).toMatchObject({ ok: false, error: { code: "forbidden", reason: "http_403" } });
  const refused = f.lines();
  expect(
    refused.map((line) => ({
      severity: line.severity,
      body: line.body,
      attributes: line.attributes,
    })),
    "CALL_LOG_WRITE_ONE_WARN_LINE",
  ).toEqual([
    {
      severity: "WARN",
      body: "Google call refused: brain_google_gmail_modify forbidden/http_403",
      attributes: {
        "google.tool": "brain_google_gmail_modify",
        "google.operation": "gmail.modify",
        "google.code": "forbidden",
        "google.reason": "http_403",
        "google.http_status": 403,
      },
    },
  ]);
  expectNothingRecognisable(refused, "CALL_LOG_WRITE_NAMES_NOTHING");

  // A returned result logs nothing.
  expect(
    await f.call({
      tool: "brain_google_gmail_read",
      input: { target: "message", id: LOOM, view: "content" },
    }),
    "CALL_LOG_RETURNED_READ",
  ).toMatchObject({ ok: true });
  expect(f.lines(), "CALL_LOG_RETURNED_LOGS_NOTHING").toEqual([]);
});

// #6059: the line names what the transport saw and the refusal does not carry: an oversized answer's bytes, and
// Google's status for a 503 or a 401, which settle as `transient_http` and `revoked` and name no status themselves.
test("a read over the size cap logs the bytes its answer declared, and nothing the call named (#6059)", async () => {
  const declared: number[] = [];
  const f = fixture({
    fetch: (base) =>
      (async (url: string, init: RequestInit) => {
        const response = await base(url, init);
        const length = Number(response.headers.get("content-length"));
        if (length > CAP) declared.push(length);
        return response;
      }) as typeof fetch,
  });
  const read = (id: string) =>
    f.call({ tool: "brain_google_gmail_read", input: { target: "message", id, view: "content" } });

  // Google answers over the transport's response cap and declares its length.
  f.mailbox.script(`get_message ${BOW}`, {
    data: { id: BOW, threadId: BOW, subject: "The bow", plaintextBody: " ".repeat(CAP) },
  });
  expect(await read(BOW), "CALL_LOG_BYTES_REFUSED").toMatchObject({
    ok: false,
    error: { code: "too_large", reason: "output_too_large" },
  });
  expect(declared.length, "CALL_LOG_BYTES_FIXTURE_DECLARED").toBe(1);
  const sized = f.lines();
  expect(
    sized.map((line) => line.attributes),
    "CALL_LOG_BYTES_DECLARED",
  ).toEqual([
    {
      "google.tool": "brain_google_gmail_read",
      "google.operation": "gmail.message.get",
      "google.code": "too_large",
      "google.reason": "output_too_large",
      "google.bytes": declared[0],
    },
  ]);
  expectNothingRecognisable(sized, "CALL_LOG_BYTES_NAMES_NOTHING");
});

// A 503 to the read and its one retry settles as `upstream_error/transient_http`; a 401 whose grant the credential
// confirms revoked settles as the credential's refusal. Neither reason names the status.
test.each([
  [503, LOOM, [{ status: 503 }, { status: 503 }]],
  [401, HALL, [{ status: 401 }]],
] as const)(
  "a %d answer logs Google's HTTP status, which its refusal does not name, and nothing the call named (#6059)",
  async (status, id, steps) => {
    const f = fixture();
    f.mailbox.script(`get_message ${id}`, ...steps);
    const refused = await f.call({
      tool: "brain_google_gmail_read",
      input: { target: "message", id, view: "content" },
    });
    expect(refused, `CALL_LOG_${status}_REFUSED`).toMatchObject({ ok: false });
    const { code, reason } = (refused as { error: { code: string; reason: string } }).error;
    expect(reason, `CALL_LOG_${status}_REASON_NAMES_NO_STATUS`).not.toContain(String(status));
    const lines = f.lines();
    expect(
      lines.map((line) => line.attributes),
      `CALL_LOG_${status}_STATUS`,
    ).toEqual([
      {
        "google.tool": "brain_google_gmail_read",
        "google.operation": "gmail.message.get",
        "google.code": code,
        "google.reason": reason,
        "google.http_status": status,
      },
    ]);
    expectNothingRecognisable(lines, `CALL_LOG_${status}_NAMES_NOTHING`);
  },
);

test("a write whose preparation throws logs the write engine's one line, with the code it carries or the error's class, never its message (#6013)", async () => {
  const thrown: { error?: Error } = {};
  const f = fixture({
    factories: (base) => ({
      ...base,
      "gmail.modify": async (...args) => {
        if (thrown.error) throw thrown.error;
        return base["gmail.modify"]!(...args);
      },
    }),
  });
  const modify: GoogleToolCall = {
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
  };

  // The pre-read Google refuses with HTTP 403: the preparation throws the transport's refusal.
  f.mailbox.script(`get_message ${HALL}`, { status: 403 });
  expect(await f.call(modify), "CALL_LOG_PREREAD_REFUSED").toMatchObject({
    ok: false,
    error: { code: "forbidden" },
  });
  const preread = f.lines();
  expect(
    preread.map((line) => [line.severity, line.body, line.attributes]),
    "CALL_LOG_PREREAD_ONE_ENGINE_LINE",
  ).toEqual([
    [
      "WARN",
      "Google write failed: brain_google_gmail_modify forbidden/http_403",
      {
        "google.tool": "brain_google_gmail_modify",
        "google.operation": "gmail.modify",
        "google.code": "forbidden",
        "google.reason": "http_403",
        "google.http_status": 403,
      },
    ],
  ]);
  expectNothingRecognisable(preread, "CALL_LOG_PREREAD_NAMES_NOTHING");

  // An error that carries no GoogleError: its class name, under upstream_error; its message names the mail.
  thrown.error = new TypeError(
    `The suitors from penelope@example.com could not be read for ${HALL} (${SNIPPET})`,
  );
  expect(await f.call(modify), "CALL_LOG_THROWN_REFUSED").toMatchObject({ ok: false });
  const failed = f.lines();
  expect(
    failed.map((line) => [line.severity, line.body, line.attributes]),
    "CALL_LOG_THROWN_ONE_ENGINE_LINE",
  ).toEqual([
    [
      "WARN",
      "Google write failed: brain_google_gmail_modify upstream_error/TypeError",
      {
        "google.tool": "brain_google_gmail_modify",
        "google.operation": "gmail.modify",
        "google.code": "upstream_error",
        "google.reason": "TypeError",
      },
    ],
  ]);
  expectNothingRecognisable(failed, "CALL_LOG_THROWN_NAMES_NOTHING");
  expect(whole(failed[0]!).includes("could not be read"), "CALL_LOG_THROWN_NO_MESSAGE").toBe(false);
});

test("a read that throws logs its class on the host's line and the call's one fixed line, never the thrown message (#6013)", async () => {
  // Read once by the call, which guards it; thrown by the search itself, inside the read's own failure path.
  let reads = 0;
  const f = fixture({
    report: true,
    sessionId: () => {
      if (reads++ === 0) return "ithaca";
      throw new TypeError(
        `The suitors from penelope@example.com could not be read for ${HALL} (${SNIPPET})`,
      );
    },
  });
  expect(
    await f.call({ tool: "brain_google_gmail_search", input: { query: QUERY, view: "content" } }),
    "CALL_LOG_READ_THROWN_REFUSED",
  ).toMatchObject({ ok: false, error: { code: "upstream_error" } });
  const lines = f.lines();
  expect(
    lines.map((line) => line.body),
    "CALL_LOG_READ_THROWN_LINES",
  ).toEqual([
    "Gmail tool brain_google_gmail_search failed: TypeError",
    "Google call refused: brain_google_gmail_search upstream_error",
  ]);
  expectNothingRecognisable(lines, "CALL_LOG_READ_THROWN_NAMES_NOTHING");
  for (const line of lines)
    expect(whole(line).includes("could not be read"), "CALL_LOG_READ_THROWN_NO_MESSAGE").toBe(
      false,
    );
});

test("the message body route logs one line per Google refusal it answers, naming neither the chat nor the message (#6013)", async () => {
  // A read result this chat holds, so the route asks the host for its body.
  const f = fixture();
  const read = await f.call({
    tool: "brain_google_gmail_read",
    input: { target: "message", id: LOOM, view: "structured" },
  });
  expect(read, "ROUTE_LOG_HISTORY_READ").toMatchObject({ ok: true });
  f.lines();
  const observability = createRecordingObservability();
  let owner = true;
  const principal = { id: "odysseus" } as never;
  const app = new Hono<AppEnv>()
    .use(async (c, next) => {
      c.set("principal", principal);
      await next();
    })
    .route(
      "/api",
      createGoogleDetailRoutes({
        tools: {
          messageBody: async () => ({
            ok: false,
            error: {
              code: "too_large",
              reason: "output_too_large",
              message: `The loom from penelope@example.com is too large (${LOOM}).`,
            },
          }),
        },
        policy: () => ({ google: googlePolicy("allow"), hash: "ithaca" }),
        principalValid: () => true,
        owns: () => owner,
        retired: () => false,
        history: async () => [
          {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "toolu_loom",
                name: "brain_google_gmail_read",
                input: { target: "message", id: LOOM },
                output: JSON.stringify(read),
                isError: false,
              },
            ],
          },
        ],
        log: observability.logger("brain"),
      }),
    );
  const body = (session: string, message: string) =>
    app.request(`/api/sessions/${session}/google/gmail/messages/${message}/body`);

  expect((await body("ithaca", "penelope@example.com")).status, "ROUTE_LOG_BAD_ID_STATUS").toBe(
    400,
  );
  owner = false;
  expect((await body("ithaca", LOOM)).status, "ROUTE_LOG_NOT_OWNER_STATUS").toBe(403);
  owner = true;
  // No Gmail result in the chat returned this message: the route answers before it asks the host.
  expect((await body("ithaca", HALL)).status, "ROUTE_LOG_NOT_IN_SESSION_STATUS").toBe(404);
  // The host's refusal of the body read.
  expect((await body("ithaca", LOOM)).status, "ROUTE_LOG_HOST_REFUSAL_STATUS").toBe(502);
  const lines = observability.logs.records();
  const line = (severity: string, code: string, reason: string): unknown[] => [
    severity,
    {
      "google.tool": "gmail_message_body",
      "google.operation": "gmail.message.get",
      "google.code": code,
      "google.reason": reason,
    },
  ];
  expect(
    lines.map((entry): unknown[] => [entry.severity, entry.attributes]),
    "ROUTE_LOG_ONE_LINE_PER_REFUSAL",
  ).toEqual([
    line("INFO", "invalid_input", "message"),
    line("WARN", "forbidden", "not_owner"),
    line("INFO", "not_found", "not_in_session"),
    line("WARN", "too_large", "output_too_large"),
  ]);
  expectNothingRecognisable(lines, "ROUTE_LOG_NAMES_NOTHING");
  for (const entry of lines)
    expect(whole(entry).includes("ithaca"), "ROUTE_LOG_NAMES_NO_CHAT").toBe(false);
});

// The facts belong to the refusal their answer decided: a 503 that hidden labels turn into a miss is no refusal of
// Google's status, so its line names none.
test("a refusal that is not the failed read's own names no HTTP status (#6059)", async () => {
  const f = fixture();
  f.policy({ ...f.base, gmail: { ...f.base.gmail, hidden_labels: ["Label_12"] } });
  f.mailbox.script(`get_message ${LOOM}`, { status: 503 }, { status: 503 });
  expect(
    await f.call({
      tool: "brain_google_gmail_read",
      input: { target: "message", id: LOOM, view: "content" },
    }),
    "CALL_LOG_HIDDEN_MISS_REFUSED",
  ).toMatchObject({ ok: false, error: { code: "not_found", reason: null } });
  expect(
    f.lines().map((line) => line.attributes),
    "CALL_LOG_HIDDEN_MISS_NO_STATUS",
  ).toEqual([
    {
      "google.tool": "brain_google_gmail_read",
      "google.operation": "gmail.message.get",
      "google.code": "not_found",
    },
  ]);
});

// #6059 item 3: the owner's undo route answers each refusal with one fixed line of its code and reason, as the
// message body route does (#6013): never the chat, the undo's id, the principal or the refusal's words.
test("the undo route logs one fixed line per refusal it answers, naming neither the chat, the undo nor the owner (#6059)", async () => {
  const observability = createRecordingObservability();
  const SHROUD = "inv-shroud-unwoven-by-night";
  let principal: { id: string } | null = null,
    authorized = true,
    owned = true,
    available = true,
    listing: () => unknown = () => ({ inverses: [] }),
    outcome: unknown = { ok: true, inverseId: SHROUD, operation: "gmail.modify", restored: [HALL] };
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    if (principal) c.set("principal", principal as never);
    await next();
  });
  app.route(
    "/api",
    createGoogleUndoRoutes({
      undo: () =>
        available
          ? ({
              list: () => listing(),
              run: async () => outcome,
            } as never)
          : undefined,
      authorized: () => authorized,
      owns: (_principal, session) => owned && session === "ithaca",
      log: observability.logger("brain"),
    }),
  );
  const list = () => app.request("/api/sessions/ithaca/google/inverses");
  const undo = (body: string, type = "application/json") =>
    app.request("/api/sessions/ithaca/google/inverses/undo", {
      method: "POST",
      headers: { "Content-Type": type },
      body,
    });
  const valid = JSON.stringify({ inverseId: SHROUD });
  const answered: number[] = [];
  const lines = () => {
    const records = observability.logs.records();
    observability.logs.clear();
    return records;
  };

  // No principal: the app's own authentication, not a refusal of Google's (D).
  answered.push((await list()).status);
  expect(lines(), "UNDO_LOG_UNAUTHENTICATED_NONE").toEqual([]);
  principal = { id: "odysseus" };
  // Each refusal the route answers, in turn.
  authorized = false;
  answered.push((await list()).status, (await undo(valid)).status);
  authorized = true;
  owned = false;
  answered.push((await undo(valid)).status);
  owned = true;
  answered.push((await undo(JSON.stringify({ inverseId: SHROUD, by: "penelope" }))).status);
  answered.push((await undo(valid, "text/plain")).status);
  answered.push((await undo(JSON.stringify({ inverseId: "x".repeat(300_000) }))).status);
  available = false;
  answered.push((await list()).status, (await undo(valid)).status);
  available = true;
  listing = () => {
    throw new Error(`The inverse store under ithaca for ${SHROUD} is locked.`);
  };
  answered.push((await list()).status);
  // The host's own refusal of the undo, answered in the body.
  outcome = {
    ok: false,
    inverseId: SHROUD,
    error: {
      code: "not_found",
      reason: "no_such_undo",
      message: `This chat has no such undo as ${SHROUD}. Nothing was changed.`,
    },
  };
  const refused = await undo(valid);
  answered.push(refused.status);
  expect(await refused.json(), "UNDO_LOG_HOST_REFUSAL_ANSWER_UNCHANGED").toEqual(outcome);
  expect(answered, "UNDO_LOG_STATUSES").toEqual([
    401, 403, 403, 404, 400, 415, 413, 503, 503, 503, 200,
  ]);
  const logged = lines();
  const line = (severity: string, code: string, reason: string): unknown[] => [
    severity,
    `Google call refused: gmail_undo ${code}/${reason}`,
    { "google.tool": "gmail_undo", "google.code": code, "google.reason": reason },
  ];
  expect(
    logged.map((entry): unknown[] => [entry.severity, entry.body, entry.attributes]),
    "UNDO_LOG_ONE_LINE_PER_REFUSAL",
  ).toEqual([
    line("WARN", "forbidden", "not_owner"),
    line("WARN", "forbidden", "not_owner"),
    line("INFO", "not_found", "not_in_session"),
    line("INFO", "invalid_input", "body"),
    line("INFO", "invalid_input", "media_type"),
    line("INFO", "invalid_input", "body_too_large"),
    line("WARN", "unavailable", "undo_unavailable"),
    line("WARN", "unavailable", "undo_unavailable"),
    line("WARN", "unavailable", "state_unavailable"),
    line("INFO", "not_found", "no_such_undo"),
  ]);
  expectNothingRecognisable(logged, "UNDO_LOG_NAMES_NOTHING");
  for (const value of ["ithaca", "odysseus", SHROUD, "penelope", "Nothing was changed", "locked"])
    for (const entry of logged)
      expect(whole(entry).includes(value), `UNDO_LOG_NAMES_NO ${value}`).toBe(false);
  // A listing and an undo that ran log nothing.
  listing = () => ({ inverses: [] });
  outcome = { ok: true, inverseId: SHROUD, operation: "gmail.modify", restored: [HALL] };
  expect([(await list()).status, (await undo(valid)).status], "UNDO_LOG_SUCCESS_STATUSES").toEqual([
    200, 200,
  ]);
  expect(lines(), "UNDO_LOG_SUCCESS_NONE").toEqual([]);
});

test("each code logs at the severity the issue names, and an unnamed code at WARN (#6013)", () => {
  const info = [
    "policy_denied",
    "approval_declined",
    "approval_denied",
    "not_found",
    "invalid_input",
  ];
  expect(
    Object.fromEntries(GOOGLE_ERROR_CODES.map((code) => [code, googleCallSeverity(code)])),
    "CALL_LOG_SEVERITY_TABLE",
  ).toEqual(
    Object.fromEntries(
      GOOGLE_ERROR_CODES.map((code) => [code, info.includes(code) ? "INFO" : "WARN"]),
    ),
  );
  for (const code of [
    "upstream_error",
    "transport_incompatible",
    "outcome_unknown",
    "rate_limited",
    "forbidden",
    "too_large",
  ] as const)
    expect(googleCallSeverity(code), `CALL_LOG_SEVERITY_WARN ${code}`).toBe("WARN");
});

test("a field cast past its type is written as unlisted or dropped, never copied, and a failing logger changes nothing (#6013)", () => {
  const observability = createRecordingObservability();
  logGoogleCall(observability.logger("brain"), {
    tool: "penelope@example.com" as never,
    operation: "The suitors" as never,
    code: QUERY as never,
    reason: `from:penelope@example.com ${HALL}`,
    httpStatus: 9_999,
    bytes: -1,
  });
  const lines = observability.logs.records();
  expect(
    lines.map((line) => [line.severity, line.body, line.attributes]),
    "CALL_LOG_CAST_FIELDS_NOT_COPIED",
  ).toEqual([
    [
      "WARN",
      "Google call refused: unlisted upstream_error/unlisted",
      { "google.tool": "unlisted", "google.code": "upstream_error", "google.reason": "unlisted" },
    ],
  ]);
  expectNothingRecognisable(lines, "CALL_LOG_CAST_NAMES_NOTHING");
  // An identifier-shaped value is no machine reason (review F1): a label id, a cursor, a mixed-case word, a message id.
  observability.logs.clear();
  for (const reason of ["Label_12", CURSOR, "TheLoom", "a19c3d2e4f50601b"])
    logGoogleCall(observability.logger("brain"), {
      tool: "brain_google_gmail_read",
      operation: null,
      code: "not_found",
      reason,
    });
  expect(
    observability.logs.records().map((line) => line.attributes?.["google.reason"]),
    "CALL_LOG_ID_SHAPED_REASON_UNLISTED",
  ).toEqual(["unlisted", "unlisted", "unlisted", "unlisted"]);
  // An error's own name is never copied (review F2): only a class from the fixed list.
  const named = new TypeError("The suitors");
  named.name = "penelope@example.com The loom";
  expect(googleFailureFields(named), "CALL_LOG_ERROR_NAME_NOT_COPIED").toEqual({
    code: "upstream_error",
    reason: "unlisted",
  });
  expect(
    [new RangeError("x"), "thrown", named].map(googleFailureClass),
    "CALL_LOG_FAILURE_CLASS_FIXED_LIST",
  ).toEqual(["RangeError", "string", "unlisted"]);
  expect(
    () =>
      logGoogleCall(
        {
          emit: () => {
            throw new Error("The log is unwritable.");
          },
        },
        { tool: "brain_google_gmail_read", operation: null, code: "not_found", reason: null },
      ),
    "CALL_LOG_FAILING_LOGGER_THROWS_NOTHING",
  ).not.toThrow();
});
