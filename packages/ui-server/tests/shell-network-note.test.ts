/**
 * The note a shell call's result carries about the Network cards it raised
 * (#5710): attribution by window, the fixed wording, and its caps.
 */
import { describe, expect, test } from "bun:test";
import {
  createShellNetworkWindows,
  SHELL_NOTE_MAX_HOST_CHARS,
  SHELL_NOTE_MAX_HOSTS,
  shellNetworkNote,
  type ShellNetworkCardState,
} from "../src/ws/bridge-capabilities/shell-network.js";

const card = (host: string, state: ShellNetworkCardState = "pending") => ({
  host,
  state: () => state,
});

describe("shell call windows (#5710)", () => {
  test("a lone call's note names each host with its card's state at the result", () => {
    const windows = createShellNetworkWindows();
    windows.cardRaised(card("before.example"));
    windows.bridge.begin("raft");
    let ithaca: ShellNetworkCardState = "pending";
    windows.cardRaised({ host: "ithaca.example", state: () => ithaca });
    windows.cardRaised(card("aeolus.example", "withdrawn"));
    ithaca = "answered";
    expect(windows.bridge.end("raft"), "LONE_CALL_NOTE").toBe(
      "Host note: this command's network connections raised Network approval cards: aeolus.example (withdrawn), ithaca.example (answered). A pending card stays on the owner's screen until it is answered or withdrawn.",
    );
    windows.cardRaised(card("after.example"));
    expect(windows.bridge.end("raft"), "ENDED_WINDOW_HAS_NO_SECOND_NOTE").toBeNull();
  });

  test("a call that raised no card gets no note", () => {
    const windows = createShellNetworkWindows();
    windows.bridge.begin("raft");
    expect(windows.bridge.end("raft"), "NO_CARD_NO_NOTE").toBeNull();
    expect(windows.bridge.end("never-begun"), "UNKNOWN_CALL_NO_NOTE").toBeNull();
  });

  test("overlapping calls get the unattributed count, never hosts", () => {
    const windows = createShellNetworkWindows();
    windows.bridge.begin("raft");
    windows.cardRaised(card("ithaca.example"));
    windows.bridge.begin("oar");
    windows.cardRaised(card("aeolus.example"));
    const oar = windows.bridge.end("oar");
    windows.cardRaised(card("troy.example"));
    expect(oar, "OVERLAP_SINGULAR").toBe(
      "Host note: 1 Network approval card was raised while this and other commands ran.",
    );
    expect(windows.bridge.end("raft"), "OVERLAP_PLURAL").toBe(
      "Host note: 3 Network approval cards were raised while this and other commands ran.",
    );
    windows.bridge.begin("sail");
    windows.cardRaised(card("ithaca.example"));
    expect(windows.bridge.end("sail"), "LATER_LONE_CALL_ATTRIBUTES_AGAIN").toContain(
      "ithaca.example (still pending)",
    );
  });

  test("a second admission of one id while the first runs is another call: both get the count", () => {
    const windows = createShellNetworkWindows();
    windows.bridge.begin("raft", 1);
    windows.bridge.begin("raft", 1);
    windows.bridge.begin("raft", 2);
    windows.cardRaised(card("ithaca.example"));
    const count =
      "Host note: 1 Network approval card was raised while this and other commands ran.";
    expect(windows.bridge.end("raft"), "FIRST_ADMISSION_COUNT_ONLY").toBe(count);
    expect(windows.bridge.end("raft"), "SECOND_ADMISSION_COUNT_ONLY").toBe(count);
    windows.bridge.begin("raft", 1);
    windows.bridge.begin("raft", 2);
    windows.cardRaised(card("aeolus.example"));
    expect(windows.bridge.end("raft"), "CLOSED_ADMISSIONS_NEVER_REOPEN").toBeNull();
  });

  test("each admission of one id counts only the cards raised while it ran", () => {
    const windows = createShellNetworkWindows();
    windows.bridge.begin("raft", 1);
    windows.cardRaised(card("ithaca.example"));
    windows.bridge.begin("raft", 2);
    expect(windows.bridge.end("raft"), "FIRST_ADMISSION_COUNTS_ITS_CARD").toBe(
      "Host note: 1 Network approval card was raised while this and other commands ran.",
    );
    expect(windows.bridge.end("raft"), "SECOND_ADMISSION_RAISED_NONE").toBeNull();
  });

  test("a refusal closes only the admission it names", () => {
    const windows = createShellNetworkWindows();
    windows.bridge.begin("raft", 1);
    windows.bridge.begin("raft", 2);
    windows.bridge.discard("raft", 2);
    windows.bridge.discard("raft", 2);
    windows.cardRaised(card("ithaca.example"));
    expect(windows.bridge.end("raft"), "FIRST_ADMISSION_KEEPS_ITS_WINDOW").toBe(
      "Host note: 1 Network approval card was raised while this and other commands ran.",
    );
  });

  test("a discarded call never reopens and never counts as an overlap", () => {
    const windows = createShellNetworkWindows();
    windows.bridge.begin("refused");
    windows.bridge.discard("refused");
    windows.bridge.begin("refused");
    windows.bridge.begin("raft");
    windows.cardRaised(card("ithaca.example"));
    expect(windows.bridge.end("refused"), "DISCARDED_CALL_NO_NOTE").toBeNull();
    expect(windows.bridge.end("raft"), "DISCARDED_CALL_NO_OVERLAP").toContain(
      "ithaca.example (still pending)",
    );
  });
});

/** The host as one lone pending card's note shows it. */
const shown = (host: string) =>
  /cards: (.*) \(still pending\)\./.exec(
    shellNetworkNote([{ host, state: "pending" }], false)!,
  )?.[1];

describe("the note's wording (#5710)", () => {
  test("hosts are canonicalised, cut to length and capped with 'and N more'", () => {
    expect(shown("BÜCHER.Example."), "PUNYCODE_LOWER_CASE").toBe("xn--bcher-kva.example");
    expect(shown("[2001:DB8::1]"), "IPV6_BARE_LOWER").toBe("2001:db8::1");
    const long = `${"a".repeat(80)}.example`;
    expect(shown(long), "LONG_HOST_CUT").toBe(`${"a".repeat(SHELL_NOTE_MAX_HOST_CHARS - 3)}...`);
    expect(shown("ithaca example\n"), "NO_RAW_CONTROL_OR_SPACE").not.toMatch(/[\s]/);
    const hosts = Array.from({ length: SHELL_NOTE_MAX_HOSTS + 3 }, (_, i) => `isle-${i}.example`);
    const note = shellNetworkNote(
      [
        ...hosts.map((host) => ({ host, state: "pending" as const })),
        { host: long, state: "withdrawn" },
      ],
      false,
    )!;
    expect(note, "CAP_AND_N_MORE").toContain(", and 4 more.");
    expect(note.match(/\(still pending\)|\(withdrawn\)/g), "AT_MOST_CAP_HOSTS").toHaveLength(
      SHELL_NOTE_MAX_HOSTS,
    );
    expect(note, "LONG_HOST_SHOWN_CUT").toContain(
      `${"a".repeat(SHELL_NOTE_MAX_HOST_CHARS - 3)}...`,
    );
    expect(note.length, "NOTE_BOUNDED").toBeLessThan(
      200 + SHELL_NOTE_MAX_HOSTS * (SHELL_NOTE_MAX_HOST_CHARS + 20),
    );
    const twins = Array.from({ length: 7 }, (_, i) => ({
      host: `${"b".repeat(70)}${i}.example`,
      state: "pending" as const,
    }));
    const twinNote = shellNetworkNote(twins, false)!;
    expect(twinNote, "HOSTS_CUT_ALIKE_STAY_DISTINCT").toContain(", and 2 more.");
    expect(twinNote.match(/\(still pending\)/g), "HOSTS_CUT_ALIKE_LISTED_TO_CAP").toHaveLength(
      SHELL_NOTE_MAX_HOSTS,
    );
    expect(
      shellNetworkNote([{ host: "BÜCHER.example", state: "pending" }], false),
      "NON_ASCII_HOST_SHOWN_CANONICAL",
    ).toContain("xn--bcher-kva.example (still pending)");
  });

  test("identical card states give byte-identical notes, whatever order they were raised in", () => {
    const cards = [
      { host: "troy.example", state: "answered" as const },
      { host: "ithaca.example", state: "pending" as const },
      { host: "ITHACA.example", state: "pending" as const },
      { host: "aeolus.example", state: "withdrawn" as const },
    ];
    const first = shellNetworkNote(cards, false);
    expect(shellNetworkNote([...cards].reverse(), false), "ORDER_INDEPENDENT").toBe(first);
    expect(first, "ONE_ENTRY_PER_HOST_AND_STATE").toBe(
      "Host note: this command's network connections raised Network approval cards: aeolus.example (withdrawn), ithaca.example (still pending), troy.example (answered). A pending card stays on the owner's screen until it is answered or withdrawn.",
    );
  });
});
