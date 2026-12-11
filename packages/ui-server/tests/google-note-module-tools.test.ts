/**
 * The Google note rule's record of which tools are a module's (#5612 item
 * 34): the brain's own registry (`brain module list --json`, its `tools`),
 * read at most once a turn and only for a chat the rule checks, recognising a
 * listed tool under whatever prefix a runtime gives it. The name Claude gives
 * a module tool is one whatever the registry lists.
 *
 * Keyless and offline: the registry is a fake listing. Odysseus fixtures only.
 */
import { describe, expect, spyOn, test } from "bun:test";
import type { PermissionDecision, PermissionRequest } from "@schlessera/brain-ui-sdk/server";
import { GOOGLE_NOTE_BODY_ALLOW } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { BrainClient } from "../src/brain/client.js";
import { createGoogleNoteGuard, type GoogleNoteTurn } from "../src/google/note-guard.js";
import {
  createGoogleNoteModuleTools,
  googleNoteModuleToolsOf,
} from "../src/google/note-module-tools.js";
import {
  bodyPrints,
  idPrint,
  listedModuleTool,
  mayNameModuleTool,
} from "../src/google/note-rule.js";

const LETTER =
  "Telemachus, the ship is provisioned and the crew will be at the harbour at first light. Take the twenty oars from the storehouse behind the palace, and leave the bronze ones for Eumaeus. Mentor will meet you at the harbour with the charts of the coast toward Pylos. Do not tell the suitors where you are going, and do not let your mother see you leave; she will only worry, and her weaving is not done.";
const HALL = "19a0c3d2e4f50601";

/** Ithaca's brain: the household module is active, the loom module dormant. */
const LISTING = {
  enabled: [
    { name: "household", key: "./modules/household", tools: ["household_log"], state: "active" },
    { name: "loom", key: "./modules/loom", tools: ["loom_weave"], state: "dormant" },
  ],
  available: [],
};

/** A registry over a fake listing that counts its reads. */
function registry(listing: () => Promise<unknown> = async () => LISTING, readMs?: number) {
  const reads: AbortSignal[] = [];
  const reports: string[] = [];
  const tools = createGoogleNoteModuleTools({
    list: (signal) => {
      reads.push(signal);
      return listing();
    },
    report: (message) => reports.push(message),
    ...(readMs === undefined ? {} : { readMs }),
  });
  return { tools, reads, reports };
}

describe("a module tool is the one the brain's registry lists (#5612 item 34)", () => {
  test("a listed name is recognised under whatever prefix a runtime gives it, and a near miss is not", () => {
    const listed = new Set(["household_log"]);
    for (const name of [
      "household_log",
      "mcp__brain__household_log",
      "mcp__brain-ui__household_log",
      "mcp__pi-modules__household_log",
      "brain.household_log",
      "brain/household_log",
    ])
      expect(listedModuleTool(name, listed), `NOTE_LISTED_UNDER_PREFIX ${name}`).toBe(true);
    for (const name of [
      "xhousehold_log",
      "my_household_log",
      "household_log_extra",
      "household-log",
      "mcp__brain__brain_add",
    ])
      expect(listedModuleTool(name, listed), `NOTE_LISTED_NEAR_MISS ${name}`).toBe(false);
  });

  test("only a name that could carry a module tool's canonical name is worth a read: never a native tool or core's", () => {
    for (const name of ["household_log", "mcp__brain-ui__web_search", "web_search"])
      expect(mayNameModuleTool(name), `NOTE_MAY_NAME_MODULE ${name}`).toBe(true);
    for (const name of [
      "Read",
      "TodoWrite",
      "WebFetch",
      "brain_add",
      "mcp__brain__brain_search",
      "mcp__brain__brain_compute_run",
    ])
      expect(mayNameModuleTool(name), `NOTE_NEVER_A_MODULE ${name}`).toBe(false);
  });

  test("one read answers for a turn: every module's tools, a dormant one's too, and nothing it does not list but the name Claude gives a module tool", async () => {
    const { tools, reads } = registry();
    const mark = tools.mark();
    expect(tools.unsettled("household_log", mark), "NOTE_REGISTRY_UNSETTLED_BEFORE").toBe(true);
    // No read can change the answer for the name Claude gives a module tool: it is always one.
    expect(
      tools.unsettled("mcp__brain__weaving_log", mark),
      "NOTE_REGISTRY_SHAPE_NEVER_UNSETTLED",
    ).toBe(false);
    // Before any answer, only the name Claude gives a module tool is one.
    expect(
      [tools.recognises("household_log"), tools.recognises("mcp__brain__weaving_log")],
      "NOTE_REGISTRY_SHAPE_BEFORE_ANSWER",
    ).toEqual([false, true]);
    await tools.settle(mark);
    await tools.settle(mark);
    expect(reads, "NOTE_REGISTRY_READ_ONCE_A_TURN").toHaveLength(1);
    expect(
      [
        tools.recognises("household_log"),
        tools.recognises("mcp__brain__loom_weave"),
        tools.recognises("mcp__brain__weaving_log"),
        tools.recognises("mcp__brain-ui__weaving_log"),
      ],
      "NOTE_REGISTRY_ANSWERS",
    ).toEqual([true, true, true, false]);
    expect(tools.unsettled("web_search", mark), "NOTE_REGISTRY_SETTLED_FOR_TURN").toBe(false);
    expect(reads[0]?.aborted, "NOTE_REGISTRY_READ_ENDED").toBe(true);
  });

  test("a later turn reads again, and every name a read ever listed stays a module tool", async () => {
    let listing: unknown = LISTING;
    const { tools, reads } = registry(async () => listing);
    const first = tools.mark();
    await tools.settle(first);
    // The household module leaves the brain; a server started earlier may still serve its tool.
    listing = { enabled: [{ name: "weaving", tools: ["weaving_log"] }], available: [] };
    const second = tools.mark();
    expect(tools.unsettled("weaving_log", second), "NOTE_REGISTRY_NEW_TURN_UNSETTLED").toBe(true);
    await tools.settle(second);
    expect(reads, "NOTE_REGISTRY_READ_PER_TURN").toHaveLength(2);
    expect(
      [tools.recognises("weaving_log"), tools.recognises("mcp__brain-ui__household_log")],
      "NOTE_REGISTRY_KEEPS_EVERY_NAME",
    ).toEqual([true, true]);
  });

  test("where the registry gives no answer, the name shape stands in for that turn and the failure is logged once, by kind", async () => {
    const failures: Record<string, () => Promise<unknown>> = {
      rejected: async () => {
        throw new Error("brain module list failed in /srv/ithaca/brain");
      },
      "no tools": async () => ({ enabled: [{ name: "household" }], available: [] }),
      "no listing": async () => ({}),
      late: () => new Promise(() => {}),
    };
    for (const [name, listing] of Object.entries(failures)) {
      const { tools, reads, reports } = registry(listing, 20);
      const mark = tools.mark();
      await tools.settle(mark);
      expect(
        [tools.recognises("mcp__brain__household_log"), tools.recognises("household_log")],
        `NOTE_REGISTRY_FALLS_BACK_TO_SHAPE ${name}`,
      ).toEqual([true, false]);
      // No second read for the same turn.
      expect(tools.unsettled("household_log", mark), `NOTE_REGISTRY_TRIED_ONCE ${name}`).toBe(
        false,
      );
      await tools.settle(mark);
      expect(reads, `NOTE_REGISTRY_ONE_ATTEMPT ${name}`).toHaveLength(1);
      expect(reads[0]?.aborted, `NOTE_REGISTRY_ATTEMPT_ENDED ${name}`).toBe(true);
      const next = tools.mark();
      await tools.settle(next);
      expect(reports, `NOTE_REGISTRY_FAILURE_LOGGED_ONCE ${name}`).toHaveLength(1);
      expect(reports[0], `NOTE_REGISTRY_FAILURE_NAMES_NO_PATH ${name}`).not.toContain("/srv");
    }
  });

  test("the host's brain client is the registry: its module listing, whose run the read's end ends, or none where it cannot list modules", async () => {
    expect(googleNoteModuleToolsOf({}), "NOTE_REGISTRY_NONE_WITHOUT_LISTING").toBeUndefined();
    const calls: Parameters<NonNullable<BrainClient["modules"]>>[0][] = [];
    const tools = googleNoteModuleToolsOf({
      modules: async (options) => {
        calls.push(options);
        return LISTING as unknown as Awaited<ReturnType<NonNullable<BrainClient["modules"]>>>;
      },
    })!;
    const mark = tools.mark();
    await tools.settle(mark);
    expect(tools.recognises("household_log"), "NOTE_REGISTRY_FROM_BRAIN_CLIENT").toBe(true);
    expect(calls[0]?.signal?.aborted, "NOTE_REGISTRY_CLIENT_GETS_SIGNAL").toBe(true);
    // Not only the wait for admission: the read's end ends an admitted run too (the runtime file proves the client's side).
    expect(calls[0]?.runSignal, "NOTE_REGISTRY_CLIENT_RUN_ENDS_WITH_READ").toBe(calls[0]?.signal);
  });

  test("a read waits 5 seconds by default before the turn goes on without its answer", async () => {
    const delays: (number | undefined)[] = [];
    const timer = spyOn(globalThis, "setTimeout");
    let tools: ReturnType<typeof googleNoteModuleToolsOf>;
    try {
      tools = googleNoteModuleToolsOf({
        modules: async () =>
          LISTING as unknown as Awaited<ReturnType<NonNullable<BrainClient["modules"]>>>,
      })!;
      const settled = tools.settle(tools.mark());
      delays.push(...timer.mock.calls.map((call) => call[1]));
      await settled;
    } finally {
      timer.mockRestore();
    }
    // The product's bound, as a literal: a test that injects a shorter one never reaches it.
    expect(delays, "NOTE_REGISTRY_DEFAULT_BOUND_5000_MS").toEqual([5_000]);
  });
});

describe("the gate reads the registry only where the rule applies, once a turn", () => {
  const ALLOW: PermissionDecision = {
    behavior: "allow",
    updatedInput: { choice: GOOGLE_NOTE_BODY_ALLOW },
  };
  const CHECKED = { marked: true, covered: true, content: true, gaps: [] };
  const NONE = { marked: false, covered: false, content: false, gaps: [] };

  /** Ithaca holds no Google data, Ogygia read the letter, and Aiaia's record cannot be read. */
  function gate(listing?: () => Promise<unknown>) {
    const { tools, reads } = registry(listing);
    const states: string[] = [];
    const guard = createGoogleNoteGuard({
      principal: (id) => (id === "odysseus" ? "owner" : "not_owner"),
      store: {
        state: (chat) => {
          states.push(chat);
          if (chat === "aiaia") throw new Error("the record of Aiaia is unreadable");
          return chat === "ogygia" ? CHECKED : NONE;
        },
        load: () => ({
          ids: new Set([idPrint(HALL)]),
          bodies: [bodyPrints(LETTER)!.windows],
          malformed: false,
        }),
        markGap: async () => {},
      },
      moduleTools: tools,
    });
    return { guard, reads, states };
  }
  function turn(chat: string, cards: PermissionRequest[]): GoogleNoteTurn {
    return {
      principalId: "odysseus",
      sessionId: () => chat,
      posture: "interactive",
      isCurrent: () => true,
      connectedPrincipals: () => ["odysseus"],
      requestPermission: async (request) => {
        cards.push(request);
        return ALLOW;
      },
    };
  }

  test("a chat with no Google data reads nothing; in a checked chat a bare module tool is read for once and asks; a later turn reads again", async () => {
    const { guard, reads, states } = gate();
    const cards: PermissionRequest[] = [];
    const call = (on: GoogleNoteTurn, toolName: string, input: unknown) =>
      guard.check(on, { toolUseId: `toolu_${toolName}`, toolName, input });
    const ithaca = turn("ithaca", cards);
    expect(
      await call(ithaca, "household_log", { entry: { body: LETTER } }),
      "NOTE_GATE_NO_GOOGLE_GOES_ON",
    ).toBeNull();
    expect(reads, "NOTE_GATE_NO_GOOGLE_NO_READ").toHaveLength(0);
    const ogygia = turn("ogygia", cards);
    expect(
      await call(ogygia, "Read", { file_path: "notes/voyage.md" }),
      "NOTE_GATE_NATIVE_READ",
    ).toBeNull();
    expect([reads.length, states], "NOTE_GATE_NATIVE_NOTHING_READ").toEqual([0, ["ithaca"]]);
    expect(
      await call(ogygia, "household_log", { entry: { body: LETTER } }),
      "NOTE_GATE_BARE_MODULE_ALLOWED",
    ).toBeNull();
    expect(
      cards.map((card) => card.toolName),
      "NOTE_GATE_BARE_MODULE_ASKS",
    ).toEqual(["household_log"]);
    expect(
      await call(ogygia, "web_search", { query: LETTER }),
      "NOTE_GATE_UNLISTED_GOES_ON",
    ).toBeNull();
    expect(reads, "NOTE_GATE_ONE_READ_A_TURN").toHaveLength(1);
    expect(cards, "NOTE_GATE_UNLISTED_NO_CARD").toHaveLength(1);
    await call(turn("ogygia", cards), "web_search", { query: "the harbour" });
    expect(reads, "NOTE_GATE_NEXT_TURN_READS").toHaveLength(2);
  });

  describe("a listing that omits a tool named as Claude names a module tool never lets it copy (#5612)", () => {
    // The household module left the brain's configuration after its MCP server started: the runtime still offers
    // `mcp__brain__household_log`, and a fresh listing no longer names it.
    const WITHOUT_HOUSEHOLD = async () => ({
      enabled: [{ name: "loom", key: "./modules/loom", tools: ["loom_weave"], state: "dormant" }],
      available: [],
    });
    /** A voice turn in `chat` whose registry a first, unlisted call has already settled. */
    async function settled(chat: string) {
      const { guard, reads } = gate(WITHOUT_HOUSEHOLD);
      const cards: PermissionRequest[] = [];
      const on: GoogleNoteTurn = { ...turn(chat, cards), posture: "voice" };
      expect(
        await guard.check(on, {
          toolUseId: "toolu_search",
          toolName: "web_search",
          input: { query: "the harbour" },
        }),
        `NOTE_GATE_UNLISTED_GOES_ON_AFTER_REMOVAL ${chat}`,
      ).toBeNull();
      expect(reads, `NOTE_GATE_LISTING_ANSWERED_WITHOUT_IT ${chat}`).toHaveLength(1);
      const copy = () =>
        guard.check(on, {
          toolUseId: "toolu_household",
          toolName: "mcp__brain__household_log",
          input: { entry: { body: LETTER } },
        });
      return { copy, cards };
    }

    test("the removed module's tool, copying the letter on a voice turn, is still refused", async () => {
      const { copy, cards } = await settled("ogygia");
      expect(await copy(), "NOTE_GATE_REMOVED_MODULE_SHAPE_STILL_REFUSED").toStartWith(
        "This write repeats",
      );
      expect(cards, "NOTE_GATE_REMOVED_MODULE_NO_CARD_ON_VOICE").toHaveLength(0);
    });

    test("where the chat's record cannot be read, the removed module's tool still fails closed", async () => {
      const { copy } = await settled("aiaia");
      expect(await copy(), "NOTE_GATE_REMOVED_MODULE_SHAPE_UNREADABLE_FAILS_CLOSED").toStartWith(
        "The host could not read this chat's record",
      );
    });
  });
});
