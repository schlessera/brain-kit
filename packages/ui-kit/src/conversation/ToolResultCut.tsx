import type { CSSProperties } from "react";
import { Icon } from "../primitives/Icon.js";
import { color, font } from "../var-tokens.js";

/**
 * `ToolResultCut` — a tool result the chat's history could not bring back
 * whole (#4652). When a replayed message is over the history bound, the host
 * cuts its long tool outputs and marks each one (`outputCut`). A result a
 * card parses (a GitHub or Gmail read) arrives with nothing of it, because a
 * JSON text cut mid-way parses as nothing; a plain-text result arrives with
 * its start. This is what the card shows instead of raw truncated text.
 *
 * | kept    | shows |
 * |---------|-------|
 * | `none`  | "This {source} result is too large to show here: reloading the chat left it out. Brain received all of it when the tool ran." |
 * | `start` | "This {source} result is too large to show here in full: reloading the chat kept only its start, shown above. Brain received all of it when the tool ran." |
 *
 * The copy follows `DetailSection`'s neutral notices (`unavailable`: "{Noun}
 * can't load: {why}. What the tool returned is still shown above."): what
 * happened, why, then where things stand. The whole result stays in the
 * agent's own record of the conversation; no part of this page can load it,
 * so the note names no place to open it and offers no action.
 *
 * A static note, never a live region: a reload can bring back many of them at
 * once, and none is news. It takes no tab stop.
 */
export interface ToolResultCutProps {
  /** Where the result came from, as the reader knows it: "GitHub", "Gmail". Absent says "This result". */
  source?: string;
  /**
   * What the history kept. `none` (the default): nothing, the result was a
   * parsed one and is withheld whole. `start`: its first part, which the
   * caller draws above this note.
   */
  kept?: "none" | "start";
}

const BOX: CSSProperties = {
  boxSizing: "border-box",
  width: "100%",
  minWidth: 0,
  display: "flex",
  gap: 6,
  alignItems: "flex-start",
  padding: "9px 11px",
  borderRadius: 8,
  border: `1px solid ${color.line}`,
  background: "transparent",
  font: `400 12px/1.5 ${font.body}`,
  color: color.ink,
  overflowWrap: "anywhere",
};

/** The note's words, as the kit draws them. */
function toolResultCutText({ source, kept = "none" }: ToolResultCutProps): string {
  const subject = source ? `This ${source} result` : "This result";
  return kept === "start"
    ? `${subject} is too large to show here in full: reloading the chat kept only its start, shown above. Brain received all of it when the tool ran.`
    : `${subject} is too large to show here: reloading the chat left it out. Brain received all of it when the tool ran.`;
}

export function ToolResultCut(p: ToolResultCutProps) {
  const kept = p.kept ?? "none";
  const name = `${p.source ? `${p.source} result` : "Result"} too large to show here`;
  return (
    <div role="note" aria-label={name} data-tool-result-cut={kept} style={BOX}>
      <span
        aria-hidden="true"
        style={{ display: "inline-flex", paddingTop: 2, color: color.inkMute }}
      >
        <Icon icon="not-planned" size={12} />
      </span>
      <span style={{ minWidth: 0 }}>{toolResultCutText({ source: p.source, kept })}</span>
    </div>
  );
}
