/**
 * A Google read card's withheld mark survives a missed frame (#5604 item 56): the host's `tool_resolution`
 * that marks the card's granted outcome `withheld` (#5604 item 9) goes out once, to the connections attached
 * then. A tab whose socket was down misses it. The host replays the mark from the settled outcomes it keeps: a
 * `session_resume` replays the chat's marks after its history, and a `client_hello` that declares host outcomes
 * replays every chat's. Nothing is replayed to a connection that
 * did not ask for host outcomes, nothing but a mark is replayed, and nothing enters the chat's history.
 *
 * The mark also outlives the host's memory (#5604 item 67): the chat's `google_call` audit line names the card a
 * withheld answer marked, and a `session_resume` replays it from there after a restart or an eviction, once per card.
 *
 * Every tab here declares what it speaks in its own `client_hello`, through the real handlers (#5604 item 68).
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { makeFakeBackend, resultFrame } from "./helpers/fake-backend";
import {
  closeDb,
  handleClientMessage,
  removeDbFile,
  resetForTests,
  setBackendsForTests,
  testHost,
  useTestDb,
} from "./helpers/test-host";
import { testAuthorization, testPrincipal } from "./helpers/principal";
import type { WSContext } from "../src/ws/clients";
import { createWsHandlers } from "../src/ws/connection";
import { handleClientMessage as dispatch } from "../src/ws/dispatch";
import { WsHost } from "../src/ws/host";
import { createSessionCatalog } from "../src/ws/session-catalog";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createUiDb } from "../src/db/client";
import { createActivityStore } from "../src/activity/store";
import { createActivityStream } from "../src/activity/stream";
import { GOOGLE_WITHHELD_MARK_LINES } from "../src/activity/google-call-marks";
import { recordGovernanceEvent } from "../src/governance/events";
import { createRecordingObservability } from "../src/observability/index";
import { until } from "../../../tests/helpers/until";
import { hostBrain } from "./helpers/host-brain";

let root: string;
let database: string;
const hosts: Array<() => void> = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "odysseus-withheld-replay-"));
  database = join(root, "ui.db");
  resetForTests();
  closeDb();
  useTestDb(database);
});
afterEach(() => {
  for (const close of hosts.splice(0).reverse()) close();
  resetForTests();
  closeDb();
  removeDbFile(database);
  rmSync(root, { recursive: true, force: true });
});

type Resolution = Extract<ServerMessage, { type: "tool_resolution" }>;

/** Hands a frame to `host`'s real handlers, as one socket's message. */
const send = (host: () => WsHost) => (ws: WSContext, msg: Parameters<typeof dispatch>[2]) =>
  host === testHost
    ? handleClientMessage(ws, msg)
    : dispatch(host(), ws, msg, { principal: testPrincipal(), authorization: testAuthorization() });

/**
 * One tab's socket: the frames it received, in order. A capable tab declares host outcomes in its own `client_hello`
 * each time it attaches, as the client does on every connection.
 */
async function tab(capable = true, host: () => WsHost = testHost) {
  const frames: ServerMessage[] = [];
  const ws: WSContext = { send: (data) => frames.push(JSON.parse(data)) };
  const deliver = send(host);
  const attach = async () => {
    host().clients.add(ws, testPrincipal().id);
    await deliver(ws, {
      type: "client_hello",
      protocolRev: 5,
      capabilities: capable ? { toolResolution: true } : {},
    });
  };
  await attach();
  return {
    ws,
    frames,
    attach,
    /** The socket drops: frames sent meanwhile never reach this tab. */
    drop: () => host().clients.remove(ws),
    resolutions: (from = 0) =>
      frames.slice(from).filter((frame): frame is Resolution => frame.type === "tool_resolution"),
    /** Reopens the chat as a reload or a reconnect does, and waits until its history has loaded. */
    async resume(sessionId = "s1") {
      const from = frames.length;
      await deliver(ws, { type: "session_resume", sessionId });
      await until(
        () =>
          frames
            .slice(from)
            .some(
              (frame) =>
                frame.type === "status" && frame.sessionId === sessionId && frame.status === "idle",
            ),
        "the chat's history to load",
        2_000,
      );
      return from;
    },
  };
}

/** The fake backend of every host here: one turn, `s1`, with one question in its history. */
const voyageBackend = () =>
  makeFakeBackend({
    id: "claude",
    async startTurn(req) {
      req.bridge.emit({ type: "session_info", sessionId: "s1", isNew: true });
      req.bridge.emit({ type: "text_delta", text: "Reading Penelope's thread." });
      req.bridge.emit(resultFrame("s1"));
    },
    getHistory: async () => [
      { role: "user", content: "What did Penelope write about the suitors?", toolCalls: [] },
    ],
  });

/** Runs the chat's one turn on `host` from `owner`'s tab, until it has finished. */
async function voyage(host: () => WsHost, owner: Awaited<ReturnType<typeof tab>>) {
  await send(host)(owner.ws, {
    type: "chat_message",
    text: "What did Penelope write about the suitors?",
    attachments: [],
  });
  await until(
    () =>
      owner.frames.some((frame) => frame.type === "result") && !host().coordinator.isTurnActive(),
    "the chat's turn to finish",
    2_000,
  );
}

/** A host with one finished chat, `s1`, whose turn was `voyage`; and the owner's tab that held its read card. */
async function chat() {
  setBackendsForTests([voyageBackend()], "claude");
  const owner = await tab();
  await voyage(testHost, owner);
  const coordinator = testHost().coordinator;
  /** The owner's card answers, as the host settles them: each read card's outcome, granted on the card. */
  const granted = (toolUseId: string, sessionId = "s1") =>
    coordinator.recordApprovalOutcome(toolUseId, {
      outcome: "granted",
      principalId: testPrincipal().id,
      turnId: "voyage",
      sessionId,
      channel: "card",
    });
  return { owner, coordinator, granted };
}

const LOOM_WITHHELD: Resolution = {
  type: "tool_resolution",
  toolUseId: "google-read-loom",
  outcome: "granted",
  sessionId: "s1",
  turnId: "voyage",
  channel: "card",
  withheld: { reason: "stale_authority" },
};

test("a tab whose socket was down when its read card was marked withheld learns the mark when it resumes the chat (#5604 item 56)", async () => {
  const c = await chat();
  c.granted("google-read-loom");
  expect(c.owner.resolutions().at(-1), "MISSED_TAB_SAW_THE_GRANT").toMatchObject({
    toolUseId: "google-read-loom",
    outcome: "granted",
  });
  // The tab's socket drops, and the card's answer is withheld meanwhile: the marked frame goes to nobody.
  c.owner.drop();
  const missed = c.owner.frames.length;
  expect(
    c.coordinator.markApprovalWithheld("google-read-loom", "voyage", { reason: "stale_authority" }),
    "the host marked the card's outcome",
  ).toBe(true);
  expect(c.owner.frames.length, "MISSED_TAB_GOT_NOTHING_WHILE_DOWN").toBe(missed);
  // It reconnects, says what it speaks, and resumes the chat, as the client does for the chat it shows.
  await c.owner.attach();
  const from = await c.owner.resume();
  expect(c.owner.resolutions(from), "MISSED_TAB_REPLAYED_MARK").toEqual([LOOM_WITHHELD]);
  // After the history: the card the client keeps on screen is there to take it.
  const after = c.owner.frames.slice(from);
  expect(
    after.findIndex((frame) => frame.type === "tool_resolution"),
    "MISSED_TAB_MARK_AFTER_HISTORY",
  ).toBeGreaterThan(after.findIndex((frame) => frame.type === "session_history"));
});

test("a tab that reloads learns a read card's withheld mark when it resumes the chat, and only the mark (#5604 item 56)", async () => {
  const c = await chat();
  c.granted("google-read-loom");
  c.granted("google-read-hall");
  c.granted("google-read-ogygia", "s2");
  c.coordinator.markApprovalWithheld("google-read-loom", "voyage", { reason: "stale_authority" });
  c.coordinator.markApprovalWithheld("google-read-ogygia", "voyage", {
    reason: "recipient_restricted",
  });
  // A fresh tab, as after a reload: it never saw either frame.
  const reloaded = await tab();
  const from = await reloaded.resume();
  // The resumed chat's marked outcome only: not the card whose answer left, and not another chat's.
  expect(reloaded.resolutions(from), "RELOADED_TAB_REPLAYED_MARK").toEqual([LOOM_WITHHELD]);
  // A tab that did not ask for host outcomes is sent none.
  const plain = await tab(false);
  const plainFrom = await plain.resume();
  expect(plain.resolutions(plainFrom), "RELOADED_TAB_WITHOUT_CAPABILITY_NOTHING").toEqual([]);
});

test("a reconnect, through the real socket lifecycle, replays every chat's withheld marks once the client's hello asks for host outcomes (#5604 items 56 and 68)", async () => {
  const c = await chat();
  c.granted("google-read-loom");
  c.granted("google-read-hall");
  c.granted("google-read-ogygia", "s2");
  c.coordinator.markApprovalWithheld("google-read-loom", "voyage", { reason: "stale_authority" });
  c.coordinator.markApprovalWithheld("google-read-ogygia", "voyage", {
    reason: "recipient_restricted",
  });
  /** A socket the host opens and that sends its own hello, as a reconnecting tab's does. */
  async function reconnect(capabilities: Record<string, boolean>) {
    const frames: ServerMessage[] = [];
    const ws = {
      send: (data: string) => frames.push(JSON.parse(data)),
      close() {},
      readyState: 1,
    } as WSContext;
    const handlers = createWsHandlers(testHost(), testPrincipal());
    await handlers.onOpen(undefined as never, ws);
    handlers.onMessage(
      {
        data: JSON.stringify({ type: "client_hello", protocolRev: 5, capabilities }),
      } as MessageEvent,
      ws,
    );
    // Dispatch starts on a microtask and the hello's handler is synchronous: a timer runs after both.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return frames.filter((frame): frame is Resolution => frame.type === "tool_resolution");
  }
  expect(await reconnect({ toolResolution: true }), "RECONNECT_REPLAYED_MARKS").toEqual([
    LOOM_WITHHELD,
    {
      ...LOOM_WITHHELD,
      toolUseId: "google-read-ogygia",
      sessionId: "s2",
      withheld: { reason: "recipient_restricted" },
    },
  ]);
  expect(await reconnect({}), "RECONNECT_WITHOUT_CAPABILITY_NOTHING").toEqual([]);
});

test("a tab that declares host outcomes in its hello, after the re-announcement as its socket opened, learns every chat's withheld marks (#5604 item 56)", async () => {
  const c = await chat();
  c.granted("google-read-loom");
  c.granted("google-read-ogygia", "s2");
  c.coordinator.markApprovalWithheld("google-read-loom", "voyage", { reason: "stale_authority" });
  c.coordinator.markApprovalWithheld("google-read-ogygia", "voyage", {
    reason: "recipient_restricted",
  });
  // The socket opens: the host re-announces before the client's hello, so no capability is known yet.
  const frames: ServerMessage[] = [];
  const opened: WSContext = { send: (data) => frames.push(JSON.parse(data)) };
  testHost().clients.add(opened, testPrincipal().id);
  expect(
    frames.filter((frame) => frame.type === "tool_resolution"),
    "OPEN_BEFORE_HELLO_NOTHING",
  ).toEqual([]);
  await handleClientMessage(opened, {
    type: "client_hello",
    protocolRev: 5,
    capabilities: { toolResolution: true },
  });
  expect(
    frames.filter((frame) => frame.type === "tool_resolution"),
    "HELLO_REPLAYED_MARKS",
  ).toEqual([
    LOOM_WITHHELD,
    {
      ...LOOM_WITHHELD,
      toolUseId: "google-read-ogygia",
      sessionId: "s2",
      withheld: { reason: "recipient_restricted" },
    },
  ]);
  // A hello that does not ask for host outcomes is sent none.
  const plain = await tab(false);
  expect(plain.resolutions(), "HELLO_WITHOUT_CAPABILITY_NOTHING").toEqual([]);
});

// ── #5604 item 67: the chat's audit line names the card its withheld answer marked, and a resume replays it ──

/**
 * A host over the test's database file that keeps Activity, so a resume reads the chat's `google_call` lines. A
 * second one over the same file is the host after a restart: nothing of the first one's memory.
 */
function auditedHost() {
  const db = createUiDb(database);
  const pricing = {
    resolve: () => ({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      estimate: false,
      source: "snapshot" as const,
    }),
  };
  const store = createActivityStore(db, { writer: "withheld-replay", pricing });
  const observability = createRecordingObservability();
  const host = new WsHost({
    brainPath: hostBrain(),
    registry: createStaticBackendRegistry([voyageBackend()], "claude"),
    googleOwner: (principal) => principal.kind === "owner",
    catalog: createSessionCatalog(() => db),
    activity: { store, stream: createActivityStream(store), governanceDb: db },
    observability,
  });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    host.close();
    db.close();
  };
  hosts.push(close);
  return {
    db,
    host: () => host,
    close,
    /** The WARNs the host logged about marks its audit could not give back. */
    warned: () =>
      observability.logs
        .find({ scope: "ws" })
        .filter((record) => String(record.body).startsWith("Google read card marks")),
  };
}

/** One withheld card answer, as its call's audit line records it (`GoogleReadApprovalAudit`). */
const withheldCard = (toolUseId: string | undefined, reason = "stale_authority") => ({
  tool: "get_thread",
  answeredBy: "card",
  choice: null,
  reason,
  withheld: true,
  ...(toolUseId ? { toolUseId } : {}),
});

/** Records one `google_call` line for `sessionId`'s turn `voyage`, through the governance event's own validation. */
function audit(
  db: ReturnType<typeof createUiDb>,
  approvals: Array<Record<string, unknown>>,
  options: { sessionId?: string; turnId?: string; corrects?: true; callId?: string } = {},
) {
  recordGovernanceEvent(db, {
    kind: "google_call",
    payload: {
      callId: options.callId ?? "call-loom",
      tool: "brain_google_gmail_read",
      operation: "gmail.thread.get",
      view: null,
      outcome: "refused",
      ...(options.corrects ? { corrects: "approvals" as const } : {}),
      code: "approval_denied",
      reason: "stale_authority",
      approvals: approvals as never,
    },
    sessionId: options.sessionId ?? "s1",
    turnId: options.turnId ?? "voyage",
    actor: "interactive",
    model: null,
    profile: null,
  });
}

/** What a resume replays from the audit alone: the card, the chat, the turn and the reason, and nothing invented. */
const AUDITED_LOOM: Resolution = {
  type: "tool_resolution",
  toolUseId: "google-read-loom",
  outcome: "granted",
  sessionId: "s1",
  turnId: "voyage",
  withheld: { reason: "stale_authority" },
};

/** The first host runs the chat's turn and records its audit, then is gone: a new host over the same database. */
async function restarted(record: (db: ReturnType<typeof createUiDb>) => void) {
  const first = auditedHost();
  const owner = await tab(true, first.host);
  await voyage(first.host, owner);
  record(first.db);
  first.close();
  return auditedHost();
}

test("after a host restart, a tab kept open learns its read card's withheld mark from the chat's audit line when it resumes the chat (#5604 item 67)", async () => {
  const next = await restarted((db) => {
    audit(db, [withheldCard("google-read-loom")]);
    // The same call's correction repeats the card: still one frame.
    audit(db, [withheldCard("google-read-loom")], { corrects: true });
    // A card whose answer left, a line from before the card's id was recorded, and another chat's line: none replays.
    audit(db, [{ tool: "get_thread", answeredBy: "card", choice: "ALLOW_ONCE", reason: null }], {
      callId: "call-hall",
    });
    // Even should a line one day name the card of an answer that left, it marks nothing.
    audit(
      db,
      [
        {
          tool: "get_thread",
          answeredBy: "card",
          choice: "ALLOW_ONCE",
          reason: null,
          toolUseId: "google-read-hall",
        },
      ],
      { callId: "call-hall-named" },
    );
    audit(db, [withheldCard(undefined)], { callId: "call-before" });
    db.run("INSERT INTO sessions(id,title,created_at,last_active_at) VALUES ('s2','Ogygia',0,0)");
    audit(db, [withheldCard("google-read-ogygia", "recipient_restricted")], {
      sessionId: "s2",
      turnId: "calypso",
      callId: "call-ogygia",
    });
  });
  expect(next.host().coordinator.resolvedApprovals.size, "RESTART_MEMORY_EMPTY").toBe(0);
  const kept = await tab(true, next.host);
  const helloed = kept.frames.length;
  expect(kept.resolutions(), "RESTART_HELLO_READS_NO_AUDIT").toEqual([]);
  const from = await kept.resume();
  expect(from, "the hello sent nothing more").toBe(helloed);
  expect(kept.resolutions(from), "RESTART_AUDIT_REPLAYED_MARK").toEqual([AUDITED_LOOM]);
  const after = kept.frames.slice(from);
  expect(
    after.findIndex((frame) => frame.type === "tool_resolution"),
    "RESTART_MARK_AFTER_HISTORY",
  ).toBeGreaterThan(after.findIndex((frame) => frame.type === "session_history"));
  expect(next.warned(), "RESTART_NOTHING_WARNED").toEqual([]);
  // A tab that did not ask for host outcomes is sent none, from the audit either.
  const plain = await tab(false, next.host);
  expect(plain.resolutions(await plain.resume()), "RESTART_WITHOUT_CAPABILITY_NOTHING").toEqual([]);
});

test("a mark the host's memory evicted past its 512 most recent outcomes is replayed from the chat's audit line, and a mark both hold is replayed once (#5604 item 67)", async () => {
  const h = auditedHost();
  const owner = await tab(true, h.host);
  await voyage(h.host, owner);
  const coordinator = h.host().coordinator;
  const grant = (toolUseId: string) =>
    coordinator.recordApprovalOutcome(toolUseId, {
      outcome: "granted",
      principalId: testPrincipal().id,
      turnId: "voyage",
      sessionId: "s1",
      channel: "card",
    });
  grant("google-read-loom");
  coordinator.markApprovalWithheld("google-read-loom", "voyage", { reason: "stale_authority" });
  audit(h.db, [withheldCard("google-read-loom")]);
  grant("google-read-hall");
  coordinator.markApprovalWithheld("google-read-hall", "voyage", { reason: "cancelled" });
  audit(h.db, [withheldCard("google-read-hall", "cancelled")], { callId: "call-hall" });
  // Both in memory and in the audit: each card once, the memory's outcome, which names its channel.
  const both = await tab(true, h.host);
  expect(both.resolutions(await both.resume()), "BOTH_REPLAYED_ONCE").toEqual([
    LOOM_WITHHELD,
    { ...LOOM_WITHHELD, toolUseId: "google-read-hall", withheld: { reason: "cancelled" } },
  ]);
  // Later outcomes evict the loom's from the host's memory; the hall's stays.
  for (let n = 0; n < 511; n++) grant(`ithaca-card-${n}`);
  grant("google-read-hall");
  coordinator.markApprovalWithheld("google-read-hall", "voyage", { reason: "cancelled" });
  expect(coordinator.resolvedApprovals.has("google-read-loom"), "EVICTED_FROM_MEMORY").toBe(false);
  const kept = await tab(true, h.host);
  expect(kept.resolutions(await kept.resume()), "EVICTED_AUDIT_REPLAYED_MARK").toEqual([
    { ...LOOM_WITHHELD, toolUseId: "google-read-hall", withheld: { reason: "cancelled" } },
    AUDITED_LOOM,
  ]);
});

test("a chat's audit lines that cannot be read leave the memory's replay as it was, warn once per resume, and the resume still loads (#5604 item 67)", async () => {
  const h = auditedHost();
  const owner = await tab(true, h.host);
  await voyage(h.host, owner);
  const coordinator = h.host().coordinator;
  coordinator.recordApprovalOutcome("google-read-hall", {
    outcome: "granted",
    principalId: testPrincipal().id,
    turnId: "voyage",
    sessionId: "s1",
    channel: "card",
  });
  coordinator.markApprovalWithheld("google-read-hall", "voyage", { reason: "cancelled" });
  const HALL = {
    ...LOOM_WITHHELD,
    toolUseId: "google-read-hall",
    withheld: { reason: "cancelled" },
  };
  audit(h.db, [withheldCard("google-read-loom")]);
  // One line whose approvals no reader can take as a list (a row damaged after its write), and one whose entry names
  // a card with a reason the wire would drop.
  h.db.run(
    `INSERT INTO governance_events (session_id, turn_id, at, kind, schema_version, actor, model, profile, payload)
     VALUES ('s1', 'voyage', 1, 'google_call', 1, 'interactive', NULL, NULL, '{"approvals":{"toolUseId":"google-read-sea"}}')`,
  );
  audit(h.db, [withheldCard("google-read-reef", "Scylla took it")], { callId: "call-reef" });
  const kept = await tab(true, h.host);
  expect(kept.resolutions(await kept.resume()), "UNREADABLE_LINE_SKIPPED").toEqual([
    HALL,
    AUDITED_LOOM,
  ]);
  expect(h.warned(), "UNREADABLE_LINE_WARNED_ONCE").toEqual([
    expect.objectContaining({
      severity: "WARN",
      attributes: { "session.id": "s1", "error.class": "unreadable_line" },
    }),
  ]);
  // The lines cannot be read at all: the memory's mark still goes, the resume loads, and it warns once more.
  h.db.run("ALTER TABLE governance_events RENAME TO governance_events_lost");
  try {
    const lost = await tab(true, h.host);
    expect(lost.resolutions(await lost.resume()), "UNREADABLE_AUDIT_MEMORY_KEPT").toEqual([HALL]);
    expect(h.warned(), "UNREADABLE_AUDIT_WARNED_ONCE").toHaveLength(2);
  } finally {
    h.db.run("ALTER TABLE governance_events_lost RENAME TO governance_events");
  }
});

test("a resume reads at most the chat's newest audit lines that name a card (#5604 item 67)", async () => {
  const h = auditedHost();
  const owner = await tab(true, h.host);
  await voyage(h.host, owner);
  for (let n = 0; n <= GOOGLE_WITHHELD_MARK_LINES; n++)
    audit(h.db, [withheldCard(`google-read-oar-${n}`)], { callId: `call-oar-${n}` });
  const kept = await tab(true, h.host);
  const replayed = kept.resolutions(await kept.resume()).map((frame) => frame.toolUseId);
  expect(replayed.length, "MARK_LINES_BOUNDED").toBe(GOOGLE_WITHHELD_MARK_LINES);
  expect(replayed[0], "MARK_LINES_OLDEST_DROPPED").toBe("google-read-oar-1");
  expect(replayed.at(-1), "MARK_LINES_NEWEST_KEPT").toBe(
    `google-read-oar-${GOOGLE_WITHHELD_MARK_LINES}`,
  );
});
