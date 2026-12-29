/**
 * Compact history rows (#6280). An answer's `content` and `thinking` usually
 * repeat its `parts`, so a client that declared `compactHistory` gets a row
 * without them, and `elided` says for each omitted field how the parts of its
 * kind make it. A field no rule reproduces exactly stays on the row. The
 * digest of a history (`history-digest.ts`) is always over the whole rows.
 */
import type { SessionHistoryMessage } from "./protocol.js";

/** How the parts' texts are joined. */
const JOINS = { concat: "", paragraphs: "\n\n" } as const;
type Join = keyof typeof JOINS;
/** Each field that may be omitted, and the kind of part that repeats it. */
const FIELDS = { content: "text", thinking: "thinking" } as const;
type Field = keyof typeof FIELDS;
const FIELD_NAMES = Object.keys(FIELDS) as Field[];
/** A marker costs about this much: shorter text is cheaper as it is. */
const MIN_ELIDED_CHARS = 40;

/** A row as `compactHistory` sends it. */
export type CompactHistoryMessage = Omit<SessionHistoryMessage, Field> &
  Partial<Pick<SessionHistoryMessage, Field>> & { elided?: Partial<Record<Field, Join>> };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The texts of a row's parts of one kind, or null when it has none it can be read from. */
function texts(parts: unknown, kind: string): string[] | null {
  if (!Array.isArray(parts)) return null;
  const found: string[] = [];
  for (const part of parts as unknown[]) {
    if (!isRecord(part) || part.kind !== kind) continue;
    if (typeof part.text !== "string") return null;
    found.push(part.text);
  }
  return found.length > 0 ? found : null;
}

/** The row without the text its parts already carry; the row itself when nothing can go. */
export function compactHistoryRow(message: SessionHistoryMessage): CompactHistoryMessage {
  const elided: Partial<Record<Field, Join>> = {};
  for (const field of FIELD_NAMES) {
    const value = message[field];
    if (value === undefined || value.length < MIN_ELIDED_CHARS) continue;
    const found = texts(message.parts, FIELDS[field]);
    const join = (Object.keys(JOINS) as Join[]).find((name) => found?.join(JOINS[name]) === value);
    if (join) elided[field] = join;
  }
  if (!elided.content && !elided.thinking) return message;
  const row: CompactHistoryMessage = { ...message, elided };
  for (const field of FIELD_NAMES) if (elided[field]) delete row[field];
  return row;
}

/**
 * Restore one received row in place, and take its marker off. Returns what is
 * wrong with a marker that cannot be followed exactly, or null. A row without
 * one is left for ordinary validation, which refuses a missing `content`.
 */
export function restoreHistoryRow(row: unknown): string | null {
  if (!isRecord(row) || !Object.hasOwn(row, "elided")) return null;
  const { elided } = row;
  if (!isRecord(elided)) return "Invalid marker";
  const names = Object.keys(elided);
  if (names.length === 0) return "Invalid marker";
  for (const name of names) {
    if (!Object.hasOwn(FIELDS, name)) return `Unknown field ${JSON.stringify(name.slice(0, 40))}`;
    const field = name as Field;
    const join = elided[field];
    if (typeof join !== "string" || !Object.hasOwn(JOINS, join)) return `Unknown rule for ${field}`;
    if (Object.hasOwn(row, field)) return `${field} is both sent and elided`;
    const found = texts(row.parts, FIELDS[field]);
    if (!found) return `No parts to restore ${field} from`;
    row[field] = found.join(JOINS[join as Join]);
  }
  delete row.elided;
  return null;
}
