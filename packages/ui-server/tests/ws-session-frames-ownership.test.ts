/**
 * The WebSocket frames #5931 left with an existence check only answer the chat's account too (#5939), by the same
 * rule (`mayActOnSession`, `requireOwnedSession`): `local_exchange` records into a chat, `conversation_start` and a
 * conversation's resume bind a voice conversation to a chat, and `handoff_status` and a repeated `chat_message.handoff`
 * key name a handoff's destination. Another account is told exactly what an unknown session or key is told, frame for
 * frame, and nothing of it is recorded in the chat.
 *
 * The cast is #4594's and #5931's (`helpers/session-ownership-fixture.ts`): Odysseus on the ship and at Ithaca (one
 * account, two logins), Penelope as a proxy user and Mentor as a delegated agent (each its own account).
 */
import { afterEach, expect, test } from "bun:test";
import { until } from "../../../tests/helpers/until";
import {
  finishedChat,
  type Frame,
  ownershipFixture,
  type OwnershipDevice,
  type OwnershipFixture,
  renamed,
  SESSION,
  singleAccountPair,
  UNKNOWN,
} from "./helpers/session-ownership-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** What the host tells a caller of a session it does not have (`sessionNotFound`). */
const NOT_AVAILABLE =
  "This conversation is not available on this host. Start a New conversation; your draft is kept.";
/** What a handoff from a chat the host does not have for its caller is told (#5931). */
const UNKNOWN_SOURCE = "The source chat isn't known to this server.";
/** A handoff key no handoff ever held. */
const NEVER_MINTED = "handoff-never-minted";

const exchange = (id: string) => ({
  id,
  command: "stats",
  prompt: "Stats",
  answer: [{ kind: "receipt", title: "Hall", rows: [{ k: "suitors", v: "108" }] }],
  context: "## Hall\nsuitors: 108",
});

const exchangeAnswered = (exchangeId: string) => (frames: Frame[]) =>
  frames.some((x) => x.type === "local_exchange_result" && x.exchangeId === exchangeId);

/** The exchanges recorded against a chat, by id. */
const recorded = (f: OwnershipFixture, sessionId: string) =>
  (
    f.db
      .query("SELECT exchange_id FROM local_exchanges WHERE session_id=? ORDER BY exchange_id")
      .all(sessionId) as { exchange_id: string }[]
  ).map((row) => row.exchange_id);

/** A voice start's answer has ended: its refusal, the conversation it opened, or that conversation's close. */
const voiceSettled = (requestId: string) => (frames: Frame[]) =>
  frames.some(
    (x) =>
      ((x.type === "error" || x.type === "conversation_closed") && x.requestId === requestId) ||
      x.type === "conversation_opened",
  );

/** A resume's answer has ended: its refusal, or the replay's closing status. */
const resumeSettled = (sessionId: string) => (frames: Frame[]) =>
  frames.some((x) => (x.type === "error" || x.type === "status") && x.sessionId === sessionId);

const handoff = (handoffId: string, requestId = handoffId, sourceSessionId = SESSION) => ({
  type: "chat_message",
  text: "Carry on from the hall",
  providerId: "default",
  requestId,
  handoff: { handoffId, sourceSessionId, references: [] },
});

/** A handoff request's answer has ended: its refusal, a receipt for its key, or the destination it started. */
const handoffAnswered = (requestId: string, handoffId: string) => (frames: Frame[]) =>
  frames.some(
    (x) =>
      ((x.type === "error" || x.type === "session_info") && x.requestId === requestId) ||
      (x.type === "handoff_receipt" && x.handoffId === handoffId),
  );

const receipt = (handoffId: string) => (frames: Frame[]) =>
  frames.some((x) => x.type === "handoff_receipt" && x.handoffId === handoffId);

const outsiders = (penelope: OwnershipDevice, mentor: OwnershipDevice) =>
  [
    ["PENELOPE", penelope],
    ["MENTOR", mentor],
  ] as const;

test("another account's local_exchange naming a chat is told what an unknown session is told, and nothing reaches the chat or its next prompt", async () => {
  const f = await ownershipFixture(cleanups);
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope),
    mentor = await f.device(f.mentor);
  await finishedChat(f, ship, "Set sail for Ithaca");

  for (const [label, outsider] of outsiders(penelope, mentor)) {
    const sent = exchange(`${label.toLowerCase()}-count`);
    const foreign = await outsider.answer(
      { type: "local_exchange", sessionId: SESSION, exchange: sent },
      exchangeAnswered(sent.id),
      `${label}'s exchange`,
    );
    const unknown = await outsider.answer(
      { type: "local_exchange", sessionId: UNKNOWN, exchange: sent },
      exchangeAnswered(sent.id),
      `${label}'s unknown exchange`,
    );
    expect(unknown, `${label}_UNKNOWN_EXCHANGE_IS_KEPT`).toEqual([
      { type: "local_exchange_result", sessionId: UNKNOWN, exchangeId: sent.id, saved: true },
    ]);
    expect(renamed(foreign, SESSION, UNKNOWN), `${label}_EXCHANGE_ANSWERED_AS_UNKNOWN`).toEqual(
      renamed(unknown, SESSION, UNKNOWN),
    );
  }
  await f.host.catalog.settled?.();
  expect(recorded(f, SESSION), "FOREIGN_EXCHANGE_RECORDS_NOTHING").toEqual([]);

  // The chat's next prompt carries none of it.
  const starts = f.starts.length;
  ship.send({ type: "chat_message", text: "Onward to the hall", sessionId: SESSION });
  await until(() => f.starts.length === starts + 1, "the next turn");
  expect(f.starts.at(-1)!.prompt, "FOREIGN_EXCHANGE_NOT_IN_NEXT_PROMPT").not.toContain("suitors");

  // Another login of the owner's account records one.
  const own = await home.answer(
    { type: "local_exchange", sessionId: SESSION, exchange: exchange("home-count") },
    exchangeAnswered("home-count"),
    "Ithaca's exchange",
  );
  expect(own, "HOME_EXCHANGE_KEPT").toEqual([
    { type: "local_exchange_result", sessionId: SESSION, exchangeId: "home-count", saved: true },
  ]);
  await f.host.catalog.settled?.();
  expect(recorded(f, SESSION), "HOME_EXCHANGE_RECORDED").toEqual(["home-count"]);
});

test("another account's conversation start or resume naming a chat is told what an unknown chat is told, and adds no record to it", async () => {
  const f = await ownershipFixture(cleanups, { conversation: true });
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope),
    mentor = await f.device(f.mentor);
  await finishedChat(f, ship, "Set sail for Ithaca");
  /** Every ownership record a voice conversation adds to a chat: its dialogue owner and its epoch bindings. */
  const records = () => ({
    dialogue: f.db
      .query("SELECT principal_id FROM dialogue_owners WHERE session_id=?")
      .all(SESSION),
    epochs: f.db
      .query("SELECT principal_id FROM conversation_epochs WHERE session_id=?")
      .all(SESSION),
  });
  const before = records();
  expect(before, "THE_VOYAGE_HAS_NO_VOICE_RECORD").toEqual({ dialogue: [], epochs: [] });

  for (const [label, outsider] of outsiders(penelope, mentor)) {
    const requestId = `${label.toLowerCase()}-voice`;
    const foreign = await outsider.answer(
      { type: "conversation_start", sessionId: SESSION, requestId },
      voiceSettled(requestId),
      `${label}'s voice start`,
    );
    const unknown = await outsider.answer(
      { type: "conversation_start", sessionId: UNKNOWN, requestId },
      voiceSettled(requestId),
      `${label}'s unknown voice start`,
    );
    expect(unknown, `${label}_UNKNOWN_VOICE_START_IS_SESSION_NOT_FOUND`).toEqual([
      {
        type: "error",
        sessionId: UNKNOWN,
        requestId,
        code: "SESSION_NOT_FOUND",
        message: NOT_AVAILABLE,
      },
    ]);
    expect(renamed(foreign, SESSION, UNKNOWN), `${label}_VOICE_START_ANSWERED_AS_UNKNOWN`).toEqual(
      renamed(unknown, SESSION, UNKNOWN),
    );
  }

  // Penelope opens a conversation of her own, then resumes it naming the voyage.
  const opened = await penelope.answer(
    { type: "conversation_start", requestId: "penelope-own" },
    voiceSettled("penelope-own"),
    "Penelope's own voice start",
  );
  const conversationId = opened.find((x) => x.type === "conversation_opened")?.conversationId;
  expect(conversationId, "PENELOPE_OPENS_HER_OWN").toBeString();
  // The unknown id first: a resume that is admitted binds the conversation to its chat.
  const unknownResume = await penelope.answer(
    {
      type: "conversation_start",
      conversationId,
      sessionId: UNKNOWN,
      requestId: "penelope-resume",
    },
    voiceSettled("penelope-resume"),
    "Penelope's unknown voice resume",
  );
  const foreignResume = await penelope.answer(
    {
      type: "conversation_start",
      conversationId,
      sessionId: SESSION,
      requestId: "penelope-resume",
    },
    voiceSettled("penelope-resume"),
    "Penelope's voice resume",
  );
  expect(unknownResume, "UNKNOWN_VOICE_RESUME_IS_SESSION_NOT_FOUND").toEqual([
    {
      type: "error",
      sessionId: UNKNOWN,
      requestId: "penelope-resume",
      code: "SESSION_NOT_FOUND",
      message: NOT_AVAILABLE,
    },
  ]);
  expect(renamed(foreignResume, SESSION, UNKNOWN), "VOICE_RESUME_ANSWERED_AS_UNKNOWN").toEqual(
    renamed(unknownResume, SESSION, UNKNOWN),
  );
  await f.host.catalog.settled?.();
  expect(records(), "FOREIGN_VOICE_ADDS_NO_RECORD").toEqual(before);
  expect(f.live!.sessions, "FOREIGN_VOICE_OPENS_NO_PROVIDER_ON_THE_CHAT").toHaveLength(1);

  // Another login of the owner's account opens voice on the chat, and the chat stays its account's.
  const own = await home.answer(
    { type: "conversation_start", sessionId: SESSION, requestId: "home-voice" },
    voiceSettled("home-voice"),
    "Ithaca's voice start",
  );
  expect(
    own.some((x) => x.type === "conversation_opened" && x.sessionId === SESSION),
    "HOME_OPENS_VOICE_ON_THE_CHAT",
  ).toBe(true);
  await f.host.catalog.settled?.();
  const replay = await ship.answer(
    { type: "session_resume", sessionId: SESSION },
    resumeSettled(SESSION),
    "the ship's resume",
  );
  expect(
    replay.some((x) => x.type === "session_info" && x.sessionId === SESSION),
    "OWNER_KEEPS_THE_CHAT",
  ).toBe(true);
});

test("another account's handoff_status or repeated handoff key is told what an unknown key is told, and learns no destination", async () => {
  const f = await ownershipFixture(cleanups);
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope),
    mentor = await f.device(f.mentor);
  await finishedChat(f, ship, "Set sail for Ithaca");
  await ship.answer(handoff("ithaca-handoff"), () => f.bridges.length === 2, "the ship's handoff");
  await f.host.catalog.settled?.();
  const destination = (
    f.db.query("SELECT id FROM sessions WHERE handoff_id=?").get("ithaca-handoff") as {
      id: string;
    } | null
  )?.id;
  expect(destination, "THE_HANDOFF_IS_LINKED").toBe("loom-of-penelope");
  const starts = f.starts.length;
  // The destination's turn still runs, so its key is still held: by the ship's own attempt.
  const held = [...f.host.coordinator.handoffs];

  for (const [label, outsider] of outsiders(penelope, mentor)) {
    const foreign = await outsider.answer(
      { type: "handoff_status", handoffId: "ithaca-handoff" },
      receipt("ithaca-handoff"),
      `${label}'s status`,
    );
    const unknown = await outsider.answer(
      { type: "handoff_status", handoffId: NEVER_MINTED },
      receipt(NEVER_MINTED),
      `${label}'s unknown status`,
    );
    expect(unknown, `${label}_UNKNOWN_KEY_STATUS_IS_NONE`).toEqual([
      { type: "handoff_receipt", handoffId: NEVER_MINTED, state: "none" },
    ]);
    expect(
      renamed(foreign, "ithaca-handoff", NEVER_MINTED),
      `${label}_STATUS_ANSWERED_AS_UNKNOWN`,
    ).toEqual(renamed(unknown, "ithaca-handoff", NEVER_MINTED));

    // The same request under the repeated key and under a key no handoff holds.
    const requestId = `${label.toLowerCase()}-again`;
    const repeated = await outsider.answer(
      handoff("ithaca-handoff", requestId),
      handoffAnswered(requestId, "ithaca-handoff"),
      `${label}'s repeated key`,
    );
    const fresh = await outsider.answer(
      handoff(`${label.toLowerCase()}-fresh`, requestId),
      handoffAnswered(requestId, `${label.toLowerCase()}-fresh`),
      `${label}'s fresh key`,
    );
    expect(fresh, `${label}_FRESH_KEY_FROM_THE_CHAT_IS_UNKNOWN_SOURCE`).toEqual([
      { type: "error", code: "HANDOFF_REJECTED", message: UNKNOWN_SOURCE, requestId },
    ]);
    expect(repeated, `${label}_REPEATED_KEY_ANSWERED_AS_UNKNOWN`).toEqual(fresh);
    expect(JSON.stringify(outsider.frames), `${label}_LEARNS_NO_DESTINATION`).not.toContain(
      destination!,
    );
  }
  expect(f.starts.length, "FOREIGN_KEY_STARTS_NOTHING").toBe(starts);
  expect([...f.host.coordinator.handoffs], "FOREIGN_KEY_REGISTERS_NOTHING").toEqual(held);

  // Another login of the owner's account is told the destination either way.
  const created = {
    type: "handoff_receipt",
    handoffId: "ithaca-handoff",
    state: "created",
    sessionId: destination!,
  } as const;
  expect(
    await home.answer(
      { type: "handoff_status", handoffId: "ithaca-handoff" },
      receipt("ithaca-handoff"),
      "Ithaca's status",
    ),
    "HOME_STATUS_NAMES_THE_DESTINATION",
  ).toEqual([created]);
  expect(
    await home.answer(
      handoff("ithaca-handoff", "home-again"),
      handoffAnswered("home-again", "ithaca-handoff"),
      "Ithaca's repeated key",
    ),
    "HOME_REPEATED_KEY_NAMES_THE_DESTINATION",
  ).toEqual([created]);
});

test("while a handoff's destination is unnamed, only its starter's account is told it is pending", async () => {
  const f = await ownershipFixture(cleanups);
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope),
    mentor = await f.device(f.mentor);
  await finishedChat(f, ship, "Set sail for Ithaca");
  const announce = f.holdAnnouncement();
  ship.send(handoff("ithaca-handoff"));
  await until(
    () => f.starts.length === 2 && f.host.coordinator.handoffs.has("ithaca-handoff"),
    "the handoff in flight",
  );
  for (const [label, outsider] of outsiders(penelope, mentor)) {
    const foreign = await outsider.answer(
      { type: "handoff_status", handoffId: "ithaca-handoff" },
      receipt("ithaca-handoff"),
      `${label}'s status`,
    );
    expect(
      renamed(foreign, "ithaca-handoff", NEVER_MINTED),
      `${label}_PENDING_STATUS_ANSWERED_AS_UNKNOWN`,
    ).toEqual([
      JSON.stringify({ type: "handoff_receipt", handoffId: NEVER_MINTED, state: "none" }),
    ]);
    const requestId = `${label.toLowerCase()}-again`;
    expect(
      await outsider.answer(
        handoff("ithaca-handoff", requestId),
        handoffAnswered(requestId, "ithaca-handoff"),
        `${label}'s repeated key`,
      ),
      `${label}_PENDING_REPEATED_KEY_ANSWERED_AS_UNKNOWN`,
    ).toEqual([{ type: "error", code: "HANDOFF_REJECTED", message: UNKNOWN_SOURCE, requestId }]);
  }
  const pending = [
    { type: "handoff_receipt", handoffId: "ithaca-handoff", state: "pending" } as const,
  ];
  expect(
    await home.answer(
      { type: "handoff_status", handoffId: "ithaca-handoff" },
      receipt("ithaca-handoff"),
      "Ithaca's status",
    ),
    "HOME_STATUS_IS_PENDING",
  ).toEqual(pending);
  expect(
    await home.answer(
      handoff("ithaca-handoff", "home-again"),
      handoffAnswered("home-again", "ithaca-handoff"),
      "Ithaca's repeated key",
    ),
    "HOME_REPEATED_KEY_IS_PENDING",
  ).toEqual(pending);
  expect(f.starts.length, "PENDING_KEY_STARTS_ONE_DESTINATION").toBe(2);
  announce();
  await until(() => f.bridges.length === 2, "the destination");
});

for (const mode of ["none", "tailscale", "passkey"] as const)
  test(`a single-account host in auth mode ${mode} records an exchange, opens voice and reads a handoff on its own chat from a second connection`, async () => {
    const f = await ownershipFixture(cleanups, { conversation: true });
    const [first, second] = singleAccountPair(f, mode);
    const a = await f.device(first),
      b = await f.device(second);
    await finishedChat(f, a, "Set sail for Ithaca");
    await a.answer(handoff("mode-handoff"), () => f.bridges.length === 2, "the handoff");
    await f.host.catalog.settled?.();
    const label = mode.toUpperCase();

    expect(
      await b.answer(
        { type: "local_exchange", sessionId: SESSION, exchange: exchange("mode-count") },
        exchangeAnswered("mode-count"),
        "the exchange",
      ),
      `${label}_EXCHANGE_KEPT`,
    ).toEqual([
      { type: "local_exchange_result", sessionId: SESSION, exchangeId: "mode-count", saved: true },
    ]);
    await f.host.catalog.settled?.();
    expect(recorded(f, SESSION), `${label}_EXCHANGE_RECORDED`).toEqual(["mode-count"]);
    expect(
      await b.answer(
        { type: "handoff_status", handoffId: "mode-handoff" },
        receipt("mode-handoff"),
        "the status",
      ),
      `${label}_STATUS_NAMES_THE_DESTINATION`,
    ).toEqual([
      {
        type: "handoff_receipt",
        handoffId: "mode-handoff",
        state: "created",
        sessionId: "loom-of-penelope",
      },
    ]);
    expect(
      await b.answer(
        handoff("mode-handoff", "mode-again"),
        handoffAnswered("mode-again", "mode-handoff"),
        "the repeated key",
      ),
      `${label}_REPEATED_KEY_NAMES_THE_DESTINATION`,
    ).toEqual([
      {
        type: "handoff_receipt",
        handoffId: "mode-handoff",
        state: "created",
        sessionId: "loom-of-penelope",
      },
    ]);
    const voice = await b.answer(
      { type: "conversation_start", sessionId: SESSION, requestId: "mode-voice" },
      voiceSettled("mode-voice"),
      "the voice start",
    );
    const opened = voice.find((x) => x.type === "conversation_opened");
    expect(opened?.sessionId, `${label}_OPENS_VOICE_ON_OWN_CHAT`).toBe(SESSION);
    const resumed = await b.answer(
      {
        type: "conversation_start",
        conversationId: opened!.conversationId,
        requestId: "mode-resume",
      },
      voiceSettled("mode-resume"),
      "the voice resume",
    );
    expect(
      resumed.some((x) => x.type === "conversation_opened" && x.sessionId === SESSION),
      `${label}_RESUMES_VOICE_ON_OWN_CHAT`,
    ).toBe(true);
  });

/** A chat with no ownership record keeps the admission #5931 gives it (#5940 decides its future). */
test("a chat with no ownership record still takes another caller's exchange and voice start", async () => {
  const f = await ownershipFixture(cleanups, { conversation: true });
  const penelope = await f.device(f.penelope);
  f.db.run(
    "INSERT INTO sessions(id,title,created_at,last_active_at,backend_id) VALUES ('aeolus-bag','The bag of winds',0,0,'fake')",
  );
  f.held.add("aeolus-bag");
  await penelope.answer(
    { type: "local_exchange", sessionId: "aeolus-bag", exchange: exchange("unowned-count") },
    exchangeAnswered("unowned-count"),
    "the exchange",
  );
  await f.host.catalog.settled?.();
  expect(recorded(f, "aeolus-bag"), "UNOWNED_CHAT_EXCHANGE_RECORDED").toEqual(["unowned-count"]);
  const voice = await penelope.answer(
    { type: "conversation_start", sessionId: "aeolus-bag", requestId: "unowned-voice" },
    voiceSettled("unowned-voice"),
    "the voice start",
  );
  expect(
    voice.some((x) => x.type === "conversation_opened"),
    "UNOWNED_CHAT_OPENS_VOICE",
  ).toBe(true);
});
