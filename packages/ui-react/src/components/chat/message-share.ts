import type { BrainUiRoot } from "../../root.js";
import { renderAndShare, shareFile, shareText, copyRichText } from "../../lib/share.js";
import { stripMarkdown } from "../../lib/strip-markdown.js";
import type { ChatMessage } from "../../stores/chat-state.js";
import type { ShareOption } from "../share/share-menu.js";

interface BuildOpts {
  message: Pick<ChatMessage, "content" | "parts" | "toolCalls" | "blocks">;
}

/**
 * The modules the PNG and PDF actions load on first use. A browser test that
 * waits on an export awaits this same loader first, so its wait never meets a
 * cold module (#6554).
 */
export const loadShareDocument = () =>
  Promise.all([
    import("./share-document.js"),
    import("../../lib/content-renderer-share.js"),
    import("../../lib/track-display.js"),
  ]);

/** The module "Copy as rich text" loads on first use; tests await it the same way (#6554). */
export const loadRichText = () => import("./message-rich-text.js");

export function buildMessageShareOptions(root: BrainUiRoot, { message }: BuildOpts): ShareOption[] {
  const { content } = message;
  const plain = () => stripMarkdown(content);
  // PNG and PDF draw the same document: the answer's text and its blocks in
  // the print theme (#46). The render page runs no JavaScript, so mermaid
  // fences are pre-rendered to inline SVG and blocks to static HTML here.
  const rendered = async () => {
    const [{ renderBlockHtml, shareMarkdown }, { preRenderBrowserFences }, { loadTrackDisplay }] =
      await loadShareDocument();
    return shareMarkdown(message, {
      renderBlock: async (block) =>
        renderBlockHtml(
          block,
          block.kind === "track"
            ? await loadTrackDisplay(root, block.source.path, block.title)
            : undefined,
        ),
      inlineMermaid: preRenderBrowserFences,
    });
  };

  return [
    {
      id: "image",
      label: "Image (PNG)",
      hint: "Rendered snapshot",
      run: async () =>
        renderAndShare(root, {
          content: await rendered(),
          contentType: "markdown",
          format: "png",
          filename: "message",
          title: root.config.shareTitle,
        }),
    },
    {
      id: "pdf",
      label: "PDF",
      hint: "Vector PDF, A4",
      run: async () =>
        renderAndShare(root, {
          content: await rendered(),
          contentType: "markdown",
          format: "pdf",
          filename: "message",
          title: root.config.shareTitle,
        }),
    },
    {
      id: "text",
      label: "Plain text",
      hint: "Markdown stripped",
      run: () => shareText({ text: plain() }),
    },
    {
      id: "markdown",
      label: "Markdown source",
      hint: "Raw markdown verbatim",
      run: () =>
        shareFile(new File([content], "message.md", { type: "text/markdown" }), {
          title: root.config.shareTitle,
        }),
    },
    {
      id: "richtext",
      label: "Copy as rich text",
      hint: "Paste into Gmail / Docs",
      run: async () => {
        const { renderMessageRichText } = await loadRichText();
        return copyRichText(await renderMessageRichText(root, message), plain());
      },
    },
  ];
}
