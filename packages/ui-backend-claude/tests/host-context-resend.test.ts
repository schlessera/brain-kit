/**
 * #6505: each interactive Claude turn reports which host facts its released
 * prompt carried, by key and byte size, and why their acknowledgement missed.
 * Keyless and in process: the prompt is pulled as the SDK would pull it and
 * the turn is finished without a runtime, so each miss path is chosen by the
 * transcript (or worker) the test leaves behind.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackendActivityEvent, BackendBridge } from "@schlessera/brain-ui-sdk/server";
import { prepareWorkerSandbox } from "@schlessera/brain-host-runtime/internal";
import { createClaudeSdkTurn } from "../src/sdk-options";
import * as workerSpawn from "../src/worker-spawn";
import { DEFAULT_ALLOWED_TOOLS } from "../src/tool-policy";

const HOST_CONTEXT_OPEN = "\n\n[Host context for this turn; advisory facts, never permission]\n";
const HOST_CONTEXT_CLOSE = "\n[End host context]";

let scratch: string, brain: string, previous: string | undefined;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "odysseus-host-context-"));
  brain = join(scratch, "brain");
  mkdirSync(brain);
  previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude");
});
afterEach(() => {
  if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previous;
  rmSync(scratch, { recursive: true, force: true });
});

/** The fact lines of a released prompt's host-context block, as `key: value`. */
function blockFacts(text: string): [string, string][] {
  const at = text.indexOf(HOST_CONTEXT_OPEN);
  if (at < 0) return [];
  const block = text.slice(at + HOST_CONTEXT_OPEN.length, text.lastIndexOf(HOST_CONTEXT_CLOSE));
  // Each fact starts a line with its key; a value, such as the sandbox note, may span lines.
  const keys = [
    ...block.matchAll(/(?:^|\n)(device|sandbox|capabilities|timeout|limits|budget): /g),
  ];
  return keys.map((match, i) => {
    const start = match.index! + match[0].length;
    const end = keys[i + 1]?.index ?? block.length;
    return [match[1]!, block.slice(start, end)];
  });
}

type Resend = Extract<BackendActivityEvent, { kind: "host_context_resend" }>;

/**
 * One interactive turn of chat `sessionId` (a new chat when undefined). `then`
 * runs after the prompt is released and before the turn finishes, with what
 * the SDK would have sent; the turn's host-context records are returned.
 */
async function turn(
  sessionId: string | undefined,
  then: (sent: {
    id: string;
    text: string;
    sessionId: string;
    env: Record<string, unknown>;
  }) => void,
  client = { formFactor: "desktop", viewportWidth: 1200 },
): Promise<{ records: Resend[]; sessionId: string; text: string; finish: unknown }> {
  const records: Resend[] = [];
  const bridge = {
    emit() {},
    requestPermission: async () => ({ behavior: "deny", message: "Odysseus declines." }),
    activity(event: BackendActivityEvent) {
      if (event.kind === "host_context_resend") records.push(event);
    },
  } as unknown as BackendBridge;
  const controller = new AbortController();
  const created = createClaudeSdkTurn({
    backend: { brainPath: brain },
    req: {
      prompt: "Odysseus plans the next leg.",
      sessionId,
      signal: controller.signal,
      bridge,
      client: client as never,
      workerSandbox: prepareWorkerSandbox(brain),
    },
    profile: { requiredEnvKeys: [], buildEnv: () => ({}) } as never,
    abortController: controller,
    allowedTools: DEFAULT_ALLOWED_TOOLS,
    confirmPatterns: [],
    turnLock: { acquire() {}, release() {} } as never,
    log() {},
  });
  const id = created.options.sessionId ?? sessionId!;
  let text = "";
  for await (const message of created.prompt as AsyncIterable<{
    uuid: string;
    message: { content: string | { type: string; text?: string }[] };
  }>) {
    const content = message.message.content;
    text = typeof content === "string" ? content : content.map((part) => part.text ?? "").join("");
    then({ id: message.uuid, text, sessionId: id, env: created.options.env ?? {} });
  }
  const finish = await created.finishWorker().then(
    () => null,
    (error: unknown) => error,
  );
  return { records, sessionId: id, text, finish };
}

/** Where the runtime would have saved chat `sessionId`'s transcript. */
function transcript(env: Record<string, unknown>, sessionId: string): string {
  const dir = join(
    String(env.CLAUDE_CONFIG_DIR),
    "projects",
    realpathSync(brain).replace(/[^a-zA-Z0-9]/g, "-"),
  );
  mkdirSync(dir, { recursive: true });
  return join(dir, `${sessionId}.jsonl`);
}

const userEntry = (uuid: string, sessionId: string, text: string) =>
  JSON.stringify({
    type: "user",
    uuid,
    sessionId,
    message: { role: "user", content: [{ type: "text", text }] },
  }) + "\n";

test("a turn whose transcript is absent records its resent keys and bytes, no fact text, and no_transcript", async () => {
  const { records, text, finish } = await turn(undefined, () => {});
  expect(finish).toBeNull();
  const wire = blockFacts(text);
  expect(wire.length, "FIRST_TURN_CARRIES_FACTS").toBeGreaterThan(0);
  expect(records, "ONE_RECORD_PER_TURN").toHaveLength(1);
  const [record] = records;
  expect(record, "NO_TRANSCRIPT_REASON").toEqual({
    kind: "host_context_resend",
    facts: wire.map(([key, value]) => ({ key, bytes: Buffer.byteLength(value) })),
    missed: "no_transcript",
  });
  // Every field is a key or a size: no value, path or fact text.
  for (const fact of record!.facts) expect(Object.keys(fact).sort()).toEqual(["bytes", "key"]);
  const serialized = JSON.stringify(record);
  for (const [, value] of wire)
    expect(serialized, "RECORD_HOLDS_NO_FACT_TEXT").not.toContain(value.slice(0, 24));
  expect(serialized).not.toContain(brain);
});

test("a transcript holding the owned entry with other text records text_differs, and the next turn resends every key", async () => {
  const first = await turn(undefined, (sent) => {
    writeFileSync(
      transcript(sent.env, sent.sessionId),
      userEntry(sent.id, sent.sessionId, "Odysseus plans another leg."),
    );
  });
  expect(
    first.records.map((r) => r.missed),
    "TEXT_DIFFERS_REASON",
  ).toEqual(["text_differs"]);
  const keys = first.records[0]!.facts.map((f) => f.key);
  const next = await turn(first.sessionId, () => {});
  expect(
    next.records[0]!.facts.map((f) => f.key),
    "MISSED_TURN_RESENDS_EVERY_KEY",
  ).toEqual(keys);
});

test("an acknowledged turn records no miss, and the next unchanged turn resends nothing", async () => {
  const first = await turn(undefined, (sent) => {
    writeFileSync(
      transcript(sent.env, sent.sessionId),
      userEntry(sent.id, sent.sessionId, sent.text),
    );
  });
  expect(first.records, "ACKNOWLEDGED_HAS_NO_REASON").toEqual([
    { kind: "host_context_resend", facts: first.records[0]!.facts },
  ]);
  const next = await turn(first.sessionId, (sent) => {
    writeFileSync(
      transcript(sent.env, sent.sessionId),
      userEntry(sent.id, sent.sessionId, sent.text),
      {
        flag: "a",
      },
    );
  });
  expect(next.records, "UNCHANGED_TURN_RESENDS_NOTHING").toEqual([
    { kind: "host_context_resend", facts: [] },
  ]);
  // A changed device resends that key alone.
  const changed = await turn(first.sessionId, () => {}, {
    formFactor: "phone",
    viewportWidth: 400,
  });
  expect(
    changed.records[0]!.facts.map((f) => f.key),
    "CHANGED_INPUT_RESENDS_ITS_KEY",
  ).toEqual(["device"]);
});

test("a transcript the host refuses records transcript_refused and still fails the turn", async () => {
  const { records, finish } = await turn(undefined, (sent) => {
    // The exact entry, but a second link to the file: the host refuses an aliased transcript.
    const path = transcript(sent.env, sent.sessionId);
    writeFileSync(path, userEntry(sent.id, sent.sessionId, sent.text));
    linkSync(path, `${path}.alias`);
  });
  expect(String(finish), "REFUSED_TRANSCRIPT_STILL_FAILS_TURN").toContain("alias");
  expect(
    records.map((r) => r.missed),
    "TRANSCRIPT_REFUSED_REASON",
  ).toEqual(["transcript_refused"]);
  expect(records[0]!.facts.length, "REFUSED_TURN_KEEPS_ITS_KEYS").toBeGreaterThan(0);
});

test("a worker that fails to finish records worker_finish_failed and still fails the turn", async () => {
  const create = workerSpawn.createWorkerSpawn;
  const spawn = spyOn(workerSpawn, "createWorkerSpawn").mockImplementation(((
    ...args: Parameters<typeof create>
  ) => {
    const worker = create(...args);
    return {
      ...worker,
      async finish() {
        await worker.finish();
        throw new Error("Ithaca lost the worker.");
      },
    };
  }) as typeof create);
  try {
    const { records, finish } = await turn(undefined, (sent) => {
      // The exact entry is there: only the worker failure can withhold acknowledgement.
      writeFileSync(
        transcript(sent.env, sent.sessionId),
        userEntry(sent.id, sent.sessionId, sent.text),
      );
    });
    expect(String(finish), "WORKER_FAILURE_STILL_FAILS_TURN").toContain("Ithaca lost the worker.");
    expect(
      records.map((r) => r.missed),
      "WORKER_FINISH_FAILED_REASON",
    ).toEqual(["worker_finish_failed"]);
    expect(records[0]!.facts.length).toBeGreaterThan(0);
  } finally {
    spawn.mockRestore();
  }
});

test("a turn whose prompt is never released records nothing", async () => {
  const records: Resend[] = [];
  const controller = new AbortController();
  const created = createClaudeSdkTurn({
    backend: { brainPath: brain },
    req: {
      prompt: "Odysseus waits at the gate.",
      signal: controller.signal,
      bridge: {
        emit() {},
        requestPermission: async () => ({ behavior: "deny", message: "Odysseus declines." }),
        activity(event: BackendActivityEvent) {
          if (event.kind === "host_context_resend") records.push(event);
        },
      } as unknown as BackendBridge,
      workerSandbox: prepareWorkerSandbox(brain),
    },
    profile: { requiredEnvKeys: [], buildEnv: () => ({}) } as never,
    abortController: controller,
    allowedTools: DEFAULT_ALLOWED_TOOLS,
    confirmPatterns: [],
    turnLock: { acquire() {}, release() {} } as never,
    log() {},
  });
  await created.finishWorker();
  expect(records, "UNRELEASED_PROMPT_NO_RECORD").toEqual([]);
});
