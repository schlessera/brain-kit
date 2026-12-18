/** A relayed new session's generated title request (#5694). */
import { expect, test } from "bun:test";
import {
  SESSION_TITLE_DESCRIPTION_MAX,
  requestSessionTitle,
  sessionTitleDescription,
  sessionTitlePrompt,
  settleSessionTitle,
} from "../src/session-title.js";

const PROMPT = "Odysseus checks the harbour notice.";

test("only a new interactive session's first relayed turn asks for a title", () => {
  expect(sessionTitlePrompt({ prompt: PROMPT }, true), "NEW_RELAYED").toBe(PROMPT);
  expect(
    sessionTitlePrompt({ prompt: PROMPT }, false),
    "DIRECT_KEEPS_RUNTIME_HELPER",
  ).toBeUndefined();
  expect(sessionTitlePrompt({ prompt: PROMPT, sessionId: "s1" }, true), "RESUMED").toBeUndefined();
  expect(
    sessionTitlePrompt({ prompt: PROMPT, autonomous: { containment: "restricted" } }, true),
    "AUTONOMOUS",
  ).toBeUndefined();
});

test("the description is the prompt's start, capped on the host without splitting a character", () => {
  expect(sessionTitleDescription(PROMPT)).toBe(PROMPT);
  const long = "Oar stroke logged. ".repeat(3_000);
  expect(sessionTitleDescription(long)).toBe(long.slice(0, SESSION_TITLE_DESCRIPTION_MAX));
  const astral = `${"a".repeat(SESSION_TITLE_DESCRIPTION_MAX - 1)}\u{1F6A2}tail`;
  expect(sessionTitleDescription(astral), "NO_LONE_SURROGATE").toBe(
    "a".repeat(SESSION_TITLE_DESCRIPTION_MAX - 1),
  );
});

test("the request persists the title and sends the trimmed, capped prompt", async () => {
  const calls: unknown[][] = [];
  const cli = {
    async generateSessionTitle(...args: unknown[]) {
      calls.push(args);
      return "Harbour notice check";
    },
  };
  await requestSessionTitle(cli, `  ${"Oar stroke logged. ".repeat(3_000)}`, () => {});
  expect(calls).toHaveLength(1);
  expect((calls[0]![0] as string).length).toBe(SESSION_TITLE_DESCRIPTION_MAX);
  expect((calls[0]![0] as string).startsWith("Oar stroke logged.")).toBe(true);
  expect(calls[0]![1], "PERSIST_NOT_RENAME").toEqual({ persist: true });
});

test("an empty prompt, such as an image-only turn, asks for no title", () => {
  let called = false;
  const cli = { generateSessionTitle: async () => void (called = true) };
  expect(requestSessionTitle(cli, "   ", () => {})).toBeUndefined();
  expect(called).toBe(false);
});

test("waiting for the title is bounded and ends with the turn's abort", async () => {
  const never = new Promise<void>(() => {});
  const started = performance.now();
  await settleSessionTitle(never, new AbortController().signal, 30);
  expect(performance.now() - started, "WAIT_IS_BOUNDED").toBeLessThan(5_000);
  const abort = new AbortController();
  const waiting = settleSessionTitle(never, abort.signal, 60_000);
  abort.abort();
  await waiting;
});
