/**
 * The note rule's gate on promotion (#6062 review F1): before the backend
 * copies a file the answer links in turn temp into the brain, the bridge's
 * Google note rule is asked about it as a native `Write` of its bytes to its
 * destination. A refusal, or a rule that fails, keeps the file out of the
 * brain; a host with no rule gets no gate, so promotion runs as before.
 * `turnPromotion` hands the turn's bridge rule to the worker's promotion.
 *
 * The real worker and the host's real note guard are exercised in
 * `packages/ui-server/tests/google-note-rule-promotion.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { promotionNoteGate } from "../src/note-rule-reach.js";
import { turnPromotion } from "../src/worker-spawn.js";

const THREAD = "19a0c3d2e4f50601";
const REFUSAL = "This write carries a Gmail id from this chat outside a source line.";
const FILE = {
  source: "/tmp/brain-worker-scratch/ids.md",
  destination: ".brain/scratch/turns/voyage/ids.md",
  content: Buffer.from(`Thread ${THREAD} has the plan.\n`),
};

describe("the note rule's gate on promotion", () => {
  test("it asks the rule about the file as a native Write of its bytes to its destination", async () => {
    const asked: { toolUseId: string; toolName: string; input: unknown }[] = [];
    const answers: (string | null)[] = [REFUSAL, null];
    const gate = promotionNoteGate(
      async (write) => {
        asked.push(write);
        return answers.shift() ?? null;
      },
      () => {},
    );
    expect(gate?.reason, "PROMOTION_NOTE_GATE_REASON").toBe("google_note_rule");
    expect(await gate!.check(FILE), "PROMOTION_NOTE_GATE_REFUSAL_KEEPS_OUT").toBe(false);
    expect(await gate!.check(FILE), "PROMOTION_NOTE_GATE_CLEAR_LETS_IN").toBe(true);
    expect(
      asked.map(({ toolName, input }) => ({ toolName, input })),
      "PROMOTION_NOTE_GATE_ASKS_AS_WRITE",
    ).toEqual([
      {
        toolName: "Write",
        input: { file_path: FILE.destination, content: `Thread ${THREAD} has the plan.\n` },
      },
      {
        toolName: "Write",
        input: { file_path: FILE.destination, content: `Thread ${THREAD} has the plan.\n` },
      },
    ]);
    // Each ask is its own call, so a card the owner allowed answers that file only.
    expect(asked[0]!.toolUseId).toMatch(/^promotion-/);
    expect(asked[0]!.toolUseId).not.toBe(asked[1]!.toolUseId);
  });

  test("a rule that fails keeps the file out of the brain and says so in the log", async () => {
    const logged: string[] = [];
    const gate = promotionNoteGate(
      async () => {
        throw new TypeError("the record could not be read");
      },
      (_level, message) => logged.push(message),
    );
    expect(await gate!.check(FILE), "PROMOTION_NOTE_GATE_ERROR_REFUSES").toBe(false);
    expect(logged, "PROMOTION_NOTE_GATE_ERROR_LOGGED").toEqual([
      "The Gmail note rule could not check a file the answer links in turn temp (TypeError); it was not copied into the brain.",
    ]);
  });

  test("it is shown at most 1 MiB of a file, and clears a larger one unread only where the rule judges nothing (#6064)", async () => {
    const asked: { toolName: string; input: { file_path: string; content: string } }[] = [];
    const logged: string[] = [];
    const answers: (string | null | Error)[] = [null, REFUSAL, new TypeError("unreadable")];
    const gate = promotionNoteGate(
      async (write) => {
        asked.push(write as never);
        const answer = answers.shift() ?? null;
        if (answer instanceof Error) throw answer;
        return answer;
      },
      (_level, message) => logged.push(message),
    )!;
    expect(gate.maxBytes, "PROMOTION_NOTE_GATE_CAP").toBe(1024 * 1024);
    const large = { source: FILE.source, destination: FILE.destination };
    expect(await gate.checkUnread!(large), "PROMOTION_NOTE_GATE_UNREAD_NOTHING_IN_SCOPE").toBe(
      true,
    );
    expect(await gate.checkUnread!(large), "PROMOTION_NOTE_GATE_UNREAD_IN_SCOPE").toBe(false);
    expect(await gate.checkUnread!(large), "PROMOTION_NOTE_GATE_UNREAD_ERROR").toBe(false);
    // The rule is asked a write it refuses wherever it judges one at all: two raw header lines, never a file's bytes.
    expect(
      asked.map(({ toolName, input }) => [toolName, input.file_path]),
      "PROMOTION_NOTE_GATE_UNREAD_ASKS_AS_WRITE",
    ).toEqual([
      ["Write", FILE.destination],
      ["Write", FILE.destination],
      ["Write", FILE.destination],
    ]);
    expect(
      asked.every(({ input }) => input.content === asked[0]!.input.content),
      "PROMOTION_NOTE_GATE_UNREAD_SAME_PROBE",
    ).toBe(true);
    expect(
      asked[0]!.input.content.split("\n").filter((line) => /^[A-Za-z-]+: /.test(line)).length,
      "PROMOTION_NOTE_GATE_UNREAD_PROBE_TWO_HEADER_LINES",
    ).toBe(2);
    expect(logged, "PROMOTION_NOTE_GATE_UNREAD_ERROR_LOGGED").toEqual([
      "The Gmail note rule could not check a file the answer links in turn temp (TypeError); it was not copied into the brain.",
    ]);
  });

  test("a host with no note rule has no gate", () => {
    expect(
      promotionNoteGate(undefined, () => {}),
      "PROMOTION_NOTE_GATE_NONE_WITHOUT_RULE",
    ).toBe(undefined);
  });
});

describe("a turn's promotion carries the bridge's note rule", () => {
  test("the worker's promotion asks the turn's bridge, reports to it, and an autonomous turn has none", async () => {
    const asked: unknown[] = [];
    const reported: unknown[] = [];
    const bridge = {
      emit() {},
      requestPermission: async () => ({ behavior: "allow" as const }),
      activity(event: unknown) {
        reported.push(event);
        throw new Error("observability failed");
      },
      async googleNoteRule(this: unknown, write: unknown) {
        asked.push({ write, bound: this === bridge });
        return REFUSAL;
      },
    };
    const promotion = turnPromotion({ turnId: "voyage", bridge } as never, () => {});
    expect(promotion?.turnId).toBe("voyage");
    const write = { toolUseId: "promotion-1", toolName: "Write", input: {} };
    expect(typeof promotion?.noteRule, "TURN_PROMOTION_CARRIES_NOTE_RULE").toBe("function");
    expect(await promotion!.noteRule!(write), "TURN_PROMOTION_RULE_ANSWERS").toBe(REFUSAL);
    expect(asked, "TURN_PROMOTION_ASKS_THE_BRIDGE").toEqual([{ write, bound: true }]);
    const refused = {
      kind: "promotion_refused" as const,
      source: FILE.source,
      originalLink: FILE.source,
      reason: "google_note_rule" as const,
      bytes: 38,
      limitBytes: null,
    };
    expect(() => promotion!.report([refused]), "TURN_PROMOTION_REPORT_NEVER_THROWS").not.toThrow();
    expect(reported, "TURN_PROMOTION_REPORTS_TO_THE_BRIDGE").toEqual([refused]);
    expect(
      turnPromotion({ turnId: "voyage", bridge: { emit() {} } } as never, () => {})?.noteRule,
      "TURN_PROMOTION_NO_RULE_WITHOUT_GOOGLE",
    ).toBe(undefined);
    expect(
      turnPromotion({ autonomous: true, bridge } as never, () => {}),
      "TURN_PROMOTION_NONE_WHEN_AUTONOMOUS",
    ).toBe(undefined);
  });
});
