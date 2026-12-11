/**
 * A Google read card's withheld mark survives a missed frame (#5604 item 56): the host's `tool_resolution`
 * that marks the card's granted outcome `withheld` (#5604 item 9) goes out once, to the connections attached
 * then. A tab whose socket was down misses it. The host replays the mark from the settled outcomes it keeps: a
 * `session_resume` replays the chat's marks after its history, and a `client_hello` that declares host outcomes
 * replays every chat's. Nothing is replayed to a connection that
 * did not ask for host outcomes, nothing but a mark is replayed, and nothing enters the chat's history.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { makeFakeBackend, resultFrame } from "./helpers/fake-backend";
import {
  addClient,
  closeDb,
  handleClientMessage,
  removeDbFile,
  resetForTests,
  setBackendsForTests,
  testHost,
  useTestDb,
} from "./helpers/test-host";
import type { WSContext } from "../src/ws/clients";
import { resendPendingInteractive } from "../src/ws/resend";
import { until } from "../../../tests/helpers/until";

let root: string;
let database: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "odysseus-withheld-replay-"));
  database = join(root, "ui.db");
  resetForTests();
  closeDb();
  useTestDb(database);
});
afterEach(() => {
  resetForTests();
  closeDb();
  removeDbFile(database);
  rmSync(root, { recursive: true, force: true });
});

/** One tab's socket: the frames it received, in order. */
function tab(capable = true) {
  const frames: ServerMessage[] = [];
  const ws: WSContext = { send: (data) => frames.push(JSON.parse(data)) };
  const attach = () => {
    addClient(ws);
    if (capable) testHost().clients.setCapabilities(ws, { toolResolution: true });
  };
  attach();
  return {
    ws,
    frames,
    attach,
    /** The socket drops: frames sent meanwhile never reach this tab. */
    drop: () => testHost().clients.remove(ws),
    resolutions: (from = 0) =>
      frames
        .slice(from)
        .filter(
          (frame): frame is Extract<ServerMessage, { type: "tool_resolution" }> =>
            frame.type === "tool_resolution",
        ),
    /** Reopens the chat as a reload or a reconnect does, and waits until its history has loaded. */
    async resume(sessionId = "s1") {
      const from = frames.length;
      await handleClientMessage(ws, { type: "session_resume", sessionId });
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

/** A host with one finished chat, `s1`, whose turn was `voyage`; and the owner's tab that held its read card. */
async function chat() {
  const backend = makeFakeBackend({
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
  setBackendsForTests([backend], "claude");
  const owner = tab();
  await handleClientMessage(owner.ws, {
    type: "chat_message",
    text: "What did Penelope write about the suitors?",
    attachments: [],
  });
  await until(
    () =>
      owner.frames.some((frame) => frame.type === "result") &&
      !testHost().coordinator.isTurnActive(),
    "the chat's turn to finish",
    2_000,
  );
  const coordinator = testHost().coordinator;
  /** The owner's card answers, as the host settles them: each read card's outcome, granted on the card. */
  const granted = (toolUseId: string, sessionId = "s1") =>
    coordinator.recordApprovalOutcome(toolUseId, {
      outcome: "granted",
      turnId: "voyage",
      sessionId,
      channel: "card",
    });
  return { owner, coordinator, granted };
}

const LOOM_WITHHELD: Extract<ServerMessage, { type: "tool_resolution" }> = {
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
  // It reconnects and resumes the chat, as the client does for the chat it shows.
  c.owner.attach();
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
  const reloaded = tab();
  const from = await reloaded.resume();
  // The resumed chat's marked outcome only: not the card whose answer left, and not another chat's.
  expect(reloaded.resolutions(from), "RELOADED_TAB_REPLAYED_MARK").toEqual([LOOM_WITHHELD]);
  // A tab that did not ask for host outcomes is sent none.
  const plain = tab(false);
  const plainFrom = await plain.resume();
  expect(plain.resolutions(plainFrom), "RELOADED_TAB_WITHOUT_CAPABILITY_NOTHING").toEqual([]);
});

test("a reconnect's re-announcement replays every chat's withheld marks to a tab that asked for host outcomes (#5604 item 56)", async () => {
  const c = await chat();
  c.granted("google-read-loom");
  c.granted("google-read-hall");
  c.granted("google-read-ogygia", "s2");
  c.coordinator.markApprovalWithheld("google-read-loom", "voyage", { reason: "stale_authority" });
  c.coordinator.markApprovalWithheld("google-read-ogygia", "voyage", {
    reason: "recipient_restricted",
  });
  const reconnected = tab();
  resendPendingInteractive(testHost(), reconnected.ws);
  expect(reconnected.resolutions(), "RECONNECT_REPLAYED_MARKS").toEqual([
    LOOM_WITHHELD,
    {
      ...LOOM_WITHHELD,
      toolUseId: "google-read-ogygia",
      sessionId: "s2",
      withheld: { reason: "recipient_restricted" },
    },
  ]);
  const plain = tab(false);
  resendPendingInteractive(testHost(), plain.ws);
  expect(plain.resolutions(), "RECONNECT_WITHOUT_CAPABILITY_NOTHING").toEqual([]);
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
  const opened = tab(false);
  resendPendingInteractive(testHost(), opened.ws);
  expect(opened.resolutions(), "OPEN_BEFORE_HELLO_NOTHING").toEqual([]);
  await handleClientMessage(opened.ws, {
    type: "client_hello",
    protocolRev: 5,
    capabilities: { toolResolution: true },
  });
  expect(opened.resolutions(), "HELLO_REPLAYED_MARKS").toEqual([
    LOOM_WITHHELD,
    {
      ...LOOM_WITHHELD,
      toolUseId: "google-read-ogygia",
      sessionId: "s2",
      withheld: { reason: "recipient_restricted" },
    },
  ]);
  // A hello that does not ask for host outcomes is sent none.
  const plain = tab(false);
  await handleClientMessage(plain.ws, { type: "client_hello", protocolRev: 5, capabilities: {} });
  expect(plain.resolutions(), "HELLO_WITHOUT_CAPABILITY_NOTHING").toEqual([]);
});
