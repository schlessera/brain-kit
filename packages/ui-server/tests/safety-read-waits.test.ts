/**
 * Which submitted writes a chat's safety read waits for (#6829): every one that can change what its page says or who
 * may read it, and no other chat's. The database is a file with its real write worker, and each barrier is that
 * worker held on a real call, so a read is answered or not while a known write is still uncommitted.
 *
 * Every row runs three times: for the read chat, where the read must wait and then say what the committed state says;
 * for another chat, where it must answer with the write still held; and with nothing held, as the control.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "../../../tests/helpers/until";
import { createOffloopActivityStore } from "../src/activity/store-writes";
import { createReferenceReads } from "../src/brain/reference-read";
import { registerReferenceWrites } from "../src/brain/reference-writes";
import { accountWrites, registerAccountWrites } from "../src/db/account-writes";
import { createPrincipal, isUsablePrincipal, resolvePrincipal } from "../src/db/principals";
import { createGovernanceWrites } from "../src/governance/event-writes";
import type { GovernanceEventInput } from "../src/governance/events";
import { occurrence } from "../src/governance/occurrence";
import { SafetyHistory } from "../src/governance/safety-history";
import { safetyQueue } from "../src/governance/safety-queue";
import type { SafetyReviewBody } from "../src/governance/safety-reviews";
import { safetyWritesSettled } from "../src/governance/safety-writes";
import { createSessionCatalog } from "../src/ws/session-catalog";
import { heldWriter } from "./helpers/held-writer";
import {
  createTestUiDb as createUiDb,
  openTestSqliteWriter as openSqliteWriter,
} from "./helpers/seed-ui-db";
import { storageDeadlineClock } from "./helpers/storage-deadline-clock";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A chat with a clean, finished turn of its own, and turns and owners the writes below can move into it. */
interface Chat {
  session: string;
  /** The login that wrote it: each chat has its own, of the one account. */
  principal: ReturnType<typeof createPrincipal>;
  /** Begun and ready, bound to the chat. */
  open: string;
  /** Begun and not ready, bound to the chat. */
  begun: string;
  /** Begun and ready with an input to review, and bound to no chat. */
  loose: string;
  binding(turn: string): string;
}

async function strait() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-safety-waits-")),
    path = join(root, "ui.db"),
    db = createUiDb(path),
    writer = openSqliteWriter(db);
  cleanups.push(async () => {
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  registerAccountWrites(db, writer);
  registerReferenceWrites(db, writer);
  const writes = createGovernanceWrites(db, writer);
  const catalog = createSessionCatalog(() => db, undefined, undefined, {
    pricing: { resolve: () => null },
    store: createOffloopActivityStore(db, writer),
    governance: writes,
    writer,
  });
  const reads = createReferenceReads({
    db,
    brain: "ithaca",
    sources: undefined as never,
    pool: undefined as never,
    transport: undefined as never,
  });
  const history = new SafetyHistory(
    db,
    (principal) => {
      const current = resolvePrincipal(db, principal.id);
      return !!current && isUsablePrincipal(current, Date.now());
    },
    (principalId, target) => safetyWritesSettled(db, principalId, target),
  );
  cleanups.push(() => history.close());

  const begin = async (chat: Omit<Chat, "binding">, turn: string, ready = true) => {
    await writes.safetyBegin({
      turnId: turn,
      bindingId: `${turn}-binding`,
      sessionId: null,
      principalId: chat.principal.id,
      backendId: "claude",
      at: 0,
    });
    if (ready) await writes.safetyReady(turn, "claude", 1);
  };
  const chat = async (session: string): Promise<Chat> => {
    const principal = createPrincipal(db, {
      authMethod: "password",
      label: session,
      ttlSeconds: 3600,
    });
    const made = {
      session,
      principal,
      open: `${session}-open`,
      begun: `${session}-begun`,
      loose: `${session}-loose`,
    };
    const first = `${session}-first`;
    await begin(made, first);
    catalog.persistSessionStub(session, session, "claude", "claude", principal.id, first);
    await catalog.settled!();
    await writes.bind(first, session);
    await writes.safetyEnd(first);
    return { ...made, binding: (turn) => `${turn}-binding` };
  };
  const scylla = await chat("scylla"),
    charybdis = await chat("charybdis");
  const held = await heldWriter(writer, path);
  cleanups.push(() => held.close());

  const read = (of: Chat) => history.read(of.principal, { sessionId: of.session });
  return {
    db,
    path,
    writer,
    writes,
    catalog,
    reads,
    history,
    scylla,
    charybdis,
    held,
    read,
    begin,
  };
}
type Strait = Awaited<ReturnType<typeof strait>>;

const taint = (chat: Chat, turn: string | null, session: string | null) =>
  ({
    kind: "taint",
    turnId: turn,
    sessionId: session,
    actor: "interactive",
    model: null,
    profile: "governed",
    payload: {
      source: "web_fetch",
      tool: "WebFetch",
      detail: null,
      ...(turn
        ? {
            occurrence: occurrence(
              chat.binding(turn),
              "tool_web_input",
              crypto.randomUUID(),
              "open",
            ),
          }
        : {}),
    },
  }) as GovernanceEventInput<"taint">;
const review = (h: Strait, chat: Chat): SafetyReviewBody => ({
  version: 1,
  session: h.writes.safety(null, chat.session).session!,
  occurrenceId: "siren-song",
  expectedEvidenceRevision: "1",
  verdict: "safe",
});

interface Row {
  /** What must be stored before the writer is held. */
  given?(h: Strait, chat: Chat): Promise<unknown>;
  /** Submits the write; its outcome is its own business. */
  submit(h: Strait, chat: Chat): unknown;
  /** It restricts the chat, which was not restricted before it. */
  protects?: true;
  /** The page may name the write as pending, not yet as stored. */
  pends?: true;
  /** The chat is gone, or its reader is: no page follows. */
  refuses?: true;
}
const openTurn = async (h: Strait, chat: Chat) => {
  await h.begin(chat, chat.open);
  await h.writes.bind(chat.open, chat.session);
};
const begunTurn = async (h: Strait, chat: Chat) => {
  await h.begin(chat, chat.begun, false);
  await h.writes.bind(chat.begun, chat.session);
};
const looseTurn = async (h: Strait, chat: Chat) => {
  await h.begin(chat, chat.loose);
  await h.writes.firstTaint(taint(chat, chat.loose, null));
};
const ROWS: Record<string, Row> = {
  "a turn that begins": {
    submit: (h, chat) =>
      h.writes.safetyBegin({
        turnId: "next",
        bindingId: "next-binding",
        sessionId: chat.session,
        principalId: chat.principal.id,
        backendId: "claude",
        at: 0,
      }),
    protects: true,
  },
  "a turn's acknowledgement": {
    given: begunTurn,
    submit: (h, chat) => h.writes.safetyReady(chat.begun, "claude", 1),
  },
  "a call that owes its result": {
    given: openTurn,
    submit: (h, chat) => h.writes.safetyOblige(chat.open, "owed", "use-1", "WebFetch"),
  },
  "a call discharged": {
    given: async (h, chat) => {
      await openTurn(h, chat);
      await h.writes.safetyOblige(chat.open, "owed", "use-1", "WebFetch");
    },
    submit: (h, chat) => h.writes.safetyDischarge(chat.open, "owed"),
  },
  "a turn's end": {
    given: openTurn,
    submit: (h, chat) => h.writes.safetyEnd(chat.open),
  },
  "a turn's end that still owes a result": {
    given: async (h, chat) => {
      await openTurn(h, chat);
      await h.writes.safetyOblige(chat.open, "owed", "use-1", "WebFetch");
    },
    submit: (h, chat) => h.writes.safetyEnd(chat.open),
    protects: true,
  },
  "a turn's failure": {
    given: openTurn,
    submit: (h, chat) => h.writes.safetyFail(chat.open, new Error("Zeus splits the mast")),
    protects: true,
  },
  "a taint": {
    given: openTurn,
    submit: (h, chat) => h.writes.firstTaint(taint(chat, chat.open, chat.session)),
    protects: true,
    pends: true,
  },
  "a taint that names only its turn": {
    given: openTurn,
    submit: (h, chat) => h.writes.firstTaint(taint(chat, chat.open, null)),
    protects: true,
    pends: true,
  },
  "a batch of taints": {
    given: openTurn,
    submit: (h, chat) =>
      h.writes.recordBatch!([taint(chat, chat.open, null), taint(chat, chat.open, null)]),
    protects: true,
    pends: true,
  },
  "a turn bound to the chat": {
    given: looseTurn,
    submit: (h, chat) => h.writes.bind(chat.loose, chat.session),
    protects: true,
  },
  "a turn bound by the chat's announcement": {
    given: looseTurn,
    submit: (h, chat) =>
      h.catalog.commitSessionInfo!({
        sessionId: chat.session,
        promptText: "The strait",
        providerId: "claude",
        backendId: "claude",
        turnId: chat.loose,
        bindGovernance: true,
      } as never),
    protects: true,
  },
  "a review prepared": {
    submit: (h, chat) =>
      h.writes.safetyPrepareReview(review(h, chat), { principalId: chat.principal.id } as never),
  },
  "a review decided": {
    submit: (h, chat) =>
      h.writes.safetyCommitReview("no-request", review(h, chat), {
        principalId: chat.principal.id,
      } as never),
  },
  "a host review decided": {
    submit: (h, chat) =>
      h.writes.safetyCommitHostReview(
        "no-request",
        review(h, chat) as never,
        {
          principalId: chat.principal.id,
        } as never,
      ),
  },
  "a group review decided": {
    submit: (h, chat) =>
      h.writes.safetyCommitGroupReview(
        "no-request",
        review(h, chat) as never,
        {
          principalId: chat.principal.id,
        } as never,
      ),
  },
  "a voice conversation opened on the chat": {
    submit: (h, chat) =>
      h.catalog.dialogueOpen!({
        conversationId: "lookout",
        principalId: chat.principal.id,
        epoch: 1,
        providerId: "voice",
        sessionId: chat.session,
      }),
  },
  "a history adopted by the chat": {
    given: async (h, chat) => {
      const owner = await h.catalog.dialogueOpen!({
        conversationId: "lookout",
        principalId: chat.principal.id,
        epoch: 1,
        providerId: "voice",
      });
      await h.writes.safetyBegin({
        turnId: "adopted",
        bindingId: "adopted-binding",
        sessionId: null,
        historyOwnerId: owner.id,
        principalId: chat.principal.id,
        backendId: "claude",
        at: 0,
      });
      await h.catalog.dialogueOpen!({
        conversationId: "helm",
        principalId: chat.principal.id,
        epoch: 1,
        providerId: "voice",
        sessionId: chat.session,
      });
    },
    submit: (h, chat) => h.catalog.dialogueBind!("lookout", chat.principal.id, chat.session),
    protects: true,
  },
  "a repository read's outcome": {
    given: openTurn,
    submit: (h, chat) => h.reads.observeResult(chat.open, "use-1", "reference_read", "{}", true),
  },
  "the chat's deletion": {
    submit: (h, chat) =>
      h.catalog.retireChat!(
        {
          operationId: "whirlpool",
          principalId: chat.principal.id,
          target: { sessionId: chat.session },
          expected: { backendId: "claude", generation: 1 },
          removableBackends: ["claude"],
          at: Date.now(),
        },
        () => false,
      ),
    refuses: true,
  },
  "the reader's login ended": {
    submit: (h, chat) => accountWrites(h.db).revokePrincipal(chat.principal.id, Date.now()),
    refuses: true,
  },
};

const outcome = async (read: ReturnType<Strait["read"]>) =>
  read.then(
    ({ snapshotId: _snapshot, ...page }) => page,
    (error: { reason?: string }) => ({ refused: error.reason ?? String(error) }),
  );
type Outcome = Awaited<ReturnType<typeof outcome>>;
const restriction = (page: Outcome) =>
  "projection" in page ? page.projection.restriction : page.refused;
/** Whether `read` is answered. The other chat's read is answered after it was asked, so its turn has passed. */
const answered = (read: Promise<unknown>) => {
  const seen = { done: false };
  void read.then(
    () => (seen.done = true),
    () => (seen.done = true),
  );
  return seen;
};
/** The answer, which arrives with the writer still held; the watchdog is shorter than the storage budget. */
async function atOnce(label: string, read: Promise<Outcome>): Promise<Outcome> {
  const seen = answered(read);
  await until(() => seen.done, `${label} to be answered while the writer is held`);
  return read;
}
/** Submits a row's write; a write that is refused is still a settled one. */
const submit = (h: Strait, row: Row, chat: Chat) =>
  Promise.resolve(row.submit(h, chat)).catch((error: unknown) => error);

describe("a safety read and one submitted write", () => {
  for (const [name, row] of Object.entries(ROWS)) {
    test(`${name}: the chat's own read waits for it`, async () => {
      const h = await strait();
      await row.given?.(h, h.scylla);
      const before = await outcome(h.read(h.scylla));
      expect("projection" in before, "THE_CHAT_WAS_READABLE").toBe(true);
      if (row.protects) expect(restriction(before), "THE_CHAT_WAS_CLEAR").toBe("normal");
      await h.held.hold();
      const done = submit(h, row, h.scylla);
      const read = outcome(h.read(h.scylla)),
        seen = answered(read);
      // Asked after it and answered before it: the first read had its turn.
      await atOnce("ANOTHER_CHATS_READ", outcome(h.read(h.charybdis)));
      expect(seen.done, "IT_WAITS_FOR_THE_WRITE").toBe(false);
      h.held.release();
      const page = await read;
      await done;
      // A taint is two writes: between them the page says the second is pending, which restricts it as well.
      if (!row.pends)
        expect(page, "IT_SAYS_WHAT_IS_STORED").toEqual(await outcome(h.read(h.scylla)));
      if (row.refuses) expect("refused" in page, "NO_PAGE_IS_DELIVERED").toBe(true);
      if (row.protects) expect(restriction(page), "THE_PROTECTION_IS_SHOWN").toBe("restricted");
    });

    test(`${name}: another chat's read answers while it is held`, async () => {
      const h = await strait();
      await row.given?.(h, h.scylla);
      const before = await outcome(h.read(h.charybdis));
      await h.held.hold();
      const done = submit(h, row, h.scylla);
      expect(
        await atOnce("THE_OTHER_CHATS_READ", outcome(h.read(h.charybdis))),
        "NOTHING_CHANGED_FOR_IT",
      ).toEqual(before);
      h.held.release();
      await done;
    });

    test(`${name}: with nothing held, both chats' reads answer`, async () => {
      const h = await strait();
      await row.given?.(h, h.scylla);
      const before = await outcome(h.read(h.scylla));
      if (row.protects) expect(restriction(before), "THE_CHAT_WAS_CLEAR").toBe("normal");
      await submit(h, row, h.scylla);
      const page = await outcome(h.read(h.scylla));
      expect("refused" in page, "THE_CHAT_IS_READABLE_UNLESS_GONE").toBe(!!row.refuses);
      if (row.protects) expect(restriction(page), "THE_PROTECTION_IS_SHOWN").toBe("restricted");
      expect("projection" in (await outcome(h.read(h.charybdis)))).toBe(true);
    });
  }
});

/** Writes that name no chat, or no chat this host can tell: every read waits. */
const UNPLACED: Record<string, (h: Strait) => unknown> = {
  "a taint that names nothing": (h) => h.writes.firstTaint(taint(h.scylla, null, null)),
  "the end of a turn nobody placed": (h) => h.writes.safetyEnd("ghost-ship"),
  "a failure that names no turn": (h) => h.writes.safetyFail(null as never, new Error("Fog")),
  "a history migration": (h) => safetyQueue(h.db).recovery.run!.migrate(),
  "every login ended": (h) => accountWrites(h.db).revokeAll(Date.now()),
  "a passkey deleted": (h) => accountWrites(h.db).deletePasskey("no-such-key", Date.now()),
};
for (const [name, write] of Object.entries(UNPLACED))
  test(`${name} is waited for by every chat's read`, async () => {
    const h = await strait();
    await h.held.hold();
    const read = outcome(h.read(h.scylla)),
      early = await atOnce("A_READ_BEFORE_IT", read);
    expect("projection" in early).toBe(true);
    const done = Promise.resolve(write(h)).catch((error: unknown) => error);
    const reads = [outcome(h.read(h.scylla)), outcome(h.read(h.charybdis))],
      seen = reads.map(answered);
    // A write that concerns no page passes the same turn of the loop.
    await atOnce("A_READ_BEFORE_IT", read);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(
      seen.map((one) => one.done),
      "BOTH_WAIT",
    ).toEqual([false, false]);
    h.held.release();
    await done;
    await Promise.all(reads);
  });

test("a chat's own writes that change no page hold no read of it", async () => {
  const h = await strait();
  await h.held.hold();
  h.catalog.persistSessionStub("scylla", "Six heads", "claude", "claude", h.scylla.principal.id);
  const recorded = h.writes.record({
    kind: "network_grant_revoked",
    turnId: "scylla-first",
    sessionId: "scylla",
    actor: "user",
    model: null,
    profile: null,
    payload: { grantId: "grant-1", principalId: h.scylla.principal.id },
  });
  const page = await atOnce("ITS_READ", outcome(h.read(h.scylla)));
  expect("projection" in page).toBe(true);
  h.held.release();
  await recorded;
});

test("a new chat's first turn, not yet placed in any chat, holds no other chat's read", async () => {
  const h = await strait();
  await h.held.hold();
  const begun = h.begin(h.scylla, "voyage", false),
    ready = h.writes.safetyReady("voyage", "claude", 1);
  for (const chat of [h.scylla, h.charybdis])
    expect(restriction(await atOnce("A_SETTLED_CHATS_READ", outcome(h.read(chat))))).toBe("normal");
  h.held.release();
  await Promise.all([begun, ready]);
});

test("a write placed in the chat by the one before it is waited for too", async () => {
  const h = await strait();
  await looseTurn(h, h.scylla);
  const second = await heldWriter(h.writer, h.path);
  cleanups.push(() => second.close());
  await h.held.hold();
  const bound = h.writes.bind(h.scylla.loose, h.scylla.session);
  const queued = second.posted("holdUntilReleased"),
    taken = second.hold();
  await queued;
  // Until the binding commits, nothing says this turn is the chat's.
  const owed = h.writes.safetyOblige(h.scylla.loose, "owed", "use-1", "WebFetch");
  const read = outcome(h.read(h.scylla)),
    seen = answered(read);
  h.held.release();
  await bound;
  await taken;
  await atOnce("ANOTHER_CHATS_READ", outcome(h.read(h.charybdis)));
  expect(seen.done, "IT_WAITS_FOR_THE_PLACED_WRITE").toBe(false);
  second.release();
  await owed;
  expect(await read).toEqual(await outcome(h.read(h.scylla)));
});

test("a write submitted after the read does not hold it", async () => {
  const h = await strait();
  await openTurn(h, h.scylla);
  const second = await heldWriter(h.writer, h.path);
  cleanups.push(() => second.close());
  await h.held.hold();
  const owed = h.writes.safetyOblige(h.scylla.open, "owed", "use-1", "WebFetch");
  const read = outcome(h.read(h.scylla));
  const queued = second.posted("holdUntilReleased"),
    taken = second.hold();
  await queued;
  const later = h.writes.safetyOblige(h.scylla.open, "later", "use-2", "WebFetch");
  h.held.release();
  await taken;
  expect("projection" in (await atOnce("THE_READ", read))).toBe(true);
  second.release();
  await Promise.all([owed, later]);
});

test("an own write past the storage budget refuses the read, and never shows the chat as it was", async () => {
  const h = await strait();
  await openTurn(h, h.scylla);
  const clock = storageDeadlineClock({ manual: true });
  cleanups.push(() => clock.restore());
  await h.held.hold();
  const recorded = h.writes.firstTaint(taint(h.scylla, h.scylla.open, "scylla"));
  const read = outcome(h.read(h.scylla));
  clock.expire();
  expect(await atOnce("THE_OVERDUE_READ", read), "OVERDUE_IS_UNAVAILABLE").toEqual({
    refused: "unavailable",
  });
  h.held.release();
  await recorded;
  expect("projection" in (await outcome(h.read(h.scylla))), "LATER_READS_RECOVER").toBe(true);
});

test("a subscription hears of its own chat's write while another chat's holds the writer", async () => {
  const h = await strait();
  const first = await h.read(h.charybdis);
  const heard: unknown[] = [];
  await h.held.hold();
  const done = h.writes
    .safetyFail("scylla-first", new Error("Zeus splits the mast"))
    .catch(() => {});
  h.history.subscribe(
    {},
    h.charybdis.principal,
    first.identity,
    first.highWater,
    first.snapshotId,
    () => true,
    (value) => heard.push(value),
  );
  // Another connection of this host records the chat's own change past the held worker.
  h.held.elsewhere((other) => {
    other.run(
      "UPDATE safety_collections SET failure='recording_failed' WHERE session_id='charybdis'",
    );
    other.run("UPDATE safety_meta SET revision=CAST(CAST(revision AS INTEGER)+1 AS TEXT)");
  });
  await until(() => {
    h.history.poll();
    return heard.length > 0;
  }, "the subscription to be told while the writer is held");
  h.held.release();
  await done;
});

test("a subscription waits for its own chat's write, and its first word of it is the restriction", async () => {
  const h = await strait();
  await openTurn(h, h.scylla);
  const first = await h.read(h.scylla);
  const heard: Awaited<ReturnType<typeof h.history.delta>>[] = [];
  await h.held.hold();
  const recorded = h.writes.firstTaint(taint(h.scylla, h.scylla.open, "scylla"));
  h.history.subscribe(
    {},
    h.scylla.principal,
    first.identity,
    first.highWater,
    first.snapshotId,
    () => true,
    (value) => heard.push(value as (typeof heard)[number]),
  );
  // Asked after the subscription's poll and answered before it: the poll had its turn.
  await atOnce("ANOTHER_CHATS_READ", outcome(h.read(h.charybdis)));
  expect(heard, "NOTHING_IS_SAID_WHILE_IT_IS_UNKNOWN").toEqual([]);
  h.held.release();
  await recorded;
  await until(() => {
    h.history.poll();
    return heard.length > 0;
  }, "the subscription's first update");
  expect(heard[0]?.projection?.restriction, "THE_FIRST_UPDATE_RESTRICTS").toBe("restricted");
});
