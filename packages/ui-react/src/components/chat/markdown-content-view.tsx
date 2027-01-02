import { Suspense, useSyncExternalStore } from "react";
import type { MessageBlock } from "@schlessera/brain-ui-sdk/protocol";
import { BrainMarkdownView, type FallbackRenderer } from "./brain-markdown-view.js";
import type { BlockCardSlot } from "./chat-slots.js";
import { holdOpenLink } from "../../lib/stream-link-hold.js";
import { MarkdownStreaming } from "./markdown-streaming.js";
import { MarkdownRangeContext, type MarkdownRange } from "./markdown-range.js";

const noopSubscribe = () => () => {};
const alwaysLoaded = () => true;

function ClassifiedBlockSlot({
  Card,
  block,
}: {
  Card: BlockCardSlot;
  block: MessageBlock["block"];
}) {
  const ready = useSyncExternalStore(
    Card.subscribe ?? noopSubscribe,
    Card.isLoaded ?? alwaysLoaded,
    Card.isLoaded ?? alwaysLoaded,
  );
  return (
    <div className="my-3" data-classified-block={ready ? block.kind : undefined}>
      <Card block={block} />
    </div>
  );
}

interface MarkdownContentViewProps {
  content: string;
  blocks?: MessageBlock[];
  streaming?: boolean;
  /** Coordinates in the original full text part, never in an arrival substring. */
  range?: MarkdownRange;
  BlockCard?: BlockCardSlot;
  syncFallback?: FallbackRenderer;
}

/**
 * A text part of an assistant message, with optional classified blocks drawn
 * via `BlockCard`. Split from `markdown-content.tsx` so callers without
 * classified blocks or using lazy slots do not statically bundle `BlockCard`.
 */
export function MarkdownContentView({
  content: buffer,
  blocks,
  streaming = false,
  range,
  BlockCard,
  syncFallback,
}: MarkdownContentViewProps) {
  const content = streaming ? holdOpenLink(buffer).shown : buffer;
  const cuts = BlockCard ? usableBlocks(content, blocks) : [];
  const markdown = (text: string, offset: number, key?: string) => (
    <MarkdownRangeContext.Provider
      key={key}
      value={range ? { start: range.start - offset, end: range.end - offset } : null}
    >
      <MarkdownStreaming.Provider value={streaming}>
        <BrainMarkdownView
          content={text}
          fileLinks
          streaming={streaming}
          syncFallback={syncFallback}
        />
      </MarkdownStreaming.Provider>
    </MarkdownRangeContext.Provider>
  );
  if (cuts.length === 0) return markdown(content, 0);
  const Card = BlockCard!;
  const pieces: React.ReactNode[] = [];
  let cursor = 0;
  cuts.forEach((cut, i) => {
    const before = content.slice(cursor, cut.start);
    if (before.trim()) pieces.push(markdown(before, cursor, `md-${i}`));
    if (!range || (cut.start >= range.start && cut.start < range.end))
      pieces.push(
        <Suspense key={`block-${i}`} fallback={null}>
          <ClassifiedBlockSlot Card={Card} block={cut.block} />
        </Suspense>,
      );
    cursor = cut.end;
  });
  const after = content.slice(cursor);
  if (after.trim()) pieces.push(markdown(after, cursor, "md-tail"));
  return <>{pieces}</>;
}

/** The blocks whose spans fit this text, in order, non-overlapping. */
export function usableBlocks(content: string, blocks: MessageBlock[] | undefined): MessageBlock[] {
  if (!blocks || blocks.length === 0) return [];
  const sorted = [...blocks]
    .filter((b) => b.block.kind !== "suggestions")
    .filter((b) => b.start >= 0 && b.end > b.start && b.end <= content.length)
    .sort((a, b) => a.start - b.start);
  const out: MessageBlock[] = [];
  let cursor = 0;
  for (const block of sorted) {
    if (block.start < cursor) continue;
    out.push(block);
    cursor = block.end;
  }
  return out;
}
