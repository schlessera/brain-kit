/**
 * One session's export from its stored files to both surfaces (#2779): the
 * runtimes' own transcript files, read by their backends, prepared by the real
 * host, downloaded over HTTP and copied by the agent's bridge. What the file
 * must hold is worked out here from the source, by rules written for this test.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SessionExportStatus } from "@schlessera/brain-ui-sdk/protocol";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import { until } from "../../../tests/helpers/until";
import { openClaudeEvidence } from "../../ui-backend-claude/src/session-evidence.js";
import { transcriptPaths } from "../../ui-backend-claude/src/transcript-archive.js";
import { openPiEvidence } from "../../ui-backend-pi/src/session-evidence.js";
import {
  ActivityRows,
  claudeLine,
  EVIDENCE_SESSION,
  lines,
  piHeader,
  piMessage,
} from "./helpers/evidence-fixture.js";
import { claudeHistory, piHistory, recordActivity, SECRETS } from "./helpers/evidence-histories.js";
import { EXPORTS_PATH, json, SessionExportApp } from "./helpers/session-export-app.js";
import { seedServingDb } from "./helpers/serving-seed.js";

type Row = Record<string, any>;
const sizeOf = (value: unknown) =>
  Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value));
/** Marks and absent values as JSON leaves them, so a record compares whole. */
const plain = (records: Row[]): Row[] => JSON.parse(JSON.stringify(records)) as Row[];
const without = (row: Row, ...names: string[]): Row =>
  Object.fromEntries(Object.entries(row).filter(([name]) => !names.includes(name)));
const withheld = (excluded: string, value: unknown) => ({ excluded, bytes: sizeOf(value) });
/** These histories hold one credential: `token`, at the top of a call's input. */
const redacted = (input: Row): Row =>
  "token" in input ? { ...input, token: { excluded: "credential-field" } } : input;
/** The results no reader may see, by the call that asked for them. */
const UNREADABLE: Record<string, string> = {
  "call-env": "config-path",
  "pi-2": "config-path",
  "call-gone": "unverifiable-call",
};
const result = (callId: string, content: unknown) =>
  UNREADABLE[callId] ? withheld(UNREADABLE[callId], content) : content;

function claudeRecords(entry: Row): Row[] {
  if (entry.type === "permission-mode")
    return [{ type: "omitted", reason: "runtime-config", entryType: entry.type }];
  const from = {
    sourceId: entry.uuid,
    parentId: entry.parentUuid,
    at: entry.timestamp,
    sidechain: entry.isSidechain || undefined,
  };
  if (entry.type === "system") return [{ ...from, type: "compaction" }];
  const { role, content, id, model, stop_reason, usage } = entry.message;
  const text = (value: string): Row =>
    entry.isCompactSummary
      ? { ...from, type: "summary", writtenBy: "model", text: value }
      : entry.isApiErrorMessage
        ? { ...from, type: "failure", error: entry.error, text: value }
        : { ...from, type: role === "user" ? "user_message" : "assistant_text", text: value };
  const records =
    typeof content === "string"
      ? [text(content)]
      : content.map((block: Row) => {
          switch (block.type) {
            case "text":
              return text(block.text);
            case "thinking":
              return { ...from, type: "reasoning_omitted", bytes: sizeOf(block.thinking) };
            case "redacted_thinking":
              return { ...from, type: "reasoning_omitted" };
            case "tool_use":
              return {
                ...from,
                type: "tool_call",
                callId: block.id,
                name: block.name,
                input: redacted(block.input),
              };
            case "tool_result":
              return {
                ...from,
                type: "tool_result",
                callId: block.tool_use_id,
                isError: block.is_error,
                content: result(block.tool_use_id, block.content),
              };
            default:
              return {
                ...from,
                type: "omitted",
                reason: "attachment",
                blockType: block.type,
                bytes: sizeOf(block),
              };
          }
        });
  if (role === "assistant")
    records.push({
      ...from,
      type: "response",
      responseId: id,
      model,
      stopReason: stop_reason,
      usage,
    });
  return records;
}

function piRecords(entry: Row): Row[] {
  const from = { sourceId: entry.id, parentId: entry.parentId, at: entry.timestamp };
  switch (entry.type) {
    case "session":
      return [{ ...from, type: "session", version: entry.version }];
    case "model_change":
      return [
        {
          ...from,
          type: "runtime",
          change: entry.type,
          provider: entry.provider,
          model: entry.modelId,
        },
      ];
    case "thinking_level_change":
      return [{ ...from, type: "runtime", change: entry.type, thinkingLevel: entry.thinkingLevel }];
    case "session_info":
      return [{ ...from, type: "omitted", reason: "runtime-config", entryType: entry.type }];
    case "custom":
      return [{ ...from, type: "omitted", reason: "unsupported", entryType: entry.type }];
    case "branch_summary":
    case "compaction":
      return [
        { ...from, type: "summary", kind: entry.type, writtenBy: "model", text: entry.summary },
      ];
  }
  const { role, content, toolCallId, isError, errorMessage, ...message } = entry.message;
  if (role === "bashExecution") return [{ ...from, type: "shell", ...message }];
  if (role === "toolResult")
    return [
      {
        ...from,
        type: "tool_result",
        callId: toolCallId,
        isError,
        content: result(toolCallId, content),
      },
    ];
  const text = (value: string) => ({
    ...from,
    type: role === "user" ? "user_message" : "assistant_text",
    text: value,
  });
  const records: Row[] =
    typeof content === "string"
      ? [text(content)]
      : content.map((block: Row) => {
          switch (block.type) {
            case "text":
              return text(block.text);
            case "thinking":
              return { ...from, type: "reasoning_omitted", bytes: sizeOf(block.thinking) };
            case "toolCall":
              return {
                ...from,
                type: "tool_call",
                callId: block.id,
                name: block.name,
                input: redacted(block.arguments),
              };
            default:
              return {
                ...from,
                type: "omitted",
                reason: "attachment",
                blockType: block.type,
                bytes: sizeOf(block),
              };
          }
        });
  if (errorMessage) records.push({ ...from, type: "failure", text: errorMessage });
  if (role === "assistant") records.push({ ...from, type: "response", ...message });
  return records;
}

/** What the Activity rows of this session say, by run and time; `span-env` read a credential file. */
function activityRecords(app: SessionExportApp): Row[] {
  return seedServingDb(app.t.app.db, (db) => {
    const rows = (sql: string, id = EVIDENCE_SESSION) => db.query(sql).all(id) as Row[];
    const camel = (row: Row): Row =>
      Object.fromEntries(
        Object.entries(without(row, "session_id", "principal_id", "detail_pruned", "payload"))
          .filter(([, value]) => value !== null)
          .map(([key, value]) => [key.replace(/_(\w)/g, (_, c: string) => c.toUpperCase()), value]),
      );
    const spans = rows(
      "SELECT * FROM activity_spans WHERE session_id=? ORDER BY run_id, started_at",
    );
    const rollups = rows(
      "SELECT * FROM activity_run_rollups WHERE session_id=? AND detail_pruned=1",
    );
    return [
      ...spans.flatMap((span) => {
        const hidden = span.span_id === "span-env";
        const attrs = span.attrs
          ? {
              ...JSON.parse(span.attrs),
              principalId: { excluded: "principal" },
            }
          : undefined;
        return [
          {
            ...camel(span),
            type: "activity_span",
            attrs,
            ...(hidden
              ? { outcomeReason: { excluded: "config-path", bytes: sizeOf(span.outcome_reason) } }
              : {}),
          },
          ...rows(
            "SELECT * FROM activity_events WHERE span_id=? ORDER BY event_index",
            span.span_id,
          ).map((event): Row => {
            const payload = JSON.parse(event.payload);
            const input = event.event_type === "tool_input";
            if (input) payload.v = JSON.stringify(redacted(JSON.parse(payload.v)));
            return {
              ...camel(without(event, "id", "span_id")),
              type: "activity_event",
              dir: input ? "input" : "output",
              payload:
                hidden && !input
                  ? { excluded: "config-path", bytes: sizeOf(event.payload) }
                  : payload,
            };
          }),
        ];
      }),
      ...rollups.map((row) => ({ ...camel(row), type: "turn_rollup" })),
    ];
  });
}

/** How often each reason stands in the records, wherever it stands. */
function marks(records: Row[]): Record<string, number> {
  const counts: Record<string, number> = {};
  const visit = (value: unknown): void => {
    // An event's input is JSON text inside the payload.
    if (typeof value === "string" && value.startsWith("{")) return visit(JSON.parse(value));
    if (!value || typeof value !== "object") return;
    const { type, reason, excluded } = value as Row;
    const mark =
      excluded ?? (type === "omitted" ? reason : type === "reasoning_omitted" ? "reasoning" : 0);
    if (mark) counts[mark] = (counts[mark] ?? 0) + 1;
    Object.values(value).forEach(visit);
  };
  visit(records);
  return counts;
}

interface Runtime {
  readonly id: "claude" | "pi";
  readonly history: (brainPath: string) => unknown[];
  readonly records: (entry: Row) => Row[];
  /** A history whose one secret stands in a record above the size limit. */
  readonly oversized: (brainPath: string, text: string) => unknown[];
  readonly place: (root: string) => {
    path: string;
    open: NonNullable<AgentBackend["openEvidence"]>;
  };
}
const retirement = { hold: () => () => {}, isRetired: () => false } as never;
const RUNTIMES: readonly Runtime[] = [
  {
    id: "claude",
    history: claudeHistory,
    records: claudeRecords,
    oversized: (_, text) => [claudeLine("user", "u1", null, 0, text)],
    place(root) {
      const brainPath = join(root, "ithaca"),
        env = { CLAUDE_CONFIG_DIR: join(root, "config") };
      return {
        path: join(transcriptPaths(brainPath, env).live, `${EVIDENCE_SESSION}.jsonl`),
        open: (id, signal) => openClaudeEvidence({ brainPath, env, retirement }, id, signal!),
      };
    },
  },
  {
    id: "pi",
    history: piHistory,
    records: piRecords,
    oversized: (brainPath, text) => [
      piHeader(brainPath),
      piMessage("e1", null, 0, { role: "user", content: text }),
    ],
    place(root) {
      const brainPath = join(root, "ithaca"),
        sessionDir = join(root, "sessions");
      return {
        path: join(sessionDir, `${EVIDENCE_SESSION}.jsonl`),
        open: (id, signal) => openPiEvidence({ brainPath, sessionDir, retirement }, id, signal!),
      };
    },
  },
];

for (const runtime of RUNTIMES)
  describe(`a ${runtime.id} session`, () => {
    let app: SessionExportApp, root: string, brainPath: string, path: string;
    let opening: (signal: AbortSignal) => Promise<void>;
    const write = (entries: unknown[]) => writeFileSync(path, lines(entries));
    beforeEach(async () => {
      root = realpathSync(mkdtempSync(join(tmpdir(), "session-export-e2e-")));
      brainPath = join(root, "ithaca");
      const place = runtime.place(root);
      path = place.path;
      mkdirSync(brainPath);
      mkdirSync(dirname(path), { recursive: true });
      write(runtime.history(brainPath));
      opening = async () => {};
      app = await SessionExportApp.start({
        id: runtime.id,
        openEvidence: async (id, signal) => {
          await opening(signal!);
          return place.open(id, signal);
        },
      });
      seedServingDb(app.t.app.db, (db) => recordActivity(new ActivityRows(db)));
    });
    afterEach(async () => {
      await app.close();
      rmSync(root, { recursive: true, force: true });
    });
    const secrets = () => [...SECRETS, root];
    const withholdsAll = (...values: string[]) => {
      for (const value of values)
        for (const secret of secrets()) expect(value).not.toContain(secret);
    };
    /** The session exported from the app and by its agent, and what each one got. */
    async function bothSurfaces() {
      const send = await app.as(app.owner);
      const status = await app.prepared(send);
      const download = await (await send(`${EXPORTS_PATH}/${status.id}/file`)).text();
      const turn = await app.bridgeOf(app.owner, { backendId: runtime.id });
      const answer = await turn.prepare();
      if (answer.status !== "ready") throw new Error(JSON.stringify(answer));
      const fetched = await turn.fetch(answer.exportId);
      if (fetched.status !== "complete") throw new Error(JSON.stringify(fetched));
      const copy = readFileSync(join(app.tmp, fetched.path.slice("/tmp/".length)), "utf8");
      return { status, download, answer, fetched, copy };
    }

    test("both surfaces give one file that holds every source record, in order, or says what it left out", async () => {
      const { status, download, answer, fetched, copy } = await bothSurfaces();
      expect(copy).toBe(download);
      const sha256 = new Bun.CryptoHasher("sha256").update(download).digest("hex");
      expect([status.artifact?.sha256, answer.sha256, fetched.sha256]).toEqual(
        Array.from({ length: 3 }, () => sha256),
      );
      withholdsAll(
        download,
        copy,
        ...[status, answer, fetched].map((body) => JSON.stringify(body)),
      );

      const all = download
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Row);
      const coverage = all.pop()!;
      const branches = runtime.id === "pi" ? all.pop()! : undefined;
      const [header, ...records] = all;
      expect(header).toMatchObject({ sessionId: EVIDENCE_SESSION, backend: runtime.id });
      expect(records.map(({ seq }) => seq)).toEqual(records.map((_, index) => index + 1));

      const entries = runtime.history(brainPath) as Row[];
      const transcript = entries.flatMap(runtime.records);
      const activity = activityRecords(app);
      const expected = plain([
        ...transcript.map((record) => ({ ...record, source: "transcript" })),
        ...activity.map((record) => ({ ...record, source: "activity" })),
      ]);
      expect(records.map((record) => without(record, "seq"))).toEqual(expected);

      // Left out of the rows themselves: an account on the root span and on the pruned run.
      const counted = marks(expected);
      counted.principal! += 2;
      expect(
        Object.fromEntries(coverage.omissions.map(({ reason, count }: Row) => [reason, count])),
      ).toEqual(counted);
      expect(coverage).toMatchObject({
        type: "coverage",
        retained: "partial",
        records: records.length,
        trailingPartial: false,
        gaps: {
          kinds: [{ kind: "activity-pruned", count: 1 }],
          list: [{ kind: "activity-pruned", seq: records.length }],
        },
        activity: { runs: 1, prunedRuns: 1, events: 6, payloadTruncated: 1 },
      });
      if (!branches) return;
      const active = new Set<string>();
      const parents = new Map(entries.map(({ id, parentId }) => [id, parentId]));
      for (let id = entries.at(-1)!.id; id; id = parents.get(id)) active.add(id);
      const on = (seq: number) =>
        branches.activeSeqs.some(([from, to]: [number, number]) => from <= seq && seq <= to);
      expect(records.filter(({ seq }) => on(seq)).map(({ sourceId }) => sourceId)).toEqual(
        records.filter(({ sourceId }) => active.has(sourceId)).map(({ sourceId }) => sourceId),
      );
    });

    test("a record that cannot be read is a counted gap, and the records around it stay", async () => {
      const entries = runtime.history(brainPath);
      const whole = (await bothSurfaces()).download;
      entries.splice(5, 0, `{"token":"olive-tree-bed"`);
      write(entries);
      const { download, copy } = await bothSurfaces();
      expect(copy).toBe(download);
      const bodies = (text: string) =>
        text
          .split("\n")
          .filter((line) => line.startsWith('{"seq"'))
          .map((line) => line.replace(/^\{"seq":\d+,/, ""));
      expect(bodies(download)).toEqual(bodies(whole));
      expect(JSON.parse(download.trimEnd().split("\n").at(-1)!).gaps.kinds).toContainEqual({
        kind: "record-unsupported",
        count: 1,
      });
      withholdsAll(download);
    });

    test("a refusal says nothing of what it met, on either surface", async () => {
      const send = await app.as(app.owner);
      const turn = await app.bridgeOf(app.owner, { backendId: runtime.id });
      for (const [code, arrange] of [
        [
          "record-too-large",
          () =>
            write(runtime.oversized(brainPath, SECRETS.join(" ") + "o".repeat(16 * 1024 * 1024))),
        ],
        [
          "preparation-failed",
          () =>
            void (opening = async () => {
              throw new Error(`cannot open ${path}: ${SECRETS.join(" ")}`);
            }),
        ],
      ] as const) {
        arrange();
        const own = await app.prepared(send);
        expect(own).toMatchObject({ state: "refused", outcome: { code } });
        const file = await send(`${EXPORTS_PATH}/${own.id}/file`);
        expect(file.status).toBe(409);
        const answer = await turn.prepare();
        expect(answer).toMatchObject({ status: "refused", refusal: { code } });
        withholdsAll(JSON.stringify(own), await file.text(), JSON.stringify(answer));
      }
    });

    test("preparing, cancelling, downloading and copying open no connection", async () => {
      const spies = [
        spyOn(globalThis, "fetch"),
        spyOn(Socket.prototype, "connect"),
        spyOn(Bun, "connect"),
      ];
      const attempts = () => spies.map((spy) => spy.mock.calls.length);
      try {
        await bothSurfaces();
        // Both ends of a cancelled preparation: the owner's button and the agent's turn.
        const send = await app.as(app.owner);
        let begun = 0;
        opening = (signal) => {
          begun++;
          return new Promise((resolve) => signal.addEventListener("abort", () => resolve()));
        };
        const { id } = await json<SessionExportStatus>(await send(EXPORTS_PATH, "POST"));
        await until(() => begun === 1, "the owner's preparation");
        expect((await send(`${EXPORTS_PATH}/${id}`, "DELETE")).status).toBeLessThan(300);
        await until(() => app.stored(id)?.state !== "preparing", "the cancellation");
        const turn = await app.bridgeOf(app.owner, { backendId: runtime.id });
        const answer = turn.prepare();
        await until(() => begun === 2, "the agent's preparation");
        turn.abort.abort();
        expect(await answer).toMatchObject({ refusal: { code: "cancelled" } });
        expect(attempts()).toEqual([0, 0, 0]);
        // The watch would have seen one: a refused loopback port counts.
        await fetch("http://127.0.0.1:1/").catch(() => {});
        expect(attempts()[0]).toBe(1);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });
  });
