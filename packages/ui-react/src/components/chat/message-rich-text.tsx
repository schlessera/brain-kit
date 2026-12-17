import type { BrainUiRoot } from "../../root.js";
import { BrainUiRootScope } from "../../root-context.js";
import type { ChatMessage } from "../../stores/chat-state.js";
import { loadTrackDisplay } from "../../lib/track-display.js";
import { BrainMarkdownView } from "./brain-markdown-view.js";
import { renderMarkdownFallback } from "./markdown-fallback.js";
import { ShareBlock } from "./share-block.js";
import { MarkdownRangeContext } from "./markdown-range.js";
import { shareSegments } from "./share-document.js";
import { ContentRendererSurface } from "../content-renderer.js";
import { BlockCard } from "./tool-cards/block-card.js";

/** Render the complete semantic answer on demand, independently of its visible
 * arrivals or transcript window. Use the existing Markdown safety policy and
 * static data-only cards; no hidden duplicate transcript or DOM HTML injection.
 */
export async function renderMessageRichText(
  root: BrainUiRoot,
  message: Pick<ChatMessage, "content" | "parts" | "toolCalls" | "blocks">,
): Promise<string> {
  const [{ renderToStaticMarkup }] = await Promise.all([
    import("react-dom/server"),
    import("./use-markdown-highlight.js").then((m) => m.preloadMarkdownFallback()),
  ]);
  const segments = shareSegments(message);
  const pieces = await Promise.all(
    segments.map(async (segment, index) => {
      if (segment.kind === "markdown")
        return (
          <BrainMarkdownView
            key={index}
            content={segment.text}
            fileLinks
            streaming={false}
            syncFallback={renderMarkdownFallback}
            syncShareBlock={ShareBlock}
          />
        );
      const block = segment.block;
      const track =
        block.kind === "track"
          ? await loadTrackDisplay(root, block.source.path, block.title)
          : undefined;
      return <BlockCard key={index} block={block} isStatic trackDisplay={track} />;
    }),
  );
  return renderToStaticMarkup(
    <BrainUiRootScope value={root}>
      <ContentRendererSurface.Provider value={{ mode: "share" }}>
        <MarkdownRangeContext.Provider value={null}>
          {pieces.length ? (
            pieces
          ) : (
            <BrainMarkdownView
              content={message.content}
              fileLinks
              streaming={false}
              syncFallback={renderMarkdownFallback}
              syncShareBlock={ShareBlock}
            />
          )}
        </MarkdownRangeContext.Provider>
      </ContentRendererSurface.Provider>
    </BrainUiRootScope>,
  );
}
