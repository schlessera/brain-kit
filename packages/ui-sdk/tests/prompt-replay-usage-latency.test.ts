import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import * as crypto from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inferenceUsageObserver, type InferenceUsage } from "../src/server/inference-usage.js";
import { rtkAvailable, rtkRewriteCommand } from "../src/server/rtk.js";
import { sessionPromptContext } from "../src/server/session-prompt-context.js";
import { sessionReplay } from "../src/server/session-replay.js";

const scratch: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Wave 3 ui-sdk prompt, replay, SSE usage, and RTK optimizations", () => {
  test("sessionPromptContext.userTexts skips hashing when empty or for unowned provider IDs", () => {
    const root = tempDir("odysseus-spc-");
    const brain = join(root, "brain");
    const storeDir = join(root, "store");
    mkdirSync(brain, { recursive: true });
    mkdirSync(storeDir, { recursive: true });

    const ctx = sessionPromptContext(storeDir, brain, "sess-1");
    ctx.retainAppend("Fixed append");
    const emptyLookup = ctx.userTexts();

    const hashSpy = spyOn(crypto, "createHash");
    try {
      expect(emptyLookup("msg-1", "Hello Ithaca")).toBe("Hello Ithaca");
      expect(hashSpy.mock.calls.length, "EMPTY_USER_TEXTS_ZERO_HASHES").toBe(0);
    } finally {
      hashSpy.mockRestore();
    }

    const prepared = ctx.prepare("Sail home", { sea: "Aegean" });
    ctx.acknowledge(prepared.id, "provider-msg-1", prepared.text);
    const lookup = ctx.userTexts();

    const hashSpy2 = spyOn(crypto, "createHash");
    try {
      expect(lookup("unowned-msg", "Unrelated message")).toBe("Unrelated message");
      expect(hashSpy2.mock.calls.length, "UNOWNED_PROVIDER_ID_ZERO_HASHES").toBe(0);
      expect(lookup("provider-msg-1", prepared.text)).toBe("Sail home");
      expect(lookup("provider-msg-1", "Tampered wire text")).toBe("Tampered wire text");
    } finally {
      hashSpy2.mockRestore();
    }
  });

  test("sessionReplay.texts skips hashing when no text mappings exist and restores retained mappings", () => {
    const root = tempDir("odysseus-replay-");
    const brain = join(root, "brain");
    const storeDir = join(root, "store");
    mkdirSync(brain, { recursive: true });
    mkdirSync(storeDir, { recursive: true });

    const replay = sessionReplay(storeDir, brain, "sess-1");
    const emptyLookup = replay.texts();

    const hashSpy = spyOn(crypto, "createHash");
    try {
      expect(emptyLookup("m-1", 0, "Plain reply")).toBe("Plain reply");
      expect(hashSpy.mock.calls.length, "EMPTY_REPLAY_TEXTS_ZERO_HASHES").toBe(0);
    } finally {
      hashSpy.mockRestore();
    }

    replay.retainText("m-1", 0, "See /tmp/chart.png", "See notes/chart.png");
    const populatedLookup = replay.texts();
    expect(populatedLookup("m-1", 0, "See /tmp/chart.png")).toBe("See notes/chart.png");
    expect(populatedLookup("m-1", 0, "Different text")).toBe("Different text");
  });

  test("inferenceUsageObserver handles CRLF, bare CR, split chunk boundaries, comments, and pings", async () => {
    const enc = new TextEncoder();
    const cases: Array<{ name: string; chunks: string[]; expected: InferenceUsage[] }> = [
      {
        name: "split CRLF across chunk boundary with preceding ping and comment",
        chunks: [
          ": keepalive\r",
          '\nevent: ping\r\ndata: {"type":"ping"}\r',
          "\n\r",
          '\nevent: message_start\r\ndata: {"type":"message_start","message":{"usage":',
          '{"input_tokens":42,"cache_read_input_tokens":10,"cache_creation_input_tokens":5}}}\r\n\r\n',
        ],
        expected: [{ inputTokens: 42, cacheReadTokens: 10, cacheCreationTokens: 5 }],
      },
      {
        name: "bare CR line endings without LF",
        chunks: [
          'event: message_start\rdata: {"type":"message_start","message":{"usage":{"input_tokens":7}}}\r\r',
        ],
        expected: [{ inputTokens: 7 }],
      },
      {
        name: "chunk ending in bare CR followed by non-LF line",
        chunks: [
          "event: message_start\r",
          'data: {"type":"message_start","message":{"usage":{"input_tokens":19}}}\n\n',
        ],
        expected: [{ inputTokens: 19 }],
      },
      {
        name: "multi-line data joined with LF",
        chunks: [
          "event: message_start\n",
          'data: {"type":"message_start",\n',
          'data: "message":{"usage":{"input_tokens":11}}}\n\n',
        ],
        expected: [{ inputTokens: 11 }],
      },
      {
        name: "invalid JSON terminates observation",
        chunks: [
          "event: message_start\ndata: {broken\n\n",
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":99}}}\n\n',
        ],
        expected: [],
      },
    ];

    for (const item of cases) {
      const seen: InferenceUsage[] = [];
      const observe = inferenceUsageObserver((usage) => seen.push(usage));
      for (const chunk of item.chunks) observe(enc.encode(chunk));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(seen, item.name).toEqual(item.expected);
    }
  });

  test("rtkAvailable and rtkRewriteCommand avoid spawning when rtk is absent on explicit PATH", async () => {
    const emptyBin = tempDir("odysseus-no-rtk-");
    const execSpy = spyOn(childProcess, "execFile");
    try {
      expect(await rtkAvailable({ PATH: emptyBin })).toBe(false);
      expect(await rtkRewriteCommand("git status", { PATH: emptyBin })).toBe("git status");
      expect(execSpy.mock.calls.length, "ABSENT_RTK_SKIPS_SPAWN").toBe(0);
    } finally {
      execSpy.mockRestore();
    }
  });
});
