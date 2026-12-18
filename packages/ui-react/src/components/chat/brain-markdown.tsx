import React, { memo } from "react";
import { BrainMarkdownView } from "./brain-markdown-view.js";
import { renderMarkdownFallback } from "./markdown-fallback.js";
import { ShareBlock } from "./share-block.js";

export { DirLink, FileLink, WikiLink, linkifyPaths, repoImageSrc } from "./brain-markdown-links.js";

interface BrainMarkdownProps {
  content: string;
  className?: string;
  entityTags?: boolean;
  fileLinks?: boolean;
}

/**
 * Memoized standalone markdown renderer with synchronous `react-markdown`
 * fallback (for direct component imports, SSR, and tests). `ChatPage` uses
 * `BrainMarkdownView` so the initial shell bundle stays free of
 * `react-markdown` and `remark-gfm`.
 */
export const BrainMarkdown = memo(function BrainMarkdown({
  content,
  className,
  entityTags = false,
  fileLinks = false,
}: BrainMarkdownProps) {
  return (
    <BrainMarkdownView
      content={content}
      className={className}
      entityTags={entityTags}
      fileLinks={fileLinks}
      syncFallback={renderMarkdownFallback}
      syncShareBlock={ShareBlock}
    />
  );
});
