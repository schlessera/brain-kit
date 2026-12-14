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
 * A result can still be withheld during audit. Each print's owner names
 * the first commit that added it and, when shared, a reference count.
 * A rollback releases one reference and only removes the last one. NULL
 * means permanent (a handoff or a shared row from an earlier version).
 * The first commit's token distinguishes a new row after a purge.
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

/** The host keeps these only until it has decided whether to release a result. */
type PrintClaim = { kind: "content" | "id" | "body"; key: string; first: string };

/**
 * A worker commit can be visible on the reader before even its reply reaches
 * the host. Hide new rows by their first token from submission until release.
 * An overlap with an older, delivered row must never hide that row. A second
 * read can release a shared row first, independently of the rest of the page.
 * The guard and the handoff snapshot use the same reader. After a restart a
 * durable print with uncertain delivery remains covered, as before.
 */
const pending = new WeakMap<Database, Map<string, Set<string>>>();
export function googleNotePrintVisible(
  db: Database,
  kind: string,
  key: unknown,
  owner: string | null,
) {
  if (!owner || typeof key !== "string") return true;
  return !pending.get(db)?.get(owner.split(":")[0]!)?.has(`${kind}:${key}`);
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
  function readHolder(chat: string, kind: string, key: string) {
    const row = holder.get(chat, kind, key) as { owner: string | null } | null;
    if (!row) return null;
    // A legacy UUID alone means one reference. Never remove a row with
    // unknown ownership, including a permanent copy added by handoff.
    if (!row.owner) return "permanent";
    const [first, count = "1", extra] = row.owner.split(":");
    const refs = Number(count);
    if (!first || extra !== undefined || !Number.isSafeInteger(refs) || refs < 1)
      return "permanent";
    return { first, refs };
  }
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
    record(chat: string, given: unknown, when: number, token: string): PrintClaim[] {
      sessionId.parse(chat);
      at.parse(when);
      owner.parse(token);
      const value = prints.parse(given);
      const claims: PrintClaim[] = [];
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
        const keep = (kind: PrintClaim["kind"], key: string, windows: Uint8Array | null) => {
          const prior = readHolder(chat, kind, key);
          if (prior) {
            if (prior === "permanent") return;
            setOwner.run(`${prior.first}:${prior.refs + 1}`, chat, kind, key);
            claims.push({ kind, key, first: prior.first });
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
          insert(chat, kind, key, windows, when, token);
          claims.push({ kind, key, first: token });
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
            insert(chat, "gap", `${FULL_MARK}${token}`, null, when, token);
          else
            db.query(
              "INSERT INTO google_note_prints (session_id, kind, key, recorded_at) VALUES (?, 'gap', 'record_full', ?) ON CONFLICT(session_id,kind,key) DO UPDATE SET owner = NULL",
            ).run(chat, when);
        }
      }).immediate();
      return claims;
    },
    /** Never release a later replacement or a permanent copy inherited by handoff. */
    forget(chat: string, token: string, claims: PrintClaim[] = []): PrintClaim[] {
      const gone: PrintClaim[] = [];
      sessionId.parse(chat);
      owner.parse(token);
      db.transaction(() => {
        for (const { kind, key, first } of claims) {
          const current = readHolder(chat, kind, key);
          if (!current || current === "permanent" || current.first !== first) {
            gone.push({ kind, key, first });
            continue;
          }
          if (current.refs === 1) {
            remove.run(chat, kind, key);
            gone.push({ kind, key, first });
          } else
            setOwner.run(
              current.refs === 2 ? first : `${first}:${current.refs - 1}`,
              chat,
              kind,
              key,
            );
        }
        db.query(
          "DELETE FROM google_note_prints WHERE session_id = ? AND kind = 'gap' AND owner = ?",
        ).run(chat, token);
      }).immediate();
      return gone;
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
    if (!googleNotePrintVisible(db, "gap", key, owner)) continue;
    gaps.add(
      typeof key === "string" && (GOOGLE_NOTE_GAP_CAUSES as readonly string[]).includes(key)
        ? (key as GoogleNoteGapCause)
        : typeof key === "string" && FULL_MARK_KEY.test(key)
          ? "record_full"
          : "record_malformed",
    );
  }
  return {
    marked: row.marked === 1,
    covered: row.covered === 1,
    content: row.content !== null && googleNotePrintVisible(db, "content", "", row.content),
    gaps: GOOGLE_NOTE_GAP_CAUSES.filter((cause) => gaps.has(cause)),
  };
}

/** The chat's record as the rule reads it, and whether any row of it was damaged: such a row is left out and the chat's coverage is unknown. */
export interface GoogleNoteRecordRead extends NoteRecord {
  malformed: boolean;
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
  let malformed = false;
  for (const row of rows) {
    if (!googleNotePrintVisible(db, row.kind, row.key, row.owner)) continue;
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
  return { ids, bodies, v1Bodies, malformed };
}

export function createGoogleNotePrints(db: Database, writer?: SqliteWriter) {
  const call = procedureCaller(db, { url, setup }, undefined, writer);
  const hidden = pending.get(db) ?? new Map<string, Set<string>>();
  pending.set(db, hidden);
  function reveal(first: string, key: string) {
    const keys = hidden.get(first);
    if (keys?.delete(key) && !keys.size) hidden.delete(first);
  }
  async function stage(chat: string, value: GoogleNotePrints, when: number) {
    const token = randomUUID();
    const gap = `gap:${FULL_MARK}${token}`;
    const keys = new Set([
      gap,
      ...(value.content ? ["content:"] : []),
      ...value.ids.map((id) => `id:${id}`),
      ...value.bodies.map(({ key }) => `body:${key}`),
    ]);
    hidden.set(token, keys);
    let claims: PrintClaim[];
    try {
      claims = await call(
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
      );
    } catch (error) {
      hidden.delete(token);
      throw error;
    }
    // Discard candidates the worker found already present or could not fit.
    const added = new Set(claims.filter((c) => c.first === token).map((c) => `${c.kind}:${c.key}`));
    for (const key of keys) if (key !== gap && !added.has(key)) keys.delete(key);
    const finish = (done: PrintClaim[]) => {
      for (const { first, kind, key } of done) reveal(first, `${kind}:${key}`);
      reveal(token, gap);
    };
    let undo: Promise<void> | undefined;
    return Object.assign(
      () =>
        (undo ??= call("forget", chat, token, claims).then(finish, (error) => {
          // Uncertain rollback keeps conservative coverage.
          finish(claims);
          throw error;
        })),
      { publish: () => finish(claims) },
    );
  }
  return {
    cover: (chat: string, when: number) => call("cover", chat, when),
    stage,
    /** Store a result already delivered, with no pending audit. */
    record: async (chat: string, value: GoogleNotePrints, when: number) => {
      const undo = await stage(chat, value, when);
      undo.publish();
      return undo;
    },
    markGap: (chat: string, cause: GoogleNoteGapCause) => call("markGap", chat, cause, Date.now()),
    state: (chat: string) => googleNoteState(db, chat),
    load: (chat: string) => googleNoteRecord(db, chat),
  };
}
export type GoogleNotePrintStore = ReturnType<typeof createGoogleNotePrints>;
