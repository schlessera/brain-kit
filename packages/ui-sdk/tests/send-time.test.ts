import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sessionPromptContext,
  sessionPromptContextLocation,
} from "../src/server/session-prompt-context.js";
import { formatSendTime, type TurnSendTime } from "../src/server/send-time.js";
import { composeHandoffText, parseHandoffText } from "../src/protocol.js";

// #5713: a send time is told only when it is news. The clock is the host's
// receipt time each test passes in, so every instant here is fixed.
const MINUTE = 60_000;
/** 2026-07-12 09:14 in Ithaca's zone (+03:00). */
const SAILED = Date.UTC(2026, 6, 12, 6, 14);
const ZONE = "Europe/Athens";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "send-time-"));
  roots.push(root);
  const brain = join(root, "ithaca");
  mkdirSync(brain);
  const host = join(root, "host");
  const store = () => sessionPromptContext(host, brain, "odysseus-session");
  store().retainAppend("Odysseus keeps the log.");
  /** Prepare and deliver one message; returns the text the model received. */
  const send = (
    text: string,
    sendTime: TurnSendTime | undefined,
    /** `null`: the client reported no zone. */
    zone: string | null = ZONE,
  ) => {
    const turn = store().prepare(text, {}, { sendTime, timeZone: zone ?? undefined });
    store().acknowledge(turn.id);
    return turn;
  };
  const snapshot = () => {
    const { dir, name } = sessionPromptContextLocation(host, brain, "odysseus-session");
    return JSON.parse(readFileSync(join(dir, name), "utf8"));
  };
  return { store, send, snapshot };
}
const sentLine = (text: string) => text.split("\n").find((line) => line.startsWith("sent: "));

test("the time renders in the user's zone with its offset, and in UTC with +00:00 when the zone is unknown", () => {
  expect(formatSendTime(SAILED, ZONE).stamp).toBe("2026-07-12 09:14 +03:00");
  expect(formatSendTime(SAILED, "Asia/Kolkata").stamp).toBe("2026-07-12 11:44 +05:30");
  expect(formatSendTime(SAILED, undefined).stamp, "UNKNOWN_ZONE_IS_UTC").toBe(
    "2026-07-12 06:14 +00:00",
  );
  expect(formatSendTime(SAILED, "Ithaca/Harbour").stamp, "INVALID_ZONE_IS_UTC").toBe(
    "2026-07-12 06:14 +00:00",
  );
  const { send } = fixture();
  expect(sentLine(send("Odysseus sets sail", { at: SAILED }, null).text)).toBe(
    "sent: 2026-07-12 06:14 +00:00",
  );
});

test("the first message, a gap of an hour or more, and a new local date are news; ten minutes later is not", () => {
  const { send, snapshot } = fixture();
  const first = send("Odysseus sets sail", { at: SAILED });
  expect(sentLine(first.text), "FIRST_MESSAGE_LINE").toBe("sent: 2026-07-12 09:14 +03:00");
  const soon = send("Count the oars", { at: SAILED + 10 * MINUTE });
  expect(soon.text, "TEN_MINUTES_NO_LINE").toBe("Count the oars");
  const later = send("Polyphemus is awake", { at: SAILED + 71 * MINUTE });
  expect(sentLine(later.text), "GAP_LINE").toBe("sent: 2026-07-12 10:25 +03:00");
  // 23:50 and then 00:05 local: fifteen minutes apart, on another date.
  const lateNight = Date.UTC(2026, 6, 12, 20, 50);
  expect(sentLine(send("Keep watch", { at: lateNight }).text)).toBeDefined();
  const midnight = send("Who has the watch?", { at: lateNight + 15 * MINUTE });
  expect(sentLine(midnight.text), "NEW_DATE_LINE").toBe("sent: 2026-07-13 00:05 +03:00");
  // One-shot: the fact never joins the delivered facts.
  expect(snapshot().delivered, "SEND_TIME_NEVER_DELIVERED_FACT").toEqual({});
});

test("a turn without the line adds no withdrawal for the send time", () => {
  const { send } = fixture();
  send("Odysseus sets sail", { at: SAILED });
  const next = send("Count the oars", { at: SAILED + 5 * MINUTE });
  expect(next.text, "NO_SEND_TIME_WITHDRAWAL").not.toContain("No current host notice");
  expect(next.text).not.toContain("Host context for this turn");
  const none = send("And the sails", undefined);
  expect(none.text, "ABSENT_SEND_TIME_NO_WITHDRAWAL").toBe("And the sails");
});

test("only a delivered message moves the chat's last send time", () => {
  const { store, send } = fixture();
  // Prepared, never acknowledged: the model never saw it.
  store().prepare("Lost to the storm", {}, { sendTime: { at: SAILED }, timeZone: ZONE });
  const next = send("Odysseus sets sail", { at: SAILED + 5 * MINUTE });
  expect(sentLine(next.text), "UNDELIVERED_IS_NOT_PREVIOUS").toBe("sent: 2026-07-12 09:19 +03:00");
});

test("a delayed message carries its original send time and when it was delivered", () => {
  const { send } = fixture();
  send("Odysseus sets sail", { at: SAILED });
  const retried = send("The meeting notes from Aeolus", {
    at: SAILED + 5 * MINUTE,
    delayed: { reason: "retry", deliveredAt: SAILED + 6 * 60 * MINUTE + 6 * MINUTE },
  });
  expect(sentLine(retried.text), "RETRY_ORIGINAL_TIME").toBe(
    "sent: 2026-07-12 09:19 +03:00 (delivered 15:20 after a retry)",
  );
  const queued = send("And the oars", {
    at: SAILED + 6 * 60 * MINUTE + 7 * MINUTE,
    delayed: { reason: "queued", deliveredAt: SAILED + 6 * 60 * MINUTE + 9 * MINUTE },
  });
  expect(sentLine(queued.text), "QUEUED_IS_ALWAYS_NEWS").toBe(
    "sent: 2026-07-12 15:21 +03:00 (delivered 15:23 after it waited for the turn before it)",
  );
  const overnight = send("Next morning", {
    at: SAILED + 7 * 60 * MINUTE,
    delayed: { reason: "retry", deliveredAt: SAILED + 24 * 60 * MINUTE },
  });
  expect(sentLine(overnight.text), "DELIVERED_ANOTHER_DAY_NAMES_DATE").toBe(
    "sent: 2026-07-12 16:14 +03:00 (delivered 2026-07-13 09:14 after a retry)",
  );
});

test("a delivery across a daylight-saving change names its own offset", () => {
  const { send } = fixture();
  // Ithaca's clocks fall back from 04:00 +03:00 to 03:00 +02:00 on 2026-10-25.
  const received = Date.UTC(2026, 9, 25, 0, 55);
  const queued = send("Light the lamps", {
    at: received,
    delayed: { reason: "queued", deliveredAt: received + 10 * MINUTE },
  });
  expect(sentLine(queued.text), "DST_DELIVERY_NAMES_OFFSET").toBe(
    "sent: 2026-10-25 03:55 +03:00 (delivered 2026-10-25 03:05 +02:00 after it waited for the turn before it)",
  );
});

test("a retained request with no stored time carries no line and invents none", () => {
  const { send } = fixture();
  const retried = send("The meeting notes from Aeolus", {
    delayed: { reason: "retry", deliveredAt: SAILED },
  });
  expect(retried.text, "UNKNOWN_SEND_TIME_NO_LINE").toBe("The meeting notes from Aeolus");
  // It moved nothing: the next message is still the chat's first known one.
  const next = send("Odysseus sets sail", { at: SAILED + 5 * MINUTE });
  expect(sentLine(next.text)).toBe("sent: 2026-07-12 09:19 +03:00");
});

test("replay recovers the user's own text without the block", () => {
  const { store } = fixture();
  const turn = store().prepare(
    "Odysseus sets sail",
    {},
    { sendTime: { at: SAILED }, timeZone: ZONE },
  );
  expect(turn.text).toContain("Host context for this turn");
  store().acknowledge(turn.id, "provider-1");
  expect(store().userText("provider-1", turn.text), "REPLAY_ORIGINAL").toBe("Odysseus sets sail");
  expect(store().userTexts()("provider-1", turn.text)).toBe("Odysseus sets sail");
});

test("a handoff destination's first message carries the line, and its card still parses from the replayed text", () => {
  const { store } = fixture();
  const handoff = composeHandoffText("Odysseus left Troy; the crew waits at Ismarus.", [
    "notes/voyage.md",
  ]);
  const turn = store().prepare(handoff, {}, { sendTime: { at: SAILED }, timeZone: ZONE });
  expect(sentLine(turn.text), "HANDOFF_FIRST_MESSAGE_LINE").toBe("sent: 2026-07-12 09:14 +03:00");
  store().acknowledge(turn.id, "provider-1");
  expect(
    parseHandoffText(store().userText("provider-1", turn.text)),
    "HANDOFF_CARD_UNAFFECTED",
  ).toEqual(parseHandoffText(handoff));
});
