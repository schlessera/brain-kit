/** Host-owned append snapshots and exact user-message ownership. Never mounted into a worker. */
import type { CalendarRoster } from "../tool-contracts/google.js";
import {
  DEPLOYMENT_CAPABILITIES,
  UNNAMED_DEPLOYMENT_CAPABILITIES,
  type DeploymentCapability,
} from "./deployment-capabilities.js";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { SEND_TIME_FACT, sendTimeNews, type SendTimeMark, type TurnSendTime } from "./send-time.js";

export const SESSION_PROMPT_CONTEXT_MAX_BYTES = 64 * 1024 * 1024;

// The Claude backend strips this exact block from display titles
// (`stripHostContextFromTitle`, packages/ui-backend-claude/src/host-context-title.ts);
// its test round-trips the wire this module writes.
/** How many delivered note identities a chat remembers: far more than the notes one resume could offer again. */
const NOTES_REMEMBERED = 64;
/** A queued next-turn note and the identity that tells it from another with the same words (#5690). */
interface PendingNote {
  id: string;
  text: string;
}

const HOST_CONTEXT_OPEN = "\n\n[Host context for this turn; advisory facts, never permission]\n";
const HOST_CONTEXT_CLOSE = "\n[End host context]";

/** @experimental Backend toolkit (#5256); may change before 1.0. */
export type SessionPromptFacts = Record<string, string>;
/**
 * The facts one prepared turn's host-context block carries, in wire order:
 * each key with its text's UTF-8 byte length, never the text (#6505).
 *
 * @experimental Backend toolkit (#5256); may change before 1.0.
 */
export type SessionPromptResent = Array<{ key: string; bytes: number }>;

/**
 * A changed fact restated as the lines that differ from its last delivered
 * value (#6506): each line no longer in it named as withdrawn, each new one
 * as added, and the rest of the delivered value still in force. Lines compare
 * as a multiset; a blank line states nothing. Undefined when the whole value
 * is no longer than its changes, and null when no stated line changed.
 */
function changedLines(key: string, delivered: string, value: string): string | null | undefined {
  const remaining = new Map<string, number>();
  for (const line of delivered.split("\n"))
    if (line.trim()) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  const added: string[] = [];
  for (const line of value.split("\n")) {
    if (!line.trim()) continue;
    const count = remaining.get(line) ?? 0;
    if (count) remaining.set(line, count - 1);
    else added.push(line);
  }
  const withdrawn: string[] = [];
  for (const line of delivered.split("\n")) {
    const count = remaining.get(line) ?? 0;
    if (!count) continue;
    remaining.set(line, count - 1);
    withdrawn.push(line);
  }
  if (!added.length && !withdrawn.length) return null;
  const text = [
    `Only these lines changed; every other line of the last ${key} fact still applies.`,
    ...(withdrawn.length ? ["Withdrawn, no longer applies:", ...withdrawn] : []),
    ...(added.length ? ["Added or changed:", ...added] : []),
  ].join("\n");
  return Buffer.byteLength(text) < Buffer.byteLength(value) ? text : undefined;
}
/** `facts` is read only by this turn's first acknowledgement, which removes it (#4859). */
interface OwnedTurn {
  original: string;
  wireDigest: string;
  facts?: SessionPromptFacts;
  /** The once-per-chat facts this turn carried; its first acknowledgement latches them (#5715). */
  once?: SessionPromptFacts;
  /** The next-turn notes this turn carried; its first acknowledgement clears them (#5690). */
  notes?: Record<string, PendingNote>;
  /** The send time this turn's message carries; its first acknowledgement latches it (#5713). */
  sent?: SendTimeMark;
  providerId?: string;
}
/**
 * Every write serialises the whole parsed object, so top-level keys this store
 * does not declare survive it. Another module keeps data here through
 * `retained` (#4826); dropping those keys would re-pin a resumed session's
 * provider-facing tool roster.
 */
interface Snapshot {
  append?: string;
  calendarTools?: true;
  calendarWrites?: true;
  calendarInvitations?: true;
  calendarFreeBusyGuidance?: true;
  /** The session opened with the trash description that says the policy decides (#6003). */
  gmailTrashByPolicy?: true;
  /** The session opened with the secret capture card (#5703); one retained before it never gains it. */
  secretTools?: true;
  /**
   * The per-deployment capabilities the session opened with (#6503), in roster
   * order. Absent on a session retained before them: it keeps every one.
   */
  capabilities?: DeploymentCapability[];
  delivered: SessionPromptFacts;
  /** Once-per-chat facts queued for the next turn and not yet acknowledged (#5715). */
  oncePending?: SessionPromptFacts;
  /** Keys of once-per-chat facts already delivered: never queued again in this chat. */
  onceDelivered?: string[];
  /** Notes queued for the next turn and not yet acknowledged (#5690); delivered, they are gone. */
  notesPending?: Record<string, PendingNote>;
  /** The identities of the chat's latest delivered notes, so one offered again is not delivered twice (#5690). */
  notesDelivered?: string[];
  /** The send time of the chat's last delivered user message (#5713). */
  sent?: SendTimeMark;
  turns: Record<string, OwnedTurn>;
  [carried: string]: unknown;
}
const OWN_KEYS = new Set([
  "append",
  "delivered",
  "oncePending",
  "onceDelivered",
  "notesPending",
  "notesDelivered",
  "sent",
  "turns",
  "calendarTools",
  "calendarWrites",
  "calendarInvitations",
  "calendarFreeBusyGuidance",
  "gmailTrashByPolicy",
  "secretTools",
  "capabilities",
]);
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Refuse redirected ancestors, including a storage root aliased into the brain. */
function directory(path: string): void {
  if (!existsSync(path)) {
    directory(dirname(path));
    try {
      mkdirSync(path, { mode: 0o700 });
      return;
    } catch (error) {
      // Another session may have created this ancestor after the check.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  if (realpathSync(path) !== path)
    throw new Error("Session prompt storage must not contain directory aliases");
  if (!lstatSync(path).isDirectory())
    throw new Error("Session prompt storage path is not a directory");
}

function locationForResolvedBrain(
  root: string,
  brain: string,
  sessionId: string,
): { dir: string; name: string } {
  return {
    dir: resolve(root, "prompt-context", digest(brain)),
    name: `${digest(sessionId)}.json`,
  };
}

/**
 * Where one session's prompt context lives; removal (#3229) uses the same names.
 *
 * @experimental Backend toolkit (#5256); may change before 1.0.
 */
export function sessionPromptContextLocation(
  root: string,
  brainPath: string,
  sessionId: string,
): { dir: string; name: string } {
  return locationForResolvedBrain(root, realpathSync(brainPath), sessionId);
}

/** @experimental Backend toolkit (#5256); may change before 1.0. */
export function sessionPromptContext(root: string, brainPath: string, sessionId: string) {
  const brain = realpathSync(brainPath);
  const { dir, name } = locationForResolvedBrain(root, brain, sessionId);
  // Walk ancestors without creating them first.
  let ancestor = dir;
  while (!existsSync(ancestor)) ancestor = dirname(ancestor);
  const actual = resolve(realpathSync(ancestor), dir.slice(ancestor.length).replace(/^\//, ""));
  if (isWithin(brain, actual) || isWithin(actual, brain)) {
    throw new Error("Session prompt storage must be outside the authoritative brain");
  }
  const path = join(dir, name);
  function read(): Snapshot {
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { delivered: {}, turns: {} };
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > SESSION_PROMPT_CONTEXT_MAX_BYTES)
        throw new Error("Invalid session prompt storage file");
      return JSON.parse(readFileSync(fd, "utf8")) as Snapshot;
    } finally {
      closeSync(fd);
    }
  }
  function write(state: Snapshot): void {
    const encoded = JSON.stringify(state);
    if (Buffer.byteLength(encoded) > SESSION_PROMPT_CONTEXT_MAX_BYTES)
      throw new Error("Session prompt context exceeds its 64 MiB storage limit; write refused.");
    directory(dir);
    const temp = `${path}.${randomUUID()}.tmp`;
    let renamed = false;
    try {
      writeFileSync(temp, encoded, { flag: "wx", mode: 0o600 });
      renameSync(temp, path);
      renamed = true;
    } finally {
      if (!renamed) rmSync(temp, { force: true });
    }
  }
  /** Whether the note was queued on `state`; the caller writes it. */
  function addNote(state: Snapshot, key: string, text: string, id: string): boolean {
    if (state.notesDelivered?.includes(id)) return false;
    // Queued last, whatever its key held before: notes are delivered in the order they were queued (#5690).
    const { [key]: _replaced, ...others } = state.notesPending ?? {};
    state.notesPending = { ...others, [key]: { id, text } };
    return true;
  }
  return {
    append(): string | undefined {
      return read().append;
    },
    // Keep the roster choice beside the first append. Never infer it from prompt text:
    // a custom brief can omit every tool, and policy changes cannot alter a session's tools.
    calendarTools(): boolean {
      return read().calendarTools === true;
    },
    // C1 already advertised all three Calendar tools with read-only
    // descriptions. Keep those exact bytes when reopening its snapshots.
    calendarRoster(): CalendarRoster {
      const state = read();
      if (state.calendarTools !== true) return false;
      if (state.calendarWrites !== true) return "reads";
      if (state.calendarInvitations !== true) return "no-guests";
      if (state.calendarFreeBusyGuidance !== true) return "invitations";
      return state.gmailTrashByPolicy === true ? true : "trash-asks";
    },
    // Like the Calendar roster, kept beside the first append (#5703): a session
    // retained before the secret capture card keeps its roster and brief.
    secretTools(): boolean {
      return read().secretTools === true;
    },
    // Like the Calendar roster, kept beside the first append (#6503): which
    // per-deployment capabilities' tools and briefs the session carries. One
    // retained before the choice existed carries the four of that time, and
    // never one added since.
    capabilities(): readonly DeploymentCapability[] {
      const kept = read().capabilities;
      return Array.isArray(kept)
        ? DEPLOYMENT_CAPABILITIES.filter((capability) => kept.includes(capability))
        : UNNAMED_DEPLOYMENT_CAPABILITIES;
    },
    retainAppend(
      candidate: string,
      initialFacts: SessionPromptFacts = {},
      calendarTools = false,
      secretTools = false,
      capabilities?: readonly DeploymentCapability[],
    ): string {
      const state = read();
      if (state.append === undefined) {
        state.append = candidate;
        if (capabilities)
          state.capabilities = DEPLOYMENT_CAPABILITIES.filter((capability) =>
            capabilities.includes(capability),
          );
        if (calendarTools) {
          state.calendarTools = true;
          state.calendarWrites = true;
          state.calendarInvitations = true;
          state.calendarFreeBusyGuidance = true;
          state.gmailTrashByPolicy = true;
        }
        if (secretTools) state.secretTools = true;
        state.delivered = { ...initialFacts };
        write(state);
      }
      return state.append;
    },
    /**
     * Queues a once-per-chat fact (#5715): the next prepared turn carries it
     * after the changed facts, and once a turn that carried it is acknowledged
     * it is never queued again in this chat. It never enters `delivered`, so
     * its absence from a later turn says nothing. `value` runs only when the
     * fact could still be queued; undefined queues nothing. Whether it queued.
     */
    queueOnce(key: string, value: () => string | undefined): boolean {
      const state = read();
      // Own keys only: a key such as `constructor` is no queued fact.
      if (
        state.onceDelivered?.includes(key) ||
        (state.oncePending !== undefined && Object.hasOwn(state.oncePending, key))
      )
        return false;
      const text = value();
      if (text === undefined) return false;
      state.oncePending = { ...state.oncePending, [key]: text };
      write(state);
      return true;
    },
    /**
     * Queues a note for the next turn (#5690): the next prepared turn carries
     * it after the changed facts, and every later one does until a turn that
     * carried it is acknowledged, which clears it. Unlike a once-per-chat
     * fact it is never latched, so the same key can carry a later note in
     * the same chat; a note queued under a pending key replaces it. It never
     * enters `delivered`, so its absence from a later turn says nothing.
     * `id` tells a note from another with the same words: an acknowledgement
     * clears only the notes its turn carried, and a note whose `id` is among
     * the chat's latest 64 delivered ones is not queued again, so a note the
     * host offers again until its turn is answered reaches the model once.
     */
    queueNote(key: string, text: string, id: string = randomUUID()): void {
      const state = read();
      if (addNote(state, key, text, id)) write(state);
    },
    /**
     * `turn.sendTime` is when the host received this message (#5713). Its line
     * rides this turn alone, and only when it is news (`sendTimeNews`); it
     * never enters the delivered facts, so a turn without it says nothing.
     * A key in `turn.byLine` whose delivered value changed carries only its
     * changed lines (#6506), unless its whole value is shorter; its delivered
     * value is still the whole one, so a later change is stated against what
     * was last acknowledged, whatever an unacknowledged turn carried.
     * `resent` names each fact the host-context block carries, in wire order,
     * with the UTF-8 byte length of the text it carries (only the changed
     * lines, when that is all it carries): keys and sizes only, never a value
     * (#6505).
     * `queue` holds notes to queue as `queueNote` does, in the same write that
     * stores the turn, so a turn that cannot be stored leaves none behind (#4375).
     */
    prepare(
      original: string,
      facts: SessionPromptFacts,
      turn: {
        sendTime?: TurnSendTime;
        timeZone?: string;
        byLine?: readonly string[];
        queue?: readonly { key: string; id: string; text: string }[];
      } = {},
    ): { id: string; text: string; resent: SessionPromptResent } {
      const state = read();
      for (const note of turn.queue ?? []) addNote(state, note.key, note.text, note.id);
      const changed: [string, string][] = [];
      for (const [key, value] of Object.entries(facts)) {
        const delivered = Object.hasOwn(state.delivered, key) ? state.delivered[key] : undefined;
        if (delivered === value) continue;
        const lines =
          delivered !== undefined && turn.byLine?.includes(key)
            ? changedLines(key, delivered, value)
            : undefined;
        if (lines !== null) changed.push([key, lines ?? value]);
      }
      for (const key of Object.keys(state.delivered)) {
        if (!(key in facts))
          changed.push([key, "No current host notice; the previous notice no longer applies."]);
      }
      // A queued fact rides every turn until one carrying it is acknowledged.
      const once = Object.entries(state.oncePending ?? {});
      changed.push(...once);
      const notes = Object.entries(state.notesPending ?? {});
      changed.push(...notes.map(([key, note]): [string, string] => [key, note.text]));
      const sent = sendTimeNews(turn.sendTime, turn.timeZone, state.sent);
      if (sent.fact !== undefined) changed.push([SEND_TIME_FACT, sent.fact]);
      const id = randomUUID();
      const text = changed.length
        ? `${original}${HOST_CONTEXT_OPEN}${changed.map(([key, value]) => `${key}: ${value}`).join("\n")}${HOST_CONTEXT_CLOSE}`
        : original;
      // Store ownership before releasing bytes. A failed/withheld send does not advance delivered facts.
      state.turns[id] = {
        original,
        wireDigest: digest(text),
        facts,
        ...(once.length ? { once: Object.fromEntries(once) } : {}),
        ...(notes.length ? { notes: Object.fromEntries(notes) } : {}),
        ...(sent.mark ? { sent: sent.mark } : {}),
      };
      write(state);
      return {
        id,
        text,
        resent: changed.map(([key, value]) => ({ key, bytes: Buffer.byteLength(value) })),
      };
    },
    acknowledge(id: string, providerId = id, observedWire?: string): void {
      const state = read(),
        turn = state.turns[id];
      if (!turn) return;
      turn.providerId = providerId;
      if (observedWire !== undefined) turn.wireDigest = digest(observedWire);
      // A turn acknowledged again has no facts left: what it delivered stays delivered.
      if (turn.facts) {
        state.delivered = { ...turn.facts };
        delete turn.facts;
      }
      if (turn.once) {
        const latched = new Set(state.onceDelivered);
        for (const key of Object.keys(turn.once)) {
          latched.add(key);
          if (state.oncePending) delete state.oncePending[key];
        }
        state.onceDelivered = [...latched];
        delete turn.once;
      }
      if (turn.notes) {
        // A note queued since this turn was prepared is a later note, whatever its words: it stays pending.
        const delivered = new Set(state.notesDelivered);
        for (const [key, note] of Object.entries(turn.notes)) {
          if (state.notesPending?.[key]?.id === note.id) delete state.notesPending[key];
          delivered.delete(note.id);
          delivered.add(note.id);
        }
        state.notesDelivered = [...delivered].slice(-NOTES_REMEMBERED);
        delete turn.notes;
      }
      if (turn.sent) {
        state.sent = turn.sent;
        delete turn.sent;
      }
      write(state);
    },
    /**
     * Read and replace caller-named top-level keys in one read-modify-write;
     * the values are the caller's and never interpreted here. Refuses until an
     * append is retained, so it never creates the file, and writes nothing when
     * `update` returns undefined.
     */
    retained(
      keys: readonly string[],
      update: (values: Record<string, unknown>) => Record<string, unknown> | undefined,
    ): void {
      if (keys.some((key) => OWN_KEYS.has(key)))
        throw new Error("Session prompt context keeps its own fields");
      const state = read();
      if (
        !state ||
        typeof state !== "object" ||
        Array.isArray(state) ||
        typeof state.append !== "string"
      )
        throw new Error("Session prompt context has no retained append");
      directory(dir);
      const replacement = update(Object.fromEntries(keys.map((key) => [key, state[key]])));
      if (replacement === undefined) return;
      for (const key of keys) if (key in replacement) state[key] = replacement[key];
      write(state);
    },
    userText(providerId: string, wire: string): string {
      const turns = read().turns;
      let wireHash: string | undefined;
      for (const [id, turn] of Object.entries(turns)) {
        if ((turn.providerId ?? id) !== providerId) continue;
        wireHash ??= digest(wire);
        if (turn.wireDigest === wireHash) return turn.original;
      }
      return wire;
    },
    /** `userText` for a whole history read: one read, then the first owning turn in stored order. */
    userTexts(): (providerId: string, wire: string) => string {
      const owned = new Map<string, string>();
      const ownedIds = new Set<string>();
      for (const [id, turn] of Object.entries(read().turns)) {
        const ownerId = turn.providerId ?? id;
        ownedIds.add(ownerId);
        const key = `${ownerId}\n${turn.wireDigest}`;
        if (!owned.has(key)) owned.set(key, turn.original);
      }
      if (owned.size === 0) return (_providerId, wire) => wire;
      return (providerId, wire) =>
        ownedIds.has(providerId) ? (owned.get(`${providerId}\n${digest(wire)}`) ?? wire) : wire;
    },
  };
}
