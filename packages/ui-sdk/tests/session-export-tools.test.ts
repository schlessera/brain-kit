/**
 * The session export tools' contract (#2778): neither input can name a
 * session, the text holds the payload's own fields alone, a named refusal is
 * an answer, and every outcome has words that say what was made.
 */
import { describe, expect, test } from "bun:test";
import {
  buildSystemPromptAppend,
  handleSessionExport,
  SESSION_EXPORT_FETCH_CONTRACT,
  SESSION_EXPORT_TOOL_CONTRACTS,
  type BackendBridge,
} from "../src/server/index.js";
import {
  describeSessionExportRefusal,
  formatExportBytes,
  type SessionExportCopyRefusal,
} from "../src/protocol.js";

const EXPORT_ID = "0123456789abcdef0123456789abcdef";
const SHA = "9dd4".repeat(16);
const READY = {
  status: "ready" as const,
  sessionId: "raft-session",
  exportId: EXPORT_ID,
  filename: "session-raftsess-9dd49dd4.jsonl",
  bytes: 12_400_000,
  sha256: SHA,
  expiresAt: "2026-07-12T17:42:00.000Z",
  coverage: {
    retained: "all-supported",
    records: 412,
    omissions: [{ reason: "reasoning", count: 3, bytes: 900 }],
    gaps: [],
    trailingPartial: false,
    subordinateFiles: 0,
  },
};
const bridge = (over: Partial<BackendBridge> = {}) => ({
  exportSession: async () => READY,
  fetchSessionExport: async () => {
    throw new Error("not called");
  },
  ...over,
});
/** Every code the types name. A new one fails to typecheck here until it has words. */
const CODES = Object.keys({
  "source-unsupported": 0,
  "source-changed": 0,
  "source-too-large": 0,
  "record-too-large": 0,
  "output-too-large": 0,
  "artifact-capacity": 0,
  "activity-size-unenforceable": 0,
  "activity-snapshot-unavailable": 0,
  "activity-changed": 0,
  cancelled: 0,
  revoked: 0,
  "not-permitted": 0,
  interrupted: 0,
  "preparation-failed": 0,
  "preparation-busy": 0,
  "transfer-busy": 0,
  "storage-full": 0,
  "store-unavailable": 0,
  "artifact-lost": 0,
  expired: 0,
  "no-worker": 0,
  "worker-capacity": 0,
  incomplete: 0,
  "unknown-export": 0,
} satisfies Record<SessionExportCopyRefusal["code"], 0>) as SessionExportCopyRefusal["code"][];

describe("the tools' inputs", () => {
  test("neither takes a session, and the fetch takes one exact export id", async () => {
    for (const [name, input] of [
      ["session_export", { sessionId: "penelope" }],
      ["session_export_fetch", {}],
      ["session_export_fetch", { exportId: "../../etc" }],
      ["session_export_fetch", { exportId: EXPORT_ID, sessionId: "penelope" }],
    ] as const) {
      const result = await handleSessionExport(name, input, bridge(), undefined);
      expect(result.isError, JSON.stringify(input)).toBe(true);
      expect(result.text).toContain(`${name} refused its input`);
    }
    expect(SESSION_EXPORT_FETCH_CONTRACT.input.safeParse({ exportId: EXPORT_ID }).success).toBe(
      true,
    );
  });
});

describe("the tools' answers", () => {
  test("hold the payload's fields and nothing else the host returned", async () => {
    const result = await handleSessionExport(
      "session_export",
      {},
      bridge({
        exportSession: async () =>
          ({ ...READY, storePath: "/srv/ithaca/ui.db.exports/raft.jsonl" }) as never,
      }),
      undefined,
    );
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text)).toEqual(READY);
  });

  test("a named refusal is an answer; no host and a failure are tool errors", async () => {
    const refusal = { code: "worker-capacity", retry: true, limitBytes: 9, observedBytes: 1 };
    const residual = { path: "/tmp/brain-exports/x.part", bytes: 4 };
    const access = { root: () => null, allowanceBytes: 1 } as never;
    const seen: unknown[] = [];
    const refused = await handleSessionExport(
      "session_export_fetch",
      { exportId: EXPORT_ID },
      bridge({
        fetchSessionExport: async (...call) => {
          seen.push(call);
          return { status: "refused", refusal, message: "It does not fit.", residual };
        },
      }),
      access,
    );
    expect(seen).toEqual([[EXPORT_ID, access]]);
    expect(refused.isError).toBe(false);
    expect(JSON.parse(refused.text)).toEqual({
      status: "refused",
      refusal,
      message: "It does not fit.",
      residual,
    });
    expect((await handleSessionExport("session_export", {}, {}, undefined)).text).toContain(
      "not available in this conversation",
    );
    const failed = await handleSessionExport(
      "session_export_fetch",
      { exportId: EXPORT_ID },
      bridge(),
      undefined,
    );
    expect(failed).toEqual({ isError: true, text: "not called" });
  });
});

describe("the words", () => {
  test("every outcome says what was and was not made, once", () => {
    const texts = CODES.map((code) => describeSessionExportRefusal({ code, retry: false }).text);
    for (const [index, text] of texts.entries())
      expect(text, `${CODES[index]} says what became of the file or of the reading`).toMatch(
        /No (?:file|copy)|Nothing was|no file|no copy|not sent|still ready|was removed|not finish/,
      );
    expect(new Set(texts).size, "each outcome has its own words").toBe(CODES.length);
    expect(texts).not.toContain(
      describeSessionExportRefusal({ code: "from-a-newer-server" as never, retry: false }).text,
    );
  });

  test("a refusal with sizes, a time or a version says them", () => {
    const time = () => "17:42";
    expect(
      describeSessionExportRefusal(
        {
          code: "artifact-capacity",
          retry: true,
          limitBytes: 1,
          observedBytes: 1,
          freesAt: "2026-07-12T17:42:00Z",
        },
        { time, allowances: 3 },
      ).text,
    ).toBe(
      "Export storage is full: it holds up to 3 full-size exports at a time. Nothing was read. Space frees when an earlier export expires (next 17:42).",
    );
    expect(
      describeSessionExportRefusal({
        code: "worker-capacity",
        retry: true,
        limitBytes: 13 * 1024 * 1024,
        observedBytes: 4.25 * 1024 * 1024,
      }).text,
    ).toContain("it needs 13 MB, and 4.3 MB is free");
    expect(
      describeSessionExportRefusal({
        code: "activity-size-unenforceable",
        retry: false,
        reason: "sqlite-version",
        sqlite: { version: "3.42.0", sourceId: null },
        required: "SQLite 3.43.0 or newer",
      }).text,
    ).toContain("It has 3.42.0; it needs SQLite 3.43.0 or newer.");
    expect(
      describeSessionExportRefusal({
        code: "source-too-large",
        retry: false,
        limitBytes: 256 * 1024 * 1024,
      }).text,
    ).toContain("The limit is 256 MB.");
  });

  test("sizes read the way people write them", () => {
    expect(
      [12, 1024, 820 * 1024 + 1, 12.4 * 1024 * 1024, 128 * 1024 * 1024].map(formatExportBytes),
    ).toEqual(["12 bytes", "1 KB", "820 KB", "12.4 MB", "128 MB"]);
  });
});

describe("the system prompt", () => {
  test("carries the fixed brief only for a session that lists the tools", () => {
    const names = { export: "session_export", fetch: "session_export_fetch" };
    const without = buildSystemPromptAppend({});
    const listed = buildSystemPromptAppend({ sessionExportTools: names });
    expect(without).not.toContain("**Transcripts.**");
    for (const contract of SESSION_EXPORT_TOOL_CONTRACTS)
      expect(listed).toContain(contract.brief(contract.name));
    expect(listed).toContain("activity-size-unenforceable");
  });
});
