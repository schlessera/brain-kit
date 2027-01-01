/**
 * A refused or failed host Google call writes one line to the host's `brain` logger (#6013): its tool, catalog
 * operation, code, reason and Google's HTTP status where the transport's reason names one, at INFO for a refusal the
 * policy, the owner or the input decided and at WARN otherwise. Nothing the call named reaches the line: no id,
 * subject, address, snippet, body, query, cursor or account.
 *
 * Through the host with the production write factories, against the fake MCP server and the Ithaca mailbox, and the
 * display and undo routes with stub dependencies or with the host itself. Keyless and offline.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Hono } from "hono";
import { GOOGLE_GENERATION_FILE } from "@schlessera/brain-common/internal/google-token";
import {
  openGoogleLedger,
  type GoogleLedger,
} from "@schlessera/brain-common/internal/google-ledger";
import type { GooglePolicy } from "@schlessera/brain-common/internal/google-operations";
import type { GoogleToolCall } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { AppEnv } from "../src/app-env.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { createGoogleAllowances } from "../src/google/allowances.js";
import { createGoogleStateWrites, isDraftSendLocked } from "../src/google/state-writes.js";
import { createGoogleToolsHost, type GoogleToolsTurn } from "../src/google/host.js";

type HostOptions = Parameters<typeof createGoogleToolsHost>[0];
import { createGmailWriteFactories } from "../src/google/gmail-writes.js";
import { createGoogleInverseReader } from "../src/google/undo.js";
import { SEND_MAY_HAVE_GONE, type GoogleWriteFactories } from "../src/google/write-engine.js";
import type { GoogleAvailabilityStatus } from "../src/google/credential.js";
import { createGoogleDetailRoutes } from "../src/routes/google-details.js";
import { createGoogleUndoRoutes } from "../src/routes/google-undo.js";
import { createRecordingObservability } from "../src/observability/index.js";
import type { CapturedLog } from "../src/observability/types.js";
import {
  googleCallSeverity,
  googleFailureClass,
  googleFailureFields,
  googleRefusalFrom,
  logGoogleCall,
} from "../src/google/call-log.js";
import { initializeGoogleWrites } from "../src/google/startup.js";
import { createItemGaps } from "../src/google/read-items.js";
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
import { watchdogMs } from "../../../scripts/test-deadlines";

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
    /** Wraps the host's write state, to fail one of its steps (#6073). */
    wrapState?: (
      state: ReturnType<typeof createGoogleStateWrites>,
    ) => ReturnType<typeof createGoogleStateWrites>;
    /** Wraps the account's digest and approval ledger, to fail one of its reads (#6112). */
    wrapLedger?: (ledger: GoogleLedger) => GoogleLedger;
    /** Host steps the test replaces, to fail one of them (#6112). */
    host?: Partial<
      Pick<HostOptions, "covered" | "marked" | "noted" | "audit" | "untrusted" | "training">
    >;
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
  const opened = openGoogleLedger(join(root, "approvals.db"));
  cleanup.push(() => opened.close());
  const ledger = options.wrapLedger ? options.wrapLedger(opened) : opened;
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
  const created = createGoogleStateWrites(db, undefined, "ithaca-epoch");
  const state = options.wrapState ? options.wrapState(created) : created;
  // Reversible writes run without a card; the turn's policy may change per call.
  const base = googlePolicy("allow");
  let policy: GooglePolicy = base;
  // What the host's current policy throws instead of answering, while set (#6073).
  let policyFails: Error | null = null;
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
    ...options.host,
    inverses: createGoogleInverseReader(db),
    writes: {
      brainId: "brain",
      hostEpoch: "ithaca-epoch",
      ledger: () => ledger,
      allowances: createGoogleAllowances(db),
      state,
      ready: () => true,
      resolveAccount: async () => ({ ok: true, value: ACCOUNT }),
      currentPolicyHash: () => JSON.stringify(policy),
      currentPolicy: () => {
        if (policyFails) throw policyFails;
        return policy;
      },
      isDraftLocked: (account, draft, epoch, at) =>
        isDraftSendLocked(db, "brain", account, draft, epoch, at),
      preparedWrites: options.factories ? options.factories(production) : production,
    },
  });
  cleanup.unshift(() => host.close?.());
  return {
    mailbox,
    fake,
    host,
    base,
    policy: (next: GooglePolicy) => {
      policy = next;
    },
    /** Makes the host's current policy throw `error` until it is set back to null. */
    policyFails: (error: Error | null) => {
      policyFails = error;
    },
    call: (call: GoogleToolCall) => host.call(turn, call),
    /** Ends the turn: its signal, the write's included, is aborted (#6118). */
    abort: () => controller.abort(),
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

/** The tool a request to the fake names, read from its JSON-RPC body. */
function requestTool(init: RequestInit): string | undefined {
  try {
    return (JSON.parse(String(init.body)) as { params?: { name?: string } }).params?.name;
  } catch {
    return undefined;
  }
}

/** A wrapper of the fake's fetch that keeps, per tool, the statuses Google answered and the lengths it declared. */
function answers() {
  const seen = new Map<string, { status: number; declared: number }[]>();
  const after = new Map<string, () => void>();
  return {
    of: (tool: string) => seen.get(tool) ?? [],
    /** Runs `then` once `tool` has been answered `count` times, after the host read that answer. */
    after: (tool: string, count: number, then: () => void) => {
      after.set(`${tool} ${count}`, then);
    },
    fetch: (base: typeof fetch) =>
      (async (url: string, init: RequestInit) => {
        const response = await base(url, init);
        const tool = requestTool(init);
        if (tool) {
          const list = seen.get(tool) ?? [];
          list.push({
            status: response.status,
            declared: Number(response.headers.get("content-length")),
          });
          seen.set(tool, list);
          const then = after.get(`${tool} ${list.length}`);
          // A task later: the transport has settled this answer by then, each step of that being a microtask.
          if (then) setTimeout(then, 0);
        }
        return response;
      }) as typeof fetch,
  };
}

/** A promise and what settles it. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/** The message body route over the fixture host's own `messageBody`, its chat holding `read` (#6073). */
function bodyRoute(f: ReturnType<typeof fixture>, read: unknown, google: () => GooglePolicy) {
  const observability = createRecordingObservability();
  const app = new Hono<AppEnv>()
    .use(async (c, next) => {
      c.set("principal", { id: "odysseus" } as never);
      await next();
    })
    .route(
      "/api",
      createGoogleDetailRoutes({
        tools: f.host,
        policy: () => ({ google: google(), hash: "ithaca" }),
        principalValid: () => true,
        owns: () => true,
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
  return {
    body: async () => {
      const response = await app.request(`/api/sessions/ithaca/google/gmail/messages/${LOOM}/body`);
      return { status: response.status, json: (await response.json()) as unknown };
    },
    lines: () => {
      const records = observability.logs.records();
      observability.logs.clear();
      return records;
    },
  };
}

// #6073 item 1: the display route's refusal of Google's answer names what that answer showed, as a model read's does
// (#6059); its answer to the owner names neither.
test("the message body route logs Google's HTTP status and an oversized answer's bytes, and its answer names neither (#6073)", async () => {
  const seen = answers();
  const f = fixture({ fetch: seen.fetch });
  const read = await f.call({
    tool: "brain_google_gmail_read",
    input: { target: "message", id: LOOM, view: "structured" },
  });
  expect(read, "ROUTE_FACTS_HISTORY_READ").toMatchObject({ ok: true });
  f.lines();
  let google: GooglePolicy = f.base;
  const route = bodyRoute(f, read, () => google);
  const line = (code: string, reason: string | null, facts: Record<string, number>) => ({
    "google.tool": "gmail_message_body",
    "google.operation": "gmail.message.get",
    "google.code": code,
    ...(reason ? { "google.reason": reason } : {}),
    ...facts,
  });

  // Google answers the body read, and its one retry, 503.
  f.mailbox.script(`get_message ${LOOM}`, { status: 503 }, { status: 503 });
  const failed = await route.body();
  expect(failed, "ROUTE_FACTS_STATUS_ANSWER").toEqual({
    status: 502,
    json: {
      error: {
        code: "upstream_error",
        reason: "transient_http",
        message: "Google did not complete the request.",
      },
    },
  });
  const status = route.lines();
  expect(
    status.map((entry) => entry.attributes),
    "ROUTE_FACTS_STATUS_LOGGED",
  ).toEqual([line("upstream_error", "transient_http", { "google.http_status": 503 })]);
  expectNothingRecognisable(status, "ROUTE_FACTS_STATUS_NAMES_NOTHING");

  // Google answers the body read over the transport's response cap, declaring its length.
  f.mailbox.script(`get_message ${LOOM}`, {
    data: { id: LOOM, threadId: LOOM, subject: "The loom", plaintextBody: " ".repeat(CAP) },
  });
  const sized = await route.body();
  const declared = seen.of("get_message").at(-1)?.declared;
  expect([sized.status, declared! > CAP], "ROUTE_FACTS_BYTES_ANSWER").toEqual([502, true]);
  expect(
    JSON.stringify(sized.json).includes(String(declared)),
    "ROUTE_FACTS_BYTES_NOT_ANSWERED",
  ).toBe(false);
  const bytes = route.lines();
  expect(
    bytes.map((entry) => entry.attributes),
    "ROUTE_FACTS_BYTES_LOGGED",
  ).toEqual([line("too_large", "output_too_large", { "google.bytes": declared! })]);
  expectNothingRecognisable(bytes, "ROUTE_FACTS_BYTES_NAMES_NOTHING");

  // While a label is hidden, the same 503 reads as a miss: no refusal of Google's status, so its line names none.
  google = { ...f.base, gmail: { ...f.base.gmail, hidden_labels: ["Label_12"] } };
  f.mailbox.script(`get_message ${LOOM}`, { status: 503 }, { status: 503 });
  expect((await route.body()).status, "ROUTE_FACTS_MISS_STATUS").toBe(404);
  expect(
    route.lines().map((entry) => entry.attributes),
    "ROUTE_FACTS_MISS_NO_STATUS",
  ).toEqual([line("not_found", null, {})]);
});

// #6073 item 2: a write Google answered 401, 408 or 5xx, its request's or a pre-read's, names that status on its line,
// which its reason does not.
test.each([
  [
    "a modify's request answered 503",
    "brain_google_gmail_modify",
    `update_message_labels ${HALL}`,
    [{ status: 503 }],
    503,
    "refused",
  ],
  [
    "a modify's request answered 401",
    "brain_google_gmail_modify",
    `update_message_labels ${HALL}`,
    [{ status: 401 }],
    401,
    "refused",
  ],
  [
    "a trash's request answered 408",
    "brain_google_gmail_trash",
    `trash_message ${HALL}`,
    [{ status: 408 }],
    408,
    "refused",
  ],
  [
    "a modify's pre-read answered 502, and its one retry",
    "brain_google_gmail_modify",
    `get_message ${HALL}`,
    [{ status: 502 }, { status: 502 }],
    502,
    "failed",
  ],
] as const)(
  "%s logs Google's HTTP status, which the refusal does not name, and nothing the call named (#6073)",
  async (_name, tool, key, steps, status, kind) => {
    const f = fixture();
    f.mailbox.script(key, ...steps);
    const refused = await f.call({
      tool,
      input:
        tool === "brain_google_gmail_trash"
          ? { message_ids: [HALL] }
          : { message_ids: [HALL], remove_label_ids: ["INBOX"] },
    } as GoogleToolCall);
    expect(refused, `WRITE_FACTS_${status}_REFUSED`).toMatchObject({ ok: false });
    const { code, reason } = (refused as { error: { code: string; reason: string } }).error;
    expect(reason, `WRITE_FACTS_${status}_REASON_NAMES_NO_STATUS`).not.toContain(String(status));
    expect(
      JSON.stringify(refused).includes(String(status)),
      `WRITE_FACTS_${status}_NOT_ANSWERED`,
    ).toBe(false);
    const lines = f.lines();
    expect(
      lines.map((line) => [line.body, line.attributes]),
      `WRITE_FACTS_${status}_LOGGED`,
    ).toEqual([
      [
        `${kind === "failed" ? "Google write failed" : "Google call refused"}: ${tool} ${code}/${reason}`,
        {
          "google.tool": tool,
          "google.operation": tool === "brain_google_gmail_trash" ? "gmail.trash" : "gmail.modify",
          "google.code": code,
          "google.reason": reason,
          "google.http_status": status,
        },
      ],
    ]);
    expectNothingRecognisable(lines, `WRITE_FACTS_${status}_NAMES_NOTHING`);
  },
);

// #6073 item 3: a thread page shows a message too large for Gmail's server as its own refusal, and the call returns the
// page: the message read's line names the bytes Google's answer declared, which the page does not.
test("a thread page's message over the size cap logs one line with its bytes, which the page does not name (#6073)", async () => {
  const seen = answers();
  const f = fixture({ fetch: seen.fetch });
  f.mailbox.script(`get_message ${LOOM}`, {
    data: { id: LOOM, threadId: LOOM, subject: "The loom", plaintextBody: " ".repeat(CAP) },
  });
  const page = await f.call({
    tool: "brain_google_gmail_read",
    input: { target: "thread", id: LOOM, view: "content" },
  });
  expect(page, "PAGE_FACTS_PAGE_RETURNED").toMatchObject({
    ok: true,
    result: {
      kind: "thread",
      message_refusals: [
        { message_id: LOOM, error: { code: "too_large", reason: "output_too_large" } },
      ],
    },
  });
  const declared = seen.of("get_message").at(-1)?.declared;
  expect(declared! > CAP, "PAGE_FACTS_FIXTURE_DECLARED").toBe(true);
  expect(JSON.stringify(page).includes(String(declared)), "PAGE_FACTS_NOT_ON_PAGE").toBe(false);
  const lines = f.lines();
  expect(
    lines.map((line) => [line.severity, line.body, line.attributes]),
    "PAGE_FACTS_ONE_LINE",
  ).toEqual([
    [
      "WARN",
      "Google call refused: brain_google_gmail_read too_large/output_too_large",
      {
        "google.tool": "brain_google_gmail_read",
        "google.operation": "gmail.message.get",
        "google.code": "too_large",
        "google.reason": "output_too_large",
        "google.bytes": declared!,
      },
    ],
  ]);
  expectNothingRecognisable(lines, "PAGE_FACTS_NAMES_NOTHING");

  // A message the page's own budget leaves out is the host's decision, no refusal of Google's answer: no line.
  f.mailbox.script(`get_message ${LOOM}`, {
    data: {
      id: LOOM,
      threadId: LOOM,
      labelIds: ["INBOX"],
      // An attachment list alone longer than a result holds: the page cannot show the message beside its listing.
      attachments: Array.from({ length: 300 }, (_, i) => ({
        id: `shroud-${i}`,
        filename: "a".repeat(255),
      })),
    },
  });
  expect(
    await f.call({
      tool: "brain_google_gmail_read",
      input: { target: "thread", id: LOOM, view: "content" },
    }),
    "PAGE_BUDGET_ENTRY_RETURNED",
  ).toMatchObject({
    ok: true,
    result: {
      kind: "thread",
      message_refusals: [
        { message_id: LOOM, error: { code: "too_large", reason: "result_budget" } },
      ],
    },
  });
  expect(f.lines(), "PAGE_BUDGET_ENTRY_NO_LINE").toEqual([]);
});

// A search page over the size cap refuses in the search's own words: its line still names the bytes its answer
// declared (#6059), the copy standing for the search's own read (#6073).
test("a search page over the size cap logs the bytes its answer declared (#6073)", async () => {
  const seen = answers();
  const f = fixture({ fetch: seen.fetch });
  f.mailbox.script("search_threads", { data: { threads: [], nextPageToken: "x".repeat(CAP) } });
  const refused = await f.call({
    tool: "brain_google_gmail_search",
    input: { query: QUERY, view: "content" },
  });
  expect(refused, "SEARCH_FACTS_REFUSED").toMatchObject({
    ok: false,
    error: { code: "too_large", reason: "output_too_large" },
  });
  const declared = seen.of("search_threads").at(-1)?.declared;
  expect(declared! > CAP, "SEARCH_FACTS_FIXTURE_DECLARED").toBe(true);
  expect(JSON.stringify(refused).includes(String(declared)), "SEARCH_FACTS_NOT_ANSWERED").toBe(
    false,
  );
  const lines = f.lines();
  expect(
    lines.map((line) => line.attributes),
    "SEARCH_FACTS_BYTES",
  ).toEqual([
    {
      "google.tool": "brain_google_gmail_search",
      "google.operation": "gmail.search",
      "google.code": "too_large",
      "google.reason": "output_too_large",
      "google.bytes": declared!,
    },
  ]);
  expectNothingRecognisable(lines, "SEARCH_FACTS_NAMES_NOTHING");
});

// #6073 item 4: a read's target and its label names are read at once. The label read's failure, settled last, is not
// the call's refusal, so the line names what the target's own answer showed.
test("a target's failure logs its own status, not that of the label read that failed after it (#6073)", async () => {
  const seen = answers();
  const late = gate();
  const f = fixture({ fetch: seen.fetch });
  f.mailbox.script(`get_message ${LOOM}`, { status: 503 }, { status: 503 });
  f.mailbox.script("list_labels", { status: 408, wait: late.opened }, { status: 408 });
  seen.after("get_message", 2, late.open);
  const refused = await f.call({
    tool: "brain_google_gmail_read",
    input: { target: "message", id: LOOM, view: "content" },
  });
  expect(refused, "CROSS_STATUS_REFUSED").toMatchObject({
    ok: false,
    error: { code: "upstream_error", reason: "transient_http" },
  });
  // The model's refusal names no status: only the line does.
  expect(Object.keys(refused).sort(), "CROSS_STATUS_RESULT_KEYS").toEqual(["error", "ok", "tool"]);
  expect(
    Object.keys((refused as { error: object }).error).sort(),
    "CROSS_STATUS_ERROR_KEYS",
  ).toEqual(["code", "message", "reason"]);
  expect(
    [seen.of("get_message"), seen.of("list_labels")].map((list) => list.map((one) => one.status)),
    "CROSS_STATUS_FIXTURE_ORDER",
  ).toEqual([
    [503, 503],
    [408, 408],
  ]);
  expect(
    f.lines().map((line) => line.attributes),
    "CROSS_STATUS_OWN",
  ).toEqual([
    {
      "google.tool": "brain_google_gmail_read",
      "google.operation": "gmail.message.get",
      "google.code": "upstream_error",
      "google.reason": "transient_http",
      "google.http_status": 503,
    },
  ]);
});

test("a target over the size cap logs its own bytes, not those of the label read over it that ended after it (#6073)", async () => {
  const seen = answers();
  const late = gate();
  const f = fixture({ fetch: seen.fetch });
  f.mailbox.script(`get_message ${LOOM}`, {
    data: { id: LOOM, threadId: LOOM, subject: "The loom", plaintextBody: " ".repeat(CAP) },
  });
  f.mailbox.script("list_labels", {
    data: { labels: [{ labelId: "Label_12", name: "x".repeat(CAP + 4096), type: "user" }] },
    wait: late.opened,
  });
  seen.after("get_message", 1, late.open);
  const refused = await f.call({
    tool: "brain_google_gmail_read",
    input: { target: "message", id: LOOM, view: "content" },
  });
  expect(refused, "CROSS_BYTES_REFUSED").toMatchObject({
    ok: false,
    error: { code: "too_large", reason: "output_too_large" },
  });
  // The model's refusal names no bytes: only the line does.
  expect(Object.keys(refused).sort(), "CROSS_BYTES_RESULT_KEYS").toEqual(["error", "ok", "tool"]);
  expect(
    Object.keys((refused as { error: object }).error).sort(),
    "CROSS_BYTES_ERROR_KEYS",
  ).toEqual(["code", "message", "reason"]);
  const own = seen.of("get_message")[0]?.declared;
  const other = seen.of("list_labels")[0]?.declared;
  expect([own! > CAP, other! > own!], "CROSS_BYTES_FIXTURE_DECLARED").toEqual([true, true]);
  expect(
    f.lines().map((line) => line.attributes),
    "CROSS_BYTES_OWN",
  ).toEqual([
    {
      "google.tool": "brain_google_gmail_read",
      "google.operation": "gmail.message.get",
      "google.code": "too_large",
      "google.reason": "output_too_large",
      "google.bytes": own,
    },
  ]);
});

// #6073 item 5: an undo the host runs logs the class of what failed, never its text, then the route's one fixed line.
test("a failed undo logs the failure's class and the route's one fixed line per refusal, never the error's text (#6073)", async () => {
  const failing: { claim?: Error; dispatch?: Error; settle?: Error; reserve?: Error } = {};
  const f = fixture({
    report: true,
    wrapState: (state) => ({
      ...state,
      claimInverseUndo: async (...args) => {
        if (failing.claim) throw failing.claim;
        return state.claimInverseUndo(...args);
      },
      markUndoDispatching: async (...args) => {
        if (failing.dispatch) throw failing.dispatch;
        return state.markUndoDispatching(...args);
      },
      reserveDraftMutation: async (...args) => {
        if (failing.reserve) throw failing.reserve;
        return state.reserveDraftMutation(...args);
      },
      settleInverseUndo: async (...args) => {
        const error = failing.settle;
        // Once: the unknown marking after it lands.
        failing.settle = undefined;
        if (error) throw error;
        return state.settleInverseUndo(...args);
      },
    }),
  });
  expect(
    await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
    }),
    "UNDO_CLASS_WRITE",
  ).toMatchObject({ ok: true });
  const inverseId = (await f.host.undo!.list("ithaca")).inverses[0]?.inverseId;
  expect(typeof inverseId, "UNDO_CLASS_INVERSE").toBe("string");
  f.lines();
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("principal", { id: "odysseus" } as never);
    await next();
  });
  // The route's lines, read after the host's report lines of the same request.
  const sink = createRecordingObservability();
  app.route(
    "/api",
    createGoogleUndoRoutes({
      undo: () => f.host.undo,
      authorized: () => true,
      owns: () => true,
      log: sink.logger("brain"),
    }),
  );
  const run = async (id = inverseId) => {
    const response = await app.request("/api/sessions/ithaca/google/inverses/undo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inverseId: id }),
    });
    const lines = [...f.lines(), ...sink.logs.records()].map((line) => line.body);
    sink.logs.clear();
    return { status: response.status, lines };
  };
  const text = (step: string) =>
    new Error(
      `The ${step} of ${inverseId} for ${HALL} from penelope@example.com (${SNIPPET}) failed`,
    );

  failing.claim = text("claim");
  const claim = await run();
  failing.claim = undefined;
  failing.dispatch = new TypeError(`${text("dispatch").message}`);
  const dispatch = await run();
  failing.dispatch = undefined;
  f.policyFails(text("policy"));
  const thrown = await run();
  f.policyFails(null);
  failing.settle = text("settlement");
  const settled = await run();
  // A draft's undo takes the draft's reservation before its request: a reservation that cannot be written refuses it.
  const created = await f.call({
    tool: "brain_google_gmail_draft",
    input: { action: "create", to: ["penelope@example.com"], subject: "Ithaca", body: "The ship." },
  });
  const draftId = (created as { result: { draft_id: string } }).result.draft_id;
  expect(
    await f.call({
      tool: "brain_google_gmail_draft",
      input: { action: "update", draft_id: draftId, body: "The ship sails at dawn." },
    }),
    "UNDO_CLASS_DRAFT_UPDATE",
  ).toMatchObject({ ok: true, effect: "reversible" });
  const update = (await f.host.undo!.list("ithaca")).inverses.at(-1)?.inverseId;
  f.lines();
  failing.reserve = text("reservation");
  const reserved = await run(update);
  failing.reserve = undefined;
  expect([claim, dispatch, thrown, settled, reserved], "UNDO_CLASS_LINES").toEqual([
    {
      status: 200,
      lines: [
        "Google undo claim failed: Error",
        "Google call refused: gmail_undo unavailable/state_unavailable",
      ],
    },
    {
      status: 200,
      lines: [
        "Google undo dispatch marking failed: TypeError",
        "Google call refused: gmail_undo unavailable/state_unavailable",
      ],
    },
    {
      status: 200,
      lines: [
        "Google undo failed: Error",
        "Google call refused: gmail_undo unavailable/state_unavailable",
      ],
    },
    {
      status: 200,
      lines: [
        "Google undo not recorded: Error",
        "Google call refused: gmail_undo recording_unavailable/recording_unavailable",
      ],
    },
    {
      status: 200,
      lines: [
        "Google undo draft reservation failed: Error",
        "Google call refused: gmail_undo unavailable/state_unavailable",
      ],
    },
  ]);
  for (const line of [claim, dispatch, thrown, settled, reserved].flatMap((one) => one.lines))
    for (const value of [...RECOGNISABLE, inverseId!, update!, draftId, "The "])
      expect(line.includes(value), `UNDO_CLASS_NAMES_NOTHING ${value}`).toBe(false);
});

// #6112 F1: a send whose request Google refused, and which may have gone, answers `outcome_unknown` with the request's
// reason (`createGmailWriteFactories`). Its line names the status of that request, resolved from the refusal the
// answer was made from, never from the answer's own code; the answer names none.
test.each([
  [401, "revoked"],
  [503, "transient_http"],
] as const)(
  "a send whose request Google answered %i logs that status, which its outcome_unknown refusal does not name (#6112)",
  async (status, reason) => {
    const f = fixture();
    const draftId = f.mailbox.seedDraft({
      toRecipients: ["penelope@example.com"],
      subject: "The suitors",
      plaintextBody: "The suitors are still at the hall.",
    });
    f.mailbox.script("send_message", { status });
    const refused = await f.call({ tool: "brain_google_gmail_send", input: { draft_id: draftId } });
    expect(refused, `SEND_FACTS_${status}_REFUSED`).toEqual({
      ok: false,
      tool: "brain_google_gmail_send",
      error: { code: "outcome_unknown", reason, message: SEND_MAY_HAVE_GONE },
    });
    expect(
      JSON.stringify(refused).includes(String(status)),
      `SEND_FACTS_${status}_NOT_ANSWERED`,
    ).toBe(false);
    expect(f.mailbox.sent, `SEND_FACTS_${status}_NOTHING_SENT`).toEqual([]);
    const lines = f.lines();
    expect(
      lines.map((line) => [line.body, line.attributes]),
      `SEND_FACTS_${status}_LOGGED`,
    ).toEqual([
      [
        `Google call refused: brain_google_gmail_send outcome_unknown/${reason}`,
        {
          "google.tool": "brain_google_gmail_send",
          "google.operation": "gmail.draft.send",
          "google.code": "outcome_unknown",
          "google.reason": reason,
          "google.http_status": status,
        },
      ],
    ]);
    expectNothingRecognisable(lines, `SEND_FACTS_${status}_NAMES_NOTHING`);
    for (const line of lines)
      expect(whole(line).includes(draftId), `SEND_FACTS_${status}_NAMES_NO_DRAFT`).toBe(false);
  },
);

// #6112 O3: the owner's undo route names what its undo's own request's answer showed, as the body route does (#6073):
// the 503 a modify's undo met at its write, which leaves its outcome unknown, and the 401 that refused it outright.
test.each([
  [503, "outcome_unknown", "undo_outcome_unknown"],
  [401, "unavailable", "revoked"],
] as const)(
  "an undo whose own request Google answered %i logs that status on the route's line, which its answer does not name (#6112)",
  async (status, code, reason) => {
    const f = fixture();
    expect(
      await f.call({
        tool: "brain_google_gmail_modify",
        input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
      }),
      `UNDO_FACTS_${status}_WRITE`,
    ).toMatchObject({ ok: true });
    const inverseId = (await f.host.undo!.list("ithaca")).inverses[0]?.inverseId;
    expect(typeof inverseId, `UNDO_FACTS_${status}_INVERSE`).toBe("string");
    f.lines();
    const sink = createRecordingObservability();
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("principal", { id: "odysseus" } as never);
      await next();
    });
    app.route(
      "/api",
      createGoogleUndoRoutes({
        undo: () => f.host.undo,
        authorized: () => true,
        owns: () => true,
        log: sink.logger("brain"),
      }),
    );
    f.mailbox.script(`update_message_labels ${HALL}`, { status });
    const response = await app.request("/api/sessions/ithaca/google/inverses/undo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inverseId }),
    });
    const answer = (await response.json()) as Record<string, unknown>;
    expect([response.status, answer.ok, answer.error], `UNDO_FACTS_${status}_REFUSED`).toEqual([
      200,
      false,
      expect.objectContaining({ code, reason }),
    ]);
    // The answer carries a random undo id, which may hold the digits: the status is looked for as a number anywhere,
    // and as text only in the refusal.
    const numbers = (value: unknown): unknown[] =>
      typeof value === "number"
        ? [value]
        : value !== null && typeof value === "object"
          ? Object.values(value).flatMap(numbers)
          : [];
    expect(
      [
        numbers(answer).includes(status),
        JSON.stringify(answer.error).includes(String(status)),
        "facts" in answer,
      ],
      `UNDO_FACTS_${status}_NOT_ANSWERED`,
    ).toEqual([false, false, false]);
    const lines = sink.logs.records();
    expect(
      lines.map((line) => [line.body, line.attributes]),
      `UNDO_FACTS_${status}_LOGGED`,
    ).toEqual([
      [
        `Google call refused: gmail_undo ${code}/${reason}`,
        {
          "google.tool": "gmail_undo",
          "google.code": code,
          "google.reason": reason,
          "google.http_status": status,
        },
      ],
    ]);
    expect(f.lines(), `UNDO_FACTS_${status}_HOST_LOGS_NOTHING`).toEqual([]);
    expectNothingRecognisable(lines, `UNDO_FACTS_${status}_NAMES_NOTHING`);
    for (const line of lines)
      expect(whole(line).includes(inverseId!), `UNDO_FACTS_${status}_NAMES_NO_UNDO`).toBe(false);
  },
);

/** A step of the host's own state or bookkeeping that fails with text naming the mail it was about (#6112). */
const named = () =>
  new Error(`The loom of ${HALL} for penelope@example.com (${SNIPPET}) could not be kept`);
/** A training recipient that changed after the read's result was noted (#6112): its release check withholds it. */
const RECIPIENT_CHANGED = {
  code: "unavailable",
  reason: "training_recipient_changed",
  message: "The training recipient changed.",
} as const;
const READ_HALL: GoogleToolCall = {
  tool: "brain_google_gmail_read",
  input: { target: "message", id: HALL, view: "content" },
};
const MODIFY_HALL: GoogleToolCall = {
  tool: "brain_google_gmail_modify",
  input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
};
/** A host state that throws `named()` from `step`, every time it is called. */
const failingState =
  (...steps: (keyof ReturnType<typeof createGoogleStateWrites>)[]) =>
  (state: ReturnType<typeof createGoogleStateWrites>) => {
    const wrapped = { ...state };
    for (const step of steps)
      Object.assign(wrapped, {
        [step]: async () => {
          throw named();
        },
      });
    return wrapped;
  };

// #6112 O1: each host and write-engine line for a failed step of the host's own state or bookkeeping names the
// error's class (`googleFailureClass`), never its text, which can name an id, an address or a snippet; the call's
// one fixed line follows as before.
test.each<
  [
    string,
    Parameters<typeof fixture>[0],
    (f: ReturnType<typeof fixture>) => Promise<unknown>,
    string[],
  ]
>([
  [
    "a read's note rule cover",
    {
      host: {
        covered: async () => {
          throw named();
        },
      },
    },
    (f) => f.call(READ_HALL),
    ["Gmail gmail.message.get result's chat not covered by the note rule, result withheld: Error"],
  ],
  [
    "a read's chat mark",
    {
      host: {
        marked: async () => {
          throw named();
        },
      },
    },
    (f) => f.call(READ_HALL),
    ["Gmail gmail.message.get result not marked on its chat, result withheld: Error"],
  ],
  [
    "a content read's taint",
    {
      host: {
        untrusted: async () => {
          throw new TypeError(named().message);
        },
      },
    },
    (f) => f.call(READ_HALL),
    ["Gmail gmail.message.get taint not recorded, content withheld: TypeError"],
  ],
  [
    "a read's note rule record",
    {
      host: {
        noted: async () => {
          throw named();
        },
      },
    },
    (f) => f.call(READ_HALL),
    ["Gmail gmail.message.get result not recorded for the note rule, result withheld: Error"],
  ],
  [
    "a withheld read's note rule take-back",
    (() => {
      let noted = false;
      return {
        host: {
          noted: async () => {
            noted = true;
            return async () => {
              throw named();
            };
          },
          training: {
            ...TRAINING_CONFIRMED,
            admit: async () => ({
              ok: true as const,
              recheck: (stage: "dispatch" | "release") =>
                stage === "release" && noted ? { ...RECIPIENT_CHANGED } : null,
            }),
          },
        },
      };
    })(),
    (f) => f.call(READ_HALL),
    [
      "Gmail result withheld by a changed training recipient, but its note rule record could not be taken back: Error",
    ],
  ],
  [
    "the call's audit line",
    {
      host: {
        audit: async () => {
          throw named();
        },
      },
    },
    (f) => f.call(READ_HALL),
    ["Gmail call audit not recorded: Error"],
  ],
  [
    "a write's chat record",
    {
      host: {
        covered: async () => {
          throw named();
        },
      },
    },
    (f) => f.call(MODIFY_HALL),
    ["Gmail brain_google_gmail_modify not recorded for its chat: Error"],
  ],
  [
    "a write's decision record",
    { wrapState: failingState("commitGoogleDecision") },
    (f) => f.call(MODIFY_HALL),
    ["Google decision recording failed: Error"],
  ],
  [
    "a write's remembered approvals",
    {
      wrapLedger: (ledger) =>
        new Proxy(ledger, {
          get: (target, key) => {
            if (key === "approvals")
              return () => {
                throw named();
              };
            const value = Reflect.get(target, key) as unknown;
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
    },
    (f) => f.call(MODIFY_HALL),
    [
      'Google standing storage unavailable: {"store":"remembered_approvals","site":"read","errorClass":"Error","message":"Google standing approval storage is unavailable."}',
    ],
  ],
  [
    "a draft save's reservation",
    { wrapState: failingState("reserveDraftMutation") },
    async (f) => {
      const created = await f.call({
        tool: "brain_google_gmail_draft",
        input: { action: "create", to: ["penelope@example.com"], subject: "Ithaca", body: "Home." },
      });
      const draftId = (created as { result: { draft_id: string } }).result.draft_id;
      f.lines();
      return f.call({
        tool: "brain_google_gmail_draft",
        input: { action: "update", draft_id: draftId, body: "The suitors are still at the hall." },
      });
    },
    ["Google draft reservation failed: Error"],
  ],
  [
    "a stopped modify's partial inverse",
    { wrapState: failingState("narrowInverse") },
    (f) => {
      f.mailbox.script(`update_message_labels ${LOOM}`, { status: 403 });
      return f.call({
        tool: "brain_google_gmail_modify",
        input: { message_ids: [HALL, LOOM], remove_label_ids: ["INBOX"] },
      });
    },
    ["Google partial inverse not kept: Error"],
  ],
  [
    "a write's inverse confirmation, its unknown marking and that marking's retry",
    { wrapState: failingState("confirmInverse", "markInverseUnknown") },
    (f) => f.call(MODIFY_HALL),
    [
      "Google inverse not confirmed: Error",
      "Google inverse unknown marking failed: Error",
      "Google inverse unknown marking retry failed: Error",
    ],
  ],
])(
  "%s that fails logs the error's class, never its text (#6112)",
  async (_name, options, act, expected) => {
    const f = fixture({ ...options, report: true });
    await act(f);
    // The cleanup's retry runs on its own timer (a second after the failure): its line is waited for, not timed.
    const lines: CapturedLog[] = [];
    const deadline = Date.now() + watchdogMs(10_000);
    const reported = () =>
      lines
        .map((line) => String(line.body))
        .filter((body) => !/^Google (call refused|write failed): /.test(body));
    // A step the call runs more than once (a decision kept, then its refusal) writes the same line each time.
    const distinct = () => [...new Set(reported())];
    for (;;) {
      lines.push(...f.lines());
      if (distinct().length >= expected.length || Date.now() > deadline) break;
      await Bun.sleep(50);
    }
    expect(distinct(), `HOST_STATE_FAILURE_CLASS_ONLY ${_name}`).toEqual(expected);
    expectNothingRecognisable(lines, `HOST_STATE_FAILURE_NAMES_NOTHING ${_name}`);
    for (const line of lines)
      expect(whole(line).includes("could not be kept"), `HOST_STATE_FAILURE_NO_TEXT ${_name}`).toBe(
        false,
      );
  },
);

/** The owner's undo route over `f`'s host (#6118): each run answers one undo and returns the route's own lines. */
function undoRoute(f: ReturnType<typeof fixture>) {
  const sink = createRecordingObservability();
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("principal", { id: "odysseus" } as never);
    await next();
  });
  app.route(
    "/api",
    createGoogleUndoRoutes({
      undo: () => f.host.undo,
      authorized: () => true,
      owns: () => true,
      log: sink.logger("brain"),
    }),
  );
  return async (inverseId: string) => {
    const response = await app.request("/api/sessions/ithaca/google/inverses/undo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inverseId }),
    });
    const answer = (await response.json()) as Record<string, unknown>;
    const lines = sink.logs.records();
    sink.logs.clear();
    return { status: response.status, answer, lines };
  };
}

// #6118 F1: an undo's precondition read that Google refused is answered with the undo's own refusal
// (`undo_target_unreadable`, `prepareGmailUndo`), a copy of the read's. The route's line names that read's status.
test("an undo whose precondition read Google answered 503 logs that status on the route's line, which its answer does not name (#6118)", async () => {
  const f = fixture();
  expect(await f.call(MODIFY_HALL), "UNDO_PREREAD_WRITE").toMatchObject({ ok: true });
  const inverseId = (await f.host.undo!.list("ithaca")).inverses[0]?.inverseId;
  expect(typeof inverseId, "UNDO_PREREAD_INVERSE").toBe("string");
  f.lines();
  const run = undoRoute(f);
  // A read is tried again once after a transient answer: both attempts are refused.
  f.mailbox.script(`get_message ${HALL}`, { status: 503 }, { status: 503 });
  const { status, answer, lines } = await run(inverseId!);
  expect([status, answer.ok, answer.error], "UNDO_PREREAD_REFUSED").toEqual([
    200,
    false,
    expect.objectContaining({ code: "upstream_error", reason: "undo_target_unreadable" }),
  ]);
  expect(
    [JSON.stringify(answer.error).includes("503"), "facts" in answer],
    "UNDO_PREREAD_NOT_ANSWERED",
  ).toEqual([false, false]);
  expect(
    lines.map((line) => [line.body, line.attributes]),
    "UNDO_PREREAD_LOGGED",
  ).toEqual([
    [
      "Google call refused: gmail_undo upstream_error/undo_target_unreadable",
      {
        "google.tool": "gmail_undo",
        "google.code": "upstream_error",
        "google.reason": "undo_target_unreadable",
        "google.http_status": 503,
      },
    ],
  ]);
  expectNothingRecognisable(lines, "UNDO_PREREAD_NAMES_NOTHING");
});

// #6118 F5: a draft update's undo whose read-back Google refused answers the generic `undo_outcome_unknown`, unchanged.
// The route's line names the read-back's status.
test("an undo whose draft read-back Google answered 503 logs that status on the route's line, and its answer is unchanged (#6118)", async () => {
  const f = fixture();
  const created = await f.call({
    tool: "brain_google_gmail_draft",
    input: { action: "create", to: ["penelope@example.com"], subject: "Ithaca", body: "The ship." },
  });
  const draftId = (created as { result: { draft_id: string } }).result.draft_id;
  expect(
    await f.call({
      tool: "brain_google_gmail_draft",
      input: { action: "update", draft_id: draftId, body: "The ship sails at dawn." },
    }),
    "UNDO_READBACK_UPDATE",
  ).toMatchObject({ ok: true, effect: "reversible" });
  const inverseId = (await f.host.undo!.list("ithaca")).inverses.at(-1)?.inverseId;
  expect(typeof inverseId, "UNDO_READBACK_INVERSE").toBe("string");
  f.lines();
  const run = undoRoute(f);
  // The precondition read answers as the mailbox would; the read-back after the restore, and its retry, are refused.
  const precondition = f.mailbox.respond("get_draft", {
    draftId,
    messageFormat: "FULL_CONTENT",
  })!;
  f.mailbox.script(`get_draft ${draftId}`, precondition, { status: 503 }, { status: 503 });
  const { status, answer, lines } = await run(inverseId!);
  expect([status, answer.ok, answer.error], "UNDO_READBACK_REFUSED").toEqual([
    200,
    false,
    expect.objectContaining({ code: "outcome_unknown", reason: "undo_outcome_unknown" }),
  ]);
  expect(
    [JSON.stringify(answer.error).includes("503"), "facts" in answer],
    "UNDO_READBACK_NOT_ANSWERED",
  ).toEqual([false, false]);
  expect(
    lines.map((line) => [line.body, line.attributes]),
    "UNDO_READBACK_LOGGED",
  ).toEqual([
    [
      "Google call refused: gmail_undo outcome_unknown/undo_outcome_unknown",
      {
        "google.tool": "gmail_undo",
        "google.code": "outcome_unknown",
        "google.reason": "undo_outcome_unknown",
        "google.http_status": 503,
      },
    ],
  ]);
  expectNothingRecognisable(lines, "UNDO_READBACK_NAMES_NOTHING");
});

// #6118 F2: a write Google refused outright, whose turn ended as the answer came back, answers `outcome_unknown` with
// the refusal's reason. Its line names the status of the request that refusal came from.
test("a write Google refused 401 while its turn's signal was aborted logs that status on its outcome_unknown line (#6118)", async () => {
  const armed: { abort?: () => void } = {};
  const f = fixture({
    // The turn ends once Google's 401 is in and decided, as the transport lets the answer's body go.
    fetch: (base) =>
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await base(input, init);
        const abort = armed.abort;
        if (response.status !== 401 || !abort) return response;
        armed.abort = undefined;
        return new Response(
          new ReadableStream({
            cancel: () => abort(),
          }),
          { status: 401, headers: response.headers },
        );
      }) as typeof fetch,
  });
  f.mailbox.script("create_draft", { status: 401 });
  armed.abort = f.abort;
  const refused = await f.call({
    tool: "brain_google_gmail_draft",
    input: { action: "create", to: ["penelope@example.com"], subject: "Ithaca", body: "The ship." },
  });
  expect(armed.abort, "ABORTED_401_TURN_ENDED").toBeUndefined();
  expect(refused, "ABORTED_401_REFUSED").toMatchObject({
    ok: false,
    error: { code: "outcome_unknown" },
  });
  const { reason } = (refused as { error: { reason: string } }).error;
  expect(JSON.stringify(refused).includes("401"), "ABORTED_401_NOT_ANSWERED").toBe(false);
  const lines = f.lines();
  expect(
    lines.map((line) => [line.body, line.attributes]),
    "ABORTED_401_LOGGED",
  ).toEqual([
    [
      `Google call refused: brain_google_gmail_draft outcome_unknown/${reason}`,
      {
        "google.tool": "brain_google_gmail_draft",
        "google.operation": "gmail.draft.save",
        "google.code": "outcome_unknown",
        "google.reason": reason,
        "google.http_status": 401,
      },
    ],
  ]);
  expectNothingRecognisable(lines, "ABORTED_401_NAMES_NOTHING");
});

// #6118 F4: a call's line finds its refusal's facts only through that refusal's own request, never by its code and
// reason. Here one write call runs two requests, which Google refuses with different statuses but the same code and
// reason (`transport_incompatible/http_status`); whichever refusal the call answers with names only its own status, and
// a copy linked to neither names none, not the status of the request that failed last.
test.each([
  ["the first request's refusal, as a linked copy", "first", 400],
  ["the second request's own refusal", "second", 409],
  ["an unlinked copy of the first request's refusal", "unlinked", null],
] as const)(
  "a refusal that shares its code and reason with another request's logs %s status only (#6118)",
  async (_name, pick, status) => {
    const f = fixture({
      factories: (base) => ({
        ...base,
        "gmail.modify": async (...args) => {
          const prepared = await base["gmail.modify"]!(...args);
          return {
            ...prepared,
            async execute(admission, hooks) {
              // Two messages, two dispatches: each run stops at its first message's refused request.
              const first = await prepared.execute(admission, hooks);
              const second = await prepared.execute(admission, hooks);
              if (first.ok || second.ok) throw new Error("both requests must be refused");
              if (pick === "second") return second;
              return {
                ...first,
                error:
                  pick === "first"
                    ? googleRefusalFrom({ ...first.error }, first.error)
                    : { ...first.error },
              };
            },
          };
        },
      }),
    });
    f.mailbox.script(`update_message_labels ${HALL}`, { status: 400 }, { status: 409 });
    expect(
      await f.call({
        tool: "brain_google_gmail_modify",
        input: { message_ids: [HALL, LOOM], remove_label_ids: ["INBOX"] },
      }),
      `COLLISION_${pick}_REFUSED`,
    ).toMatchObject({
      ok: false,
      error: { code: "transport_incompatible", reason: "http_status" },
    });
    const lines = f.lines();
    expect(
      lines.map((line) => line.attributes),
      `COLLISION_${pick}_OWN_STATUS`,
    ).toEqual([
      {
        "google.tool": "brain_google_gmail_modify",
        "google.operation": "gmail.modify",
        "google.code": "transport_incompatible",
        "google.reason": "http_status",
        ...(status === null ? {} : { "google.http_status": status }),
      },
    ]);
  },
);

/** An error whose text, name and code each carry a marker no host line may repeat (#6118 F3, F6). */
const MARKER = "PenelopeUnweavesAtNight";
const marked = (kind: "message" | "name" | "code") =>
  Object.assign(new Error(kind === "message" ? `The loom of ${MARKER}` : "The loom"), {
    ...(kind === "name" ? { name: `SQLiteError ${MARKER}` } : {}),
    ...(kind === "code" ? { name: "SQLiteError", code: `SQLITE_${MARKER}` } : {}),
  });

// #6118 F3: each of host start-up's report lines names a failure's class, never its text.
test("each host start-up line for a failed step names the error's class, never its message (#6118)", async () => {
  const lines: string[] = [];
  const report = (message: string) => lines.push(message);
  const settledNone = {
    settled: 0,
    settledUndos: 0,
    unreadable: [],
    unreadableUndos: [],
  };
  // A start whose clean-up fails: the read-grant sweep, then the writes' own state.
  const failing = await initializeGoogleWrites(
    {
      clearSendLocksAtHostStart: async () => {
        throw marked("message");
      },
    } as never,
    report,
    async () => {},
    {
      clearOldReads: async () => {
        throw new TypeError(marked("message").message);
      },
      every: () => () => {},
    },
  );
  await failing.close();
  // A start that succeeds, then fails its hourly prune, its lease renewal and its lease release.
  const checks: Array<() => unknown> = [];
  let prunes = 0;
  const running = await initializeGoogleWrites(
    {
      clearSendLocksAtHostStart: async () => {},
      settleInterruptedInversesAtHostStart: async () => settledNone,
      pruneExpiredInverses: async () => {
        if (prunes++ > 0) throw marked("message");
      },
    } as never,
    report,
    async () => {},
    {
      lease: {
        acquire: async () => {},
        renew: async () => {
          throw marked("message");
        },
        release: async () => {
          throw marked("message");
        },
      } as never,
      every: (check) => {
        checks.push(check);
        return () => {};
      },
    },
  );
  expect(running.ready(), "STARTUP_LINES_READY").toBe(true);
  for (const check of checks) await check();
  await running.close();
  expect(lines, "STARTUP_LINES_CLASS_ONLY").toEqual([
    "Google reads: the read grants and pending read answers of stopped hosts could not be removed (TypeError); they stay unusable and unshown.",
    "Google writes unavailable (state_unavailable): Error",
    "Google writes: the hourly prune of expired undo records failed (Error); the next pass is in an hour.",
    "Google writes: this host's lease could not be renewed (Error); it is tried again every 30 seconds.",
    "Google writes: this host's lease could not be released (Error); it lapses on its own.",
  ]);
  for (const line of lines)
    expect(line.includes(MARKER), `STARTUP_LINES_NO_TEXT ${line}`).toBe(false);
});

// #6118 F6: a chat's read-item gap lines name an error's class from the fixed list, never a name or code its thrower set.
test.each(["name", "code"] as const)(
  "a read-item gap line for an error whose %s holds a marker names no marker (#6118)",
  async (kind) => {
    const lines: string[] = [];
    const stored: Array<string | null> = [];
    const gaps = createItemGaps(
      {
        markItemGap: async (_session, _since, _cause, detail) => {
          stored.push(detail);
          throw marked(kind);
        },
      },
      (message) => lines.push(message),
      () => 0,
    );
    await gaps.mark("ithaca", "record_failed", marked(kind));
    expect(lines.length, `ITEM_GAP_${kind}_LINES`).toBe(2);
    for (const line of lines)
      expect(line.includes(MARKER), `ITEM_GAP_${kind}_NO_MARKER`).toBe(false);
    expect(lines.join("\n"), `ITEM_GAP_${kind}_CLASS`).toContain(
      kind === "code" ? "(record_failed, SQLiteError)" : "(record_failed, unlisted)",
    );
    // The stored diagnostic keeps what it always kept.
    expect(stored, `ITEM_GAP_${kind}_STORED`).toEqual([
      kind === "code" ? `SQLiteError:SQLITE_${MARKER}`.slice(0, 64) : `SQLiteError ${MARKER}`,
    ]);
  },
);

// #6118 F6: a class is read once, so a name that answers differently on its second read never reaches a line.
test("a failure class reads an error's name once (#6118)", () => {
  let reads = 0;
  const shifting = new Error("The loom");
  Object.defineProperty(shifting, "name", {
    get: () => (reads++ === 0 ? "Error" : MARKER),
  });
  expect(googleFailureClass(shifting), "FAILURE_CLASS_ONE_READ").toBe("Error");
  expect(reads, "FAILURE_CLASS_READ_ONCE").toBe(1);
});

// #6118 F4: a modify that changed some messages before a refusal answers it in other words (`afterChanges`): never that
// nothing was changed. That reworded copy still names the status of the request the refusal came from.
test("a modify refused after it changed a message logs the refused request's status on its reworded refusal (#6118)", async () => {
  const f = fixture({
    factories: (base) => ({
      ...base,
      "gmail.modify": async (...args) => {
        const prepared = await base["gmail.modify"]!(...args);
        return {
          ...prepared,
          async execute(admission, hooks) {
            const outcome = await prepared.execute(admission, hooks);
            if (outcome.ok) throw new Error("the second message must be refused");
            // A refusal that says nothing was changed, standing for the refused request, as a factory's own words would.
            return {
              ...outcome,
              error: googleRefusalFrom(
                { ...outcome.error, message: "Gmail refused the change. Nothing was changed." },
                outcome.error,
              ),
            };
          },
        };
      },
    }),
  });
  f.mailbox.script(`update_message_labels ${LOOM}`, { status: 400 });
  const refused = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL, LOOM], remove_label_ids: ["INBOX"] },
  });
  expect(refused, "AFTER_CHANGES_REFUSED").toMatchObject({
    ok: false,
    error: {
      code: "transport_incompatible",
      reason: "http_status",
      message: "Gmail refused the change. No further changes were made.",
    },
    partial: { changed_message_ids: [HALL] },
  });
  expect(
    f.lines().map((line) => line.attributes),
    "AFTER_CHANGES_OWN_STATUS",
  ).toEqual([
    {
      "google.tool": "brain_google_gmail_modify",
      "google.operation": "gmail.modify",
      "google.code": "transport_incompatible",
      "google.reason": "http_status",
      "google.http_status": 400,
    },
  ]);
});

// #6118 review: a draft save whose read-back Google refused keeps the draft unverified and answers that its outcome is
// unknown, unchanged. The call's line names the read-back's status, as the undo's draft read-back does (F5).
test("a draft save whose read-back Google answered 503 logs that status on its line, and its answer is unchanged (#6118)", async () => {
  const f = fixture();
  // The read-back, and its retry after a transient answer, are refused.
  f.mailbox.script("get_draft", { status: 503 }, { status: 503 });
  const refused = await f.call({
    tool: "brain_google_gmail_draft",
    input: { action: "create", to: ["penelope@example.com"], subject: "Ithaca", body: "The ship." },
  });
  expect(structuredClone(refused), "DRAFT_READBACK_REFUSED").toMatchObject({
    ok: false,
    draft_id: expect.any(String),
  });
  const { code, reason } = (refused as { error: { code: string; reason: string } }).error;
  expect(JSON.stringify(refused).includes("503"), "DRAFT_READBACK_NOT_ANSWERED").toBe(false);
  const lines = f.lines();
  expect(
    lines.map((line) => line.attributes),
    "DRAFT_READBACK_LOGGED",
  ).toEqual([
    {
      "google.tool": "brain_google_gmail_draft",
      "google.operation": "gmail.draft.save",
      "google.code": code,
      "google.reason": reason,
      "google.http_status": 503,
    },
  ]);
  expectNothingRecognisable(lines, "DRAFT_READBACK_NAMES_NOTHING");
});
