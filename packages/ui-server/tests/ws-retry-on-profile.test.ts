import { afterEach, expect, test } from "bun:test";
import { generateSignedCookie } from "hono/cookie";
import type {
  AttachmentFile,
  ServerMessage,
  SessionHistoryMessage,
  StartTurnRequest,
} from "@schlessera/brain-ui-sdk/server";
import {
  composeHandoffText,
  composeRetriedHandoffText,
  HANDOFF_RETRY_CAPABILITY,
  HANDOFF_SUMMARY_CAPABILITY,
} from "@schlessera/brain-ui-sdk/protocol";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { withChatFiles } from "../src/attachments/context";
import { attachRetryRequest } from "../src/ws/retry-requests";
import { createPrincipal } from "../src/db/principals";
import { makeFakeBackend } from "./helpers/fake-backend";
import { httpContractApp } from "./helpers/http-contract-app";
import { seedServingDb } from "./helpers/serving-seed.js";
import { until } from "../../../tests/helpers/until";

// Retry on another profile (#5692, docs/decisions/retry-on-profile.md), through
// a real composition root and socket with keyless scripted backends: a failed
// request the host retained is carried into a new linked chat on another
// profile by server-side reference, consumed exactly once across Retry and
// Retry-on, and given back when no destination comes of it.

const SECRET = "retry-on-profile-fixture-secret-0123456789";
const HeaderWebSocket = WebSocket as unknown as {
  new (url: string, options: { headers: Record<string, string> }): WebSocket;
};
/** A Word document as far as detection goes: a zip container, named `.docx`. */
const VOYAGE_DOCX = new Uint8Array([
  0x50,
  0x4b,
  0x03,
  0x04,
  ...new TextEncoder().encode("word/document.xml The council of Ithaca meets at dawn."),
]);
/** One transparent pixel. */
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const LIMIT = {
  errorClass: "rate_limit",
  status: 429,
  message: "You've hit your weekly limit",
} as const;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function harness(options: { piTakesImages?: boolean } = {}) {
  /** Every turn each backend was asked to run. */
  const starts: Record<"claude" | "pi", StartTurnRequest[]> = { claude: [], pi: [] };
  /** What each session's transcript replays: its prompts as user messages, each followed by an answer. */
  const histories = new Map<string, SessionHistoryMessage[]>();
  let sessions = 0;
  /** Which backend's next turn fails on the weekly limit, and which refuses before it names a session. */
  const script = {
    failNext: new Set<string>(),
    throwNext: new Set<string>(),
    /** Backends whose next failing turn calls a tool first, kept apart in the transcript as pi keeps it. */
    toolFirst: new Set<string>(),
  };
  const startTurn = (backendId: "claude" | "pi") => async (req: StartTurnRequest) => {
    starts[backendId].push(req);
    if (script.throwNext.delete(backendId)) throw new Error("The provider refused the connection.");
    const sessionId = req.sessionId ?? `${backendId}-chat-${++sessions}`;
    req.bridge.emit({ type: "session_info", sessionId, isNew: !req.sessionId });
    const history = histories.get(sessionId) ?? [];
    history.push({ role: "user", content: req.prompt, toolCalls: [] });
    // A failed turn answers nothing; a successful one answers.
    const fails = script.failNext.delete(backendId);
    if (fails && script.toolFirst.delete(backendId))
      history.push({
        role: "assistant",
        content: "",
        toolCalls: [{ id: "read-1", name: "read", input: { path: "plans/council.md" } }],
      });
    history.push({ role: "assistant", content: fails ? "" : "Done.", toolCalls: [] });
    histories.set(sessionId, history);
    if (fails) {
      req.bridge.emit({
        type: "result",
        sessionId,
        durationMs: 1,
        numTurns: 1,
        isError: true,
        outcome: "error",
        failure: LIMIT,
      });
      return;
    }
    req.bridge.emit({ type: "result", sessionId, durationMs: 1, numTurns: 1, isError: false });
  };
  const backend = (id: "claude" | "pi") =>
    makeFakeBackend({
      id,
      capabilities: { attachments: id === "claude" || options.piTakesImages !== false },
      getHistory: async (sessionId) => structuredClone(histories.get(sessionId) ?? []),
      startTurn: startTurn(id),
    });
  // `vanishPi` drops the `pi` profile from the roster once the handoff has checked it, as a profile removed in
  // Settings between that check and routing would; routing then falls back to the default, `claude`.
  const roster = { armed: false, hidden: false };
  const base = createStaticBackendRegistry([backend("claude"), backend("pi")], "claude");
  const registry: typeof base = {
    ...base,
    listAllProviders: async (o) =>
      (await base.listAllProviders(o)).filter((p) => !(roster.hidden && p.id === "pi")),
    getBackendForProfile: async (id) => {
      const found = await base.getBackendForProfile(id);
      if (roster.armed && id === "pi") roster.hidden = true;
      return found;
    },
  };
  const t = await httpContractApp({
    registry,
    env: {
      AUTH_MODE: "password",
      BRAIN_UI_PASSWORD_HASH: "unused-fixture-hash",
      COOKIE_SECRET: SECRET,
      BRAIN_UI_ALLOW_LOOPBACK_ORIGIN: "1",
    },
  });
  cleanups.push(() => t.close());
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: t.app.fetch,
    websocket: t.app.websocket,
  });
  cleanups.push(() => {
    server.stop(true);
  });
  const owner = seedServingDb(t.app.db, (seeding) =>
    createPrincipal(seeding, {
      authMethod: "password",
      label: "Penelope tablet",
      ttlSeconds: 3600,
    }),
  );
  const cookie = (await generateSignedCookie("brain_ui_session", owner.id, SECRET)).split(";")[0]!;
  const call = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie);
    headers.set("origin", "http://localhost");
    headers.set("host", "localhost");
    return t.fetch(path, { ...init, headers });
  };
  const frames: ServerMessage[] = [];
  const ws = new HeaderWebSocket(`ws://127.0.0.1:${server.port}/ws`, {
    headers: { cookie, origin: `http://127.0.0.1:${server.port}` },
  });
  cleanups.push(() => ws.close());
  await new Promise<void>((resolve) =>
    ws.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as ServerMessage;
      frames.push(frame);
      if (frame.type === "server_hello") resolve();
    }),
  );
  const send = (frame: Record<string, unknown>) => ws.send(JSON.stringify(frame));

  /** Upload one original to a draft, to be sent from it. */
  async function upload(draftId: string, name: string, body: Uint8Array, text: string) {
    const uploaded = await call(`/api/drafts/${draftId}/files`, {
      method: "POST",
      headers: {
        "idempotency-key": `${draftId}-${name}`,
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent(name),
      },
      body: body as BodyInit,
    });
    expect(uploaded.status).toBe(201);
    const file = (await uploaded.json()) as AttachmentFile;
    const saved = await call(`/api/drafts/${draftId}`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "if-match": "0",
        "idempotency-key": `${draftId}-save`,
      },
      body: JSON.stringify({ sessionId: null, attachmentIds: [], text, fileIds: [file.fileId] }),
    });
    expect(saved.status).toBe(200);
    return file;
  }

  /** Upload `count` originals to one draft, saved with them all, to be sent from it. */
  async function uploadMany(draftId: string, count: number, text: string) {
    const files: AttachmentFile[] = [];
    for (let i = 0; i < count; i++) {
      const uploaded = await call(`/api/drafts/${draftId}/files`, {
        method: "POST",
        headers: {
          "idempotency-key": `${draftId}-${i}`,
          "content-type": "application/octet-stream",
          "x-file-name": encodeURIComponent(`council-${i}.docx`),
        },
        body: VOYAGE_DOCX as BodyInit,
      });
      expect(uploaded.status).toBe(201);
      files.push((await uploaded.json()) as AttachmentFile);
    }
    const saved = await call(`/api/drafts/${draftId}`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "if-match": "0",
        "idempotency-key": `${draftId}-save`,
      },
      body: JSON.stringify({
        sessionId: null,
        attachmentIds: [],
        text,
        fileIds: files.map((file) => file.fileId),
      }),
    });
    expect(saved.status).toBe(200);
    return files;
  }

  /** The session a request named, once that session's result arrived after `seen`. */
  async function requestResult(seen: number, requestId: string) {
    let result: { sessionId: string; retryOfTurnId?: string; retrySentAt?: number } | undefined;
    await until(() => {
      const later = frames.slice(seen);
      const named = later.find((f) => f.type === "session_info" && f.requestId === requestId) as
        | { sessionId: string }
        | undefined;
      if (!named) return false;
      result = later.find((f) => f.type === "result" && f.sessionId === named.sessionId) as
        | typeof result
        | undefined;
      return result !== undefined;
    });
    return result!;
  }

  /**
   * A chat whose message fails on the weekly limit on `profile`, retained for Retry. With `earlier`, an answered
   * message comes first, so the failed one is not the chat's first.
   */
  async function failedChat(input: {
    profile: "claude" | "pi";
    text: string;
    earlier?: string;
    /** Originals the earlier message sent, from this draft. */
    earlierFiles?: { draftId: string; files: AttachmentFile[] };
    image?: boolean;
    /** An image frame of a composer original, sent with it. */
    frame?: { mediaType: string; data: string; fileId: string };
    file?: AttachmentFile & { draftId: string };
  }) {
    let sessionId: string | undefined;
    if (input.earlier) {
      const seen = frames.length;
      send({
        type: "chat_message",
        text: input.earlier,
        providerId: input.profile,
        requestId: "earlier-send",
        ...(input.earlierFiles
          ? {
              draftId: input.earlierFiles.draftId,
              draftRef: { draftId: input.earlierFiles.draftId, revision: 1 },
              attachmentRefs: input.earlierFiles.files.map((file) => ({
                kind: "attachment",
                fileId: file.fileId,
              })),
            }
          : {}),
      });
      sessionId = (await requestResult(seen, "earlier-send")).sessionId;
    }
    script.failNext.add(input.profile);
    const seen = frames.length;
    const before = Date.now();
    send({
      type: "chat_message",
      text: input.text,
      ...(sessionId ? { sessionId } : { providerId: input.profile }),
      requestId: "failed-send",
      ...(input.image ? { attachments: [{ mediaType: "image/png", data: PIXEL }] } : {}),
      ...(input.frame ? { attachments: [input.frame] } : {}),
      ...(input.file
        ? {
            draftId: input.file.draftId,
            draftRef: { draftId: input.file.draftId, revision: 1 },
            attachmentRefs: [{ kind: "attachment", fileId: input.file.fileId }],
          }
        : {}),
    });
    const failed = await requestResult(seen, "failed-send");
    const after = Date.now();
    // Its slot is free once the host says the session is idle after the failure: Retry refuses a busy one. An
    // earlier turn's idle can arrive late, so only one after the failed result counts.
    const failedAt = frames.indexOf(failed as ServerMessage);
    await until(() =>
      frames
        .slice(failedAt + 1)
        .some(
          (f) => f.type === "status" && f.status === "idle" && f.sessionId === failed.sessionId,
        ),
    );
    expect(failed.retryOfTurnId).toBeDefined();
    // Retained rows commit off the event loop: the request is retryable once it is stored.
    await until(
      () =>
        t.app.db
          .query("SELECT 1 FROM retry_requests WHERE session_id = ?")
          .get(failed.sessionId) !== null,
    );
    return {
      sessionId: failed.sessionId,
      failedTurnId: failed.retryOfTurnId!,
      sentAt: failed.retrySentAt,
      before,
      after,
    };
  }

  /** Send one Retry-on and wait for its answer: the destination's result, a refusal or a receipt. */
  async function retryOn(input: {
    handoffId: string;
    sourceSessionId: string;
    failedTurnId: string;
    providerId: string;
    text?: string;
    references?: string[];
    /** The source's originals the review kept checked. */
    attachmentIds?: string[];
  }): Promise<ServerMessage> {
    const requestId = `${input.handoffId}-send`;
    const seen = frames.length;
    send({
      type: "chat_message",
      text: input.text ?? "",
      providerId: input.providerId,
      requestId,
      draftId: input.handoffId,
      source: "handoff",
      handoff: {
        handoffId: input.handoffId,
        sourceSessionId: input.sourceSessionId,
        references: input.references ?? [],
        ...(input.attachmentIds
          ? {
              attachmentRefs: input.attachmentIds.map((fileId) => ({
                kind: "attachment",
                fileId,
              })),
            }
          : {}),
        retryOfTurnId: input.failedTurnId,
      },
    });
    let answer: ServerMessage | undefined;
    await until(() => {
      const later = frames.slice(seen);
      const named = later.find((f) => f.type === "session_info" && f.requestId === requestId) as
        | { sessionId: string }
        | undefined;
      answer = later.find(
        (f) =>
          (f.type === "error" && f.requestId === requestId) ||
          (f.type === "handoff_receipt" && f.handoffId === input.handoffId) ||
          (f.type === "result" && named !== undefined && f.sessionId === named.sessionId),
      );
      return answer !== undefined;
    });
    return answer!;
  }

  /** Retry on the source itself, and its receipt. */
  async function retrySource(sessionId: string, failedTurnId: string, requestId: string) {
    const seen = frames.length;
    send({ type: "retry_turn", sessionId, failedTurnId, requestId });
    let receipt: Extract<ServerMessage, { type: "retry_receipt" }> | undefined;
    await until(() => {
      receipt = frames
        .slice(seen)
        .find((f) => f.type === "retry_receipt" && f.requestId === requestId) as typeof receipt;
      return receipt !== undefined;
    });
    return receipt!;
  }

  /** The replayed history the host serves for a session, with its recorded metadata joined on. */
  async function replay(sessionId: string): Promise<SessionHistoryMessage[]> {
    const seen = frames.length;
    send({ type: "session_resume", sessionId });
    let history: { messages: SessionHistoryMessage[] } | undefined;
    await until(() => {
      history = frames
        .slice(seen)
        .find((f) => f.type === "session_history" && f.sessionId === sessionId) as
        | typeof history
        | undefined;
      return history !== undefined;
    });
    return history!.messages;
  }

  const sessionsOn = (backendId: string) =>
    (
      t.app.db.query("SELECT COUNT(*) AS n FROM sessions WHERE backend_id = ?").get(backendId) as {
        n: number;
      }
    ).n;

  return {
    t,
    hello: frames.find((f) => f.type === "server_hello") as Extract<
      ServerMessage,
      { type: "server_hello" }
    >,
    script,
    send,
    histories,
    uploadMany,
    vanishPi: () => {
      roster.armed = true;
    },
    starts,
    frames,
    upload,
    failedChat,
    retryOn,
    retrySource,
    replay,
    sessionsOn,
  };
}

test("the host says it retries a message on another profile", async () => {
  const h = await harness();
  expect(h.hello.capabilities?.[HANDOFF_RETRY_CAPABILITY]).toBe(true);
  // Only a host that drafts no summary says so (#3135).
  expect(h.hello.capabilities).not.toHaveProperty(HANDOFF_SUMMARY_CAPABILITY);
});

test("Retry on another profile creates one destination whose first message is the retained original, by reference", async () => {
  const h = await harness();
  const file = await h.upload("draft-council", "council.docx", VOYAGE_DOCX, "Brief me");
  const source = await h.failedChat({
    profile: "claude",
    text: "Brief me on the council meeting.",
    image: true,
    file: { ...file, draftId: "draft-council" },
  });
  // The original's send time travels with the failure, and was taken when the host received it.
  expect(source.sentAt).toBeGreaterThanOrEqual(source.before);
  expect(source.sentAt).toBeLessThanOrEqual(source.after);
  const failedPrompt = h.starts.claude.at(-1)!;
  const claudeTurns = h.starts.claude.length;

  const answer = await h.retryOn({
    handoffId: "h-council-1",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(answer.type, JSON.stringify(answer)).toBe("result");
  // Exactly one destination, on the other profile, and no turn ran on the one that refused.
  expect(h.starts.pi).toHaveLength(1);
  // Catalog rows commit off the event loop.
  await until(() => h.sessionsOn("pi") === 1);
  expect(h.starts.claude).toHaveLength(claudeTurns);
  const destination = h.starts.pi[0]!;
  // The same text, the same image frame and the same original, as the destination admits a carried one.
  expect(destination.prompt).toBe(
    withChatFiles("Brief me on the council meeting.", undefined, [
      { ...file, ...(file.kind === "image" ? { inline: false } : {}) },
    ]),
  );
  expect(failedPrompt.prompt).toContain(file.fileId);
  expect(destination.attachments).toEqual([{ mediaType: "image/png", data: PIXEL }]);
  // A dropped acknowledgement, then a second click with the same key: the same destination, nothing new runs.
  const again = await h.retryOn({
    handoffId: "h-council-1",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(again).toMatchObject({
    type: "handoff_receipt",
    state: "created",
    sessionId: answer.type === "result" ? answer.sessionId : "",
  });
  expect(h.starts.pi).toHaveLength(1);
  expect(h.sessionsOn("pi")).toBe(1);
});

test("the destination's first message records the original send time, and replay shows it as a retried message", async () => {
  const h = await harness();
  const source = await h.failedChat({ profile: "claude", text: "When does the council meet?" });
  const answer = await h.retryOn({
    handoffId: "h-council-2",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(answer.type).toBe("result");
  const sessionId = (answer as { sessionId: string }).sessionId;
  await until(
    () =>
      h.t.app.db
        .query("SELECT 1 FROM message_sources WHERE session_id = ? AND retried_offset IS NOT NULL")
        .get(sessionId) !== null,
  );
  const [first] = await h.replay(sessionId);
  expect(first).toMatchObject({
    role: "user",
    content: "When does the council meet?",
    retried: { offset: 0, sentAt: source.sentAt },
  }); // The model is told the original's time, delivered late as a retry (#5713), never the destination's start.
  const start = h.starts.pi[0]!;
  expect(start.sendTime?.at, "RETRY_ON_KEEPS_STORED_SEND_TIME").toBe(source.sentAt!);
  expect(start.sendTime?.delayed?.reason, "RETRY_ON_IS_DELAYED").toBe("retry");
  expect(start.sendTime!.delayed!.deliveredAt).toBeGreaterThanOrEqual(source.after);
});

test("a request retained before its send time was recorded still retries, and never takes the retry's time", async () => {
  const h = await harness();
  const source = await h.failedChat({ profile: "claude", text: "Who sits on the council?" });
  // As a row stored before the column existed.
  seedServingDb(h.t.app.db, (db) =>
    db.query("UPDATE retry_requests SET sent_at = NULL WHERE session_id = ?").run(source.sessionId),
  );
  const answer = await h.retryOn({
    handoffId: "h-council-3",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(answer.type, JSON.stringify(answer)).toBe("result");
  const sessionId = (answer as { sessionId: string }).sessionId;
  await until(
    () =>
      h.t.app.db
        .query("SELECT 1 FROM message_sources WHERE session_id = ? AND retried_offset IS NOT NULL")
        .get(sessionId) !== null,
  );
  const row = h.t.app.db
    .query("SELECT retried_sent_at FROM message_sources WHERE session_id = ?")
    .get(sessionId) as { retried_sent_at: number | null };
  expect(row.retried_sent_at).toBeNull();
  const [first] = await h.replay(sessionId);
  expect(first!.retried).toEqual({ offset: 0 }); // No stored time, so the model is told none (#5713).
  expect(h.starts.pi[0]!.sendTime, "RETRY_ON_WITHOUT_STORED_TIME_HAS_NONE").toBeUndefined();
});

test("once Retry-on is accepted, Retry on the source is refused as no longer the latest turn", async () => {
  const h = await harness();
  const source = await h.failedChat({ profile: "claude", text: "Summon the council." });
  const answer = await h.retryOn({
    handoffId: "h-council-4",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(answer.type).toBe("result");
  const turns = h.starts.claude.length;
  const receipt = await h.retrySource(source.sessionId, source.failedTurnId, "retry-after-on");
  expect(receipt).toMatchObject({
    state: "refused",
    message: "The original request is unavailable or is no longer the latest turn.",
  });
  expect(h.starts.claude).toHaveLength(turns);
});

test("once Retry on the source is accepted, Retry-on is refused as no longer the latest turn, and creates nothing", async () => {
  const h = await harness();
  const source = await h.failedChat({ profile: "claude", text: "Summon the council again." });
  const receipt = await h.retrySource(source.sessionId, source.failedTurnId, "retry-first");
  expect(receipt.state, JSON.stringify(receipt)).toBe("accepted");
  const answer = await h.retryOn({
    handoffId: "h-council-5",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(answer).toMatchObject({
    type: "error",
    code: "HANDOFF_REJECTED",
    message: "The original request is unavailable or is no longer the latest turn.",
  });
  expect(h.starts.pi).toHaveLength(0);
  expect(h.sessionsOn("pi")).toBe(0);
});

test("a 10,000-character first message with an attachment is retried on another profile in one click", async () => {
  const h = await harness();
  const transcript =
    `Meeting transcript, council of Ithaca.\n${"Telemachus: the suitors must leave. ".repeat(280)}`.slice(
      0,
      10_000,
    );
  expect(transcript).toHaveLength(10_000);
  const file = await h.upload("draft-transcript", "council-notes.docx", VOYAGE_DOCX, transcript);
  const source = await h.failedChat({
    profile: "claude",
    text: transcript,
    file: { ...file, draftId: "draft-transcript" },
  });
  const answer = await h.retryOn({
    handoffId: "h-council-6",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(answer.type, JSON.stringify(answer)).toBe("result");
  const destination = h.starts.pi[0]!;
  // The full text and the attachment, named by reference: no bytes were sent by the client.
  expect(destination.prompt.startsWith(transcript)).toBe(true);
  expect(destination.prompt).toContain(file.fileId);
  expect(destination.prompt).not.toContain("The council of Ithaca meets at dawn");
});

test("a message that was not the chat's first is not sent verbatim; reviewed, it follows the handoff", async () => {
  const h = await harness();
  const source = await h.failedChat({
    profile: "claude",
    earlier: "Who called the council?",
    text: "Draft a pre-call brief.",
  });
  const claudeTurns = h.starts.claude.length;
  const verbatim = await h.retryOn({
    handoffId: "h-council-7",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(verbatim).toMatchObject({ type: "error", code: "HANDOFF_REJECTED" });
  expect(h.starts.pi).toHaveLength(0);
  // Refused before it was reserved: the reviewed send still finds the request.
  const reviewed = await h.retryOn({
    handoffId: "h-council-8",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
    text: "Asked: Who called the council?",
  });
  expect(reviewed.type, JSON.stringify(reviewed)).toBe("result");
  const expected = composeRetriedHandoffText(
    composeHandoffText("Asked: Who called the council?", []),
    "Draft a pre-call brief.",
  );
  expect(h.starts.pi[0]!.prompt).toBe(expected.text);
  // No summary and no other turn ran on the refusing profile.
  expect(h.starts.claude).toHaveLength(claudeTurns);
  expect(h.frames.some((f) => f.type === "handoff_draft")).toBe(false);
  const sessionId = (reviewed as { sessionId: string }).sessionId;
  await until(
    () =>
      h.t.app.db
        .query("SELECT 1 FROM message_sources WHERE session_id = ? AND retried_offset IS NOT NULL")
        .get(sessionId) !== null,
  );
  const [first] = await h.replay(sessionId);
  expect(first!.retried).toEqual({ offset: expected.offset, sentAt: source.sentAt });
  expect(first!.content.slice(expected.offset)).toBe("Draft a pre-call brief.");
});

test("a Retry-on the destination refuses releases the reservation, so Retry on the source still succeeds", async () => {
  const h = await harness();
  const source = await h.failedChat({ profile: "claude", text: "Send word to the council." });
  h.script.throwNext.add("pi");
  const answer = await h.retryOn({
    handoffId: "h-council-9",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(answer.type, JSON.stringify(answer)).toBe("error");
  expect(h.sessionsOn("pi")).toBe(0);
  // The reservation is given back once the refused destination settles.
  await until(
    () =>
      h.t.app.db
        .query("SELECT 1 FROM retry_requests WHERE session_id = ?")
        .get(source.sessionId) !== null,
    "the refused Retry-on's reservation given back to the source",
  );
  const turns = h.starts.claude.length;
  const receipt = await h.retrySource(source.sessionId, source.failedTurnId, "retry-after-refusal");
  expect(receipt.state, JSON.stringify(receipt)).toBe("accepted");
  await until(() => h.starts.claude.length === turns + 1);
});

test("a refused Retry-on's key holds nothing once released, so Try again under it creates the destination", async () => {
  const h = await harness();
  const source = await h.failedChat({ profile: "claude", text: "Send word to the council again." });
  h.script.throwNext.add("pi");
  const refused = await h.retryOn({
    handoffId: "h-council-11",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(refused.type).toBe("error");
  await until(
    () =>
      h.t.app.db
        .query("SELECT 1 FROM retry_requests WHERE session_id = ?")
        .get(source.sessionId) !== null,
    "the refused Retry-on's reservation given back to the source",
  );
  // Nothing was dispatched under the key, and the request is the source's again: Try again with it works.
  const again = await h.retryOn({
    handoffId: "h-council-11",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(again.type, JSON.stringify(again)).toBe("result");
  expect(h.starts.pi.at(-1)!.prompt).toBe("Send word to the council again.");
  const receipt = await h.retrySource(
    source.sessionId,
    source.failedTurnId,
    "retry-after-try-again",
  );
  expect(receipt.state).toBe("refused");
});

test("a chosen profile gone by routing refuses the Retry-on rather than falling back, and releases it", async () => {
  const h = await harness();
  const source = await h.failedChat({ profile: "claude", text: "Is the harbour open?" });
  const claudeTurns = h.starts.claude.length;
  h.vanishPi();
  const answer = await h.retryOn({
    handoffId: "h-council-12",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(answer.type, JSON.stringify(answer)).toBe("error");
  // Never on the fallback, which here is the profile that refused it.
  expect(h.starts.claude).toHaveLength(claudeTurns);
  expect(h.starts.pi).toHaveLength(0);
  await until(
    () =>
      h.t.app.db
        .query("SELECT 1 FROM retry_requests WHERE session_id = ?")
        .get(source.sessionId) !== null,
    "the refused Retry-on's reservation given back to the source",
  );
});

test("a composer image keeps its frame on the destination, as the original message sent it", async () => {
  const h = await harness();
  const png = Uint8Array.from(atob(PIXEL), (c) => c.charCodeAt(0));
  const file = await h.upload("draft-map", "harbour.png", png, "What is in this map?");
  const source = await h.failedChat({
    profile: "claude",
    text: "What is in this map?",
    frame: { mediaType: "image/png", data: PIXEL, fileId: file.fileId },
    file: { ...file, draftId: "draft-map" },
  });
  const answer = await h.retryOn({
    handoffId: "h-council-13",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(answer.type, JSON.stringify(answer)).toBe("result");
  const destination = h.starts.pi[0]!;
  expect(destination.attachments).toEqual([
    { mediaType: "image/png", data: PIXEL, fileId: file.fileId },
  ]);
  // The same message the source's turn was given: its frame and its original, inline as sent.
  expect(destination.prompt).toBe(h.starts.claude.at(-1)!.prompt);
});

test("Retry-on refuses the profile that failed: that is Retry", async () => {
  const h = await harness();
  const source = await h.failedChat({ profile: "claude", text: "Is the council still on?" });
  const answer = await h.retryOn({
    handoffId: "h-council-10",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "claude",
  });
  expect(answer).toMatchObject({ type: "error", code: "HANDOFF_REJECTED" });
  const receipt = await h.retrySource(source.sessionId, source.failedTurnId, "retry-same");
  expect(receipt.state, JSON.stringify(receipt)).toBe("accepted");
});

test("a reviewed Retry-on refuses more than one message's envelope, and the request stays the source's", async () => {
  const h = await harness();
  const files = await h.uploadMany("draft-archive", 10, "The council's archive.");
  const source = await h.failedChat({
    profile: "claude",
    earlier: "The council's archive.",
    earlierFiles: { draftId: "draft-archive", files },
    text: "And this harbour chart.",
    image: true,
  });
  // Ten checked originals and the failed message's own frame: eleven, one more than a message takes.
  const answer = await h.retryOn({
    handoffId: "h-council-14",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
    text: "Asked about the archive.",
    attachmentIds: files.map((file) => file.fileId),
  });
  expect(answer).toMatchObject({ type: "error", code: "HANDOFF_REJECTED" });
  expect(h.starts.pi).toHaveLength(0);
  const receipt = await h.retrySource(
    source.sessionId,
    source.failedTurnId,
    "retry-after-envelope",
  );
  expect(receipt.state, JSON.stringify(receipt)).toBe("accepted");
});

test("a reviewed Retry-on whose first message would be longer than any message is refused before it is reserved", async () => {
  const h = await harness();
  const source = await h.failedChat({
    profile: "claude",
    earlier: "Who keeps the archive?",
    text: "x".repeat(199_990),
  });
  const answer = await h.retryOn({
    handoffId: "h-council-15",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
    text: "Asked: Who keeps the archive?",
  });
  expect(answer).toMatchObject({ type: "error", code: "HANDOFF_REJECTED" });
  expect(h.starts.pi).toHaveLength(0);
  const receipt = await h.retrySource(source.sessionId, source.failedTurnId, "retry-after-length");
  expect(receipt.state, JSON.stringify(receipt)).toBe("accepted");
});

test("Retry of a Retry-on destination's failed first turn replays its framed image as it was sent", async () => {
  const h = await harness();
  const png = Uint8Array.from(atob(PIXEL), (c) => c.charCodeAt(0));
  const file = await h.upload("draft-chart", "chart.png", png, "Read this chart.");
  const source = await h.failedChat({
    profile: "claude",
    text: "Read this chart.",
    frame: { mediaType: "image/png", data: PIXEL, fileId: file.fileId },
    file: { ...file, draftId: "draft-chart" },
  });
  // The destination's own first turn fails too.
  h.script.failNext.add("pi");
  const answer = await h.retryOn({
    handoffId: "h-council-16",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  const failed = answer as { type: string; sessionId: string; retryOfTurnId?: string };
  expect(failed.type, JSON.stringify(answer)).toBe("result");
  expect(failed.retryOfTurnId).toBeDefined();
  await until(
    () =>
      h.t.app.db
        .query("SELECT 1 FROM retry_requests WHERE session_id = ?")
        .get(failed.sessionId) !== null,
  );
  await until(() =>
    h.frames.some(
      (f) => f.type === "status" && f.status === "idle" && f.sessionId === failed.sessionId,
    ),
  );
  const receipt = await h.retrySource(failed.sessionId, failed.retryOfTurnId!, "retry-destination");
  expect(receipt.state, JSON.stringify(receipt)).toBe("accepted");
  // The live row of the resent message is the retried one too, as its replay will be.
  expect(receipt.retried).toEqual({ offset: 0, sentAt: source.sentAt! });
  await until(() => h.starts.pi.length === 2);
  expect(h.starts.pi[1]!.prompt).toBe(h.starts.pi[0]!.prompt);
  expect(h.starts.pi[1]!.attachments).toEqual(h.starts.pi[0]!.attachments);
  // The resent message is still the retried one, with its original send time, never a handoff card.
  await until(
    () =>
      (
        h.t.app.db
          .query(
            "SELECT COUNT(*) AS n FROM message_sources WHERE session_id = ? AND retried_offset IS NOT NULL",
          )
          .get(failed.sessionId) as { n: number }
      ).n === 2,
    "the Retry's message recorded as retried too",
  );
  const rows = h.t.app.db
    .query(
      "SELECT retried_offset, retried_sent_at FROM message_sources WHERE session_id = ? ORDER BY rowid",
    )
    .all(failed.sessionId);
  expect(rows).toEqual([
    { retried_offset: 0, retried_sent_at: source.sentAt! },
    { retried_offset: 0, retried_sent_at: source.sentAt! },
  ]);
});

test("a release whose write fails is tried again by itself, so the request is not lost", async () => {
  const h = await harness();
  const source = await h.failedChat({ profile: "claude", text: "Keep the council's request." });
  const catalog = h.t.app.wsHost.catalog;
  const release = catalog.releaseRetry!.bind(catalog);
  let calls = 0;
  catalog.releaseRetry = (...args) => {
    calls++;
    return calls === 1 ? Promise.reject(new Error("database is locked")) : release(...args);
  };
  h.script.throwNext.add("pi");
  const answer = await h.retryOn({
    handoffId: "h-council-17",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(answer.type).toBe("error");
  await until(
    () =>
      h.t.app.db
        .query("SELECT 1 FROM retry_requests WHERE session_id = ?")
        .get(source.sessionId) !== null,
    "the release written on its second try",
  );
  expect(calls).toBe(2);
});

test("a Retry-on with images is refused for a backend that takes none, and the request stays the source's", async () => {
  const h = await harness({ piTakesImages: false });
  const source = await h.failedChat({
    profile: "claude",
    text: "What does this chart show?",
    image: true,
  });
  const answer = await h.retryOn({
    handoffId: "h-council-18",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(answer).toMatchObject({ type: "error", code: "HANDOFF_REJECTED" });
  expect(h.starts.pi).toHaveLength(0);
  const receipt = await h.retrySource(source.sessionId, source.failedTurnId, "retry-after-images");
  expect(receipt.state, JSON.stringify(receipt)).toBe("accepted");
});

test("a host that starts shutting down while the Retry-on is reserved gives the request back and starts nothing", async () => {
  const h = await harness();
  const source = await h.failedChat({ profile: "claude", text: "Hold the council's request." });
  const host = h.t.app.wsHost;
  const catalog = host.catalog;
  const reserve = catalog.reserveRetry!.bind(catalog);
  catalog.reserveRetry = async (...args) => {
    const reserved = await reserve(...args);
    // Shutdown begins while the reservation commits.
    Object.defineProperty(host, "closing", { configurable: true, get: () => true });
    return reserved;
  };
  try {
    const answer = await h.retryOn({
      handoffId: "h-council-19",
      sourceSessionId: source.sessionId,
      failedTurnId: source.failedTurnId,
      providerId: "pi",
    });
    expect(answer).toMatchObject({ type: "error", code: "HANDOFF_REJECTED" });
    await until(
      () =>
        h.t.app.db
          .query("SELECT 1 FROM retry_requests WHERE session_id = ?")
          .get(source.sessionId) !== null,
      "the reservation given back as shutdown began",
    );
    expect(h.starts.pi).toHaveLength(0);
  } finally {
    delete (host as { closing?: boolean }).closing;
  }
});

test("a replayed failure of another proven turn never takes the retained request's handle, though its words match", async () => {
  const h = await harness();
  const source = await h.failedChat({ profile: "claude", text: "Brief me for the council." });
  const failure = { errorClass: "rate_limit", status: 429, message: LIMIT.message };
  const replay = (turnId: string) =>
    attachRetryRequest(h.t.app.db, source.sessionId, [
      { role: "user", content: "Brief me for the council.", toolCalls: [] },
      { role: "assistant", content: "", toolCalls: [], failure, turnId },
    ]).at(-1)!.retryOfTurnId;
  expect(replay("turn-of-another-request")).toBeUndefined();
  expect(replay(source.failedTurnId)).toBe(source.failedTurnId);
});

test("a transcript that merged an earlier message into the failed one's row is not proof that it was first", async () => {
  const h = await harness();
  const source = await h.failedChat({
    profile: "claude",
    earlier: "Who called the council?",
    text: "Draft a pre-call brief.",
  });
  // As a transcript that merges consecutive user entries replays them: one row holding both.
  h.histories.set(source.sessionId, [
    { role: "user", content: "Who called the council?\n\nDraft a pre-call brief.", toolCalls: [] },
    { role: "assistant", content: "", toolCalls: [] },
  ]);
  const merged = await h.retryOn({
    handoffId: "h-council-20",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(merged).toMatchObject({ type: "error", code: "HANDOFF_REJECTED" });
  // A transcript that lost the earlier message entirely is not proof either: the host recorded it.
  h.histories.set(source.sessionId, [
    { role: "user", content: "Draft a pre-call brief.", toolCalls: [] },
    { role: "assistant", content: "", toolCalls: [] },
  ]);
  const lost = await h.retryOn({
    handoffId: "h-council-21",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(lost).toMatchObject({ type: "error", code: "HANDOFF_REJECTED" });
  expect(h.starts.pi).toHaveLength(0);
});

test("a first message whose Retry failed again is still the chat's first, and goes over verbatim", async () => {
  const h = await harness();
  const source = await h.failedChat({ profile: "claude", text: "Summon the council." });
  h.script.failNext.add("claude");
  const seen = h.frames.length;
  const receipt = await h.retrySource(source.sessionId, source.failedTurnId, "retry-fails-again");
  expect(receipt.state).toBe("accepted");
  let again: { retryOfTurnId?: string } | undefined;
  await until(() => {
    again = h.frames
      .slice(seen)
      .find((f) => f.type === "result" && f.sessionId === source.sessionId) as typeof again;
    return again !== undefined;
  });
  expect(again!.retryOfTurnId).toBeDefined();
  await until(
    () =>
      (
        h.t.app.db
          .query("SELECT turn_id FROM retry_requests WHERE session_id = ?")
          .get(source.sessionId) as { turn_id: string } | null
      )?.turn_id === again!.retryOfTurnId,
  );
  await until(() =>
    h.frames
      .slice(seen)
      .some((f) => f.type === "status" && f.status === "idle" && f.sessionId === source.sessionId),
  );
  const answer = await h.retryOn({
    handoffId: "h-council-22",
    sourceSessionId: source.sessionId,
    failedTurnId: again!.retryOfTurnId!,
    providerId: "pi",
  });
  expect(answer.type, JSON.stringify(answer)).toBe("result");
  expect(h.starts.pi[0]!.prompt).toBe("Summon the council.");
});

test("the same words sent again after an answer are a new request, which is reviewed", async () => {
  const h = await harness();
  const source = await h.failedChat({ profile: "claude", earlier: "Continue", text: "Continue" });
  const answer = await h.retryOn({
    handoffId: "h-council-23",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(answer).toMatchObject({ type: "error", code: "HANDOFF_REJECTED" });
  expect(h.starts.pi).toHaveLength(0);
});

test("a second image-only request is not the first, though its empty text matches", async () => {
  const h = await harness();
  const first = await h.failedChat({ profile: "claude", text: "", image: true });
  // Another image-only request in the same chat, which fails too and is retained in its place.
  h.script.failNext.add("claude");
  const seen = h.frames.length;
  h.send({
    type: "chat_message",
    text: "",
    sessionId: first.sessionId,
    requestId: "second-image",
    attachments: [{ mediaType: "image/png", data: PIXEL }],
  });
  let failed: { retryOfTurnId?: string } | undefined;
  await until(() => {
    failed = h.frames
      .slice(seen)
      .find((f) => f.type === "result" && f.sessionId === first.sessionId) as typeof failed;
    return failed !== undefined;
  });
  await until(
    () =>
      (
        h.t.app.db
          .query("SELECT turn_id FROM retry_requests WHERE session_id = ?")
          .get(first.sessionId) as { turn_id: string } | null
      )?.turn_id === failed!.retryOfTurnId,
  );
  const answer = await h.retryOn({
    handoffId: "h-council-24",
    sourceSessionId: first.sessionId,
    failedTurnId: failed!.retryOfTurnId!,
    providerId: "pi",
  });
  expect(answer).toMatchObject({ type: "error", code: "HANDOFF_REJECTED" });
  expect(h.starts.pi).toHaveLength(0);
});

test("a replay whose row merged an earlier message says which text the host holds as the request", async () => {
  const h = await harness();
  const source = await h.failedChat({
    profile: "claude",
    earlier: "Who called the council?",
    text: "Draft a pre-call brief.",
  });
  h.histories.set(source.sessionId, [
    { role: "user", content: "Who called the council?\n\nDraft a pre-call brief.", toolCalls: [] },
    { role: "assistant", content: "", toolCalls: [], failure: { ...LIMIT } },
  ]);
  const [, failure] = await h.replay(source.sessionId);
  expect(failure).toMatchObject({
    retryOfTurnId: source.failedTurnId,
    retryText: "Draft a pre-call brief.",
  });
  // Unmerged, the row is the request and no text is repeated.
  h.histories.set(source.sessionId, [
    { role: "user", content: "Draft a pre-call brief.", toolCalls: [] },
    { role: "assistant", content: "", toolCalls: [], failure: { ...LIMIT } },
  ]);
  const [, plain] = await h.replay(source.sessionId);
  expect(plain!.retryOfTurnId).toBe(source.failedTurnId);
  expect(plain!.retryText).toBeUndefined();
});

test("a chained Retry-on keeps a handoff's first message in its shape: retried stays retried, a reviewed one stays a card", async () => {
  const h = await harness();
  const recorded = (sessionId: string) =>
    h.t.app.db
      .query(
        "SELECT source, retried_offset, retried_sent_at IS NOT NULL AS timed FROM message_sources WHERE session_id = ? ORDER BY rowid",
      )
      .all(sessionId) as { source: string; retried_offset: number | null; timed: number }[];
  const failedOn = async (answer: ServerMessage) => {
    const failed = answer as { type: string; sessionId: string; retryOfTurnId?: string };
    expect(failed.type, JSON.stringify(answer)).toBe("result");
    expect(failed.retryOfTurnId).toBeDefined();
    await until(
      () =>
        h.t.app.db
          .query("SELECT 1 FROM retry_requests WHERE session_id = ?")
          .get(failed.sessionId) !== null,
    );
    await until(() =>
      h.frames.some(
        (f) => f.type === "status" && f.status === "idle" && f.sessionId === failed.sessionId,
      ),
    );
    return failed;
  };

  // A Retry-on whose destination fails too, retried on again: the user's own message, retried.
  const source = await h.failedChat({ profile: "claude", text: "Summon the council." });
  h.script.failNext.add("pi");
  const first = await failedOn(
    await h.retryOn({
      handoffId: "h-council-25",
      sourceSessionId: source.sessionId,
      failedTurnId: source.failedTurnId,
      providerId: "pi",
    }),
  );
  // The first message's shape can't be read: refused rather than guessed, and the request stays the chat's.
  const catalog = h.t.app.wsHost.catalog;
  const read = catalog.retriedMessage!.bind(catalog);
  catalog.retriedMessage = () => {
    throw new Error("database is locked");
  };
  const unread = await h.retryOn({
    handoffId: "h-council-26a",
    sourceSessionId: first.sessionId,
    failedTurnId: first.retryOfTurnId!,
    providerId: "claude",
  });
  expect(unread).toMatchObject({ type: "error", code: "HANDOFF_REJECTED" });
  catalog.retriedMessage = read;
  const again = await h.retryOn({
    handoffId: "h-council-26",
    sourceSessionId: first.sessionId,
    failedTurnId: first.retryOfTurnId!,
    providerId: "claude",
  });
  expect(again.type, JSON.stringify(again)).toBe("result");
  const chained = (again as { sessionId: string }).sessionId;
  await until(() => recorded(chained).length === 1);
  expect(recorded(chained)).toEqual([{ source: "handoff", retried_offset: 0, timed: 1 }]);

  // A reviewed handoff whose destination fails, retried on in one click: still a handoff card, never a user message.
  const plain = await h.failedChat({ profile: "claude", text: "Plan the voyage." });
  const seen = h.frames.length;
  h.script.failNext.add("pi");
  h.send({
    type: "chat_message",
    text: "Asked: Plan the voyage.",
    providerId: "pi",
    requestId: "plain-handoff-send",
    draftId: "h-voyage-0001",
    source: "handoff",
    handoff: { handoffId: "h-voyage-0001", sourceSessionId: plain.sessionId, references: [] },
  });
  let named: ServerMessage | undefined;
  await until(() => {
    const later = h.frames.slice(seen);
    const info = later.find(
      (f) => f.type === "session_info" && f.requestId === "plain-handoff-send",
    ) as { sessionId: string } | undefined;
    named = info && later.find((f) => f.type === "result" && f.sessionId === info.sessionId);
    return named !== undefined;
  });
  const handed = await failedOn(named!);
  const card = await h.retryOn({
    handoffId: "h-voyage-0002",
    sourceSessionId: handed.sessionId,
    failedTurnId: handed.retryOfTurnId!,
    providerId: "claude",
  });
  expect(card.type, JSON.stringify(card)).toBe("result");
  const resent = (card as { sessionId: string }).sessionId;
  await until(() => recorded(resent).length === 1);
  // Its whole text is the card, and its send time is recorded with it.
  expect(recorded(resent)).toEqual([
    { source: "handoff", retried_offset: "Asked: Plan the voyage.".length, timed: 1 },
  ]);
});

test("a resent reviewed handoff, which carries no retried marker, never falls back to another profile either", async () => {
  const h = await harness();
  // A chat on pi, handed off to claude, where the handoff's first turn fails on the limit.
  const plain = await h.failedChat({ profile: "pi", text: "Chart the harbour." });
  const seen = h.frames.length;
  h.script.failNext.add("claude");
  h.send({
    type: "chat_message",
    text: "Asked: Chart the harbour.",
    providerId: "claude",
    requestId: "plain-handoff-2",
    draftId: "h-harbour-0001",
    source: "handoff",
    handoff: { handoffId: "h-harbour-0001", sourceSessionId: plain.sessionId, references: [] },
  });
  let failed: { sessionId: string; retryOfTurnId?: string } | undefined;
  await until(() => {
    const later = h.frames.slice(seen);
    const info = later.find(
      (f) => f.type === "session_info" && f.requestId === "plain-handoff-2",
    ) as { sessionId: string } | undefined;
    failed = (info && later.find((f) => f.type === "result" && f.sessionId === info.sessionId)) as
      | typeof failed
      | undefined;
    return failed !== undefined;
  });
  expect(failed!.retryOfTurnId).toBeDefined();
  await until(
    () =>
      h.t.app.db
        .query("SELECT 1 FROM retry_requests WHERE session_id = ?")
        .get(failed!.sessionId) !== null,
  );
  await until(() =>
    h.frames.some(
      (f) => f.type === "status" && f.status === "idle" && f.sessionId === failed!.sessionId,
    ),
  );
  // Retried in one click on pi, which is gone by routing: the fallback is the default, the claude that refused it.
  const claudeTurns = h.starts.claude.length;
  h.vanishPi();
  const answer = await h.retryOn({
    handoffId: "h-harbour-0002",
    sourceSessionId: failed!.sessionId,
    failedTurnId: failed!.retryOfTurnId!,
    providerId: "pi",
  });
  expect(answer.type, JSON.stringify(answer)).toBe("error");
  expect(h.starts.claude).toHaveLength(claudeTurns);
  expect(h.starts.pi).toHaveLength(1);
});

test("a first message whose failed turn called a tool first is still the chat's first, and goes over in one click", async () => {
  const h = await harness();
  h.script.toolFirst.add("claude");
  const source = await h.failedChat({ profile: "claude", text: "Read the council plan." });
  const answer = await h.retryOn({
    handoffId: "h-council-27",
    sourceSessionId: source.sessionId,
    failedTurnId: source.failedTurnId,
    providerId: "pi",
  });
  expect(answer.type, JSON.stringify(answer)).toBe("result");
  expect(h.starts.pi[0]!.prompt).toBe("Read the council plan.");
});
