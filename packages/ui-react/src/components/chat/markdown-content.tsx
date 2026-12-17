import type { MessageBlock } from "@schlessera/brain-ui-sdk/protocol";
import { BlockCard } from "./tool-cards/block-card.js";
import type { MarkdownRange } from "./markdown-range.js";
import { MarkdownContentView, usableBlocks } from "./markdown-content-view.js";
import { renderMarkdownFallback } from "./markdown-fallback.js";

export { usableBlocks };

/**
 * A text part of an assistant message, with the blocks the surface
 * classified out of it drawn in place (D42).
 */
export function MarkdownContent(props: {
  content: string;
  blocks?: MessageBlock[];
  streaming?: boolean;
  /** Coordinates in the original full text part, never in an arrival substring. */
  range?: MarkdownRange;
}) {
  return (
    <MarkdownContentView {...props} BlockCard={BlockCard} syncFallback={renderMarkdownFallback} />
  );
}
