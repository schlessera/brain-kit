/**
 * Incremental history over a real socket (#6277): the shipped host, asked by
 * clients that declare it and by ones that do not.
 */
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  historyDigestRow,
  historyDigestSession,
  type ServerMessage,
  type ServerSessionHistory,
  type SessionHistoryMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import { until } from "../../../../tests/helpers/until";
import { createStaticBackendRegistry } from "../../src/agent/backend";
import { createRecordingObservability } from "../../src/observability/index";
import { makeFakeBackend, resultFrame } from "../helpers/fake-backend";
import { createFixtureApp } from "../helpers/native-app-fixture.js";
import { testServerConfig } from "../helpers/test-config";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const LOG: SessionHistoryMessage[] = Array.from({ length: 6 }, (_, i) => ({
  role: i % 2 ? "assistant" : "user",
  content: `Day ${i} out of Ogygia`,
  toolCalls: [],
}));

async function host(options: Partial<Parameters<typeof makeFakeBackend>[0]> = {}) {
  const brain = mkdtempSync(join(tmpdir(), "odysseus-history-"));
  cleanups.push(() => rmSync(brain, { recursive: true, force: true }));
  const histories = { raft: LOG.slice() };
  const backend = makeFakeBackend({ id: "fake", histories, ...options });
  const app = await createFixtureApp({
    config: testServerConfig({ brain, db: ":memory:" }, {}),
    dbPath: ":memory:",
    observability: createRecordingObservability(),
    registry: createStaticBackendRegistry([backend], backend.id),
  });
  cleanups.push(() => app.close());
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: app.fetch,
    websocket: app.websocket,
  });
  cleanups.push(() => server.stop(true));
  return { histories, port: server.port };
}

/** One connection; `capabilities` null sends no hello at all. */
async function peer(port: number | undefined, capabilities: Record<string, boolean> | null) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  cleanups.push(() => socket.close());
  const frames: ServerMessage[] = [];
  socket.onmessage = (event) => frames.push(JSON.parse(String(event.data)) as ServerMessage);
  await until(() => frames.some((frame) => frame.type === "server_hello"), "the greeting");
  if (capabilities)
    socket.send(JSON.stringify({ type: "client_hello", protocolRev: 5, capabilities }));
  return {
    socket,
    frames,
    hello: frames.find((frame) => frame.type === "server_hello")!,
    /** The history frames one resume is answered with. */
    async resume(proof: object = {}) {
      frames.length = 0;
      socket.send(JSON.stringify({ type: "session_resume", sessionId: "raft", ...proof }));
      await until(
        () => frames.some((frame) => frame.type === "status" && frame.sessionId === "raft"),
        "the closing status",
      );
      return frames.filter(
        (frame): frame is ServerSessionHistory => frame.type === "session_history",
      );
    },
  };
}

function proofOf(rows: SessionHistoryMessage[]) {
  const hash = createHash("sha256").update(historyDigestSession("raft"));
  for (const row of rows) hash.update(historyDigestRow(row));
  return { sinceIndex: rows.length, headDigest: hash.digest("hex") };
}

test("a resume that proves its rows gets the rest, and an edited history arrives whole", async () => {
  const { histories, port } = await host();
  const client = await peer(port, { incrementalHistory: true });
  expect(client.hello).toMatchObject({ capabilities: { incrementalHistory: true } });

  const [full] = await client.resume();
  const held = full!.messages;
  expect(held).toHaveLength(6);
  expect(full).toMatchObject({
    startIndex: 0,
    totalMessages: 6,
    headDigest: proofOf(held).headDigest,
  });
  expect(await client.resume(proofOf(held))).toMatchObject([
    { unchanged: true, startIndex: 6, messages: [] },
  ]);

  histories.raft.push({ role: "user", content: "Land!", toolCalls: [] });
  const again = await peer(port, { incrementalHistory: true });
  const [suffix] = await again.resume(proofOf(held));
  expect(suffix).toMatchObject({ incremental: true, startIndex: 6, totalMessages: 7 });
  expect(suffix!.messages.map((row) => row.content)).toEqual(["Land!"]);
  expect(proofOf([...held, ...suffix!.messages]).headDigest).toBe(suffix!.headDigest!);

  histories.raft[0] = { ...histories.raft[0]!, content: "Day 0, corrected" };
  const [replaced] = await again.resume(proofOf(held));
  expect(replaced!.messages).toHaveLength(7);
  expect(replaced).not.toHaveProperty("incremental");
});

test("a client that declares nothing is answered as before, whatever it sends", async () => {
  const { port } = await host();
  const older: (Record<string, boolean> | null)[] = [null, {}, { incrementalHistory: false }];
  for (const capabilities of older) {
    const old = await peer(port, capabilities);
    const [frame] = await old.resume(proofOf(LOG));
    expect(Object.keys(frame!).sort()).toEqual(["messages", "sessionId", "type"]);
    expect(frame!.messages).toHaveLength(6);
  }
});

test("only a connection that declares compact rows gets them, and both read the same transcript", async () => {
  const { histories, port } = await host();
  const text = "Sail past the Sirens with wax in every ear but mine.";
  histories.raft.push({
    role: "assistant",
    content: text,
    toolCalls: [],
    parts: [{ kind: "text", text }],
  });
  const plain = await peer(port, {});
  const compact = await peer(port, { compactHistory: true });
  expect(plain.hello).toMatchObject({ capabilities: { compactHistory: true } });
  const [full] = await plain.resume();
  const [short] = await compact.resume();
  expect(full!.messages.at(-1)).toMatchObject({ content: text });
  expect(short!.messages.at(-1)).toMatchObject({ elided: { content: "concat" } });
  expect(short!.messages.at(-1)).not.toHaveProperty("content");
  expect(parseServerMessage(JSON.stringify(short))).toEqual(
    parseServerMessage(JSON.stringify(full)),
  );
});

/** The streamed answer as a client shows it: a replacing history, then every fragment after it. */
function shown(frames: ServerMessage[]) {
  let answer = "";
  for (const frame of frames)
    if (frame.type === "session_history") answer = String(frame.messages.at(-1)?.content ?? "");
    else if (frame.type === "text_delta") answer += frame.text;
  return answer;
}

test("joined fragments lose and repeat nothing across a snapshot on resume or on connect", async () => {
  let said = "";
  let emit = (_text: string) => {};
  let end = () => {};
  const reading: (() => void)[] = [];
  const { port } = await host({
    startTurn: async ({ bridge }) => {
      bridge.emit({ type: "session_info", sessionId: "raft", isNew: true });
      emit = (text) => {
        said += text;
        bridge.emit({ type: "text_delta", text });
      };
      await new Promise<void>((resolve) => (end = resolve));
      bridge.emit(resultFrame("raft"));
    },
    // The read is held open, and answers with everything said by the time it ends.
    getHistory: async () => {
      await new Promise<void>((resolve) => reading.push(resolve));
      return [{ role: "assistant", content: said, toolCalls: [] }];
    },
  });
  let word = 0;
  const burst = (count = 20) => {
    for (let i = 0; i < count; i++) emit(`oar-${word++} `);
  };
  const read = async () => {
    await until(() => reading.length > 0, "the history read");
    burst();
    for (const answer of reading.splice(0)) answer();
  };
  const watcher = await peer(port, {});
  watcher.socket.send(JSON.stringify({ type: "chat_message", text: "Row" }));
  await until(
    () =>
      watcher.frames.some((frame) => frame.type === "session_info" && frame.sessionId === "raft"),
    "the turn",
  );
  burst();

  // One chat runs, so a connection gets its snapshot without asking.
  const joined = await peer(port, {});
  const both = [watcher, joined];
  const histories = () =>
    both.map(({ frames }) => frames.filter((frame) => frame.type === "session_history").length);
  await read();
  await until(() => histories()[1] === 1, "the snapshot on connect");
  burst();
  watcher.socket.send(JSON.stringify({ type: "session_resume", sessionId: "raft" }));
  await read();
  await until(() => histories()[0] === 1, "the resumed snapshot");
  burst();
  end();
  await until(
    () => both.every(({ frames }) => frames.some((frame) => frame.type === "result")),
    "the result",
  );
  expect(word).toBe(100);
  for (const { frames } of both) {
    expect(shown(frames)).toBe(said);
    const fragments = frames.filter((frame) => frame.type === "text_delta");
    expect(fragments.length).toBeGreaterThan(1);
    expect(fragments.length).toBeLessThan(40);
  }
});
