import { parseHtml, stripHtml } from "@schlessera/brain-scrape";

/** A whole character reference. HTML also knows some with no `;`: `?a=1&copy=2` holds one. */
const REFERENCE = /&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);/gi;

/**
 * The character a reference stands for, as an HTML parser reads it. A name HTML
 * does not have, or a number that is no character of a text, stays as written.
 */
function decodeReference(reference: string): string {
  const text = parseHtml(`<p>${reference}</p>`)("p").text();
  // `&notit;` is read as `&not` and `it;`. Only `&semi;` and `&#59;` are a `;`.
  if (text.length > 1 && text.endsWith(";")) return reference;
  if (/(?![\t\n\r])[\p{Cc}\p{Noncharacter_Code_Point}\ufffd]/u.test(text)) return reference;
  if (text === "\u00a0") return " ";
  // A reader does not see where a word may break, and search must not split it.
  return text === "\u00ad" || text === "\u200b" ? "" : text;
}

/**
 * The text of an HTML fragment, with each entity decoded once (#1816, #6911).
 *
 * The public `stripHtml` decodes `&amp;lt;` twice, to `<`, and knows eight
 * entities; its callers rely on what it returns. It leaves `&#38;` alone, so
 * every `&` is sent through it as that, and only its tag and block rules apply.
 * Entities are decoded after.
 */
export function htmlToText(html: string): string {
  const decoded = new Map<string, string>();
  return stripHtml(html.replaceAll("&", "&#38;"))
    .replaceAll("&#38;", "&")
    .replace(REFERENCE, (reference) => {
      const known = decoded.get(reference) ?? decodeReference(reference);
      decoded.set(reference, known);
      return known;
    })
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
