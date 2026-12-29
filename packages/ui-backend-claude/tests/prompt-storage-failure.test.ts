/**
 * A prompt that cannot be stored fails its turn by name (#4375). The SDK stand-in
 * answers a failed input stream as SDK 0.3.293 does: it aborts the turn's controller.
 */
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import type { Options, query } from "@anthropic-ai/claude-agent-sdk";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { createClaudeBackend } from "../src/backend.js";
import { mockWorkerHostForSdkStream } from "./helpers/worker-host.js";
mockWorkerHostForSdkStream();

const SESSION = "11111111-1111-4111-8111-111111111111";
const API = {
  id: "voyage",
  label: "Voyage",
  billing: "api" as const,
  requiredEnvKeys: [],
  buildEnv: () => ({}),
};
const PROMPT = "Return to Ithaca";

for (const session of [SESSION, undefined])
  for (const cancelled of [false, true])
    test(`a prompt-storage failure ${cancelled ? "beside a host cancellation" : "alone"} (${session ? "resumed" : "new"} chat)`, async () => {
      const host = new AbortController(),
        frames: ServerMessage[] = [],
        released: unknown[] = [];
      let armed = false,
        store: { path: string; before: string } | undefined;
      const rename = fs.renameSync,
        spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
          if (armed) {
            store ??= { path: String(to), before: fs.readFileSync(to, "utf8") };
            // Only the write that stores this turn's prompt meets the full disk.
            if (fs.readFileSync(from, "utf8").includes(PROMPT)) {
              if (cancelled) host.abort();
              throw Object.assign(new Error("ENOSPC: no space left on device, rename"), {
                code: "ENOSPC",
              });
            }
          }
          rename(from, to);
        });
      const queryFn = (({
        prompt,
        options,
      }: {
        prompt: AsyncIterable<unknown>;
        options: Options;
      }) =>
        Object.assign(
          (async function* () {
            armed = true;
            try {
              for await (const message of prompt) released.push(message);
            } catch {
              options.abortController?.abort();
            }
            // An input that only ends lets the runtime report an empty success.
            if (!options.abortController?.signal.aborted)
              yield { type: "result", subtype: "success", session_id: SESSION, num_turns: 0 };
            throw new DOMException("Aborted", "AbortError");
          })(),
          {
            initializationResult: async () => ({ account: {} }),
            getSettings: async () => ({ effective: { env: { ENABLE_TOOL_SEARCH: "false" } } }),
          },
        )) as unknown as typeof query;
      try {
        await createClaudeBackend({
          brainPath: "/brain",
          profiles: [API],
          queryFn,
          log() {},
        }).startTurn({
          prompt: PROMPT,
          sessionId: session,
          signal: host.signal,
          hostNote: { id: "voyage-stop", text: "The previous turn met a storm." },
          bridge: {
            emit: (frame) => frames.push(frame),
            requestPermission: async () => ({ behavior: "allow" }),
          },
        });
        expect(released, "NO_PROMPT_IS_RELEASED").toEqual([]);
        expect(store, "THE_STORE_WAS_WRITTEN_TO").toBeDefined();
        expect(fs.readFileSync(store!.path, "utf8"), "THE_STORED_CONTEXT_IS_UNCHANGED").toBe(
          store!.before,
        );
        const errors = frames.filter((frame) => frame.type === "error"),
          result = frames.find((frame) => frame.type === "result");
        if (cancelled) {
          expect(session ? result : errors[0], "A_HOST_CANCELLATION_STAYS_CANCELLED").toMatchObject(
            session ? { outcome: "cancelled" } : { code: "CANCELLED" },
          );
          return;
        }
        if (session) expect(result, "THE_TURN_FAILED").toMatchObject({ outcome: "error" });
        expect(errors, "THE_CAUSE_IS_NAMED_ONCE").toHaveLength(1);
        expect(errors[0]).toMatchObject({
          code: "CLAUDE_ERROR",
          message: expect.stringMatching(/could not store or prepare this turn's prompt.*ENOSPC/),
        });
      } finally {
        spy.mockRestore();
      }
    });
