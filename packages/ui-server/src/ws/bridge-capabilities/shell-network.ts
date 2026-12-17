import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";

/** Where one Network card stands when a shell call's note is written (#5710). */
export type ShellNetworkCardState = "pending" | "withdrawn" | "answered";

/** How every Network note starts. */
const SHELL_NOTE_PREFIX = "Host note: ";
/** The note in either of its fixed forms, as the last paragraph of a shell result. */
const TRAILING_NOTE =
  /\n\nHost note: (?:this command's network connections raised Network approval cards: [^\n]* A pending card stays on the owner's screen until it is answered or withdrawn\.|\d+ Network approval cards? (?:was|were) raised while this and other commands ran\.)$/;

/**
 * A Pi shell result as its command wrote it: without the host's Network note,
 * which Pi, having no separate channel for host notes, appends as the result's
 * last paragraph. Claude's note never reaches the tool's output. Roadblock classification reads this, so a
 * hostname never reads as the command's error code and the note never pushes
 * the command's own lines out of the classifier's window.
 */
export function withoutShellNetworkNote(output: string): string {
  return output.replace(TRAILING_NOTE, "");
}

/** At most this many hosts are named in one note; the rest are counted. */
export const SHELL_NOTE_MAX_HOSTS = 5;
/** A longer hostname is cut to this many characters, ending in "...". */
export const SHELL_NOTE_MAX_HOST_CHARS = 64;

const STATE_WORDING: Record<ShellNetworkCardState, string> = {
  pending: "still pending",
  withdrawn: "withdrawn",
  answered: "answered",
};
const STATE_ORDER: readonly ShellNetworkCardState[] = ["pending", "withdrawn", "answered"];

/**
 * A hostname in canonical form: the command chose it, so it is punycoded,
 * lower-cased, without a trailing dot, and stripped to hostname characters.
 */
function canonicalNoteHost(value: string): string {
  const lowered = value.trim().toLowerCase().replace(/\.$/, "");
  const bare = lowered.startsWith("[") && lowered.endsWith("]") ? lowered.slice(1, -1) : lowered;
  const ascii = isIP(bare) ? bare : domainToASCII(bare) || bare;
  return ascii.replace(/[^a-z0-9.:_-]/g, "?") || "?";
}

/** A canonical hostname capped in length, as the note shows it. */
function shownHost(canonical: string): string {
  return canonical.length > SHELL_NOTE_MAX_HOST_CHARS
    ? `${canonical.slice(0, SHELL_NOTE_MAX_HOST_CHARS - 3)}...`
    : canonical;
}

/**
 * The fixed note for one shell call's window, or null when it raised no card.
 * Identical card states give byte-identical text: entries are one per host and
 * state, sorted, with no ids, times or counts beyond the template's own.
 */
export function shellNetworkNote(
  cards: ReadonlyArray<{ host: string; state: ShellNetworkCardState }>,
  overlapped: boolean,
): string | null {
  if (cards.length === 0) return null;
  if (overlapped)
    return cards.length === 1
      ? `${SHELL_NOTE_PREFIX}1 Network approval card was raised while this and other commands ran.`
      : `${SHELL_NOTE_PREFIX}${cards.length} Network approval cards were raised while this and other commands ran.`;
  const entries = [
    ...new Set(
      cards.map((card) =>
        // Distinct hosts stay distinct entries even when their shown forms are cut alike.
        JSON.stringify([canonicalNoteHost(card.host), STATE_ORDER.indexOf(card.state)]),
      ),
    ),
  ]
    .map((entry) => JSON.parse(entry) as [string, number])
    .sort(([a, sa], [b, sb]) => (a < b ? -1 : a > b ? 1 : sa - sb))
    .map(([host, state]) => `${shownHost(host)} (${STATE_WORDING[STATE_ORDER[state]!]})`);
  const shown = entries.slice(0, SHELL_NOTE_MAX_HOSTS);
  const more = entries.length - shown.length;
  return `${SHELL_NOTE_PREFIX}this command's network connections raised Network approval cards: ${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}. A pending card stays on the owner's screen until it is answered or withdrawn.`;
}

interface CardWindow {
  toolUseId: string;
  admission: number;
  cards: Array<{ host: string; state: () => ShellNetworkCardState }>;
  overlapped: boolean;
}

/**
 * One turn's shell-call windows (#5710), one per admission of a call: a card
 * counts toward a call when it was raised while that admission's window was
 * open, and when another shell call's window was open at any time during it,
 * the note only counts its cards. A second admission of the same id while the
 * first runs is another shell call. A closed admission never reopens, so a
 * late hook of a refused call leaks nothing.
 */
export function createShellNetworkWindows(): {
  bridge: NonNullable<BackendBridge["shellNetwork"]>;
  cardRaised(card: { host: string; state: () => ShellNetworkCardState }): void;
} {
  /** Open windows in the order they began. */
  const open = new Map<string, CardWindow>();
  const closed = new Set<string>();
  const key = (toolUseId: string, admission: number) => JSON.stringify([toolUseId, admission]);
  const ofCall = (toolUseId: string) =>
    [...open.values()].filter((window) => window.toolUseId === toolUseId);
  const close = (window: CardWindow | undefined) => {
    if (!window) return undefined;
    open.delete(key(window.toolUseId, window.admission));
    closed.add(key(window.toolUseId, window.admission));
    return window;
  };
  return {
    bridge: {
      begin(toolUseId, admission = 1) {
        const id = key(toolUseId, admission);
        if (closed.has(id) || open.has(id)) return;
        for (const other of open.values()) other.overlapped = true;
        open.set(id, { toolUseId, admission, cards: [], overlapped: open.size > 0 });
      },
      discard(toolUseId, admission) {
        // Without an admission, the refusal is of the latest one the runtime made.
        close(
          admission === undefined ? ofCall(toolUseId).at(-1) : open.get(key(toolUseId, admission)),
        );
      },
      end(toolUseId) {
        // A result answers the earliest admission still running under its id.
        const window = close(ofCall(toolUseId)[0]);
        if (!window) return null;
        return shellNetworkNote(
          window.cards.map((card) => ({ host: card.host, state: card.state() })),
          window.overlapped,
        );
      },
    },
    cardRaised(card) {
      for (const window of open.values()) window.cards.push(card);
    },
  };
}
