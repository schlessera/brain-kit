import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { generateSignedCookie } from "hono/cookie";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import type { AttachmentFile, ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { AttachmentReadResult } from "@schlessera/brain-ui-sdk/tool-contracts";
import { ATTACHMENT_DIR } from "@schlessera/brain-ui-sdk/protocol";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { withChatFiles } from "../src/attachments/context";
import { createPrincipal } from "../src/db/principals";
import { makeFakeBackend } from "./helpers/fake-backend";
import { httpContractApp } from "./helpers/http-contract-app";
import { ithacaPermitPdf } from "./helpers/odysseus-pdf";
import { seedServingDb } from "./helpers/serving-seed.js";
import { until } from "../../../tests/helpers/until";

// A handoff carries the source chat's checked attachments by server-side
// reference (#5708, docs/decisions/handoff-attachments.md), through a real
// composition root and socket: the destination's first message names the
// stored original exactly as a composer attachment would, its turn may read
// it, and every refusal leaves no destination behind.

const SECRET = "handoff-attachments-fixture-secret-0123456789";
const HeaderWebSocket = WebSocket as unknown as {
  new (url: string, options: { headers: Record<string, string> }): WebSocket;
};
/** A Word document as far as detection goes: a zip container, named `.docx`. */
const VOYAGE_DOCX = new Uint8Array([
  0x50,
  0x4b,
  0x03,
  0x04,
  ...new TextEncoder().encode("word/document.xml Odysseus sails from Troy to Ithaca."),
]);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function harness(options: { defaultBackend?: "claude" | "fixture" } = {}) {
  const starts: StartTurnRequest[] = [];
  const reads: Array<{ sessionId: string; result: AttachmentReadResult }> = [];
  let sessions = 0;
  /** Ids a turn reads besides those its prompt names, and whether the next turn fails retryably. */
  const script = { readAlso: [] as string[], failNext: false };
  const startTurn = async (req: StartTurnRequest) => {
    starts.push(req);
    const sessionId = req.sessionId ?? `voyage-${++sessions}`;
    req.bridge.emit({ type: "session_info", sessionId, isNew: !req.sessionId });
    // A destination's turn reads what its first message names, as an agent would.
    const ids = [
      ...[...req.prompt.matchAll(/"id":"([a-f0-9-]{36})"/g)].map((m) => m[1]!),
      ...script.readAlso,
    ];
    if (req.bridge.readAttachment)
      for (const id of ids)
        reads.push({ sessionId, result: await req.bridge.readAttachment({ id }) });
    if (script.failNext) {
      script.failNext = false;
      const failure = {
        errorClass: "server_error" as const,
        status: 500,
        message: "Provider failed",
      };
      req.bridge.emit({
        type: "result",
        sessionId,
        durationMs: 1,
        numTurns: 1,
        isError: true,
        outcome: "error",
        failure,
      });
      return;
    }
    req.bridge.emit({ type: "result", sessionId, durationMs: 1, numTurns: 1, isError: false });
  };
  // `claude` is offered the host's attachment reader; `fixture` is not.
  const claude = makeFakeBackend({ id: "claude", getHistory: async () => [], startTurn });
  const fixture = makeFakeBackend({ id: "fixture", getHistory: async () => [], startTurn });
  // `vanish` drops the `claude` profile from the roster once the handoff has checked it, as a profile removed in
  // Settings between that check and routing would.
  const roster = { armed: false, hidden: false };
  const base = createStaticBackendRegistry([claude, fixture], options.defaultBackend ?? "claude");
  const registry: typeof base = {
    ...base,
    listAllProviders: async (o) =>
      (await base.listAllProviders(o)).filter((p) => !(roster.hidden && p.id === "claude")),
    getBackendForProfile: async (id) => {
      const backend = await base.getBackendForProfile(id);
      if (roster.armed && id === "claude") roster.hidden = true;
      return backend;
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
    createPrincipal(seeding, { authMethod: "password", label: "Odysseus phone", ttlSeconds: 3600 }),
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

  /** Upload one original to its own draft and send it, starting a source chat. */
  async function sourceChat(draftId: string, name: string, body: Uint8Array) {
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
      body: JSON.stringify({
        sessionId: null,
        attachmentIds: [],
        text: "Plan the voyage home.",
        fileIds: [file.fileId],
      }),
    });
    expect(saved.status).toBe(200);
    const seen = frames.length;
    ws.send(
      JSON.stringify({
        type: "chat_message",
        text: "Plan the voyage home.",
        providerId: "claude",
        requestId: `${draftId}-send`,
        draftId,
        draftRef: { draftId, revision: 1 },
        attachmentRefs: [{ kind: "attachment", fileId: file.fileId }],
      }),
    );
    // This request's own session and its own result: an earlier chat's late frames never stand in for them.
    const sessionId = await requestResult(seen, `${draftId}-send`);
    expect(sessionId).not.toBeNull();
    // Catalog rows commit off the event loop: the source is counted once it is stored.
    await until(
      () => t.app.db.query("SELECT 1 FROM sessions WHERE id = ?").get(sessionId) !== null,
    );
    return { file, sessionId: sessionId! };
  }

  /** Send one handoff and wait for its answer: the destination's result, a refusal or a receipt. */
  async function handoff(
    input: {
      handoffId: string;
      sourceSessionId: string;
      providerId?: string;
      fileIds: string[];
      /** Fields beside `handoff` on the same message. */
      extra?: Record<string, unknown>;
    },
    requestId = `${input.handoffId}-send`,
  ): Promise<ServerMessage> {
    const seen = frames.length;
    ws.send(
      JSON.stringify({
        type: "chat_message",
        text: "Odysseus is sailing home; the Word file holds the route.",
        providerId: input.providerId ?? "claude",
        requestId,
        draftId: input.handoffId,
        source: "handoff",
        handoff: {
          handoffId: input.handoffId,
          sourceSessionId: input.sourceSessionId,
          references: [],
          attachmentRefs: input.fileIds.map((fileId) => ({ kind: "attachment", fileId })),
        },
        ...input.extra,
      }),
    );
    let answer: ServerMessage | undefined;
    await until(() => {
      const later = frames.slice(seen);
      // The destination this request named, and only that session's result.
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

  /** The session a request named, once that session's result arrived after `seen`. */
  async function requestResult(seen: number, requestId: string): Promise<string> {
    let sessionId: string | undefined;
    await until(() => {
      const later = frames.slice(seen);
      const named = later.find((f) => f.type === "session_info" && f.requestId === requestId) as
        | { sessionId: string }
        | undefined;
      if (!named) return false;
      if (!later.some((f) => f.type === "result" && f.sessionId === named.sessionId)) return false;
      sessionId = named.sessionId;
      return true;
    });
    return sessionId!;
  }

  const sessionCount = () =>
    (t.app.db.query("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n;
  const messageRefs = (fileId: string) =>
    (
      t.app.db
        .query(
          "SELECT owner_id FROM attachment_refs WHERE file_id = ? AND owner = 'message' ORDER BY owner_id",
        )
        .all(fileId) as { owner_id: string }[]
    ).map((r) => r.owner_id);
  const write = (sql: string, ...args: string[]) =>
    seedServingDb(t.app.db, (db) => db.query(sql).run(...args));

  return {
    t,
    vanishClaudeAfterCheck: () => {
      roster.armed = true;
    },
    send: (frame: Record<string, unknown>) => ws.send(JSON.stringify(frame)),
    script,
    owner,
    starts,
    reads,
    frames,
    sourceChat,
    handoff,
    sessionCount,
    messageRefs,
    write,
  };
}

test("a checked Word file reaches the destination's first message by reference, and its turn may read it", async () => {
  const h = await harness();
  const source = await h.sourceChat("draft-voyage", "ithaca-voyage.docx", VOYAGE_DOCX);
  const answer = await h.handoff({
    handoffId: "handoff-voyage-1",
    sourceSessionId: source.sessionId,
    fileIds: [source.file.fileId],
  });
  expect(answer.type, JSON.stringify(answer)).toBe("result");
  const destination = h.starts.at(-1)!;
  // Named exactly as a composer attachment of that message would be: the same block, same metadata, no bytes.
  expect(destination.prompt).toBe(
    withChatFiles("Odysseus is sailing home; the Word file holds the route.", undefined, [
      source.file,
    ]),
  );
  expect(destination.prompt).not.toContain("Odysseus sails from Troy");
  // The destination references the original itself, so its turn's read is not refused.
  expect(h.messageRefs(source.file.fileId)).toEqual([source.sessionId, "voyage-2"]);
  expect(h.reads.map((r) => [r.sessionId, r.result.outcome])).toEqual([
    [source.sessionId, "unavailable"],
    ["voyage-2", "unavailable"],
  ]);
});

test("a re-sent handoff key after a dropped acknowledgement returns the same destination, attached once", async () => {
  const h = await harness();
  const source = await h.sourceChat("draft-voyage", "ithaca-voyage.docx", VOYAGE_DOCX);
  const first = await h.handoff({
    handoffId: "handoff-voyage-2",
    sourceSessionId: source.sessionId,
    fileIds: [source.file.fileId],
  });
  expect(first.type).toBe("result");
  const sessions = h.sessionCount();
  const startCount = h.starts.length;
  const again = await h.handoff(
    {
      handoffId: "handoff-voyage-2",
      sourceSessionId: source.sessionId,
      fileIds: [source.file.fileId],
    },
    "handoff-voyage-2-retry",
  );
  expect(again).toMatchObject({
    type: "handoff_receipt",
    handoffId: "handoff-voyage-2",
    state: "created",
    sessionId: "voyage-2",
  });
  expect(h.sessionCount()).toBe(sessions);
  expect(h.starts.length).toBe(startCount);
  expect(h.messageRefs(source.file.fileId)).toEqual([source.sessionId, "voyage-2"]);
});

test("an original of another session is refused, and no destination is created", async () => {
  const h = await harness();
  const source = await h.sourceChat("draft-voyage", "ithaca-voyage.docx", VOYAGE_DOCX);
  const other = await h.sourceChat("draft-troy", "troy-siege.docx", VOYAGE_DOCX);
  const sessions = h.sessionCount();
  const answer = await h.handoff({
    handoffId: "handoff-other-chat",
    sourceSessionId: source.sessionId,
    fileIds: [other.file.fileId],
  });
  expect(answer).toMatchObject({
    type: "error",
    code: "HANDOFF_REJECTED",
    message: "An attached file isn't part of the source chat.",
  });
  expect(h.sessionCount()).toBe(sessions);
  expect(h.messageRefs(other.file.fileId)).toEqual([other.sessionId]);
});

test("an original another principal uploaded is refused, though the source chat references it", async () => {
  const h = await harness();
  const source = await h.sourceChat("draft-voyage", "ithaca-voyage.docx", VOYAGE_DOCX);
  // A delegated agent principal is an account of its own: it matches only itself.
  const suitor = seedServingDb(h.t.app.db, (db) =>
    createPrincipal(db, {
      authMethod: "delegated",
      label: "Antinous agent",
      createdBy: h.owner.id,
      ttlSeconds: 3600,
    }),
  );
  h.write(
    "UPDATE attachment_files SET created_by = ?, created_by_account = NULL WHERE file_id = ?",
    suitor.id,
    source.file.fileId,
  );
  const sessions = h.sessionCount();
  const answer = await h.handoff({
    handoffId: "handoff-suitor-file",
    sourceSessionId: source.sessionId,
    fileIds: [source.file.fileId],
  });
  expect(answer, "CROSS_PRINCIPAL_REFUSED").toMatchObject({
    type: "error",
    code: "HANDOFF_REJECTED",
    message: "An attached file isn't part of the source chat.",
  });
  expect(h.sessionCount()).toBe(sessions);
  expect(h.messageRefs(source.file.fileId)).toEqual([source.sessionId]);
});

test("a pruned or deleted original is refused by name, and nothing is created", async () => {
  const h = await harness();
  const pruned = await h.sourceChat("draft-voyage", "ithaca-voyage.docx", VOYAGE_DOCX);
  const deleted = await h.sourceChat("draft-crew", "crew-roster.docx", VOYAGE_DOCX);
  h.write("UPDATE attachment_files SET state = 'missing' WHERE file_id = ?", pruned.file.fileId);
  rmSync(join(h.t.brainPath, ATTACHMENT_DIR, deleted.file.fileId), {
    recursive: true,
    force: true,
  });
  const sessions = h.sessionCount();
  const handoffRows = () =>
    (
      h.t.app.db.query("SELECT COUNT(*) AS n FROM sessions WHERE handoff_id IS NOT NULL").get() as {
        n: number;
      }
    ).n;
  const gone = await h.handoff({
    handoffId: "handoff-pruned",
    sourceSessionId: pruned.sessionId,
    fileIds: [pruned.file.fileId],
  });
  expect(gone).toMatchObject({
    type: "error",
    code: "HANDOFF_REJECTED",
    message: "ithaca-voyage.docx is no longer stored. Uncheck it and try again.",
  });
  const missing = await h.handoff({
    handoffId: "handoff-deleted",
    sourceSessionId: deleted.sessionId,
    fileIds: [deleted.file.fileId],
  });
  expect(missing).toMatchObject({
    type: "error",
    code: "HANDOFF_REJECTED",
    message:
      "crew-roster.docx is missing or changed since it was attached. Uncheck it and try again.",
  });
  expect(h.sessionCount()).toBe(sessions);
  expect(handoffRows()).toBe(0);
});

test("a destination profile that can't read the original refuses it by name and creates nothing", async () => {
  const h = await harness();
  const source = await h.sourceChat("draft-permit", "ithaca-permit.pdf", ithacaPermitPdf());
  const sessions = h.sessionCount();
  const startCount = h.starts.length;
  const answer = await h.handoff({
    handoffId: "handoff-no-reader",
    sourceSessionId: source.sessionId,
    providerId: "fixture",
    fileIds: [source.file.fileId],
  });
  expect(answer).toMatchObject({
    type: "error",
    code: "HANDOFF_REJECTED",
    message: "fixture can't read ithaca-permit.pdf. Uncheck it or choose another profile.",
  });
  expect(h.sessionCount()).toBe(sessions);
  expect(h.starts.length).toBe(startCount);
  // The same original is admitted by a destination with the reader.
  const admitted = await h.handoff({
    handoffId: "handoff-with-reader",
    sourceSessionId: source.sessionId,
    fileIds: [source.file.fileId],
  });
  expect(admitted.type).toBe("result");
});

test("kind and reader values travel unchanged from the record, never re-read from the bytes", async () => {
  const h = await harness();
  const source = await h.sourceChat("draft-voyage", "ithaca-voyage.docx", VOYAGE_DOCX);
  // A record that says something other than what detecting these bytes would say now.
  h.write(
    "UPDATE attachment_files SET kind = 'text', reader = 'text', media_type = 'text/plain' WHERE file_id = ?",
    source.file.fileId,
  );
  const answer = await h.handoff({
    handoffId: "handoff-recorded-kind",
    sourceSessionId: source.sessionId,
    fileIds: [source.file.fileId],
  });
  expect(answer.type, JSON.stringify(answer)).toBe("result");
  expect(h.starts.at(-1)!.prompt).toContain(`"kind":"text"`);
  const recorded = h.t.app.db
    .query(
      "SELECT attachment_files FROM message_sources WHERE session_id = 'voyage-2' AND attachment_files IS NOT NULL",
    )
    .get() as { attachment_files: string };
  expect(JSON.parse(recorded.attachment_files)).toMatchObject([
    { fileId: source.file.fileId, kind: "text", reader: "text", mediaType: "text/plain" },
  ]);
});

test("a composer's own attachments, files and exchanges still never ride on a handoff", async () => {
  const h = await harness();
  const source = await h.sourceChat("draft-voyage", "ithaca-voyage.docx", VOYAGE_DOCX);
  const sessions = h.sessionCount();
  const raw: Array<Record<string, unknown>> = [
    { attachmentRefs: [{ kind: "attachment", fileId: source.file.fileId }] },
    { files: [{ kind: "file", path: "notes/arrival.md" }] },
    {
      localExchanges: [
        { id: "exchange-1", command: "stats", prompt: "/stats", answer: null, context: "" },
      ],
    },
  ];
  for (const [index, extra] of raw.entries()) {
    const answer = await h.handoff({
      handoffId: `handoff-raw-${index}`,
      sourceSessionId: source.sessionId,
      fileIds: [],
      extra,
    });
    expect(answer, JSON.stringify(extra)).toMatchObject({
      type: "error",
      code: "HANDOFF_REJECTED",
      message:
        "A handoff carries only its reviewed text, references and the source chat's attached files.",
    });
  }
  expect(h.sessionCount()).toBe(sessions);
});

test("the host says it carries handoff attachments", async () => {
  const h = await harness();
  expect(h.frames.find((f) => f.type === "server_hello")).toMatchObject({
    capabilities: { composerFiles: true, handoffAttachments: true },
  });
});

test("a profile gone between the check and routing admits the originals again on the fallback, and refuses", async () => {
  const h = await harness({ defaultBackend: "fixture" });
  const source = await h.sourceChat("draft-permit", "ithaca-permit.pdf", ithacaPermitPdf());
  const sessions = h.sessionCount();
  const startCount = h.starts.length;
  h.vanishClaudeAfterCheck();
  const answer = await h.handoff({
    handoffId: "handoff-vanished",
    sourceSessionId: source.sessionId,
    fileIds: [source.file.fileId],
  });
  expect(answer, "FALLBACK_READMITTED").toMatchObject({
    type: "error",
    message: "fixture can't read ithaca-permit.pdf. Uncheck it or choose another profile.",
  });
  expect(h.starts.length).toBe(startCount);
  expect(h.sessionCount()).toBe(sessions);
  expect(h.messageRefs(source.file.fileId)).toEqual([source.sessionId]);
});

/** Make the draft store's carry write fail while `failing.on` holds, as a broken write channel would. */
function failCarry(h: Awaited<ReturnType<typeof harness>>) {
  const drafts = h.t.app.wsHost.drafts!;
  const write = drafts.carryAttachments.bind(drafts);
  const failing = { on: true };
  drafts.carryAttachments = (input) => {
    if (failing.on) throw new Error("write channel unavailable");
    return write(input);
  };
  return failing;
}

test("a destination reference never written is restored from durable records when a later turn reads it", async () => {
  const h = await harness();
  const source = await h.sourceChat("draft-voyage", "ithaca-voyage.docx", VOYAGE_DOCX);
  const failing = failCarry(h);
  const answer = await h.handoff({
    handoffId: "handoff-restored-carry",
    sourceSessionId: source.sessionId,
    fileIds: [source.file.fileId],
  });
  expect(answer.type, JSON.stringify(answer)).toBe("result");
  // Only the read is restricted: the first turn ran, and its read of the original was refused.
  expect(h.reads.at(-1)).toMatchObject({ sessionId: "voyage-2", result: { outcome: "refused" } });
  expect(h.messageRefs(source.file.fileId)).toEqual([source.sessionId]);
  // The writer recovers. Nothing the first attempt held in memory is used: a read finds the reference missing and
  // writes it again from the destination's link and recorded first message, as it would after a restart.
  failing.on = false;
  h.script.readAlso = [source.file.fileId];
  const results = h.frames.filter((f) => f.type === "result" && f.sessionId === "voyage-2").length;
  h.send({
    type: "chat_message",
    sessionId: "voyage-2",
    text: "Which harbour comes first?",
    requestId: "voyage-2-follow-up",
  });
  await until(
    () =>
      h.frames.filter((f) => f.type === "result" && f.sessionId === "voyage-2").length > results,
  );
  expect(h.reads.at(-1), "CARRY_RESTORED_ON_READ").toMatchObject({
    sessionId: "voyage-2",
    result: { outcome: "unavailable" },
  });
  expect(h.messageRefs(source.file.fileId)).toEqual([source.sessionId, "voyage-2"]);
});

test("Retry of a destination's failed first turn restores its carried references before checking them", async () => {
  const h = await harness();
  const source = await h.sourceChat("draft-voyage", "ithaca-voyage.docx", VOYAGE_DOCX);
  const failing = failCarry(h);
  h.script.failNext = true;
  const answer = await h.handoff({
    handoffId: "handoff-retry-carry",
    sourceSessionId: source.sessionId,
    fileIds: [source.file.fileId],
  });
  expect(answer).toMatchObject({ type: "result", isError: true });
  const failedTurnId = (answer as { retryOfTurnId?: string }).retryOfTurnId!;
  expect(failedTurnId).toBeTruthy();
  expect(h.messageRefs(source.file.fileId)).toEqual([source.sessionId]);
  failing.on = false;
  // The failed turn's slot closes after its result frame.
  const { coordinator } = h.t.app.wsHost;
  await until(
    () => !coordinator.bySession.has("voyage-2") && !coordinator.startingBySession.has("voyage-2"),
  );
  const seen = h.frames.length;
  h.send({ type: "retry_turn", sessionId: "voyage-2", failedTurnId, requestId: "voyage-2-retry" });
  await until(() =>
    h.frames
      .slice(seen)
      .some(
        (f) =>
          (f.type === "result" && f.sessionId === "voyage-2") ||
          (f.type === "retry_receipt" && f.state === "refused"),
      ),
  );
  expect(
    h.frames.slice(seen).find((f) => f.type === "retry_receipt"),
    "RETRY_RESTORED",
  ).toMatchObject({ state: "accepted" });
  expect(h.messageRefs(source.file.fileId)).toEqual([source.sessionId, "voyage-2"]);
});

test("a destination handed off again restores the references its first write missed before they are checked", async () => {
  const h = await harness();
  const source = await h.sourceChat("draft-voyage", "ithaca-voyage.docx", VOYAGE_DOCX);
  const failing = failCarry(h);
  const first = await h.handoff({
    handoffId: "handoff-chain-first",
    sourceSessionId: source.sessionId,
    fileIds: [source.file.fileId],
  });
  expect(first.type, JSON.stringify(first)).toBe("result");
  expect(h.messageRefs(source.file.fileId)).toEqual([source.sessionId]);
  failing.on = false;
  // The first destination's link and first message are recorded off the event loop.
  await until(() => h.t.app.wsHost.catalog.carriedAttachments?.("voyage-2") != null);
  const second = await h.handoff({
    handoffId: "handoff-chain-second",
    sourceSessionId: "voyage-2",
    fileIds: [source.file.fileId],
  });
  expect(second.type, `CHAIN_RESTORED ${JSON.stringify(second)}`).toBe("result");
  expect(h.messageRefs(source.file.fileId)).toEqual([source.sessionId, "voyage-2", "voyage-3"]);
});

test("a carried track reaches the destination as its path only, never its coordinates", async () => {
  const h = await harness();
  const gpx =
    '<gpx version="1.1"><trk><trkseg><trkpt lat="38.2" lon="20.7"/><trkpt lat="38.2" lon="20.701"/></trkseg></trk></gpx>';
  const source = await h.sourceChat(
    "draft-track",
    "ithaca-shore.gpx",
    new TextEncoder().encode(gpx),
  );
  expect(source.file.kind).toBe("track");
  // The composer message itself carried the track block.
  expect(h.starts.at(-1)!.prompt).toContain("38.2");
  const answer = await h.handoff({
    handoffId: "handoff-track",
    sourceSessionId: source.sessionId,
    fileIds: [source.file.fileId],
  });
  expect(answer.type, JSON.stringify(answer)).toBe("result");
  const prompt = h.starts.at(-1)!.prompt;
  expect(prompt).toContain(`"kind":"track"`);
  expect(prompt, "TRACK_PATH_ONLY").not.toContain("38.2");
});

test("Retry of a destination's first turn replays a carried track in its carried shape", async () => {
  const h = await harness();
  const gpx =
    '<gpx version="1.1"><trk><trkseg><trkpt lat="38.2" lon="20.7"/><trkpt lat="38.2" lon="20.701"/></trkseg></trk></gpx>';
  const source = await h.sourceChat(
    "draft-track",
    "ithaca-shore.gpx",
    new TextEncoder().encode(gpx),
  );
  h.script.failNext = true;
  const answer = await h.handoff({
    handoffId: "handoff-track-retry",
    sourceSessionId: source.sessionId,
    fileIds: [source.file.fileId],
  });
  expect(answer).toMatchObject({ type: "result", isError: true });
  const failedTurnId = (answer as { retryOfTurnId?: string }).retryOfTurnId!;
  const { coordinator } = h.t.app.wsHost;
  await until(
    () => !coordinator.bySession.has("voyage-2") && !coordinator.startingBySession.has("voyage-2"),
  );
  const seen = h.frames.length;
  h.send({ type: "retry_turn", sessionId: "voyage-2", failedTurnId, requestId: "track-retry" });
  await until(() =>
    h.frames.slice(seen).some((f) => f.type === "result" && f.sessionId === "voyage-2"),
  );
  expect(h.frames.slice(seen).find((f) => f.type === "retry_receipt")).toMatchObject({
    state: "accepted",
  });
  expect(h.starts.at(-1)!.prompt).not.toContain("38.2");
  // Every recorded copy of the destination's message names the track in its carried shape, so replay matches it.
  await until(
    () =>
      (
        h.t.app.db
          .query(
            "SELECT COUNT(*) AS n FROM message_sources WHERE session_id = 'voyage-2' AND attachment_files IS NOT NULL",
          )
          .get() as { n: number }
      ).n >= 2,
  );
  const recorded = (
    h.t.app.db
      .query(
        "SELECT attachment_files FROM message_sources WHERE session_id = 'voyage-2' AND attachment_files IS NOT NULL ORDER BY rowid",
      )
      .all() as { attachment_files: string }[]
  ).map((row) => JSON.parse(row.attachment_files)[0]);
  expect(
    recorded.map((file) => "track" in file),
    "RETRY_CARRIED_SHAPE",
  ).toEqual([false, false]);
});
