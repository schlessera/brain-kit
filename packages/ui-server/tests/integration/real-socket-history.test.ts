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
import { until } from "../../../../tests/helpers/until";
import { createStaticBackendRegistry } from "../../src/agent/backend";
import { createRecordingObservability } from "../../src/observability/index";
import { makeFakeBackend } from "../helpers/fake-backend";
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

async function host() {
  const brain = mkdtempSync(join(tmpdir(), "odysseus-history-"));
  cleanups.push(() => rmSync(brain, { recursive: true, force: true }));
  const histories = { raft: LOG.slice() };
  const backend = makeFakeBackend({ id: "fake", histories });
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
