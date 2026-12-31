import { stripHtml } from "@schlessera/brain-scrape";

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&#x27;": "'",
  "&#x2F;": "/",
  "&nbsp;": " ",
};

/**
 * The text of an HTML fragment, with each entity decoded once (#1816).
 *
 * The public `stripHtml` decodes `&amp;lt;` twice, to `<`, and its callers rely
 * on what it returns. It leaves `&#38;` alone, so every `&` is sent through it
 * as that, and only its tag and block rules apply. Entities are decoded after.
 */
export function htmlToText(html: string): string {
  return stripHtml(html.replaceAll("&", "&#38;"))
    .replaceAll("&#38;", "&")
    .replace(/&[^&;\s]+;/g, (entity) => ENTITIES[entity] ?? entity)
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
