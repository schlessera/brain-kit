/**
 * The Google note rule's record of each chat's results in `ui.db` (#5126,
 * `google_note_prints`, migration 110), written on the write worker and read
 * on the reader: content-free hashes only (`./note-rule.ts`). It survives a
 * restart, so the rule still holds in a chat reopened later. Chat deletion
 * removes a chat's rows (`../ws/chat-store-cleanup.ts`), and disconnect
 * purges every chat's but a kept one's (`./disconnect-store.ts`).
 *
 * Coverage (review F4). A chat's record is only as good as its coverage, so
 * the record says which it has:
 *
 * - `covered`: the record began with the chat's first Google result and holds
 *   every result delivered since. Kept before the chat is marked as holding
 *   Google data, so a marked chat without it is a gap.
 * - `gap` (keyed by its cause): what the record lacks cannot be known. Migration
 *   110 marks every chat that held Google data before the record existed
 *   (`predates_record`); the gate marks a chat whose record it found missing
 *   (`record_missing`) or damaged (`record_malformed`); a result whose prints
 *   the record has no room for marks it full (`record_full`, below). A gap
 *   stays for the chat's life: a later result covers what it returns, never
 *   what came before.
 *
 * A body's key names the window version its windows were made under
 * (`bodyKeyVersion`, `./note-rule.ts`, #5612 item 38): a bare digest for
 * version 1, which every record kept before version 2 holds, `v2:` and a
 * digest since. Both are read; a key of neither shape is a damaged row.
 *
 * Bound (#5612). A chat's record holds at most
 * {@link GOOGLE_NOTE_RECORD_LIMITS} ids and bodies, the most Gmail items the
 * chat's read-item record names (`GOOGLE_READ_ITEM_LIMITS`, `./read-grants.ts`).
 * A full record never evicts: what it already holds stays, a result's prints
 * that find no room are not kept, and the chat is marked full in the same
 * transaction, so its coverage is unknown from then on and only that chat's
 * writes ask the owner. Each overflowing commit holds its own mark (#5612
 * item 36): a `gap` row keyed `record_full:<its token>`, which only it owns,
 * so a result withheld after its commit takes back exactly its own mark, and
 * the chat stays full while any commit that overflowed is delivered. At most
 * {@link GOOGLE_NOTE_FULL_HOLDERS} commits hold one; a later overflow marks
 * the chat full for good (`record_full`, owned by none), as the gate's
 * `markGap` and a handoff's copy do.
 *
 * Each staged result owns its rows under a fresh ?UUID. Concurrent results
 * can share a row. Publishing any one makes it permanent (NULL), rolling
 * one back drops only its own token. A plain UUID is an older, visible
 * record. A late reply cannot touch a new row after purge or handoff.
 */
import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { procedureCaller, type SqliteWriter } from "../db/write-worker.js";
import { assertLive } from "../ws/chat-lifecycle.js";
import { bodyKeyVersion, type GoogleNotePrints, type NoteRecord } from "./note-rule.js";
import { GOOGLE_READ_ITEM_LIMITS } from "./read-grants.js";

const sessionId = z.string().min(1).max(2048);
const at = z.number().int().nonnegative();
const owner = z.uuid();
const hash = z.string().regex(/^[0-9a-f]{32,64}$/);
/** A body's key: a digest under any window version's key shape. */
const bodyKey = z.string().refine((key) => bodyKeyVersion(key) !== null);
const prints = z.strictObject({
  content: z.boolean(),
  ids: z.array(hash).max(10_000),
  // Base64 of whole 8-byte windows from a bounded mail slice or Calendar result.
  bodies: z.array(z.strictObject({ key: bodyKey, windows: z.string().max(4_000_000) })).max(1_000),
});

/** The key of the full mark one overflowing commit holds (#5612 item 36). */
const FULL_MARK = "record_full:";
const FULL_MARK_KEY = /^record_full:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Why a chat's coverage is unknown. */
export const GOOGLE_NOTE_GAP_CAUSES = [
  "predates_record",
  "record_missing",
  "record_malformed",
  "record_full",
  "delivery_unknown",
] as const;
export type GoogleNoteGapCause = (typeof GOOGLE_NOTE_GAP_CAUSES)[number];

/**
 * The most Gmail ids and content fingerprints one chat's record holds (#5612): as
 * many as the chat's read-item record names Gmail items
 * (`GOOGLE_READ_ITEM_LIMITS.perSession`, 1,000). Past that, that record too
 * is no longer whole (its `evicted` gap), so a chat that read more is one
 * Brain no longer fully accounts for. A Calendar result uses one slot for its projected text. A mail's windows are bounded by the
 * 32,768 characters the model is given of it (`GMAIL_LIMITS.messageBodyChars`):
 * at most 16,345 windows, 128 KiB, and about 2.4 KiB for a mail of 300 words.
 */
export const GOOGLE_NOTE_RECORD_LIMITS = Object.freeze({
  ids: GOOGLE_READ_ITEM_LIMITS.perSession,
  bodies: GOOGLE_READ_ITEM_LIMITS.perSession,
});

/**
 * The most overflowing commits that hold a chat's full mark each (#5612 item
 * 36), so a full chat's marks stay bounded however many results it reads. A
 * commit's take-back runs within the call that committed it, so this many
 * overflowing results of one chat all still able to be withheld is past what
 * any turn's parallel calls make: past it the chat is marked full for good,
 * which at worst asks the owner where a withheld result's mark need not have.
 */
export const GOOGLE_NOTE_FULL_HOLDERS = 32;

/**
 * SQLite holds every pending token, including another host's. The reader
 * can prove that its own staged calls have yet to return, or that they
 * released while the worker is confirming delivery. For an unresolved
 * foreign token (also after restart) it knows neither. Keep the hashes
 * out of writes and handoffs and signal incomplete coverage until settled.
 */
const local = new WeakMap<Database, Map<string, "pending" | "released">>();
export function googleNoteDelivery(db: Database, owners: string | null) {
  if (!owners) return "delivered";
  let unknown = false;
  const active = local.get(db);
  for (const token of owners.split(",")) {
    if (!token.startsWith("?") || active?.get(token) === "released") return "delivered";
    if (!active?.has(token)) unknown = true;
  }
  return unknown ? "unknown" : "pending";
}

export const url = import.meta.url;
export function setup(db: Database) {
  const insert = (
    chat: string,
    kind: string,
    key: string,
    windows: Uint8Array | null,
    when: number,
    by: string | null,
  ) =>
    db
      .query(
        "INSERT INTO google_note_prints (session_id, kind, key, windows, recorded_at, owner) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
      )
      .run(chat, kind, key, windows, when, by);
  const holder = db.query(
    "SELECT owner FROM google_note_prints WHERE session_id = ? AND kind = ? AND key = ?",
  );
  const setOwner = db.query(
    "UPDATE google_note_prints SET owner = ? WHERE session_id = ? AND kind = ? AND key = ?",
  );
  const remove = db.query(
    "DELETE FROM google_note_prints WHERE session_id = ? AND kind = ? AND key = ?",
  );
  const owned = db.query(
    "SELECT kind, key, owner FROM google_note_prints WHERE session_id = ? AND instr(',' || owner || ',', ?) > 0",
  );
  return {
    /** The chat's record covers its results from here on; kept once, before the chat is marked. A retired chat refuses. */
    cover(chat: string, when: number): void {
      sessionId.parse(chat);
      at.parse(when);
      db.transaction(() => {
        assertLive(db, [["session", chat]]);
        insert(chat, "covered", "", null, when, null);
      }).immediate();
    },
    /**
     * Records one result's prints before release, in one transaction, under the
     * commit's `token`. Keep one claim on each non-permanent row, even
     * when another result holds it too. A print the chat's record has no room for
     * (`GOOGLE_NOTE_RECORD_LIMITS`) is not kept, nothing already kept is
     * evicted, and the chat is marked full by this commit's own mark (#5612
     * item 36), or for good once {@link GOOGLE_NOTE_FULL_HOLDERS} commits hold
     * one. A retired chat refuses.
     */
    record(chat: string, given: unknown, when: number, token: string, staged = false): void {
      sessionId.parse(chat);
      at.parse(when);
      owner.parse(token);
      const value = prints.parse(given);
      const by = staged ? `?${token}` : token;
      const held = db.query(
        "SELECT COUNT(*) AS n FROM google_note_prints WHERE session_id = ? AND kind = ?",
      );
      const fullForGood = db.query(
        "SELECT 1 FROM google_note_prints WHERE session_id = ? AND kind = 'gap' AND key = 'record_full' AND owner IS NULL",
      );
      const fullHolders = db.query(
        "SELECT COUNT(*) AS n FROM google_note_prints WHERE session_id = ? AND kind = 'gap' AND key GLOB 'record_full:*'",
      );
      db.transaction(() => {
        assertLive(db, [["session", chat]]);
        const rooms = {
          id: {
            held: (held.get(chat, "id") as { n: number }).n,
            limit: GOOGLE_NOTE_RECORD_LIMITS.ids,
          },
          body: {
            held: (held.get(chat, "body") as { n: number }).n,
            limit: GOOGLE_NOTE_RECORD_LIMITS.bodies,
          },
        };
        let full = false;
        const keep = (kind: "content" | "id" | "body", key: string, windows: Uint8Array | null) => {
          const prior = holder.get(chat, kind, key) as { owner: string | null } | null;
          if (prior) {
            if (!prior.owner) return;
            const holders = prior.owner.split(",");
            if (holders.includes(by)) return;
            // Legacy or delivered rows already cover a new staged read.
            if (staged && holders.some((entry) => !entry.startsWith("?"))) return;
            // Bound even the case of repeated crashes during the same read.
            // Treat a print with no room for another claim like a full record.
            if (staged && holders.length >= GOOGLE_NOTE_FULL_HOLDERS) {
              full = true;
              return;
            }
            setOwner.run(`${prior.owner},${by}`, chat, kind, key);
            return;
          }
          if (kind !== "content") {
            const room = rooms[kind];
            if (room.held >= room.limit) {
              full = true;
              return;
            }
            room.held++;
          }
          insert(chat, kind, key, windows, when, by);
        };
        if (value.content) keep("content", "", null);
        for (const id of new Set(value.ids)) keep("id", id, null);
        for (const body of value.bodies) {
          const windows = Buffer.from(body.windows, "base64");
          if (windows.length === 0 || windows.length % 8 !== 0)
            throw new Error("A body's prints must be whole 8-byte windows.");
          keep("body", body.key, windows);
        }
        // In the same transaction: a print with no room is never read as "no mail" (#5612). The mark is this
        // commit's own (#5612 item 36), so taking it back takes exactly that mark, and another overflowing
        // commit's stays while its result is delivered. Past the bound on such marks, or where the chat is
        // already full for good, the chat is full for good.
        if (full && !fullForGood.get(chat)) {
          if ((fullHolders.get(chat) as { n: number }).n < GOOGLE_NOTE_FULL_HOLDERS)
            insert(chat, "gap", `${FULL_MARK}${token}`, null, when, by);
          else
            db.query(
              "INSERT INTO google_note_prints (session_id, kind, key, recorded_at) VALUES (?, 'gap', 'record_full', ?) ON CONFLICT(session_id,kind,key) DO UPDATE SET owner = NULL",
            ).run(chat, when);
        }
      }).immediate();
    },
    /** Once any holder delivered a print no late rollback can remove it. */
    publish(chat: string, token: string) {
      sessionId.parse(chat);
      owner.parse(token);
      db.query(
        "UPDATE google_note_prints SET owner = NULL WHERE session_id = ? AND instr(',' || owner || ',', ?) > 0",
      ).run(chat, `,?${token},`);
    },
    forget(chat: string, token: string, staged = false) {
      sessionId.parse(chat);
      owner.parse(token);
      const by = staged ? `?${token}` : token;
      db.transaction(() => {
        const rows = owned.all(chat, `,${by},`) as { kind: string; key: string; owner: string }[];
        for (const row of rows) {
          const rest = row.owner.split(",").filter((entry) => entry !== by);
          if (rest.length) setOwner.run(rest.join(","), chat, row.kind, row.key);
          else remove.run(chat, row.kind, row.key);
        }
      }).immediate();
    },
    /** Marks the chat's coverage unknown, once per cause. A retired chat refuses. */
    markGap(chat: string, cause: string, when: number): void {
      sessionId.parse(chat);
      z.enum(GOOGLE_NOTE_GAP_CAUSES).parse(cause);
      at.parse(when);
      db.transaction(() => {
        assertLive(db, [["session", chat]]);
        insert(chat, "gap", cause, null, when, null);
      }).immediate();
    },
  };
}

/** What the gate reads first about a chat: four primary-key lookups, each a miss for a chat with no Google data. */
export interface GoogleNoteState {
  /** The chat is marked as holding Google data (#5124's marker). */
  marked: boolean;
  /** The record covers the chat's results since its first. */
  covered: boolean;
  /** The chat received a content result. */
  content: boolean;
  /** Every recorded reason its coverage is unknown, in order, each once; a commit's own full mark reads as `record_full` (#5612 item 36), and a row naming no known cause as `record_malformed` (#5612). */
  gaps: GoogleNoteGapCause[];
}

/** The state lookup, one statement: shown so a test can check it reads primary keys alone. */
export const GOOGLE_NOTE_STATE_SQL = `SELECT
  EXISTS (SELECT 1 FROM google_chat_markers WHERE session_id = ?1) AS marked,
  EXISTS (SELECT 1 FROM google_note_prints WHERE session_id = ?1 AND kind = 'covered' AND key = '') AS covered,
  (SELECT coalesce(owner, '') FROM google_note_prints WHERE session_id = ?1 AND kind = 'content' AND key = '') AS content,
  (SELECT json_group_array(json_array(key, owner)) FROM google_note_prints WHERE session_id = ?1 AND kind = 'gap') AS gaps`;

export function googleNoteState(db: Database, chat: string): GoogleNoteState {
  const row = db.query(GOOGLE_NOTE_STATE_SQL).get(chat) as {
    marked: number;
    covered: number;
    content: string | null;
    gaps: string;
  };
  const gaps = new Set<GoogleNoteGapCause>();
  for (const [key, owner] of JSON.parse(row.gaps) as [unknown, string | null][]) {
    const delivery = googleNoteDelivery(db, owner);
    if (delivery === "unknown") gaps.add("delivery_unknown");
    if (delivery !== "delivered") continue;
    gaps.add(
      typeof key === "string" && (GOOGLE_NOTE_GAP_CAUSES as readonly string[]).includes(key)
        ? (key as GoogleNoteGapCause)
        : typeof key === "string" && FULL_MARK_KEY.test(key)
          ? "record_full"
          : "record_malformed",
    );
  }
  const content = googleNoteDelivery(db, row.content);
  if (content === "unknown") gaps.add("delivery_unknown");
  return {
    marked: row.marked === 1,
    covered: row.covered === 1,
    content: row.content !== null && content === "delivered",
    gaps: GOOGLE_NOTE_GAP_CAUSES.filter((cause) => gaps.has(cause)),
  };
}

/** The chat's record as the rule reads it, and whether any row of it was damaged: such a row is left out and the chat's coverage is unknown. */
export interface GoogleNoteRecordRead extends NoteRecord {
  malformed: boolean;
  deliveryUnknown?: boolean;
}

const ID_KEY = /^[0-9a-f]{32}$/;

/**
 * The chat's ids and body fingerprints, each body under the window version its
 * key names (#5612 item 38); a damaged row (NULL, empty or ragged windows, a
 * key of no version's shape) is reported, never read as no mail.
 */
export function googleNoteRecord(db: Database, chat: string): GoogleNoteRecordRead {
  const rows = db
    .query(
      "SELECT kind, key, windows, owner FROM google_note_prints WHERE session_id = ? AND kind IN ('id', 'body')",
    )
    .all(chat) as { kind: "id" | "body"; key: unknown; windows: unknown; owner: string | null }[];
  const ids = new Set<string>(),
    bodies: Uint8Array[] = [],
    v1Bodies: Uint8Array[] = [];
  let malformed = false,
    deliveryUnknown = false;
  for (const row of rows) {
    const delivery = googleNoteDelivery(db, row.owner);
    if (delivery === "unknown") deliveryUnknown = true;
    if (delivery !== "delivered") continue;
    if (row.kind === "id") {
      if (typeof row.key === "string" && ID_KEY.test(row.key)) ids.add(row.key);
      else malformed = true;
      continue;
    }
    const version = bodyKeyVersion(row.key);
    if (
      version !== null &&
      row.windows instanceof Uint8Array &&
      row.windows.byteLength > 0 &&
      row.windows.byteLength % 8 === 0
    )
      (version === 1 ? v1Bodies : bodies).push(row.windows);
    else malformed = true;
  }
  return { ids, bodies, v1Bodies, malformed, ...(deliveryUnknown ? { deliveryUnknown } : {}) };
}

export function createGoogleNotePrints(db: Database, writer?: SqliteWriter) {
  const call = procedureCaller(db, { url, setup }, undefined, writer);
  const active = local.get(db) ?? new Map<string, "pending" | "released">();
  local.set(db, active);
  async function record(chat: string, value: GoogleNotePrints, when: number, staged = false) {
    const token = randomUUID();
    const marker = `?${token}`;
    if (staged) active.set(marker, "pending");
    try {
      await call(
        "record",
        chat,
        {
          content: value.content,
          ids: value.ids,
          bodies: value.bodies.map((body) => ({
            key: body.key,
            windows: body.windows.toString("base64"),
          })),
        },
        when,
        token,
        staged,
      );
    } catch (error) {
      active.delete(marker);
      throw error;
    }
    let settlement: Promise<void> | undefined;
    function settle(deliver: boolean) {
      if (settlement) return settlement;
      if (deliver) active.set(marker, "released");
      const done = deliver ? call("publish", chat, token) : call("forget", chat, token, staged);
      return (settlement = done.finally(() => active.delete(marker)));
    }
    return Object.assign(() => settle(false), { publish: () => settle(true) });
  }
  return {
    cover: (chat: string, when: number) => call("cover", chat, when),
    stage: (chat: string, value: GoogleNotePrints, when: number) => record(chat, value, when, true),
    record,
    markGap: (chat: string, cause: GoogleNoteGapCause) => call("markGap", chat, cause, Date.now()),
    state: (chat: string) => googleNoteState(db, chat),
    load: (chat: string) => googleNoteRecord(db, chat),
  };
}
export type GoogleNotePrintStore = ReturnType<typeof createGoogleNotePrints>;
