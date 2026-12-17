import type React from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { remarkRawHref } from "./prose-link.js";

export type MarkdownComponents = NonNullable<React.ComponentProps<typeof Markdown>["components"]>;
export type RehypePlugins = NonNullable<React.ComponentProps<typeof Markdown>["rehypePlugins"]>;

/**
 * Plugin lists, hoisted out of render so react-markdown keeps stable plugin
 * identities across renders. Loaded lazily with react-markdown + remark-gfm
 * only when a block cannot be rendered by the fast CommonMark+GFM path or is
 * actively streaming.
 */
export const REMARK_PLUGINS = [remarkGfm, remarkRawHref];
export const REMARK_PLUGINS_PLAIN = [remarkRawHref];

export function renderMarkdownFallback(
  text: string,
  gfm: boolean,
  rehypePlugins: RehypePlugins,
  components: MarkdownComponents,
): React.ReactNode {
  return Markdown({
    remarkPlugins: gfm ? REMARK_PLUGINS : REMARK_PLUGINS_PLAIN,
    rehypePlugins,
    components,
    children: text,
  });
}
