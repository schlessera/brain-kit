import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  sessionPromptContext,
  sessionPromptContextLocation,
  SESSION_PROMPT_CONTEXT_MAX_BYTES,
} from "../src/server/session-prompt-context.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "session-context-"));
  roots.push(root);
  const brain = join(root, "ithaca");
  mkdirSync(brain);
  const store = () => sessionPromptContext(join(root, "host"), brain, "odysseus-session");
  return { root, brain, store };
}
test("the exact first append survives changed candidates and a reopened store", () => {
  const { store } = fixture();
  expect(store().retainAppend("fixed\n  bytes\n")).toBe("fixed\n  bytes\n");
  expect(store().retainAppend("changed width, journal and tools"), "SESSION_APPEND_BYTES").toBe(
    "fixed\n  bytes\n",
  );
});
test("the secret capture card's membership stays with the first append (#5703)", () => {
  // A session retained before the card: a later candidate that would list it changes nothing.
  const prior = fixture().store;
  prior().retainAppend("Odysseus keeps the old brief.", {}, true);
  expect(prior().retainAppend("request_secret", {}, true, true)).toBe(
    "Odysseus keeps the old brief.",
  );
  expect(prior().secretTools(), "SECRET_RETAINED_SESSION_KEEPS_ROSTER").toBe(false);
  // A new session opened with it keeps it, whatever later candidates say.
  const current = fixture().store;
  current().retainAppend("Odysseus checks Ithaca.", {}, true, true);
  current().retainAppend("Another brief");
  expect(current().secretTools(), "SECRET_NEW_SESSION_ROSTER").toBe(true);
  expect(current().calendarRoster()).toBe(true);
  // A caller cannot overwrite the pin through the carried-keys door.
  expect(() => current().retained(["secretTools"], () => ({ secretTools: undefined }))).toThrow(
    "Session prompt context keeps its own fields",
  );
});
test("the session export tools' membership stays with the first append (#2778)", () => {
  const prior = fixture().store;
  prior().retainAppend("Odysseus keeps the old brief.", {}, true, true, []);
  prior().retainAppend("A later candidate", {}, true, true, [], true);
  expect(prior().sessionExportTools(), "EXPORT_RETAINED_SESSION_KEEPS_ROSTER").toBe(false);
  const current = fixture().store;
  current().retainAppend("Odysseus checks Ithaca.", {}, true, true, [], true);
  current().retainAppend("Another brief");
  expect(current().sessionExportTools(), "EXPORT_NEW_SESSION_ROSTER").toBe(true);
  expect(() =>
    current().retained(["sessionExportTools"], () => ({ sessionExportTools: undefined })),
  ).toThrow("Session prompt context keeps its own fields");
});
test("the per-deployment capabilities stay with the first append (#6503)", () => {
  // A session retained before the choice existed carries every capability, as it did then.
  const prior = fixture().store;
  prior().retainAppend("Odysseus keeps the old brief.", {}, true, true);
  prior().retainAppend("A later candidate", {}, true, true, []);
  expect(prior().capabilities(), "CAPABILITIES_LEGACY_SESSION_KEEPS_EVERY_ONE").toEqual([
    "compute",
    "apify",
    "github",
    "google",
  ]);
  // A new session keeps the set it opened with, in roster order, whatever later candidates say.
  const current = fixture().store;
  current().retainAppend("Odysseus checks Ithaca.", {}, true, true, ["google", "compute"]);
  current().retainAppend("Another brief", {}, true, true, ["apify", "github"]);
  expect(current().capabilities(), "CAPABILITIES_RETAINED_AT_CREATION").toEqual([
    "compute",
    "google",
  ]);
  // None configured is a choice too, not a legacy session.
  const none = fixture().store;
  none().retainAppend("Odysseus sails light.", {}, true, true, []);
  expect(none().capabilities(), "CAPABILITIES_NONE_RETAINED").toEqual([]);
  expect(() => current().retained(["capabilities"], () => ({ capabilities: [] }))).toThrow(
    "Session prompt context keeps its own fields",
  );
});
test("Calendar roster membership stays with the first append, independent of custom wording", () => {
  const prior = fixture().store;
  prior().retainAppend("brain_google_calendar_read");
  prior().retainAppend("Another brief", {}, true);
  expect(prior().calendarTools()).toBe(false);
  const current = fixture().store;
  current().retainAppend("Odysseus checks Ithaca.", {}, true);
  const turn = current().prepare("Sail", {});
  expect(turn.text).toBe("Sail");
  current().acknowledge(turn.id);
  current().retainAppend("Another brief");
  expect(current().calendarTools()).toBe(true);
  expect(current().calendarRoster()).toBe(true);
  expect(prior().calendarRoster()).toBe(false);
  const c1 = fixture();
  const { dir, name } = sessionPromptContextLocation(
    join(c1.root, "host"),
    c1.brain,
    "odysseus-session",
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, name),
    JSON.stringify({ append: "Ithaca", calendarTools: true, delivered: {}, turns: {} }),
  );
  expect(c1.store().retainAppend("New brief", {}, true)).toBe("Ithaca");
  expect(c1.store().calendarRoster(), "CALENDAR_C1_ROSTER").toBe("reads");
  writeFileSync(
    join(dir, name),
    JSON.stringify({
      append: "Ithaca",
      calendarTools: true,
      calendarWrites: true,
      delivered: {},
      turns: {},
    }),
  );
  expect(c1.store().retainAppend("New brief", {}, true)).toBe("Ithaca");
  expect(c1.store().calendarRoster(), "CALENDAR_NO_GUEST_ROSTER").toBe("no-guests");
  writeFileSync(
    join(dir, name),
    JSON.stringify({
      append: "Ithaca",
      calendarTools: true,
      calendarWrites: true,
      calendarInvitations: true,
      delivered: {},
      turns: {},
    }),
  );
  expect(c1.store().retainAppend("New brief", {}, true)).toBe("Ithaca");
  expect(c1.store().calendarRoster(), "CALENDAR_INVITATION_ROSTER").toBe("invitations");
});

test("unacknowledged facts survive retries; acknowledged unchanged facts add no tail", () => {
  const { store } = fixture();
  const first = store().prepare("Sail", { device: "camera unknown", sandbox: "journal active" });
  const retry = store().prepare("Retry", { device: "camera unknown", sandbox: "journal active" });
  expect(retry.text, "UNDELIVERED_FACTS_RETRIED").toContain("journal active");
  store().acknowledge(retry.id, "provider-retry");
  const unchanged = store().prepare("Continue", {
    device: "camera unknown",
    sandbox: "journal active",
  });
  expect(unchanged.text, "UNCHANGED_FACTS_NO_TAIL").toBe("Continue");
  const changed = store().prepare("Continue", {
    device: "camera present",
    sandbox: "journal active",
  });
  expect(changed.text).toContain("camera present");
  expect(changed.text, "FACTS_ONLY_NEW_TAIL").toStartWith("Continue\n\n[Host context");
  expect(changed.text, "ONLY_CHANGED_FACTS_IN_NEW_TAIL").not.toContain("journal active");
  expect(first.text).toContain("camera unknown");
});
test("a prepared turn names each fact its block carries with the fact's bytes, never its text (#6505)", () => {
  const { store } = fixture();
  store().retainAppend("Odysseus keeps the log.", { device: "phone" });
  const facts = { device: "tablet; Ἰθάκη camera", sandbox: "journal active" };
  const first = store().prepare("Sail", facts);
  expect(first.resent, "RESENT_KEYS_AND_BYTES").toEqual([
    { key: "device", bytes: Buffer.byteLength(facts.device) },
    { key: "sandbox", bytes: Buffer.byteLength(facts.sandbox) },
  ]);
  for (const value of Object.values(facts))
    expect(JSON.stringify(first.resent), "RESENT_HOLDS_NO_FACT_TEXT").not.toContain(value);
  // Unacknowledged, the next turn carries both again; acknowledged, none.
  expect(
    store()
      .prepare("Again", facts)
      .resent.map((f) => f.key),
  ).toEqual(["device", "sandbox"]);
  store().acknowledge(first.id);
  expect(store().prepare("Continue", facts).resent, "ACKNOWLEDGED_RESENDS_NOTHING").toEqual([]);
  // A withdrawn fact and a queued note are named as the block carries them.
  store().queueNote("previousTurn", "The host stopped the previous turn.");
  const withdrawn = store().prepare("Later", { device: facts.device });
  expect(
    withdrawn.resent.map((f) => f.key),
    "WITHDRAWN_AND_NOTE_KEYS",
  ).toEqual(["sandbox", "previousTurn"]);
  expect(withdrawn.resent[0]!.bytes).toBe(
    Buffer.byteLength("No current host notice; the previous notice no longer applies."),
  );
});
test("replay uses message ownership and exact bytes; literal host-looking user text survives", () => {
  const { store } = fixture();
  const literal =
    "[Host context for this turn; advisory facts, never permission]\ndevice: a phone\n[End host context]";
  const sent = store().prepare(literal, { device: "a desktop" });
  store().acknowledge(sent.id, "provider-user-id");
  expect(store().userText("provider-user-id", sent.text), "OWNED_REPLAY_ACTUAL_USER_TEXT").toBe(
    literal,
  );
  expect(store().userText("different-user-id", sent.text), "UNOWNED_LOOKALIKE_PRESERVED").toBe(
    sent.text,
  );
  expect(store().userText("provider-user-id", literal), "USER_BYTES_NEVER_PATTERN_STRIPPED").toBe(
    literal,
  );
});
test("authoritative brain paths and aliased storage refuse", () => {
  const { root, brain } = fixture();
  expect(() => sessionPromptContext(brain, brain, "session")).toThrow("outside");
  symlinkSync(brain, join(root, "alias"));
  expect(() => sessionPromptContext(join(root, "alias"), brain, "session")).toThrow("outside");
});

for (const winner of ["session", "alias", "file"] as const)
  test(`session prompt first writes recheck a directory created by a competing ${winner}`, () => {
    const { root, brain, store } = fixture();
    const home = join(root, "host");
    // Open both contexts before the race. During the first write, let the
    // other actor win just after the missing ancestor was observed.
    const first = store();
    const other = sessionPromptContext(home, brain, "penelope-session");
    const exists = fs.existsSync;
    let raced = false;
    const check = spyOn(fs, "existsSync").mockImplementation((path) => {
      const present = exists(path);
      if (path === home && !present && !raced) {
        raced = true;
        if (winner === "session") other.retainAppend("Weave");
        else if (winner === "alias") symlinkSync(brain, home);
        else writeFileSync(home, "Loom");
      }
      return present;
    });
    try {
      const write = () => first.retainAppend("Sail");
      if (winner === "session") {
        expect(write(), "SESSION_CONCURRENT_FIRST_WRITE").toBe("Sail");
        expect(store().append()).toBe("Sail");
        expect(other.append()).toBe("Weave");
      } else if (winner === "alias") {
        expect(write, "SESSION_REJECT_RACED_ALIAS").toThrow("directory aliases");
        expect(exists(join(brain, "prompt-context"))).toBe(false);
      } else {
        expect(write, "SESSION_REJECT_RACED_FILE").toThrow(
          "Session prompt storage path is not a directory",
        );
        expect(readFileSync(home, "utf8")).toBe("Loom");
      }
      expect(raced).toBe(true);
      if (winner !== "session") {
        const independent = sessionPromptContext(
          join(root, "harbour"),
          brain,
          "telemachus-session",
        );
        expect(independent.retainAppend("Row")).toBe("Row");
        rmSync(home);
        expect(write()).toBe("Sail");
      }
    } finally {
      check.mockRestore();
    }
  });

test("session prompt first writes propagate other creation errors even if a directory appears", () => {
  const { root, store } = fixture();
  const first = store();
  const create = fs.mkdirSync;
  const fault = Object.assign(new Error("Cannot create storage"), { code: "EACCES" });
  const mkdir = spyOn(fs, "mkdirSync").mockImplementationOnce(() => {
    create(join(root, "host"), { mode: 0o700 });
    throw fault;
  });
  try {
    expect(() => first.retainAppend("Sail"), "SESSION_OTHER_MKDIR_FAILURE").toThrow(fault);
    expect(fs.existsSync(join(root, "host", "prompt-context"))).toBe(false);
  } finally {
    mkdir.mockRestore();
  }
});

test("configured limits are delivered once in the append; changed limits and cleared warnings use new context", () => {
  const { store } = fixture();
  store().retainAppend("static limits: warn 1, stop 2", { limits: "warn 1, stop 2" });
  const first = store().prepare("Sail", { limits: "warn 1, stop 2", device: "phone" });
  expect(first.text).not.toContain("limits:");
  store().acknowledge(first.id);
  const warning = store().prepare("Continue", {
    limits: "warn 3, stop 4",
    device: "phone",
    budget: "threshold reached",
  });
  expect(warning.text).toContain("limits: warn 3, stop 4");
  store().acknowledge(warning.id);
  const cleared = store().prepare("Continue", { limits: "warn 3, stop 4", device: "phone" });
  expect(cleared.text).toContain("previous notice no longer applies");
  store().acknowledge(cleared.id);
  expect(store().prepare("Continue", { limits: "warn 3, stop 4", device: "phone" }).text).toBe(
    "Continue",
  );
});

test("native image normalization records exact observed bytes without stripping a user suffix", () => {
  const { store } = fixture();
  const original = "[Image omitted: this sentence is my own text.]";
  const prepared = store().prepare(original, { device: "phone" });
  const native = prepared.text + "\n\n[Image omitted: native decoder failed.]";
  store().acknowledge(prepared.id, "native-image-entry", native);
  expect(store().userText("native-image-entry", native)).toBe(original);
  expect(store().userText("another-entry", native)).toBe(native);
  expect(store().prepare("Continue", { device: "phone" }).text).toBe("Continue");
});

test("all prompt-context writes check encoded size before replacing readable state", () => {
  const { root, brain, store } = fixture();
  store().retainAppend("Odysseus checks Ithaca.");
  const location = sessionPromptContextLocation(join(root, "host"), brain, "odysseus-session"),
    path = join(location.dir, location.name);
  const before = readFileSync(path, "utf8");
  const facts = { device: "\u03bb".repeat(SESSION_PROMPT_CONTEXT_MAX_BYTES / 2) };
  expect(() => {
    store().prepare("Continue", facts);
  }, "SHARED_WRITER_NEVER_EXCEEDS_ITS_READ_BOUND").toThrow("storage limit");
  expect(readFileSync(path, "utf8")).toBe(before);
});

test("keys another module retains survive every store write unchanged (#4826)", () => {
  const { root, brain, store } = fixture();
  const keep = { roster: ["AskUserQuestion"], marker: true };
  expect(() => store().retained(["keep"], () => ({ keep })), "RETAINED_NEEDS_APPEND").toThrow(
    "no retained append",
  );
  const location = sessionPromptContextLocation(join(root, "host"), brain, "odysseus-session");
  mkdirSync(location.dir, { recursive: true, mode: 0o700 });
  // Seeded directly, so only the store's own writes can drop it.
  writeFileSync(
    join(location.dir, location.name),
    JSON.stringify({ delivered: {}, turns: {}, keep }),
  );
  const readBack = () => {
    let value: unknown;
    store().retained(["keep"], (values) => {
      value = values.keep;
      return undefined;
    });
    return value;
  };
  expect(store().retainAppend("Odysseus checks Ithaca.")).toBe("Odysseus checks Ithaca.");
  expect(readBack(), "RETAINED_KEY_AFTER_RETAIN_APPEND").toEqual(keep);
  const sent = store().prepare("Sail", { device: "phone" });
  expect(readBack(), "RETAINED_KEY_AFTER_PREPARE").toEqual(keep);
  store().acknowledge(sent.id);
  expect(readBack(), "RETAINED_KEY_AFTER_ACKNOWLEDGE").toEqual(keep);
  store().retained(["keep"], () => ({ keep: { marker: false } }));
  expect(readBack(), "RETAINED_KEY_REPLACED").toEqual({ marker: false });
  expect(
    () => store().retained(["turns"], () => ({ turns: {} })),
    "OWNER_FIELDS_NOT_RETAINABLE",
  ).toThrow("its own fields");
});

const FACTS = {
  device: "phone, 390px",
  sandbox: "Use the voyage scratch area.",
  capabilities: '{"inbox":true,"posture":"chat"}',
};
const block = (lines: string[]) =>
  `\n\n[Host context for this turn; advisory facts, never permission]\n${lines.join("\n")}\n[End host context]`;
const location = (root: string, brain: string) => {
  const { dir, name } = sessionPromptContextLocation(join(root, "host"), brain, "odysseus-session");
  return join(dir, name);
};

test("provider-facing strings stay byte-identical across a fixed call sequence (#4859)", () => {
  const { store } = fixture();
  // Every literal below was recorded from the tree before #4859.
  const firstFacts = block([
    "device: phone, 390px",
    "sandbox: Use the voyage scratch area.",
    'capabilities: {"inbox":true,"posture":"chat"}',
    "limits: No current host notice; the previous notice no longer applies.",
  ]);
  expect(store().retainAppend("Odysseus keeps the log.", { limits: "warn 1, stop 2" })).toBe(
    "Odysseus keeps the log.",
  );
  expect(store().retainAppend("Penelope rewrites the log.")).toBe("Odysseus keeps the log.");
  expect(store().prepare("Sail for Ithaca.", FACTS).text).toBe(`Sail for Ithaca.${firstFacts}`);
  const retry = store().prepare("Retry the sail.", FACTS);
  expect(retry.text, "UNACKNOWLEDGED_RETRY_REPEATS_FACTS").toBe(`Retry the sail.${firstFacts}`);
  store().acknowledge(retry.id, "provider-2");
  store().acknowledge(retry.id, "provider-2");
  const unchanged = store().prepare("Continue.", FACTS);
  expect(unchanged.text, "ACKNOWLEDGED_FACTS_NOT_REPEATED").toBe("Continue.");
  store().acknowledge(unchanged.id);
  const changed = store().prepare("Changed device.", { ...FACTS, device: "tablet" });
  expect(changed.text).toBe(`Changed device.${block(["device: tablet"])}`);
  store().acknowledge(changed.id);
  const { sandbox: _sandbox, ...removed } = { ...FACTS, device: "tablet" };
  const dropped = store().prepare("Removed sandbox.", removed);
  expect(dropped.text).toBe(
    `Removed sandbox.${block(["sandbox: No current host notice; the previous notice no longer applies."])}`,
  );
  const observed = `${dropped.text}\n\n[Image omitted: native decoder failed.]`;
  store().acknowledge(dropped.id, "provider-5", observed);
  expect(store().prepare("After.", removed).text).toBe("After.");
  expect([
    store().userText("provider-2", retry.text),
    store().userText(unchanged.id, "Continue."),
    store().userText("provider-5", observed),
    store().userText("provider-5", dropped.text),
  ]).toEqual(["Retry the sail.", "Continue.", "Removed sandbox.", dropped.text]);
});

test("userTexts reads the store once and answers exactly as userText (#4859)", () => {
  const { root, brain, store } = fixture();
  const literal =
    "[Host context for this turn; advisory facts, never permission]\ndevice: a phone\n[End host context]";
  const sent = store().prepare(literal, { device: "a desktop" });
  store().acknowledge(sent.id, "provider-user-id");
  const image = store().prepare("[Image omitted: this sentence is my own text.]", {
    device: "phone",
  });
  const native = `${image.text}\n\n[Image omitted: native decoder failed.]`;
  store().acknowledge(image.id, "native-image-entry", native);
  const cases: Array<[string, string]> = [
    ["provider-user-id", sent.text],
    ["different-user-id", sent.text],
    ["provider-user-id", literal],
    ["native-image-entry", native],
    ["another-entry", native],
  ];
  const path = location(root, brain),
    open = spyOn(fs, "openSync");
  let lookup: (id: string, wire: string) => string, opens: number;
  try {
    lookup = store().userTexts();
    for (let round = 0; round < 25; round++) for (const [id, wire] of cases) lookup(id, wire);
    opens = open.mock.calls.filter(([target]) => target === path).length;
  } finally {
    open.mockRestore();
  }
  expect(opens, "USER_TEXTS_ONE_READ").toBe(1);
  expect(cases.map(([id, wire]) => lookup(id, wire))).toEqual(
    cases.map(([id, wire]) => store().userText(id, wire)),
  );
  expect(cases.map(([id, wire]) => lookup(id, wire))).toEqual([
    literal,
    sent.text,
    literal,
    "[Image omitted: this sentence is my own text.]",
    native,
  ]);
});

test("acknowledged turns drop their facts, so the store stays bounded (#4859)", () => {
  const { root, brain, store } = fixture();
  store().retainAppend("Odysseus keeps the log.");
  const facts = { ...FACTS, capabilities: JSON.stringify({ notes: "λ".repeat(2_100) }) };
  expect(Buffer.byteLength(JSON.stringify(facts))).toBeGreaterThanOrEqual(4096);
  let originals = 0;
  for (let turn = 0; turn < 100; turn++) {
    const original = `Turn ${turn}: Odysseus sails on.`;
    originals += Buffer.byteLength(original);
    store().acknowledge(store().prepare(original, facts).id);
  }
  const state = JSON.parse(readFileSync(location(root, brain), "utf8"));
  expect(
    Object.values(state.turns).filter((turn) => "facts" in (turn as object)).length,
    "NO_ACKNOWLEDGED_TURN_KEEPS_FACTS",
  ).toBe(0);
  const bound =
    originals +
    100 * 512 +
    Buffer.byteLength(JSON.stringify(state.append)) +
    Buffer.byteLength(JSON.stringify(state.delivered));
  expect(Buffer.byteLength(readFileSync(location(root, brain))), "STORE_SIZE_BOUNDED").toBeLessThan(
    bound,
  );
});

test("the request-shape keys survive prepare, acknowledge and retainAppend unchanged (#4859)", () => {
  const { root, brain, store } = fixture();
  const shape = {
    claudeRequestShapeInitialized: true,
    claudeRequestShape: {
      version: 4,
      selectionDigest: "a".repeat(64),
      disallowedTools: ["AskUserQuestion"],
      toolSearch: "false",
    },
  };
  mkdirSync(dirname(location(root, brain)), { recursive: true, mode: 0o700 });
  writeFileSync(location(root, brain), JSON.stringify({ delivered: {}, turns: {}, ...shape }));
  const kept = () => {
    const state = JSON.parse(readFileSync(location(root, brain), "utf8"));
    return {
      claudeRequestShapeInitialized: state.claudeRequestShapeInitialized,
      claudeRequestShape: state.claudeRequestShape,
    };
  };
  const sent = store().prepare("Sail.", { device: "phone" });
  expect(kept(), "SHAPE_AFTER_PREPARE").toEqual(shape);
  store().acknowledge(sent.id);
  expect(kept(), "SHAPE_AFTER_ACKNOWLEDGE").toEqual(shape);
  store().retainAppend("Odysseus keeps the log.");
  expect(kept(), "SHAPE_AFTER_RETAIN_APPEND").toEqual(shape);
});

test("a store written before #4859, with facts on acknowledged turns, replays and prepares as before", () => {
  const { root, brain, store } = fixture();
  const facts = { device: "phone", sandbox: "Use the voyage scratch area." };
  const wire = `Sail.${block(["device: phone", "sandbox: Use the voyage scratch area."])}`;
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  mkdirSync(dirname(location(root, brain)), { recursive: true, mode: 0o700 });
  writeFileSync(
    location(root, brain),
    JSON.stringify({
      append: "Odysseus keeps the log.",
      delivered: facts,
      turns: {
        "turn-1": { original: "Sail.", wireDigest: digest(wire), facts, providerId: "provider-1" },
        "turn-2": {
          original: "Steer.",
          wireDigest: digest("Steer."),
          facts,
          providerId: "provider-2",
        },
      },
    }),
  );
  // Literals recorded from the tree before #4859.
  const lookup = store().userTexts();
  expect([
    lookup("provider-1", wire),
    lookup("provider-2", "Steer."),
    lookup("turn-1", wire),
  ]).toEqual(["Sail.", "Steer.", wire]);
  expect(store().prepare("Next.", { ...facts, device: "tablet" }).text).toBe(
    `Next.${block(["device: tablet"])}`,
  );
  store().acknowledge("turn-1");
  expect(store().prepare("Again.", facts).text, "LEGACY_TURN_ACKNOWLEDGES_ITS_FACTS").toBe(
    "Again.",
  );
});

// #5715: a once-per-chat fact rides the next turns until one carrying it is
// acknowledged, and is never queued again in that chat, a restart included.
test("a once-per-chat fact is delivered once, after the changed facts, and never again", () => {
  const { store } = fixture();
  const gone = "Turn temp from your previous answer is gone.";
  let asked = 0;
  const left = (value: string | undefined) => () => {
    asked++;
    return value;
  };
  expect(store().queueOnce("turnTemp", left(undefined)), "NOTHING_LEFT_QUEUES_NOTHING").toBe(false);
  const quiet = store().prepare("Sail", FACTS);
  expect(quiet.text, "NO_FACT_BEFORE_ANYTHING_LEFT").not.toContain(gone);
  store().acknowledge(quiet.id);
  expect(store().queueOnce("turnTemp", left(gone)), "FIRST_LEFTOVERS_QUEUE").toBe(true);
  expect(
    store().queueOnce("turnTemp", left("a later turn's leftovers")),
    "PENDING_NOT_REPLACED",
  ).toBe(false);
  const told = store().prepare("Row", { ...FACTS, device: "tablet" });
  expect(told.text, "ONCE_FACT_AFTER_CHANGED_FACTS").toBe(
    `Row${block(["device: tablet", `turnTemp: ${gone}`])}`,
  );
  // A send that was never acknowledged does not latch it: the retry carries it again.
  const retry = store().prepare("Row again", { ...FACTS, device: "tablet" });
  expect(retry.text, "UNACKNOWLEDGED_ONCE_FACT_RETRIED").toContain(`turnTemp: ${gone}`);
  store().acknowledge(retry.id);
  const before = asked;
  expect(store().queueOnce("turnTemp", left("/tmp/other")), "LATCHED_NOT_QUEUED").toBe(false);
  expect(asked, "LATCHED_NOT_LISTED").toBe(before);
  // A fresh store reads the same file, as after a server restart.
  const after = store().prepare("Anchor", { ...FACTS, device: "tablet" });
  expect(after.text, "ONCE_FACT_NOT_REPEATED_AFTER_RESTART").toBe("Anchor");
  expect(after.text, "NO_WITHDRAWAL_NOTICE_FOR_ONCE_FACT").not.toContain("No current host notice");
});

test("a queued once-per-chat fact survives a restart before its turn", () => {
  const { store } = fixture();
  expect(store().queueOnce("turnTemp", () => "Gone.")).toBe(true);
  expect(store().prepare("Sail", {}).text, "PENDING_SURVIVES_RESTART").toBe(
    `Sail${block(["turnTemp: Gone."])}`,
  );
});

test("a once-per-chat key is matched as an own key, never an inherited one", () => {
  const { store } = fixture();
  expect(store().queueOnce("turnTemp", () => "Gone.")).toBe(true);
  for (const key of ["constructor", "toString", "hasOwnProperty"])
    expect(
      store().queueOnce(key, () => `${key} fact`),
      `OWN_KEY_${key}`,
    ).toBe(true);
  expect(store().prepare("Sail", {}).text, "INHERITED_NAMES_DELIVERED").toContain(
    "toString: toString fact",
  );
});

// #5690: a next-turn note (how the previous turn ended) rides the next turns
// until one carrying it is acknowledged, then is gone; unlike a once-per-chat
// fact the key is never latched, so a later stop's note uses it again.
test("a next-turn note is delivered once, recognised on replay by ownership, and its key stays usable", () => {
  const { store } = fixture();
  const stopped =
    "The owner stopped the previous turn. Do not resume the interrupted calls unless asked.";
  // The facts were delivered on an earlier turn, so only the note is new.
  store().acknowledge(store().prepare("Sail", FACTS).id);
  store().queueNote("previousTurn", stopped);
  const told = store().prepare("Row on", FACTS);
  expect(told.text, "NOTE_IN_NEW_TAIL").toBe(`Row on${block([`previousTurn: ${stopped}`])}`);
  // A send that was never acknowledged keeps it: the retry carries it again.
  const retry = store().prepare("Row on", FACTS);
  expect(retry.text, "UNACKNOWLEDGED_NOTE_RETRIED").toContain(`previousTurn: ${stopped}`);
  store().acknowledge(retry.id, "native-row-on");
  expect(store().userText("native-row-on", retry.text), "OWNED_NOTE_STRIPPED_ON_REPLAY").toBe(
    "Row on",
  );
  // A user's own message that repeats the note's words is never stripped.
  const lookalike = `Row on${block([`previousTurn: ${stopped}`])}`;
  expect(store().userText("native-user-typed", lookalike), "LOOKALIKE_PRESERVED").toBe(lookalike);
  const after = store().prepare("Anchor", FACTS);
  expect(after.text, "NOTE_DELIVERED_ONCE").toBe("Anchor");
  expect(after.text, "NO_WITHDRAWAL_NOTICE_FOR_NOTE").not.toContain("No current host notice");
  store().acknowledge(after.id);
  // A later stop in the same chat: the same key carries its own note.
  store().queueNote("previousTurn", "The host stopped the previous turn.");
  expect(store().prepare("Beach", FACTS).text, "KEY_NOT_LATCHED").toBe(
    `Beach${block(["previousTurn: The host stopped the previous turn."])}`,
  );
});

test("acknowledging a turn that carried an older note keeps a newer one pending, even in the same words", () => {
  const { store } = fixture();
  const stopped = "The owner stopped the previous turn.";
  store().queueNote("previousTurn", stopped, "stop-1");
  const carried = store().prepare("Sail", {});
  // A second stop in the same words, before the first turn's acknowledgement.
  store().queueNote("previousTurn", stopped, "stop-2");
  store().acknowledge(carried.id);
  // A fresh store reads the same file, as after a server restart.
  expect(store().prepare("Row", {}).text, "NEWER_NOTE_SURVIVES").toBe(
    `Row${block([`previousTurn: ${stopped}`])}`,
  );
});

test("a note offered again after its delivery is not delivered twice", () => {
  const { store } = fixture();
  store().queueNote("previousTurn", "The host stopped the previous turn.", "stop-1");
  store().acknowledge(store().prepare("Sail", {}).id);
  // The host offers it again, as after a later turn whose backend call failed.
  store().queueNote("previousTurn", "The host stopped the previous turn.", "stop-1");
  expect(store().prepare("Row", {}).text, "DELIVERED_NOTE_NOT_REPEATED").toBe("Row");
});

// Review round 13 on #6403: notes are delivered in the order they were queued, so an earlier stop's note re-queued
// before the latest one reads first, even when the latest key was already pending.
test("notes are delivered in the order they were queued, a re-queued key last", () => {
  const { store } = fixture();
  store().queueNote("previousTurn", "NOTE-A", "stop-a");
  store().prepare("Sail", {});
  store().queueNote("earlierTurn1", "NOTE-A", "stop-a");
  store().queueNote("previousTurn", "NOTE-B", "stop-b");
  expect(store().prepare("Row", {}).text, "OLDEST_NOTE_FIRST").toBe(
    `Row${block(["earlierTurn1: NOTE-A", "previousTurn: NOTE-B"])}`,
  );
});

// #6506: a changed sandbox note is stated by its changed lines against the last acknowledged note.
const NOTE = [
  "# Where files go in this turn",
  "",
  "1. **Turn temp:** cleared when the turn ends.",
  "2. **Persistent areas: kept across turns.**",
  "   - **Scratch** `.brain/scratch/`: Odysseus's raft sketches.",
  "Host change journaling is active for this turn.",
  "- **Turn temp: 256 MiB.** Free some with turn_temp.",
  "Outbound requests from this worker go through the host's turn proxy.",
].join("\n");
const BY_LINE = { byLine: ["sandbox"] };
/** The note a by-line tail states with the note it was diffed against: its non-blank lines, sorted. */
function stated(delivered: string, text: string): string[] {
  const tail = text.slice(
    text.indexOf("sandbox: ") + "sandbox: ".length,
    text.lastIndexOf("\n[End"),
  );
  const [header, ...rest] = tail.split("\n");
  expect(header, "BY_LINE_REST_STILL_APPLIES").toBe(
    "Only these lines changed; every other line of the last sandbox fact still applies.",
  );
  const lines = delivered.split("\n").filter((line) => line.trim());
  let section: "withdrawn" | "added" | undefined;
  for (const line of rest) {
    if (line === "Withdrawn, no longer applies:") section = "withdrawn";
    else if (line === "Added or changed:") section = "added";
    else if (section === "withdrawn") lines.splice(lines.indexOf(line), 1);
    else lines.push(line);
  }
  return lines.sort();
}
const linesOf = (note: string) =>
  note
    .split("\n")
    .filter((line) => line.trim())
    .sort();

test("a changed by-line fact carries only its added and withdrawn lines, and says the rest still applies (#6506)", () => {
  const { store } = fixture();
  store().retainAppend("Odysseus's brief", { sandbox: NOTE, device: "desktop" });
  const next = NOTE.replace(
    "Host change journaling is active",
    "Host change journaling is unavailable",
  ).replace(
    "   - **Scratch**",
    "   - **Workspaces** `workspaces/`: the crew's tools.\n   - **Scratch**",
  );
  const turn = store().prepare("Row on", { sandbox: next, device: "desktop" }, BY_LINE);
  expect(turn.text, "BY_LINE_ONLY_CHANGED_LINES").toBe(
    `Row on${block([
      [
        "sandbox: Only these lines changed; every other line of the last sandbox fact still applies.",
        "Withdrawn, no longer applies:",
        "Host change journaling is active for this turn.",
        "Added or changed:",
        "   - **Workspaces** `workspaces/`: the crew's tools.",
        "Host change journaling is unavailable for this turn.",
      ].join("\n"),
    ])}`,
  );
  expect(stated(NOTE, turn.text)).toEqual(linesOf(next));
  // The acknowledged value is the whole note, so the next change is stated against it.
  store().acknowledge(turn.id);
  const again = store().prepare("Beach", { sandbox: NOTE, device: "desktop" }, BY_LINE);
  expect(stated(next, again.text), "BY_LINE_AGAINST_ACKNOWLEDGED_WHOLE").toEqual(linesOf(NOTE));
  store().acknowledge(again.id);
  // A key not named by line is still sent whole.
  const whole = store().prepare("Sail", { sandbox: next, device: "desktop" });
  expect(whole.text, "UNNAMED_KEY_WHOLE").toBe(`Sail${block([`sandbox: ${next}`])}`);
});

test("after a missed acknowledgement the next change is stated against the acknowledged note (#6506)", () => {
  const { store } = fixture();
  store().retainAppend("Odysseus's brief", { sandbox: NOTE });
  const second = NOTE.replace("256 MiB", "128 MiB");
  // Prepared and sent, but never acknowledged: the model may or may not have it.
  const missed = store().prepare("Row", { sandbox: second }, BY_LINE);
  expect(stated(NOTE, missed.text)).toEqual(linesOf(second));
  const third = second.replace(
    "Host change journaling is active",
    "Host change journaling is unavailable",
  );
  const turn = store().prepare("Row again", { sandbox: third }, BY_LINE);
  // Both changes, against the acknowledged note: with it, the tail states the current note exactly.
  expect(stated(NOTE, turn.text), "MISSED_ACK_CONVERGES").toEqual(linesOf(third));
  expect(turn.text).toContain("- **Turn temp: 256 MiB.** Free some with turn_temp.");
  store().acknowledge(turn.id);
  const fourth = third.replace("128 MiB", "64 MiB");
  const after = store().prepare("Land", { sandbox: fourth }, BY_LINE);
  expect(stated(third, after.text)).toEqual(linesOf(fourth));
  expect(after.text, "ACKNOWLEDGED_CHANGE_NOT_RESENT").not.toContain("journaling");
});

test("a by-line fact goes whole when first delivered, withdrawn or shorter whole, and not at all when no line changed (#6506)", () => {
  const { store } = fixture();
  const first = store().prepare("Sail", { sandbox: NOTE }, BY_LINE);
  expect(first.text, "FIRST_DELIVERY_WHOLE").toBe(`Sail${block([`sandbox: ${NOTE}`])}`);
  store().acknowledge(first.id);
  // A change no shorter as lines than the whole value is sent whole.
  const short = store().prepare("Row", { sandbox: "Read-only turn." }, BY_LINE);
  expect(short.text, "SHORTER_WHOLE").toBe(`Row${block(["sandbox: Read-only turn."])}`);
  // Only blank lines differ: nothing stated changed, so nothing is sent.
  const blank = store().prepare("Row", { sandbox: `${NOTE}\n\n` }, BY_LINE);
  expect(blank.text, "BLANK_LINES_ONLY_NO_TAIL").toBe("Row");
  store().acknowledge(blank.id);
  // Withdrawn key: the existing notice, then the next value whole.
  const gone = store().prepare("Beach", {}, BY_LINE);
  expect(gone.text).toBe(
    `Beach${block(["sandbox: No current host notice; the previous notice no longer applies."])}`,
  );
  store().acknowledge(gone.id);
  const back = store().prepare("Sail", { sandbox: NOTE }, BY_LINE);
  expect(back.text, "WHOLE_AFTER_WITHDRAWAL").toBe(`Sail${block([`sandbox: ${NOTE}`])}`);
});
