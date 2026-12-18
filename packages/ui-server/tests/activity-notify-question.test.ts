/**
 * A question nobody answered within its grace window raises one "Question
 * waiting" notification for its chat (#6495): suppressed for delivery while
 * the chat is watched, delivered by the push sender otherwise with a link to
 * the chat, listed in the inbox and dismissed there. Each case runs on the
 * inline notifier and on the write-worker notifier the hosted server uses.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";

import { createActivityStore } from "../src/activity/store";
import {
  createActivityNotifier,
  QUESTION_WAITING_BODY,
  QUESTION_WAITING_TITLE,
  type ActivityNotifier,
} from "../src/activity/notify";
import { createOffloopNotifier, type WatchedScopes } from "../src/activity/notify-writes";
import { createPushSender } from "../src/activity/push-sender";
import { createUiDb } from "../src/db/client";
import { openSqliteWriter } from "../src/db/write-worker";
import { createPrincipal } from "../src/db/principals";

const nobody: WatchedScopes = { index: false, runs: [], sessions: [] };

interface Fixture {
  db: Database;
  notifier: ActivityNotifier;
  /** Who watches from now on. */
  watch(scopes: WatchedScopes): void;
  close(): Promise<void>;
}

/** The notifier as the server runs it without a write worker. */
function inline(): Fixture {
  const db = createUiDb(":memory:");
  let watched = nobody;
  const notifier = createActivityNotifier({
    db,
    store: createActivityStore(db, { writer: "odysseus" }),
    isWatched: (scope) =>
      watched.index ||
      (scope.sessionId !== undefined && watched.sessions.includes(scope.sessionId)) ||
      (scope.runId !== undefined && watched.runs.includes(scope.runId)),
  });
  return {
    db,
    notifier,
    watch: (scopes) => {
      watched = scopes;
    },
    close: async () => db.close(),
  };
}

/** The notifier as the hosted server runs it: every write on the write worker. */
function offloop(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "question-push-odysseus-"));
  const db = createUiDb(join(root, "ui.db"));
  const writer = openSqliteWriter(db);
  let watched = nobody;
  const { notifier } = createOffloopNotifier(db, writer, { watched: () => watched });
  return {
    db,
    notifier,
    watch: (scopes) => {
      watched = scopes;
    },
    async close() {
      await writer.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const NOTIFIERS: Array<[string, () => Fixture]> = [
  ["inline", inline],
  ["write worker", offloop],
];

const intents = (db: Database) =>
  db
    .query(
      "SELECT run_id, kind, tag, title, body, status, acknowledged, session_id FROM notification_intents ORDER BY id",
    )
    .all();

for (const [name, make] of NOTIFIERS) {
  describe(`a waiting question on the ${name} notifier`, () => {
    test("raises one intent per asking turn with fixed words, and the chat keeps only its latest", async () => {
      const f = make();
      try {
        // Two asks deferred in one batch of the turn ithaca-1.
        await f.notifier.questionWaiting({ sessionId: "ithaca", turnId: "ithaca-1" }, 1_000);
        await f.notifier.questionWaiting({ sessionId: "ithaca", turnId: "ithaca-1" }, 1_001);
        expect(intents(f.db), "QUESTION_ONE_INTENT_PER_TURN").toEqual([
          {
            run_id: "ithaca-1",
            kind: "question",
            tag: "question:ithaca",
            title: QUESTION_WAITING_TITLE,
            body: QUESTION_WAITING_BODY,
            status: "pending",
            acknowledged: 0,
            session_id: "ithaca",
          },
        ]);
        expect([QUESTION_WAITING_TITLE, QUESTION_WAITING_BODY]).toEqual([
          "Question waiting",
          "Open the chat to answer it.",
        ]);

        // Another chat's question stands beside it.
        await f.notifier.questionWaiting({ sessionId: "pylos", turnId: "pylos-1" }, 2_000);
        // A later turn's question in the same chat replaces the live one,
        // inside any quiet window: a new question pushes again.
        await f.notifier.questionWaiting({ sessionId: "ithaca", turnId: "ithaca-2" }, 3_000);
        expect(
          intents(f.db).map((row: any) => [row.run_id, row.status, row.acknowledged]),
          "QUESTION_CHAT_KEEPS_LATEST",
        ).toEqual([
          ["ithaca-1", "pending", 1],
          ["pylos-1", "pending", 0],
          ["ithaca-2", "pending", 0],
        ]);
        expect(
          f.notifier.pending().map((intent) => [intent.runId, intent.sessionId]),
          "QUESTION_PENDING_NAMES_CHAT",
        ).toEqual([
          ["pylos-1", "pylos"],
          ["ithaca-2", "ithaca"],
        ]);
      } finally {
        await f.close();
      }
    });

    test("a watched chat's question is suppressed for delivery; an unwatched one is pushed with a link to the chat", async () => {
      const f = make();
      try {
        const sent: Array<{ endpoint: string; payload: Record<string, unknown> }> = [];
        const sender = createPushSender(f.db, {
          send: async (sub, payload) => {
            sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
          },
        });
        const phone = createPrincipal(f.db, {
          authMethod: "password",
          label: "Penelope's phone",
          ttlSeconds: 3600,
        });
        await sender.subscribe(
          { endpoint: "https://push.invalid/penelope", keys: { p256dh: "p", auth: "a" } },
          phone.id,
          "phone",
        );

        // The owner has Ithaca's chat open; Scheria's nobody watches.
        f.watch({ index: false, runs: [], sessions: ["ithaca"] });
        await f.notifier.questionWaiting({ sessionId: "ithaca", turnId: "ithaca-1" });
        f.watch(nobody);
        await f.notifier.questionWaiting({ sessionId: "scheria/harbour", turnId: "scheria-1" });
        expect(
          intents(f.db).map((row: any) => [row.session_id, row.status]),
          "QUESTION_WATCHED_SUPPRESSED",
        ).toEqual([
          ["ithaca", "suppressed"],
          ["scheria/harbour", "pending"],
        ]);

        expect(await sender.deliverPending(f.notifier)).toBe(1);
        expect(sent, "QUESTION_PUSH_OPENS_CHAT").toEqual([
          {
            endpoint: "https://push.invalid/penelope",
            payload: {
              title: "Question waiting",
              body: "Open the chat to answer it.",
              tag: "brain-question:scheria/harbour",
              url: "/#/chat/scheria%2Fharbour",
            },
          },
        ]);
        expect(f.notifier.pending(), "QUESTION_DELIVERED").toEqual([]);
        await sender.close();
      } finally {
        await f.close();
      }
    });

    test("the inbox lists it with its chat, and acknowledging dismisses it", async () => {
      const f = make();
      try {
        await f.notifier.questionWaiting({ sessionId: "ithaca", turnId: "ithaca-1" }, 1_000);
        const [item, ...rest] = f.notifier.inbox();
        expect(rest).toEqual([]);
        expect(item, "QUESTION_IN_INBOX").toMatchObject({
          runId: "ithaca-1",
          kind: "question",
          title: "Question waiting",
          body: "Open the chat to answer it.",
          sessionId: "ithaca",
          acknowledged: false,
        });
        expect(await f.notifier.acknowledge(item!.id), "QUESTION_ACKNOWLEDGED").toBe(true);
        expect(f.notifier.inbox(), "QUESTION_LEAVES_INBOX").toEqual([]);
        expect(f.notifier.pending(), "QUESTION_NOT_PUSHED_AFTER_DISMISSAL").toEqual([]);
        // A dismissed question of the same turn is not raised again.
        await f.notifier.questionWaiting({ sessionId: "ithaca", turnId: "ithaca-1" }, 2_000);
        expect(f.notifier.inbox()).toEqual([]);
      } finally {
        await f.close();
      }
    });
  });
}

test("a failure intent keeps its run link beside a question's chat link", async () => {
  const { pushTarget } = await import("../src/activity/push-sender");
  expect(pushTarget({ kind: "failure", runId: "cron-sync-1" })).toEqual({
    tag: "brain-activity:cron-sync-1",
    url: "/#/activity/cron-sync-1",
  });
  expect(pushTarget({ kind: "question", runId: "ithaca-1", sessionId: "ithaca" })).toEqual({
    tag: "brain-question:ithaca",
    url: "/#/chat/ithaca",
  });
});
