/**
 * Hygiene review over inbox rows whose stored types are wrong (#1369): damage
 * never stops a start or an answer, and a card that cannot be read is never
 * taken as absent, which would give its finding a second one. The CLI is a
 * small in-memory backlog, so every selection it is asked for is counted.
 */
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogRecord } from "@opentelemetry/api-logs";
import type { InboxActionItem } from "@schlessera/brain-ui-sdk/protocol";

import type { BrainClient } from "../src/brain/client.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { retireInboxAction } from "../src/inbox/actions.js";
import { createHygieneReview } from "../src/inbox/hygiene-review.js";
import { createInboxStore } from "../src/inbox/store.js";
import { registerInboxWrites } from "../src/inbox/write-runtime.js";
import { openTestSqliteWriter } from "./helpers/seed-ui-db.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const WRITERS: Array<[string, boolean]> = [
  ["in process", false],
  ["in the write worker", true],
];
const BLOB = Buffer.from("unreadable");
const LOOM = "loom-0001",
  SHIELD = "shield-0002",
  RAFT = "raft-0003";

type Worktrees = NonNullable<Parameters<typeof createHygieneReview>[1]["worktrees"]>;

function setup(worker = false, ids = [LOOM, SHIELD, RAFT]) {
  const root = mkdtempSync(join(tmpdir(), "brain-hygiene-damaged-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const db = createUiDb(worker ? join(root, "ui.sqlite") : ":memory:");
  cleanup.push(() => db.close());
  if (worker) {
    const writer = openTestSqliteWriter(db);
    cleanup.push(() => writer.close());
    registerInboxWrites(db, writer);
  }
  const open = new Map(ids.map((id, at) => [id, `${at + 1}`.repeat(12)]));
  const calls: string[][] = [];
  let honored = true;
  const counts = () => ({
    eligibleRemaining: open.size,
    fixed: 0,
    dismissed: 0,
    snoozed: 0,
    nextSnoozeDueAt: null,
    informationalNotShown: 0,
    kept: 0,
  });
  const finding = (id: string) => ({
    id,
    fingerprint: open.get(id)!,
    path: `journeys/${id}.md`,
    title: `Odysseus: ${id}`,
    handlers: [
      {
        name: "look",
        kind: "manual",
        input: { type: "none" },
        effect: "Look at the file",
        explanation: "Only a person can tell.",
      },
    ],
  });
  const brain = {
    hygiene: async (args: readonly string[]) => {
      calls.push([...args]);
      const [command] = args,
        named = args.indexOf("--finding"),
        deferred =
          honored && args.includes("--defer") ? args[args.indexOf("--defer") + 1]!.split(",") : [];
      if (command === "list")
        return {
          entries: [...open].map(([id, fingerprint]) => ({
            id,
            state: "open",
            fingerprint,
            dueAt: null,
          })),
        };
      if (command === "next") {
        const id =
          named >= 0
            ? args[named + 1]!
            : [...open.keys()].find((key) => !deferred.includes(`${key}=${open.get(key)}`));
        return {
          finding: id && open.has(id) ? finding(id) : null,
          counts: { ...counts(), eligibleRemaining: open.size - deferred.length },
        };
      }
      const id = args.at(-1)!;
      if (command === "dismiss") {
        open.delete(id);
        return { id, status: "dismissed" };
      }
      throw new Error(`Unexpected hygiene call: ${args.join(" ")}`);
    },
  } as unknown as BrainClient;
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 86400,
  });
  const records: LogRecord[] = [];
  // A host opens one review on its writer, so a restart there is the same one again.
  const start = (worktrees?: Worktrees): ReturnType<typeof createHygieneReview> =>
    (worker && review) ||
    createHygieneReview(db, {
      brain,
      worktrees,
      log: { emit: (record: LogRecord) => void records.push(record) },
    });
  let review: ReturnType<typeof createHygieneReview> | undefined;
  review = start();
  const store = createInboxStore(db);
  return {
    db,
    open,
    calls,
    principal,
    review,
    start,
    store,
    finding,
    counts,
    ignoreDeferrals: () => void (honored = false),
    nexts: () => calls.filter(([command]) => command === "next").length,
    /** What the log said was left out: the column, and the item where it is known. */
    reported: () =>
      records.map((record) => {
        expect(record.body).toBe("damaged stored row left out");
        expect(JSON.stringify(record.attributes)).not.toContain("unreadable");
        return [
          /column "(\w+)"/.exec(String(record.attributes?.error))?.[1],
          record.attributes?.["inbox.item.id"],
        ];
      }),
    answer: (item: InboxActionItem, optionId: string) =>
      review.resolver.resolveAsync(principal.id, {
        type: "inbox_resolve",
        itemId: item.id,
        optionId,
      }),
  };
}
/** How `work` ended. Bun's `.resolves` and `.rejects` block the loop a write worker answers on. */
const settled = (work: Promise<unknown>) =>
  work.then(
    () => "settled",
    (error: unknown) => error,
  );
type Fixture = ReturnType<typeof setup>;
const current = (f: Fixture) => f.review.read().action?.hygiene?.findingId;

/** Write past the constraints, as an edit by hand or a corrupt page would. Returns the repair. */
function damage(db: Database, table: string, column: string, rowid: number, value: unknown = BLOB) {
  db.exec("PRAGMA ignore_check_constraints = ON; PRAGMA foreign_keys = OFF");
  // These refuse the edit this damage stands in for.
  for (const name of [
    "inbox_thread_provenance_immutable",
    "inbox_action_context_no_update",
    "inbox_cleanup_due_moved",
  ])
    db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  const { was } = db.query(`SELECT ${column} AS was FROM ${table} WHERE rowid = ?`).get(rowid) as {
    was: string | number | null;
  };
  const write = (next: unknown) =>
    db.query(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`).run(next as string, rowid);
  write(value);
  return () => void write(was);
}
const rowOf = (db: Database, table: string, id: string) =>
  (db.query(`SELECT rowid AS n FROM ${table} WHERE id = ?`).get(id) as { n: number }).n;
/** How many stored cards were ever admitted: contexts are written once per card and never edited. */
const cards = (f: Fixture) =>
  (f.db.query("SELECT COUNT(*) AS n FROM inbox_action_contexts").get() as { n: number }).n;
function arrive(f: Fixture, id: string) {
  f.store.ingest({
    threadId: id,
    itemId: `work-${id}`,
    dedupKey: `key-${id}`,
    stagingId: `staging-${id}`,
    source: "share",
    stakes: 2,
    expiresAt: Date.now() + 86_400_000,
  });
}
/** The person's Leave pending, stopped after it was admitted and before it was recorded. */
function interruptedDefer(f: Fixture, card: InboxActionItem) {
  f.db
    .query(
      `INSERT INTO hygiene_effect_attempts
         (id, item_id, principal_id, request_json, effect_json, wait_until, status)
       VALUES ('attempt', ?, ?, ?, ?, NULL, 'started')`,
    )
    .run(
      card.id,
      f.principal.id,
      JSON.stringify({ type: "inbox_resolve", itemId: card.id, optionId: "leave-pending" }),
      JSON.stringify({
        kind: "hygiene",
        operation: "defer",
        findingId: card.hygiene!.findingId,
        fingerprint: card.hygiene!.fingerprint,
      }),
    );
}
/** The review as an interruption leaves it: active, with no card selected. */
const unselect = (f: Fixture) =>
  void f.db
    .query("UPDATE hygiene_review SET data_json = json_remove(data_json, '$.pendingActionId')")
    .run();
const attempts = (f: Fixture) =>
  f.db.query("SELECT status, result_json FROM hygiene_effect_attempts").all();

describe.each(WRITERS)("with writes %s", (_, worker) => {
  /**
   * The loom's card after a refresh and Leave pending: snoozed, and stored
   * under an id the finding alone does not lead to. Then a new pass begins
   * with the shield answered for, so the loom is what comes next.
   */
  async function refreshedAndLeft(f: Fixture) {
    const first = (await f.review.command(f.principal.id, "start")).action!;
    f.open.set(LOOM, "a".repeat(12));
    const card = (await f.review.command(f.principal.id, "refresh")).action!;
    expect(card.id).not.toBe(first.id);
    interruptedDefer(f, card);
    // The next one would be selected here; the review pauses before it.
    await f.review.command(f.principal.id, "pause");
    await f.review.recover();
    expect(f.store.getItem(card.id)?.status).toBe("snoozed");
    const state = f.review.read().review;
    expect(state).toMatchObject({ status: "paused", deferred: [{ findingId: LOOM }] });
    f.db
      .query("UPDATE hygiene_review SET data_json = ?")
      .run(JSON.stringify({ ...state, status: "complete" }));
    return card;
  }

  test("an interrupted Leave pending finishes and the next finding is selected past an unrelated damaged item", async () => {
    const f = setup(worker);
    arrive(f, "circe");
    const card = (await f.review.command(f.principal.id, "start")).action!;
    interruptedDefer(f, card);
    damage(f.db, "inbox_items", "dedup_key", rowOf(f.db, "inbox_items", "work-circe"));
    expect(await settled(f.review.recover()), "START_PAST_UNRELATED_DAMAGE").toBe("settled");
    expect(attempts(f)).toMatchObject([{ status: "finished" }]);
    expect(f.review.read().review.deferred).toMatchObject([{ findingId: LOOM }]);
    expect(current(f), "NEXT_FINDING_SELECTED").toBe(SHIELD);
    expect(cards(f)).toBe(2);
    // The next start finds nothing to do and admits nothing again.
    await f.start().recover();
    expect(current(f)).toBe(SHIELD);
    expect(cards(f)).toBe(2);
  });

  const AFFECTED: Array<[string, string, string, unknown]> = [
    ["dedup_key", "inbox_items", "dedup_key", BLOB],
    ["content", "inbox_items", "data_json", BLOB],
    ["thread id", "inbox_items", "thread_id", BLOB],
    ["deletion time", "inbox_items", "deleted_at", BLOB],
    ["id", "inbox_items", "id", BLOB],
    ["thread's stakes", "inbox_threads", "stakes", BLOB],
  ];
  test.each(AFFECTED)(
    "a finding whose own card has a damaged %s keeps it: the next one is shown, and a repair brings the same card back",
    async (_name, table, column, value) => {
      const f = setup(worker);
      const card = await refreshedAndLeft(f);
      const repair = damage(
        f.db,
        table,
        column,
        rowOf(f.db, table, table === "inbox_items" ? card.id : card.threadId),
        value,
      );
      const before = cards(f);
      await f.review.command(f.principal.id, "start").then(
        (read) => expect(read.action?.hygiene?.findingId, "NEXT_SHOWN_INSTEAD").toBe(SHIELD),
        (error) => expect(String(error), "PASSED_OVER_ALONE").toBe("the shield's card"),
      );
      expect(cards(f), "NO_SECOND_CARD").toBe(before + 1);
      expect(f.reported()).toEqual([[column, column === "id" ? undefined : card.id]]);
      // Every loom card but the damaged one is terminal, and that one is untouched.
      const { review } = f.review.read();
      expect(review.counts?.eligibleRemaining, "HELD_FINDING_COUNTED").toBe(3);
      repair();
      expect(f.store.getItem(card.id)).toMatchObject({ status: "snoozed", hygiene: card.hygiene });
      await f.answer(f.review.read().action!, "dismiss");
      expect(f.review.read().action?.id, "SAME_CARD_AFTER_REPAIR").toBe(card.id);
      expect(cards(f)).toBe(before + 1);
    },
  );

  test("a finding's first card, stored under the id it leads to, is held the same way", async () => {
    const f = setup(worker);
    const card = (await f.review.command(f.principal.id, "start")).action!;
    unselect(f);
    const repair = damage(f.db, "inbox_items", "data_json", rowOf(f.db, "inbox_items", card.id));
    await f.start().recover();
    expect(current(f), "NEXT_SHOWN_INSTEAD").toBe(SHIELD);
    repair();
    await f.answer(f.review.read().action!, "dismiss");
    expect(f.review.read().action?.id).toBe(card.id);
  });

  test("with only the held finding left, the review waits without a card and the next start after a repair shows it", async () => {
    const f = setup(worker, [LOOM]);
    const card = await refreshedAndLeft(f);
    const row = rowOf(f.db, "inbox_items", card.id);
    const repair = damage(f.db, "inbox_items", "data_json", row);
    // A person who asks is told. A start goes on.
    expect(
      await settled(f.review.command(f.principal.id, "start")),
      "PERSON_TOLD_OF_THE_DAMAGE",
    ).toMatchObject({ code: "ROW_SHAPE" });
    const waiting = {
      review: { status: "active", pass: 2, counts: { eligibleRemaining: 1 } },
      action: null,
    };
    expect(f.review.read(), "NEVER_COMPLETE_WHILE_HELD").toMatchObject(waiting);
    const before = cards(f);
    for (let i = 0; i < 2; i++) await f.start().recover();
    expect(f.review.read()).toMatchObject(waiting);
    expect(cards(f)).toBe(before);
    repair();
    await f.start().recover();
    expect(f.review.read().action?.id, "RECOVERED_BY_THE_NEXT_START").toBe(card.id);
    expect(cards(f)).toBe(before);
  });

  test("an answer stands when only the selection after it met damage", async () => {
    const f = setup(worker, [LOOM, SHIELD]);
    const card = await refreshedAndLeft(f);
    damage(f.db, "inbox_items", "data_json", rowOf(f.db, "inbox_items", card.id));
    const shown = (await f.review.command(f.principal.id, "start")).action!;
    expect(shown.hygiene?.findingId).toBe(SHIELD);
    expect(await settled(f.answer(shown, "dismiss")), "ANSWER_STANDS").toBe("settled");
    expect(f.store.getItem(shown.id)?.status).toBe("dismissed");
    expect(f.review.read().review).toMatchObject({ status: "active", dismissed: 1 });
  });

  test("an item nothing ties to one finding stops the selection at once, until its repair", async () => {
    const f = setup(worker);
    const loom = (await f.review.command(f.principal.id, "start")).action!;
    await f.answer(loom, "dismiss");
    const shield = f.review.read().action!;
    interruptedDefer(f, shield);
    damage(f.db, "inbox_action_contexts", "options_json", contextRow(f, shield.id));
    // The answer was recorded before the content was lost.
    await f.review.command(f.principal.id, "pause");
    await f.review.recover();
    const repair = damage(f.db, "inbox_items", "data_json", rowOf(f.db, "inbox_items", shield.id));
    const [calls, admitted] = [f.nexts(), cards(f)];
    expect(await settled(f.review.command(f.principal.id, "resume"))).toMatchObject({
      code: "ROW_SHAPE",
    });
    expect(f.nexts() - calls, "NOT_TRIED_FOR_EVERY_FINDING").toBe(1);
    expect(await settled(f.start().recover()), "START_GOES_ON").toBe("settled");
    expect(f.nexts() - calls).toBe(2);
    expect(cards(f), "UNKNOWN_IS_NOT_ABSENT").toBe(admitted);
    repair();
    await f.start().recover();
    expect(current(f)).toBe(RAFT);
  });

  test("a card set aside at the Actions limit is readmitted once, and only when it can be read", async () => {
    const f = setup(worker);
    const card = (await f.review.command(f.principal.id, "start")).action!;
    retireInboxAction(f.db, card, "dropped", Date.now());
    const repair = damage(f.db, "inbox_items", "dedup_key", rowOf(f.db, "inbox_items", card.id));
    const before = cards(f);
    await f.start().recover();
    expect(await settled(f.review.command(f.principal.id, "resume"))).toMatchObject({
      code: "ROW_SHAPE",
    });
    expect(f.review.read().review, "RETIREMENT_KEPT").toMatchObject({
      status: "paused",
      pauseReason: { retiredActionId: card.id },
    });
    expect(cards(f), "NOT_READMITTED_UNREAD").toBe(before);
    repair();
    const paused = JSON.stringify(f.review.read().review);
    const again = (await f.review.command(f.principal.id, "resume")).action!;
    expect(again.hygiene?.findingId).toBe(LOOM);
    expect(cards(f)).toBe(before + 1);
    // Resumed again with the readmitted card unreadable: nothing takes the place it is owed.
    f.db.query("UPDATE hygiene_review SET data_json = ?").run(paused);
    damage(f.db, "inbox_items", "data_json", rowOf(f.db, "inbox_items", again.id));
    expect(await settled(f.review.command(f.principal.id, "resume"))).toMatchObject({
      code: "ROW_SHAPE",
    });
    expect(f.review.read().review, "READMISSION_STILL_OWED").toMatchObject({
      status: "paused",
      pauseReason: { retiredActionId: card.id },
    });
    expect(cards(f)).toBe(before + 1);
  });
});

/** A closed-off item that cannot be the finding's card, though something about it is unreadable. */
const UNRELATED: Array<[string, (f: Fixture) => void]> = [
  [
    "work with unreadable content",
    (f) => {
      arrive(f, "circe");
      damage(f.db, "inbox_items", "data_json", rowOf(f.db, "inbox_items", "work-circe"));
    },
  ],
  [
    "work with an unreadable queue",
    (f) => {
      arrive(f, "circe");
      damage(f.db, "inbox_items", "queue", rowOf(f.db, "inbox_items", "work-circe"));
      damage(f.db, "inbox_items", "dedup_key", rowOf(f.db, "inbox_items", "work-circe"));
    },
  ],
  [
    "another finding's card with unreadable content",
    (f) => {
      damage(f.db, "inbox_items", "data_json", rowOf(f.db, "inbox_items", loomCard(f)));
    },
  ],
  [
    "another finding's card with an unreadable id",
    (f) => {
      damage(f.db, "inbox_items", "id", rowOf(f.db, "inbox_items", loomCard(f)));
    },
  ],
  [
    "a finished card nothing else is known of",
    (f) => {
      const id = loomCard(f);
      damage(f.db, "inbox_action_contexts", "options_json", contextRow(f, id));
      damage(f.db, "inbox_items", "data_json", rowOf(f.db, "inbox_items", id));
      damage(f.db, "inbox_items", "status", rowOf(f.db, "inbox_items", id), "dismissed");
    },
  ],
];
const loomCard = (f: Fixture) =>
  (f.db.query("SELECT item_id FROM inbox_action_contexts").get() as { item_id: string }).item_id;
const contextRow = (f: Fixture, id: string) =>
  (
    f.db.query("SELECT rowid AS n FROM inbox_action_contexts WHERE item_id = ?").get(id) as {
      n: number;
    }
  ).n;
test.each(UNRELATED)("%s holds no other finding", async (_name, harm) => {
  const f = setup();
  const card = (await f.review.command(f.principal.id, "start")).action!;
  interruptedDefer(f, card);
  await f.review.command(f.principal.id, "pause");
  await f.review.recover();
  harm(f);
  await f.review.command(f.principal.id, "resume").catch((error) => {
    expect(String(error), "UNRELATED_HOLDS_NOTHING").toBe("");
  });
  expect(current(f)).toBe(SHIELD);
});

test.each(["queue", "type", "status"])(
  "a card with a damaged %s and readable content is still found",
  async (column) => {
    const f = setup();
    f.open.set(LOOM, "0".repeat(12));
    await f.review.command(f.principal.id, "start");
    f.open.set(LOOM, "1".repeat(12));
    const card = (await f.review.command(f.principal.id, "refresh")).action!;
    unselect(f);
    damage(f.db, "inbox_items", column, rowOf(f.db, "inbox_items", card.id));
    const before = cards(f);
    await f.start().recover();
    expect(f.review.read().action?.id, "FOUND_BY_ITS_CONTENT").toBe(card.id);
    expect(cards(f)).toBe(before);
  },
);

test("a finished item with no readable id or content may be this finding's, so none is selected", async () => {
  const f = setup();
  const card = (await f.review.command(f.principal.id, "start")).action!;
  await f.review.command(f.principal.id, "pause");
  unselect(f);
  const row = rowOf(f.db, "inbox_items", card.id);
  damage(f.db, "inbox_items", "status", row, "dismissed");
  damage(f.db, "inbox_items", "data_json", row);
  damage(f.db, "inbox_items", "id", row);
  expect(await settled(f.review.command(f.principal.id, "resume"))).toMatchObject({
    code: "ROW_SHAPE",
  });
  expect(f.nexts()).toBe(2);
});

test("a held finding the CLI answers again ends the selection", async () => {
  const f = setup();
  const card = (await f.review.command(f.principal.id, "start")).action!;
  unselect(f);
  damage(f.db, "inbox_items", "data_json", rowOf(f.db, "inbox_items", card.id));
  f.ignoreDeferrals();
  const before = f.nexts();
  await f.start().recover();
  expect(f.nexts() - before).toBe(2);
  expect(f.review.read()).toMatchObject({ review: { status: "active" }, action: null });
});

test("a damaged review record stops neither the start nor what it recovers later", async () => {
  const f = setup();
  const card = (await f.review.command(f.principal.id, "start")).action!;
  interruptedDefer(f, card);
  const repair = damage(f.db, "hygiene_review", "data_json", 1);
  expect(await settled(f.start().recover()), "START_PAST_A_DAMAGED_REVIEW").toBe("settled");
  expect(attempts(f)).toMatchObject([{ status: "started" }]);
  expect(f.reported().map(([column]) => column)).toContain("data_json");
  repair();
  await f.start().recover();
  expect(attempts(f)).toMatchObject([{ status: "finished" }]);
  expect(current(f)).toBe(SHIELD);
});

test("any other failure of the selection still stops the start", async () => {
  const f = setup();
  const card = (await f.review.command(f.principal.id, "start")).action!;
  interruptedDefer(f, card);
  f.open.set(SHIELD, "");
  await expect(f.start().recover(), "ONLY_DAMAGE_IS_PASSED_OVER").rejects.toThrow();
});

test("a held worktree finding, which its host answers first every time, leaves the notes selectable", async () => {
  const f = setup(false, [LOOM, RAFT]);
  const host = { ...f.finding(RAFT), fingerprint: "b".repeat(12) };
  f.open.delete(RAFT);
  const worktrees = {
    owns: (id: string) => id === RAFT,
    run: async () => ({ finding: host, counts: f.counts() }),
    // The host's finding ranks above the note's.
    merge: async (cli: { finding: unknown }, own: { finding: unknown }) => ({
      ...cli,
      finding: own.finding ?? cli.finding,
    }),
  } as unknown as Worktrees;
  const review = f.start(worktrees);
  const card = (await review.command(f.principal.id, "start")).action!;
  expect(card.hygiene?.findingId).toBe(RAFT);
  unselect(f);
  const repair = damage(f.db, "inbox_items", "data_json", rowOf(f.db, "inbox_items", card.id));
  await f.start(worktrees).recover();
  expect(review.read().action?.hygiene?.findingId, "NOTES_STILL_SELECTED").toBe(LOOM);
  repair();
  unselect(f);
  await f.start(worktrees).recover();
  expect(review.read().action?.id).toBe(card.id);
});
