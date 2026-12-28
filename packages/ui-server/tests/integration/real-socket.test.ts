/**
 * The SDK client against a real `createApp()`, over a real socket (F3 / W4).
 *
 * ROADMAP has carried "no end-to-end test drives the auth boot refusal through
 * a real socket" as a known gap since the security review. It stayed open
 * because the only client was a React hook: exercising the protocol meant
 * standing up a browser. `BrainUiClient` runs on the platform WebSocket, which
 * Bun has, so this is now an ordinary test.
 *
 * It is also the first thing that would catch a client/server protocol drift.
 * Every other test in this repo asserts one side against a fixture of what the
 * other side is believed to send; this one puts the two shipped
 * implementations on opposite ends of a socket.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { BrainUiClient, PROTOCOL_REV, type ServerMessage } from "@schlessera/brain-ui-sdk/client";

import { createFixtureApp as createApp } from "../helpers/native-app-fixture.js";
import { sendTo, EVERY_CONNECTION } from "../../src/ws/clients";
import { createRecordingObservability } from "../../src/observability/index";
import { testServerConfig } from "../helpers/test-config";
import { createStaticBackendRegistry } from "../../src/agent/backend";
import { makeFakeBackend } from "../helpers/fake-backend";
import { until } from "../../../../tests/helpers/until";

interface Running {
  server: ReturnType<typeof Bun.serve>;
  app: Awaited<ReturnType<typeof createApp>>;
  url: string;
}

const running: Running[] = [];
const brainRoots: string[] = [];
function fixtureBrain() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-socket-brain-"));
  brainRoots.push(root);
  return root;
}
afterEach(async () => {
  while (running.length) {
    const r = running.pop()!;
    r.server.stop(true);
    await r.app.close();
  }
  for (const root of brainRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Boot a real app on an ephemeral port, loopback so AUTH_MODE=none is legal. */
async function start(env: Record<string, string> = {}) {
  const observability = createRecordingObservability();
  const backend = makeFakeBackend({ id: "fake" });
  const config = testServerConfig({ brain: fixtureBrain(), db: ":memory:" }, env);
  const app = await createApp({
    config,
    dbPath: ":memory:",
    observability,
    registry: createStaticBackendRegistry([backend], backend.id),
  });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: app.fetch,
    websocket: app.websocket,
  });
  const entry: Running = {
    server,
    app,
    url: `ws://127.0.0.1:${server.port}/ws`,
  };
  running.push(entry);
  return { ...entry, observability };
}

/** Connect and collect frames until `until` is satisfied or the budget lapses. */
function connect(url: string) {
  const frames: ServerMessage[] = [];
  const client = new BrainUiClient({
    url,
    handlers: { onAny: (f) => frames.push(f) },
  });
  client.connect();

  return {
    client,
    frames,
  };
}

describe("a real client on a real socket", () => {
  test("completes the handshake the client half now reads", async () => {
    const { url } = await start();
    const { client, frames } = connect(url);

    await until(() => frames.some((m) => m.type === "server_hello"), "server_hello", 3_000);

    // The whole point of W2: protocolRev stops being advisory.
    expect(client.protocolRev).toBe(PROTOCOL_REV);
    expect(typeof client.capabilities).toBe("object");
    client.close();
  });

  test("every frame the server sends passes the client's own validation", async () => {
    // The drift check. If the server emits a shape the schemas do not allow,
    // it lands as a protocol error rather than a frame.
    const errors: string[] = [];
    const { url } = await start();
    const frames: ServerMessage[] = [];
    const client = new BrainUiClient({
      url,
      handlers: { onAny: (f) => frames.push(f) },
      onProtocolError: (e) => errors.push(`${e.reason}: ${e.detail}`),
    });
    client.connect();

    await until(() => frames.length > 0, "at least one server frame", 3_000);

    expect(frames.length).toBeGreaterThan(0);
    expect(errors).toEqual([]);
    client.close();
  });

  test("a malformed client frame is refused, answered, and counted", async () => {
    // The server-side loop, end to end: the rejection reaches the client as an
    // error frame AND lands on the counter /api/status serves.
    const { url, observability } = await start();
    const frames: ServerMessage[] = [];
    const client = new BrainUiClient({ url, handlers: { onAny: (f) => frames.push(f) } });
    client.connect();

    await until(() => client.isConnected, "client connected", 3_000);
    expect(client.isConnected).toBe(true);

    // Bypass `send`, which would only accept a well-formed ClientMessage.
    (client as unknown as { ws: WebSocket }).ws.send("{not json");

    await until(
      () => frames.some((f) => f.type === "error" && f.code === "PARSE_ERROR"),
      "PARSE_ERROR frame",
      3_000,
    );

    expect(frames).toContainEqual(expect.objectContaining({ type: "error", code: "PARSE_ERROR" }));
    expect(
      observability.metrics.value("ws.frames.dropped", {
        reason: "parse_error",
        direction: "inbound",
      }),
    ).toBe(1);
    client.close();
  });
});

describe("auth refuses to boot through a real socket", () => {
  test("AUTH_MODE=none on a non-loopback host refuses to start", async () => {
    // The ROADMAP gap. Previously asserted only against the validator; this
    // drives the same path createApp takes on a real deployment.
    await expect(start({ HOST: "0.0.0.0", AUTH_MODE: "none" })).rejects.toThrow(/refuses to start/);
  });

  test("the refusal is bypassable only by the documented escape hatch", async () => {
    const { observability } = await start({
      HOST: "0.0.0.0",
      AUTH_MODE: "none",
      BRAIN_UI_DANGEROUSLY_DISABLE_AUTH: "1",
    });

    // And when bypassed, it says so loudly enough that a log threshold cannot
    // hide it — ERROR, not WARN.
    expect(observability.logs.count({ scope: "auth", severity: "ERROR" })).toBe(1);
  });
});

describe("the SPA fallback", () => {
  test("serves index.html for a deep link from an ABSOLUTE static root", async () => {
    // The rough edge: `serveStatic({ path })` resolves against the process cwd,
    // so an absolute staticRoot produced a fallback that 404ed every deep link.
    const dir = mkdtempSync(join(tmpdir(), "brain-spa-"));
    brainRoots.push(dir);
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>shell</title>");

    const config = testServerConfig({ brain: fixtureBrain(), db: ":memory:" });
    const backend = makeFakeBackend({ id: "fake" });
    const app = await createApp({
      config,
      dbPath: ":memory:",
      staticRoot: dir,
      observability: createRecordingObservability(),
      registry: createStaticBackendRegistry([backend], backend.id),
    });
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: app.fetch,
      websocket: app.websocket,
    });
    running.push({ server, app, url: "" });

    const res = await fetch(`http://127.0.0.1:${server.port}/some/deep/link`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("shell");
  });
});

describe("rev-3 negotiation end to end", () => {
  test("the SDK client declares its revision and the server accepts it", async () => {
    // The deprecation window's whole mechanism: without a client_hello the
    // server cannot tell a current client from a two-year-old one, so no
    // field could ever be made mandatory.
    const { url, observability, app } = await start();
    const acceptedHello = spyOn(app.wsHost.clients, "setCapabilities");
    const client = new BrainUiClient({ url, handlers: { onAny: () => {} } });
    client.connect();

    try {
      await until(() => client.isConnected, "client connected", 3_000);
      await until(() => acceptedHello.mock.calls.length > 0, "accepted client_hello", 3_000);
      expect(acceptedHello).toHaveBeenCalledTimes(1);
      expect(acceptedHello.mock.calls[0][1]).toMatchObject({
        askReceipts: true,
        followUpQueue: true,
      });

      // Accepted silently — a hello is not answered, and must not be counted as
      // a dropped frame.
      expect(observability.metrics.total("ws.frames.dropped")).toBe(0);
      expect(client.protocolRev).toBe(PROTOCOL_REV);
    } finally {
      acceptedHello.mockRestore();
      client.close();
    }
  });
});

// Observe the RFC 6455 header and actual payload, before any client transparently
// inflates it. Both peers are admitted through the app's normal upgrade.
test("stateless deflate negotiates per peer, by UTF-8 bytes, for direct sends and broadcasts", async () => {
  const { connect } = await import("node:net");
  const { inflateRawSync, constants } = await import("node:zlib");
  const { parseServerMessage } = await import("@schlessera/brain-ui-sdk/schemas");
  const { server, app } = await start();
  const clients = app.wsHost.clients;
  const admitted = spyOn(clients, "add");
  function peer(offer: boolean) {
    const socket = connect(server.port!, "127.0.0.1");
    let received = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      received = Buffer.concat([received, Buffer.from(chunk)]);
    });
    socket.write(
      [
        "GET /ws HTTP/1.1",
        "Host: 127.0.0.1:" + server.port,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        ...(offer ? ["Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits"] : []),
        "",
        "",
      ].join("\r\n"),
    );
    return {
      socket,
      async upgrade() {
        await until(() => received.includes("\r\n\r\n"), "upgrade reply", 3000);
        const end = received.indexOf("\r\n\r\n");
        const headers = received.subarray(0, end).toString().toLowerCase();
        received = received.subarray(end + 4);
        expect(headers).toStartWith("http/1.1 101");
        if (offer)
          expect(headers).toMatch(
            /sec-websocket-extensions: permessage-deflate;[^\r]*server_no_context_takeover/,
          );
        else expect(headers).not.toContain("permessage-deflate");
      },
      async take() {
        await until(() => received.length >= 2, "frame header", 3000);
        const compressed = Boolean(received[0]! & 64);
        expect(received[0]! & ~64).toBe(129);
        const short = received[1]!;
        const offset = short === 127 ? 10 : short === 126 ? 4 : 2;
        await until(() => received.length >= offset, "payload length", 3000);
        const bytes =
          short === 127
            ? Number(received.readBigUInt64BE(2))
            : short === 126
              ? received.readUInt16BE(2)
              : short;
        await until(() => received.length >= offset + bytes, "payload", 3000);
        const payload = received.subarray(offset, offset + bytes);
        received = received.subarray(offset + bytes);
        const json = (
          compressed
            ? inflateRawSync(Buffer.concat([payload, Buffer.from([0, 0, 255, 255])]), {
                finishFlush: constants.Z_SYNC_FLUSH,
              })
            : payload
        ).toString();
        expect(parseServerMessage(json).ok).toBe(true);
        return { json, compressed, bytes };
      },
    };
  }
  const peers = [peer(true), peer(false)];
  try {
    for (const p of peers) {
      await p.upgrade();
      expect(JSON.parse((await p.take()).json).type).toBe("server_hello");
      expect(JSON.parse((await p.take()).json).type).toBe("status");
    }
    const failures: unknown[] = [];
    for (const status of [0, -1, "throw"])
      clients.add(
        {
          send() {
            throw Error("wrong adapter");
          },
          raw: {
            send() {
              if (status === "throw") throw Error("ended");
              return status;
            },
          },
        },
        "other",
      );
    for (const size of [255, 256, 257, 60000]) {
      const frame: ServerMessage = {
        type: "session_history",
        sessionId: "ithaca",
        messages: [{ role: "user", content: "π".repeat(64), toolCalls: [] }],
      };
      frame.messages[0]!.content += "a".repeat(size - Buffer.byteLength(JSON.stringify(frame)));
      for (const [client] of admitted.mock.calls.slice(0, 2)) sendTo(client, frame);
      clients.broadcast(frame, EVERY_CONNECTION, { onSendError: (err) => failures.push(err) });
      for (const [index, p] of peers.entries()) {
        for (let i = 0; i < 2; i++) {
          const wire = await p.take();
          expect(wire.json).toBe(JSON.stringify(frame));
          expect(wire.compressed).toBe(index === 0 && size >= 256);
          if (wire.compressed) expect(wire.bytes).toBeLessThan(size);
          else expect(wire.bytes).toBe(size);
        }
      }
    }
    expect(failures).toHaveLength(8);
  } finally {
    admitted.mockRestore();
    for (const p of peers) p.socket.destroy();
  }
});
