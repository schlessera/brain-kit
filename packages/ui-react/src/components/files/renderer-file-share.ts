import type { ContentRenderer } from "@schlessera/brain-ui-sdk/client";
import type { BrainUiRoot } from "../../root.js";
import { sizeSvgForExport } from "../../lib/mermaid.js";
import { renderToFile, shareFile, shareText, type PrepareControl } from "../../lib/share.js";
import type { ShareMenuOption } from "../share/share-menu.js";

/** Guard: the render route rejects a body over 512 KiB, so fail with a readable message. */
const MAX_CONTENT_CHARS = 480_000;

/**
 * Share options for a file a content renderer draws (#6191): built-in Mermaid
 * and module packs alike. Every export is the pack's static entry in the PRINT
 * theme, because a share lands on paper-like surfaces. PNG and PDF go through
 * the same /api/render path as every other share; the source file is shared
 * as it is.
 */
export function buildRendererFileShareOptions(
  root: BrainUiRoot,
  renderer: ContentRenderer,
  file: { path: string; source: string; fileName: string; extension: string },
): ShareMenuOption[] {
  const { path, source, fileName, extension } = file;
  const filename = fileName.slice(0, fileName.length - extension.length) || "diagram";
  const figure = async () => {
    const html = await renderer.toStatic(source, { theme: "print", path });
    // Size the drawing to its own box, so a PNG crops to it and a PDF fits A4.
    return sizeSvgForExport(html);
  };
  const page = async (tight: boolean) => {
    // `width: fit-content` makes a PNG crop to the figure instead of the render
    // viewport; the figure's own top-level margin (the render template gives a
    // figure one) would otherwise pad the crop.
    const html = `${tight ? "<style>body{width:fit-content;padding:24px}body>*{margin:0!important}</style>" : ""}${await figure()}`;
    if (html.length > MAX_CONTENT_CHARS) throw Error("Diagram is too large to share as an image");
    return html;
  };
  // The render and the static entry take time, so each export is prepared
  // first and shared on a live activation, as the viewer's other renders are
  // (#5861).
  const rendered = async (format: "png" | "pdf", { signal }: PrepareControl) => ({
    file: await renderToFile(
      root,
      {
        content: await page(format === "png"),
        contentType: "html",
        format,
        title: root.config.shareTitle,
      },
      filename,
      { signal },
    ),
    title: root.config.shareTitle,
  });
  return [
    {
      id: "image",
      label: "Image (PNG)",
      hint: "Cropped to the diagram",
      prepare: (control) => rendered("png", control),
    },
    {
      id: "pdf",
      label: "PDF",
      hint: "Vector PDF, A4",
      prepare: (control) => rendered("pdf", control),
    },
    {
      id: "svg",
      label: "Vector (SVG)",
      hint: "Scales to any size",
      prepare: async () => {
        const html = await figure();
        const start = html.search(/<svg\b/i),
          end = html.toLowerCase().lastIndexOf("</svg>");
        if (start < 0 || end < start) throw Error("This file has no vector drawing to share");
        return {
          file: new File([html.slice(start, end + "</svg>".length)], `${filename}.svg`, {
            type: "image/svg+xml",
          }),
          title: root.config.shareTitle,
        };
      },
    },
    {
      id: "source",
      label: "Source text",
      hint: "Paste into another tool",
      run: () => shareText({ text: source, title: root.config.shareTitle }),
    },
    {
      id: "source-file",
      label: "Share source file",
      hint: `Original ${extension} source`,
      run: async () =>
        shareFile(new File([source], fileName, { type: "text/plain" }), { title: fileName }),
    },
  ];
}
