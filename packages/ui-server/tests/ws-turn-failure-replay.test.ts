import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ServerMessage,
  SessionHistoryMessage,
  TurnFailure,
} from "@schlessera/brain-ui-sdk/protocol";
import { buildSessionHistory } from "../../ui-backend-claude/src/history";
import { normalizeMessages } from "../../ui-backend-pi/src/history";
import { makeFakeBackend } from "./helpers/fake-backend";
import {
  addClient,
  closeDb,
  getDb,
  handleClientMessage,
  removeDbFile,
  resetForTests,
  setBackendsForTests,
  testHost,
  useTestDb,
} from "./helpers/test-host";
import type { WSContext } from "../src/ws/clients";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";
import { FailureReplay } from "../src/ws/turn-failures";
import { until } from "../../../tests/helpers/until";

const TEST_DB = `/tmp/brain-ui-failure-replay-${process.pid}.db`;
let brainPath: string;
beforeEach(() => {
  brainPath = mkdtempSync(join(tmpdir(), "odysseus-failure-replay-"));
  resetForTests();
  closeDb();
  removeDbFile(TEST_DB);
  useTestDb(TEST_DB);
});
afterEach(() => {
  resetForTests();
  closeDb();
  removeDbFile(TEST_DB);
  rmSync(brainPath, { recursive: true, force: true });
});

/** Replay without the host-proven turn ids (#964), which these failure assertions are not about. */
function unlinked(messages: SessionHistoryMessage[]): SessionHistoryMessage[] {
  return messages.map(({ turnId: _turnId, ...message }) => message);
}

async function settled(complete: () => boolean) {
  await until(() => complete() && !testHost().coordinator.isTurnActive(), "turn to settle", 1_000);
}

/**
 * Real backend history normalizers, with only their transcript transport replaced. With `nativeIds` each transcript
 * entry has its runtime's id, as Claude's `uuid` and pi's entry `id` are (#5612 item 91).
 */
function harness(id: "claude" | "pi", options: { nativeIds?: boolean } = {}) {
  const raw: any[] = [];
  /** pi's entry ids, beside the messages in `raw`. */
  const ids: (string | undefined)[] = [];
  let entries = 0;
  const entryId = () => `odysseus-entry-${++entries}`;
  const append = (entry: any) => {
    if (options.nativeIds) {
      if (id === "claude") entry.uuid = entryId();
      else ids[raw.length] = entryId();
    }
    raw.push(entry);
  };
  const frames: ServerMessage[] = [];
  const ws: WSContext = { send: (data) => frames.push(JSON.parse(data)) };
  let failure: TurnFailure | undefined;
  let turns = 0;
  let persist = true;
  let historyHold: Promise<void> | undefined;
  let endHold: Promise<void> | undefined;
  let reads = 0;
  const bridges: BackendBridge[] = [];
  let lateFailure: TurnFailure | undefined;
  /** The text the transcript keeps for the next failure, when it is not the live failure's own. */
  let transcriptText: string | undefined;
  const backend = makeFakeBackend({
    id,
    async startTurn(req) {
      turns++;
      bridges.push(req.bridge);
      req.bridge.emit({ type: "session_info", sessionId: "s1", isNew: turns === 1 });
      if (persist && id === "claude") {
        append({ type: "user", message: { content: req.prompt } });
        append({
          type: "assistant",
          message: { model: "fixture", content: [{ type: "text", text: "Partial answer." }] },
        });
        append({
          type: "assistant",
          message: {
            model: failure ? "<synthetic>" : "fixture",
            content: [{ type: "text", text: transcriptText ?? failure?.message ?? " Success." }],
          },
        });
      } else if (persist) {
        append({ role: "user", content: req.prompt });
        // pi retains each assistant step; Claude folds them into one message.
        append({ role: "assistant", content: [{ type: "text", text: "Partial answer." }] });
        append({
          role: "assistant",
          content: [{ type: "text", text: failure ? "" : "Success." }],
          stopReason: failure ? "error" : "stop",
          errorMessage: transcriptText ?? failure?.message,
        });
      }
      req.bridge.emit({ type: "text_delta", text: "Partial answer." });
      if (lateFailure && turns > 1)
        bridges[0]!.emit({
          type: "result",
          sessionId: "s1",
          numTurns: 1,
          durationMs: 1,
          isError: true,
          outcome: "error",
          failure: lateFailure,
        });
      req.bridge.emit({
        type: "result",
        sessionId: "s1",
        numTurns: 1,
        durationMs: 1,
        isError: !!failure,
        outcome: failure ? "error" : "success",
        ...(failure ? { failure } : {}),
      });
      // A backend may still be settling after its result: the turn ends later.
      await endHold;
    },
    async getHistory() {
      reads++;
      const hold = historyHold;
      historyHold = undefined;
      await hold;
      return id === "claude"
        ? buildSessionHistory("s1", async () => raw, brainPath)
        : normalizeMessages(raw, ids);
    },
  });
  setBackendsForTests([backend], id);
  addClient(ws);
  return {
    raw,
    frames,
    backend,
    get reads() {
      return reads;
    },
    withholdTranscript() {
      persist = false;
    },
    emitLateFailure(next: TurnFailure) {
      lateFailure = next;
    },
    keepTranscriptText(text: string | undefined) {
      transcriptText = text;
    },
    /** The last `count` entries as a new branch writes them: the same words, each under a new id. */
    rebranch(count: number) {
      for (let index = raw.length - count; index < raw.length; index++)
        if (id === "claude") raw[index] = { ...raw[index], uuid: entryId() };
        else ids[index] = entryId();
    },
    /** The failed answer's last entry written again in `text`, as a new entry. */
    rewriteFailure(text: string) {
      const index = raw.length - 1;
      if (id === "claude")
        raw[index] = {
          ...raw[index],
          uuid: entryId(),
          message: { ...raw[index].message, content: [{ type: "text", text }] },
        };
      else {
        raw[index] = { ...raw[index], errorMessage: text };
        ids[index] = entryId();
      }
    },
    holdEnd() {
      let release!: () => void;
      endHold = new Promise<void>((resolve) => {
        release = () => {
          endHold = undefined;
          resolve();
        };
      });
      return release;
    },
    holdHistory() {
      let release!: () => void;
      historyHold = new Promise<void>((resolve) => {
        release = () => {
          historyHold = undefined;
          resolve();
        };
      });
      return release;
    },
    async send(next?: TurnFailure) {
      failure = next;
      const expected = frames.filter((frame) => frame.type === "result").length + 1;
      await handleClientMessage(ws, {
        type: "chat_message",
        text: "yes",
        attachments: [],
        ...(turns || raw.length ? { sessionId: "s1" } : {}),
      });
      await settled(() => frames.filter((frame) => frame.type === "result").length >= expected);
    },
    async replay() {
      return testHost().prepareHistory("s1", await backend.getHistory("s1"));
    },
  };
}

for (const id of ["claude", "pi"] as const)
  describe(`${id}: live failure survives host replay`, () => {
    test("preserves class, status, message and auth action on the terminal assistant", async () => {
      const h = harness(id);
      const live: TurnFailure = {
        errorClass: "invalid_request",
        status: 400,
        message: "API Error: 400 The provider rejected this request.",
      };
      await h.send(live);
      const terminal = h.frames.find((frame) => frame.type === "result");
      expect(terminal?.type === "result" && terminal.failure).toEqual(live);
      const replay = await h.replay();
      expect(replay.filter((message) => message.role === "assistant").length).toBeGreaterThan(0);
      expect(replay.at(-1)?.failure?.errorClass).toBe("invalid_request");
      expect(replay.at(-1)?.failure).toEqual(live);
      expect(replay.some((message) => message.content.includes("Partial answer."))).toBe(true);

      const auth: TurnFailure = {
        errorClass: "billing_error",
        status: 402,
        message: "API Error: 402 Account access is restricted.",
        authAction: "check_account",
      };
      await h.send(auth);
      expect((await h.replay()).at(-1)?.failure).toEqual(auth);
    });

    test("identical prompts and failure texts retain distinct failures through a later success", async () => {
      const h = harness(id);
      const text = "API Error: 400 Request refused.";
      const first: TurnFailure = { errorClass: "invalid_request", status: 400, message: text };
      const second: TurnFailure = { errorClass: "model_not_found", status: 400, message: text };
      await h.send(first);
      await h.send(second);
      await h.send();
      const replay = await h.replay();
      expect(
        replay.filter((message) => message.role === "user").map((message) => message.content),
      ).toEqual(["yes", "yes", "yes"]);
      expect(
        replay.filter((message) => message.failure).map((message) => message.failure?.errorClass),
      ).toEqual(["invalid_request", "model_not_found"]);
      expect(replay.filter((message) => message.failure).map((message) => message.failure)).toEqual(
        [first, second],
      );
      expect(replay.at(-1)?.failure).toBeUndefined();
    });

    test("observed retry and reset metadata stays per failure after database reopen and later success", async () => {
      const h = harness(id);
      const text = "API Error: 429 Rate limited.";
      const first: TurnFailure = {
        errorClass: "rate_limit",
        status: 429,
        message: text,
        attempts: 2,
        ...(id === "claude" ? { resetsAt: 1_790_848_800_000 } : {}),
      };
      const second: TurnFailure = {
        ...first,
        attempts: 4,
        ...(id === "claude" ? { resetsAt: 1_790_852_400_000 } : {}),
      };
      await h.send(first);
      await h.send(second);
      await h.send();
      expect(
        h.frames
          .filter((frame) => frame.type === "result")
          .map((frame) => frame.type === "result" && frame.failure),
      ).toEqual([first, second, undefined]);
      const rows = getDb().query("SELECT failure_json FROM turn_failures ORDER BY rowid").all() as {
        failure_json: string;
      }[];
      expect(rows.map((row) => JSON.parse(row.failure_json))).toEqual([first, second]);
      resetForTests();
      closeDb();
      useTestDb(TEST_DB);
      setBackendsForTests([h.backend], id);
      const replay = await h.replay();
      expect(replay.filter((message) => message.failure).map((message) => message.failure)).toEqual(
        [first, second],
      );
      expect(replay.at(-1)?.failure).toBeUndefined();
      if (id === "pi")
        expect(replay.every((message) => message.failure?.resetsAt === undefined)).toBe(true);
      // Losing the host observations restores the backend's unknown metadata, not a guess.
      getDb().exec("DELETE FROM turn_failures");
      const unrecorded = await h.replay();
      expect(unrecorded.filter((message) => message.failure).length).toBe(2);
      expect(
        unrecorded.every(
          (message) =>
            message.failure?.attempts === undefined && message.failure?.resetsAt === undefined,
        ),
      ).toBe(true);
    });

    test("unrecorded legacy failures are unchanged and do not shift the new assistant position", async () => {
      const h = harness(id);
      // Same text as the new failure, from a turn this host never saw.
      const text = "API Error: 400 Request refused.";
      if (id === "claude")
        h.raw.push(
          { type: "user", message: { content: "legacy" } },
          {
            type: "assistant",
            message: { model: "<synthetic>", content: [{ type: "text", text }] },
          },
        );
      else
        h.raw.push(
          { role: "user", content: "legacy" },
          { role: "assistant", content: [], stopReason: "error", errorMessage: text },
        );
      const old = await h.backend.getHistory("s1");
      expect(old.at(-1)?.failure?.message).toBe(text);
      expect(testHost().prepareHistory("s1", old)).toEqual(old);
      await h.send({ errorClass: "model_not_found", status: 400, message: text });
      const replay = await h.replay();
      expect(replay[1]?.failure).toEqual(old[1]?.failure);
      expect(replay.at(-1)?.failure?.errorClass).toBe("model_not_found");
    });

    // #5612 F1 fix round, O2: replay reads a failure's text alone, so a failure the live turn kept as the provider's
    // while its text is a relay refusal's (an identity already spent or carried upstream, or a provider that words its
    // error as the relay does) would replay as the host's refusal. Its recorded live failure is kept for replay; a
    // turn with no record still replays the text alone.
    test("a provider failure in a relay refusal's words replays as the live turn classified it, and as the host's only without a record", async () => {
      const h = harness(id);
      const name = `brain-refusal-${"3c".repeat(16)}`;
      const text =
        id === "claude"
          ? `Failed to authenticate. API Error: 401 Inference request refused (${name})`
          : `401 Inference request refused (${name})`;
      const live: TurnFailure = { errorClass: "authentication_failed", status: 401, message: text };
      await h.send(live);
      expect(
        getDb().query("SELECT COUNT(*) AS n FROM turn_failures").get(),
        "PROVIDER_CLASS_IN_RELAY_WORDS_RECORDED",
      ).toEqual({ n: 1 });
      expect(
        (await h.replay()).at(-1)?.failure,
        "PROVIDER_CLASS_IN_RELAY_WORDS_REPLAYS_AS_LIVE",
      ).toEqual(live);
      getDb().exec("DELETE FROM turn_failures");
      expect(
        (await h.replay()).at(-1)?.failure,
        "UNRECORDED_RELAY_WORDS_REPLAY_AS_THE_HOSTS_REFUSAL",
      ).toEqual({
        errorClass: "host_refused",
        status: 401,
        message: "The host refused this model request.",
      });
    });

    // The record keeps the live failure only for the answer its text replays: a live failure in other words never
    // relabels a relay refusal's text the transcript kept for another failure.
    test("a live failure in other words never relabels a relay refusal the transcript kept", async () => {
      const h = harness(id);
      const name = `brain-refusal-${"6e".repeat(16)}`;
      h.keepTranscriptText(
        id === "claude"
          ? `Failed to authenticate. API Error: 403 Inference request refused (${name})`
          : `403 Inference request refused (${name})`,
      );
      await h.send({ errorClass: "server_error", message: "The host ended this turn." });
      expect((await h.replay()).at(-1)?.failure, "RECORD_NEVER_RELABELS_ANOTHER_FAILURE").toEqual({
        errorClass: "host_refused",
        status: 403,
        message: "The host refused this model request.",
      });
    });

    // #5612 item 86: a failure the live turn bound to its relay as the host's refusal keeps the runtime's other words in
    // the transcript: a stop it reports as a lost connection, a refusal it rewords and names only by its request
    // identifier, or a refusal whose cause the text does not keep. The host's record of the live classification,
    // keyed to that answer, replays it as the live turn showed it, without touching provider history; with no record,
    // replay reads the text alone.
    const UNCONFIRMED =
      "The host refused this model request. This chat holds Google results the owner has not confirmed this model provider may receive, so nothing was sent; confirm on Brain's warning in a typed conversation, or continue in a new chat. If a typed conversation shows no warning, the results may come from an account no confirmation can cover, so continue in a new chat.";
    const STOPPED =
      "The host refused this model request (the turn's network byte limit was reached).";
    const hostBound: { case: string; text: string; live: TurnFailure; unrecorded: TurnFailure }[] =
      [
        {
          case: "a refusal whose cause its text does not keep",
          text:
            id === "claude"
              ? `Failed to authenticate. API Error: 403 Inference network admission refused (brain-refusal-${"4d".repeat(16)})`
              : `403 Inference network admission refused (brain-refusal-${"4d".repeat(16)})`,
          live: { errorClass: "host_refused", status: 403, message: UNCONFIRMED },
          unrecorded: {
            errorClass: "host_refused",
            status: 403,
            message: "The host refused this model request.",
          },
        },
        ...(id === "claude"
          ? [
              {
                case: "the relay's stop, reported as a lost connection",
                text: "API Error: Connection to the API was lost (ECONNRESET). This is usually temporary \u2014 try again.",
                live: { errorClass: "host_refused", message: STOPPED },
                unrecorded: {
                  errorClass: "unknown",
                  message:
                    "API Error: Connection to the API was lost (ECONNRESET). This is usually temporary \u2014 try again.",
                },
              },
              {
                case: "a refusal the runtime reworded and named by its request identifier",
                text: "Your apiKeyHelper script is failing \u00b7 This usually means you need to re-authenticate with your provider \u00b7 Run /status to see the script's error output",
                live: { errorClass: "host_refused", status: 403, message: UNCONFIRMED },
                unrecorded: {
                  errorClass: "unknown",
                  message:
                    "Your apiKeyHelper script is failing \u00b7 This usually means you need to re-authenticate with your provider \u00b7 Run /status to see the script's error output",
                },
              },
            ]
          : [
              {
                case: "the relay's stop, reported as a closed socket",
                text: "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
                live: { errorClass: "host_refused", message: STOPPED },
                unrecorded: {
                  errorClass: "unknown",
                  message:
                    "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
                },
              },
            ]),
      ];
    for (const bound of hostBound)
      test(`a failure the live turn bound to its relay replays as it showed it: ${bound.case}`, async () => {
        const h = harness(id);
        h.keepTranscriptText(bound.text);
        await h.send(bound.live);
        expect(
          getDb().query("SELECT COUNT(*) AS n FROM turn_failures").get(),
          `HOST_BOUND_FAILURE_RECORDED ${bound.case}`,
        ).toEqual({ n: 1 });
        expect(
          (await h.replay()).at(-1)?.failure,
          `HOST_BOUND_FAILURE_REPLAYS_AS_LIVE ${bound.case}`,
        ).toEqual(bound.live);
        getDb().exec("DELETE FROM turn_failures");
        expect(
          (await h.replay()).at(-1)?.failure,
          `UNRECORDED_HOST_BOUND_FAILURE_REPLAYS_ITS_TEXT ${bound.case}`,
        ).toEqual(bound.unrecorded);
      });

    /** The words each runtime reports a broken stream in, which replay reads as an unknown failure. */
    const LOST =
      id === "claude"
        ? "API Error: Connection to the API was lost (ECONNRESET). This is usually temporary \u2014 try again."
        : "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
    // #5612 item 91: a record is keyed to the native entry that ended its answer, where the transcript names one, so an
    // answer a new branch writes in the same words at the same position keeps no record of the old one.
    test("a rebranch that repeats a host-bound failure's words keeps no record of the old answer", async () => {
      const h = harness(id, { nativeIds: true });
      h.keepTranscriptText(LOST);
      await h.send({ errorClass: "host_refused", message: STOPPED });
      const replayed = await h.replay();
      expect(replayed.at(-1)?.failure, "NATIVE_KEYED_RECORD_REPLAYS_AS_LIVE").toEqual({
        errorClass: "host_refused",
        message: STOPPED,
      });
      expect(JSON.stringify(replayed), "NATIVE_IDENTITY_NEVER_SERIALIZED").not.toContain(
        "odysseus-entry-",
      );
      // The prompt is asked again on a new branch and its stream breaks upstream: the same words, as new entries.
      h.rebranch(3);
      expect(
        (await h.replay()).at(-1)?.failure,
        "REBRANCH_KEEPS_NO_RECORD_OF_THE_OLD_ANSWER",
      ).toEqual({
        errorClass: "unknown",
        message: LOST,
      });
    });

    test("an answer rewritten in the same normalized words keeps no record of the old one", async () => {
      const h = harness(id, { nativeIds: true });
      const refusal = (status: number, name: string) =>
        id === "claude"
          ? `Failed to authenticate. API Error: ${status} Inference request refused (brain-refusal-${name.repeat(16)})`
          : `${status} Inference request refused (brain-refusal-${name.repeat(16)})`;
      const live: TurnFailure = {
        errorClass: "authentication_failed",
        status: 401,
        message: refusal(401, "7f"),
      };
      await h.send(live);
      expect((await h.replay()).at(-1)?.failure, "RECORD_ON_ITS_OWN_ANSWER").toEqual(live);
      // Another refusal, at another status, in its place: replay shows both in the same reviewed words.
      h.rewriteFailure(refusal(403, "8e"));
      expect((await h.replay()).at(-1)?.failure, "REWRITTEN_ANSWER_KEEPS_NO_RECORD").toEqual({
        errorClass: "host_refused",
        status: 403,
        message: "The host refused this model request.",
      });
    });

    // A record written before answers carried their entry's id names none: it keeps the position and words key.
    test("a record that names no entry keeps its position and words key", async () => {
      const h = harness(id);
      h.keepTranscriptText(LOST);
      await h.send({ errorClass: "host_refused", message: STOPPED });
      h.rebranch(1);
      expect((await h.replay()).at(-1)?.failure, "UNNAMED_RECORD_KEEPS_TODAYS_KEY").toEqual({
        errorClass: "host_refused",
        message: STOPPED,
      });
    });

    test("a live host refusal never relabels a failure the transcript keeps in another class", async () => {
      const h = harness(id);
      const text =
        id === "claude"
          ? "Failed to authenticate. API Error: 401 The bearer token was not accepted."
          : "401 The bearer token was not accepted.";
      h.keepTranscriptText(text);
      await h.send({ errorClass: "host_refused", message: STOPPED });
      expect(
        (await h.replay()).at(-1)?.failure,
        "HOST_REFUSAL_NEVER_RELABELS_ANOTHER_CLASS",
      ).toEqual({ errorClass: "authentication_failed", status: 401, message: text });
    });

    // #5612 item 86: a record that exists but cannot be read, or the session's records as a whole, may hold the live
    // turn's provider classification, so replay never claims the host refused from the text alone; a later read that
    // succeeds shows the record again.
    test("a failure record that cannot be read replays no host refusal, and the record once it reads", async () => {
      const h = harness(id);
      const name = `brain-refusal-${"5b".repeat(16)}`;
      const text =
        id === "claude"
          ? `Failed to authenticate. API Error: 401 Inference request refused (${name})`
          : `401 Inference request refused (${name})`;
      const live: TurnFailure = { errorClass: "authentication_failed", status: 401, message: text };
      await h.send(live);
      const unread: TurnFailure = {
        errorClass: "unknown",
        status: 401,
        message: "The model call failed.",
      };
      const { failure_json: recorded } = getDb()
        .query("SELECT failure_json FROM turn_failures")
        .get() as { failure_json: string };
      getDb().query("UPDATE turn_failures SET failure_json = ?").run("{not json");
      expect(
        (await h.replay()).at(-1)?.failure,
        "MALFORMED_RECORD_REPLAYS_NO_HOST_REFUSAL",
      ).toEqual(unread);
      getDb().query("UPDATE turn_failures SET failure_json = ?").run('{"errorClass":42}');
      expect((await h.replay()).at(-1)?.failure, "INVALID_RECORD_REPLAYS_NO_HOST_REFUSAL").toEqual(
        unread,
      );
      getDb().query("UPDATE turn_failures SET failure_json = ?").run(recorded);
      expect((await h.replay()).at(-1)?.failure, "REPAIRED_RECORD_REPLAYS_AS_LIVE").toEqual(live);
      getDb().exec("ALTER TABLE turn_failures RENAME TO turn_failures_unreadable");
      expect(
        (await h.replay()).at(-1)?.failure,
        "UNREADABLE_RECORDS_REPLAY_NO_HOST_REFUSAL",
      ).toEqual(unread);
      getDb().exec("ALTER TABLE turn_failures_unreadable RENAME TO turn_failures");
      expect((await h.replay()).at(-1)?.failure, "READABLE_AGAIN_REPLAYS_AS_LIVE").toEqual(live);
      // A failure the text does not read as the host's replays as the text says, record or none.
      const other = "API Error: 400 The provider rejected this request.";
      await h.send({ errorClass: "invalid_request", status: 400, message: other });
      const before = (await h.replay()).at(-1)?.failure;
      getDb().exec("DELETE FROM turn_failures");
      const fromText = (await h.replay()).at(-1)?.failure;
      expect(before, "RECORDED_OTHER_FAILURE_REPLAYS_AS_LIVE").toEqual({
        errorClass: "invalid_request",
        status: 400,
        message: other,
      });
      await h.send({ errorClass: "invalid_request", status: 400, message: other });
      getDb().query("UPDATE turn_failures SET failure_json = ?").run("{not json");
      expect(
        (await h.replay()).at(-1)?.failure,
        "MALFORMED_RECORD_KEEPS_ANOTHER_FAILURES_TEXT",
      ).toEqual(fromText);
    });

    // #5612 item 87: a record is joined only to the answer at its position in the transcript it was made for; an edit
    // up to that answer detaches it.
    test("a transcript edited where a failure was recorded replays that failure from its text alone", async () => {
      const h = harness(id);
      const name = `brain-refusal-${"2a".repeat(16)}`;
      const text =
        id === "claude"
          ? `Failed to authenticate. API Error: 401 Inference request refused (${name})`
          : `401 Inference request refused (${name})`;
      await h.send({ errorClass: "authentication_failed", status: 401, message: text });
      expect((await h.replay()).at(-1)?.failure?.errorClass, "RECORD_JOINED_BEFORE_THE_EDIT").toBe(
        "authentication_failed",
      );
      if (id === "claude") h.raw[1].message.content[0].text = "An edited partial answer.";
      else h.raw[1].content[0].text = "An edited partial answer.";
      expect((await h.replay()).at(-1)?.failure, "RECORD_DETACHED_BY_AN_EDITED_TRANSCRIPT").toEqual(
        {
          errorClass: "host_refused",
          status: 401,
          message: "The host refused this model request.",
        },
      );
    });

    test("recorded metadata is durable across a new host and database connection", async () => {
      const h = harness(id);
      const live: TurnFailure = {
        errorClass: "invalid_request",
        status: 400,
        message: "API Error: 400 Request refused.",
      };
      await h.send(live);
      // Reopen the durable database and rebuild the host, as a server restart does.
      resetForTests();
      closeDb();
      useTestDb(TEST_DB);
      setBackendsForTests([h.backend], id);
      expect((await h.replay()).at(-1)?.failure?.errorClass).toBe("invalid_request");
      expect((await h.replay()).at(-1)?.failure).toEqual(live);
    });

    test("a failed turn with no new stored answer cannot relabel an unrecorded identical failure", async () => {
      const h = harness(id);
      const first: TurnFailure = {
        errorClass: "invalid_request",
        status: 400,
        message: "API Error: 400 Request refused.",
      };
      await h.send(first);
      expect(getDb().query("SELECT COUNT(*) AS n FROM turn_failures").get()).toEqual({ n: 1 });
      getDb().exec("DELETE FROM turn_failures");
      const fallback = await h.backend.getHistory("s1");
      expect(fallback.at(-1)?.failure).toBeDefined();
      h.withholdTranscript();
      await h.send({ ...first, errorClass: "model_not_found" });
      const replay = await h.replay();
      expect(replay.filter((message) => message.failure)).toHaveLength(1);
      expect(replay.at(-1)?.failure?.errorClass).toBe(fallback.at(-1)?.failure?.errorClass);
      expect(replay.at(-1)?.failure).toEqual(fallback.at(-1)?.failure);
      expect(getDb().query("SELECT COUNT(*) AS n FROM turn_failures").get()).toEqual({ n: 0 });
    });

    test("a changed transcript prefix and another session keep the backend fallback", async () => {
      const h = harness(id);
      const live: TurnFailure = {
        errorClass: "model_not_found",
        status: 400,
        message: "API Error: 400 Request refused.",
      };
      await h.send(live);
      const original = await h.backend.getHistory("s1");
      expect(original.at(-1)?.failure).toBeDefined();
      expect(testHost().prepareHistory("s2", original)).toEqual(original);
      if (id === "claude") h.raw[0].message.content = "Changed earlier prompt.";
      else h.raw[0].content = "Changed earlier prompt.";
      const changed = await h.backend.getHistory("s1");
      expect(testHost().prepareHistory("s1", changed)).toEqual(changed);
    });

    test("unreadable saved metadata falls back without losing history", async () => {
      const h = harness(id);
      await h.send({
        errorClass: "invalid_request",
        status: 400,
        message: "API Error: 400 Request refused.",
      });
      const original = await h.backend.getHistory("s1");
      getDb()
        .prepare("UPDATE turn_failures SET failure_json = ?")
        .run('{"errorClass":42,"message":"wrong"}');
      expect(unlinked(testHost().prepareHistory("s1", original))).toEqual(original);
      getDb().prepare("UPDATE turn_failures SET failure_json = ?").run("invalid JSON");
      expect(unlinked(testHost().prepareHistory("s1", original))).toEqual(original);
      getDb()
        .prepare("UPDATE turn_failures SET failure_json = ?")
        .run(JSON.stringify({ errorClass: "model_not_found", message: "Different failure." }));
      expect(unlinked(testHost().prepareHistory("s1", original))).toEqual(original);
    });

    test("unreadable recorded observations are dropped without losing the replayed failure", async () => {
      const h = harness(id);
      const failure: TurnFailure = {
        errorClass: "model_not_found",
        message: "API Error: 400 Request refused.",
        attempts: 2,
      };
      await h.send(failure);
      getDb()
        .prepare("UPDATE turn_failures SET failure_json = ?")
        .run(JSON.stringify({ ...failure, attempts: "two", resetsAt: -1 }));
      expect((await h.replay()).at(-1)?.failure).toEqual({
        errorClass: failure.errorClass,
        message: failure.message,
      });
    });

    test("unobserved status and auth action stay absent even when fallback infers a status", async () => {
      const h = harness(id);
      const live: TurnFailure = {
        errorClass: "invalid_request",
        message: "API Error: 400 Request refused.",
      };
      await h.send(live);
      expect((await h.replay()).at(-1)?.failure).toEqual(live);
      expect((await h.replay()).at(-1)?.failure?.status).toBeUndefined();
      expect((await h.replay()).at(-1)?.failure?.authAction).toBeUndefined();
    });

    test("local command assistants do not shift the backend failure positions", async () => {
      const h = harness(id);
      const first: TurnFailure = {
        errorClass: "invalid_request",
        status: 400,
        message: "API Error: 400 Request refused.",
      };
      const second: TurnFailure = { ...first, errorClass: "model_not_found" };
      await h.send(first);
      expect(
        await testHost().catalog.recordLocalExchange?.(
          "s1",
          {
            id: "local-stats",
            command: "stats",
            prompt: "Stats",
            context: "Documents: 3",
            answer: [
              { kind: "tiles", source: "corpus", tiles: [{ label: "Documents", value: "3" }] },
            ],
          },
          false,
        ),
      ).toBe(true);
      await h.send(second);
      const replay = await h.replay();
      expect(replay.filter((message) => message.localAnswer)).toHaveLength(1);
      expect(replay.find((message) => message.localAnswer)?.failure).toBeUndefined();
      expect(replay.filter((message) => message.failure).map((message) => message.failure)).toEqual(
        [first, second],
      );
    });

    test("an unreadable terminal transcript keeps the live frame and backend fallback", async () => {
      const h = harness(id);
      const read = h.backend.getHistory;
      h.backend.getHistory = async () => {
        throw new Error("Fixture transcript unavailable");
      };
      const live: TurnFailure = {
        errorClass: "invalid_request",
        status: 400,
        message: "API Error: 400 Request refused.",
      };
      await h.send(live);
      h.backend.getHistory = read;
      expect(h.frames.find((frame) => frame.type === "result")?.type).toBe("result");
      const fallback = await read("s1");
      expect(fallback.at(-1)?.failure).toBeDefined();
      expect(unlinked(await h.replay())).toEqual(fallback);
      expect(getDb().query("SELECT COUNT(*) AS n FROM turn_failures").get()).toEqual({ n: 0 });
    });

    test("an unavailable metadata store does not drop the live frame or history", async () => {
      const h = harness(id);
      getDb().exec("DROP TABLE turn_failures");
      const live: TurnFailure = {
        errorClass: "invalid_request",
        status: 400,
        message: "API Error: 400 Request refused.",
      };
      await h.send(live);
      const terminal = h.frames.find((frame) => frame.type === "result");
      expect(terminal?.type === "result" && terminal.failure).toEqual(live);
      const fallback = await h.backend.getHistory("s1");
      expect(fallback.at(-1)?.failure).toBeDefined();
      expect(unlinked(await h.replay())).toEqual(fallback);
    });

    test("a closed successful turn's late failure cannot label a later failed assistant", async () => {
      const h = harness(id);
      await h.send();
      const live: TurnFailure = {
        errorClass: "model_not_found",
        status: 400,
        message: "API Error: 400 Request refused.",
      };
      h.emitLateFailure({ ...live, errorClass: "invalid_request" });
      await h.send(live);
      const replay = await h.replay();
      expect(replay.filter((message) => message.failure)).toHaveLength(1);
      expect(replay.at(-1)?.failure?.errorClass).toBe("model_not_found");
      expect(replay.at(-1)?.failure).toEqual(live);
    });

    test("a reconnect during the terminal history write waits for the observed classification", async () => {
      const h = harness(id);
      const live: TurnFailure = {
        errorClass: "invalid_request",
        status: 400,
        message: "API Error: 400 Request refused.",
      };
      const release = h.holdHistory();
      const sending = h.send(live);
      try {
        await until(() => h.reads > 0, "terminal history read to start", 1_000);
        expect(h.frames.filter((frame) => frame.type === "result")).toHaveLength(1);
        expect(h.reads).toBe(1);
        const frames: ServerMessage[] = [];
        const loading = handleClientMessage(
          { send: (data) => frames.push(JSON.parse(data)) },
          { type: "session_resume", sessionId: "s1" },
        );
        await Bun.sleep(10);
        expect(frames.some((frame) => frame.type === "session_history")).toBe(false);
        release();
        await sending;
        await loading;
        const replay = frames.find((frame) => frame.type === "session_history");
        expect(
          replay?.type === "session_history" && replay.messages.at(-1)?.failure?.errorClass,
        ).toBe("invalid_request");
        expect(replay?.type === "session_history" && replay.messages.at(-1)?.failure).toEqual(live);
      } finally {
        release();
        await sending;
      }
    });

    test("a resume between a turn's result and its end waits for the turn's boundary", async () => {
      const h = harness(id);
      const release = h.holdEnd();
      const sending = h.send();
      try {
        await until(() => h.frames.some((frame) => frame.type === "result"), "result frame", 1_000);
        // Servers stamp the turn id on every frame (protocol.ts, RESERVED).
        const result = h.frames.find(
          (frame): frame is Extract<ServerMessage, { type: "result" }> & { turnId?: string } =>
            frame.type === "result",
        );
        expect(result?.turnId).toBeString();
        // A client reads the history again on the result, as a started
        // follow-up carrying composer originals does (#3155).
        const frames: ServerMessage[] = [];
        const loading = handleClientMessage(
          { send: (data) => frames.push(JSON.parse(data)) },
          { type: "session_resume", sessionId: "s1" },
        );
        // attempt-loop: bounded negative-hold probe while turn end is held before release()
        for (let i = 0; i < 20 && !frames.some((frame) => frame.type === "session_history"); i++)
          await Bun.sleep(5);
        release();
        await sending;
        await loading;
        const replay = frames.find((frame) => frame.type === "session_history");
        expect(
          replay?.type === "session_history" && replay.messages.at(-1)?.turnId,
          "the answer carries its turn",
        ).toBe(result?.turnId);
      } finally {
        release();
        await sending;
      }
    });
  });

// #5612 item 87: a failure record's write that is not stored, whether its result says so at once or later, or that
// fails, leaves the turn's replay unconfirmed; only a stored write confirms it.
describe("a failure record's write", () => {
  const failure: TurnFailure = { errorClass: "server_error", message: "The model call failed." };
  const outcomes = {
    stored: () => true,
    "not stored": () => false,
    "not stored, later": () => Promise.resolve(false),
    "failed, later": () => Promise.reject(new Error("The catalog could not write.")),
  } as const;
  for (const [outcome, write] of Object.entries(outcomes))
    test(`${outcome}: the turn's replay is confirmed only when the record is stored`, async () => {
      let reads = 0;
      const written: TurnFailure[] = [];
      const replay = new FailureReplay(
        {
          recordTurnFailure(
            _sessionId: string,
            _backendId: string,
            record: { failure: TurnFailure },
          ) {
            written.push(record.failure);
            return write();
          },
        } as unknown as ConstructorParameters<typeof FailureReplay>[0],
        { emit() {} } as unknown as ConstructorParameters<typeof FailureReplay>[1],
      );
      const backend = {
        id: "claude",
        async getHistory() {
          return ++reads === 1
            ? []
            : ([
                { role: "user", content: "Odysseus counts the ships.", toolCalls: [] },
                { role: "assistant", content: "", toolCalls: [], failure },
              ] as SessionHistoryMessage[]);
        },
      } as unknown as Parameters<FailureReplay["begin"]>[0];
      const turn = await replay.begin(backend, "s1", "t1", new AbortController().signal);
      turn.observe("s1", failure);
      let confirmed = 0;
      const now = await turn.finish("s1", () => confirmed++);
      await replay.wait("s1");
      await Bun.sleep(0);
      expect(written, `FAILURE_RECORD_WRITTEN ${outcome}`).toEqual([failure]);
      expect({ now, confirmed }, `FAILURE_RECORD_CONFIRMED_ONLY_WHEN_STORED ${outcome}`).toEqual(
        outcome === "stored" ? { now: true, confirmed: 1 } : { now: false, confirmed: 0 },
      );
    });
});
