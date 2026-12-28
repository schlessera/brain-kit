import { connect } from "node:net";
import { constants, inflateRawSync } from "node:zlib";
import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import { until } from "../../../../tests/helpers/until";

/** One data frame as it crossed the wire. `bytes` is the payload length before inflation. */
export interface WireFrame {
  json: string;
  compressed: boolean;
  bytes: number;
}

/**
 * A WebSocket client over a plain TCP socket. It shows the RFC 6455 header and
 * the actual payload, which a real client hides by inflating transparently.
 * `offer` decides whether it advertises permessage-deflate.
 */
export function rawWebSocketPeer(port: number, offer: boolean, headers: string[] = []) {
  const socket = connect(port, "127.0.0.1");
  // Chunks are joined only when a frame needs them, so a large backlog stays linear.
  let chunks: Buffer[] = [];
  let length = 0;
  let received = Buffer.alloc(0);
  let ended = false;
  socket.on("data", (chunk) => {
    chunks.push(Buffer.from(chunk));
    length += chunk.length;
  });
  socket.on("close", () => {
    ended = true;
  });
  socket.on("error", () => {
    ended = true;
  });
  const has = async (bytes: number, what: string) => {
    await until(() => received.length + length >= bytes || ended, what, 10_000);
    if (length > 0) {
      received = Buffer.concat([received, ...chunks]);
      chunks = [];
      length = 0;
    }
    if (received.length < bytes) throw new Error(`Socket ended before the ${what}`);
  };
  socket.write(
    [
      "GET /ws HTTP/1.1",
      "Host: 127.0.0.1:" + port,
      "Upgrade: websocket",
      "Connection: Upgrade",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      "Sec-WebSocket-Version: 13",
      ...(offer ? ["Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits"] : []),
      ...headers,
      "",
      "",
    ].join("\r\n"),
  );
  return {
    socket,
    /** Read the upgrade reply and return its lower-cased headers. */
    async upgrade(): Promise<string> {
      let end = -1;
      for (let size = 1; end < 0; size = received.length + 1) {
        await has(size, "upgrade reply");
        end = received.indexOf("\r\n\r\n");
      }
      const reply = received.subarray(0, end).toString().toLowerCase();
      received = received.subarray(end + 4);
      return reply;
    },
    /** Send one masked text frame of at most 125 bytes, as a client must. */
    send(message: unknown): void {
      const payload = Buffer.from(JSON.stringify(message));
      if (payload.length > 125) throw new RangeError("Only short client frames are supported");
      // A zero mask leaves the payload readable and is still a valid mask.
      socket.write(
        Buffer.concat([Buffer.from([129, 128 | payload.length]), Buffer.alloc(4), payload]),
      );
    },
    async take(): Promise<WireFrame> {
      await has(2, "frame header");
      const compressed = Boolean(received[0]! & 64);
      if ((received[0]! & ~64) !== 129) throw new Error(`Not a whole text frame: ${received[0]}`);
      const short = received[1]!;
      const offset = short === 127 ? 10 : short === 126 ? 4 : 2;
      await has(offset, "payload length");
      const bytes =
        short === 127
          ? Number(received.readBigUInt64BE(2))
          : short === 126
            ? received.readUInt16BE(2)
            : short;
      await has(offset + bytes, "payload");
      const payload = received.subarray(offset, offset + bytes);
      received = received.subarray(offset + bytes);
      const json = (
        compressed
          ? inflateRawSync(Buffer.concat([payload, Buffer.from([0, 0, 255, 255])]), {
              finishFlush: constants.Z_SYNC_FLUSH,
            })
          : payload
      ).toString();
      const parsed = parseServerMessage(json);
      if (!parsed.ok) throw new Error(parsed.error);
      return { json, compressed, bytes };
    },
  };
}
