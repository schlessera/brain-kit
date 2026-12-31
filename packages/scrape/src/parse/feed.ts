/**
 * RSS item extraction. Atom's `<entry>` is not read.
 *
 * Ported from the regex implementation that lived on `module-jobs`'s
 * `BaseAdapter`, where every adapter inherited it whether it consumed feeds or
 * not. It stays regex-based rather than becoming an XML parse: feeds in the
 * wild are frequently not well-formed, and a strict parser fails the whole
 * document over one unescaped ampersand in one item. Being lenient per-item is
 * the right trade for this input.
 *
 * Namespaced tags are flattened with an underscore (`dc:creator` →
 * `dc_creator`), so a caller reads one flat record per item.
 *
 * `parseRssItems` returns every field with the XML escaping the feed wrote.
 * `parseRssItemsWithHtmlDescription` reads the same items and gives the HTML that
 * `description` carries (#1816). The other fields stay escaped there too: a
 * caller may already store a `guid` or a `link` as it is written.
 * `parseRssItemsDecoded` undoes the escaping of every field (#6912). Only this
 * parser can: once CDATA is unwrapped, nothing says whether `&amp;` was escaped.
 */

/** One feed item, as a flat map of tag name to text content. */
export type FeedItem = Record<string, string>;

/** Unwrap a CDATA section, if the value is one. */
function unwrapCdata(value: string): string {
  const match = value.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  return match ? match[1] : value;
}

const XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/** Undo XML escaping, once. A reference XML does not have stays as written. */
function decodeXml(text: string): string {
  return text.replace(
    /&(?:#(\d+)|#x([\da-fA-F]+)|(amp|lt|gt|quot|apos));/g,
    (ref, dec, hex, name) => {
      if (name) return XML_ENTITIES[name];
      const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
      const isCharacter =
        code === 9 ||
        code === 10 ||
        code === 13 ||
        (code >= 0x20 && code <= 0xd7ff) ||
        (code >= 0xe000 && code <= 0xfffd) ||
        (code >= 0x10000 && code <= 0x10ffff);
      return isCharacter ? String.fromCodePoint(code) : ref;
    },
  );
}

/**
 * What a value says: text in CDATA as it is, text outside it unescaped. If that
 * holds a `<`, the feed wrote markup straight in and nothing in it is escaped.
 */
function decodeValue(value: string): string {
  const [head, ...sections] = value.split("<![CDATA[");
  if (head.includes("<")) return value;
  let html = decodeXml(head);
  for (const section of sections) {
    const end = section.indexOf("]]>");
    const after = section.slice(end + 3);
    if (end === -1 || after.includes("<")) return unwrapCdata(value);
    html += section.slice(0, end) + decodeXml(after);
  }
  return html;
}

/**
 * Extract `<item>` elements from an RSS document.
 *
 * Self-closing tags carrying a `url` attribute (`<media:content url="…"/>`,
 * `<enclosure url="…"/>`) are surfaced as `<tag>_url`, since that is the only
 * part of them anyone reads.
 *
 * A value that is one CDATA section is unwrapped. Any other XML escaping stays.
 */
export function parseRssItems(xml: string): FeedItem[] {
  return readItems(xml, unwrapCdata, (url) => url);
}

/**
 * `parseRssItems`, with `description` as the HTML the feed sent. A feed may wrap
 * that HTML in CDATA, escape it for XML, or mix the two; each gives the same
 * result. A function of its own, so `parseRssItems` stays usable in `map`.
 */
export function parseRssItemsWithHtmlDescription(xml: string): FeedItem[] {
  return readItems(
    xml,
    (value, name) => (name === "description" ? decodeValue(value) : unwrapCdata(value)),
    (url) => url,
  );
}

/**
 * `parseRssItems`, with the XML escaping of every value undone once, so each is
 * what the feed says however it wrote it. `description` is its HTML. The items
 * are the same ones in the same order: read an identity that was stored as it
 * was written, such as a `guid`, from the item at the same index there.
 */
export function parseRssItemsDecoded(xml: string): FeedItem[] {
  return readItems(xml, decodeValue, decodeXml);
}

function readItems(
  xml: string,
  readValue: (value: string, name: string) => string,
  readUrl: (attribute: string) => string,
): FeedItem[] {
  const items: FeedItem[] = [];
  // The tag may carry attributes, and a quoted one may hold a `>`. `<items>`
  // and `<item-foo>` are other elements.
  const itemRegex = /<item(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>([\s\S]*?)<\/item\s*>/gi;
  let match: RegExpExecArray | null;

  while ((match = itemRegex.exec(xml)) !== null) {
    const itemXml = match[1];
    const item: FeedItem = {};

    const tagRegex = /<(\w[\w:-]*?)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g;
    let tagMatch: RegExpExecArray | null;
    while ((tagMatch = tagRegex.exec(itemXml)) !== null) {
      const name = tagMatch[1].replace(":", "_");
      item[name] = readValue(tagMatch[2].trim(), name);
    }

    const selfClosingRegex = /<([\w:-]+)\s+([^>]*?)\/>/g;
    let scMatch: RegExpExecArray | null;
    while ((scMatch = selfClosingRegex.exec(itemXml)) !== null) {
      const urlMatch = scMatch[2].match(/url="([^"]+)"/);
      if (urlMatch) item[`${scMatch[1].replace(":", "_")}_url`] = readUrl(urlMatch[1]);
    }

    items.push(item);
  }
  return items;
}
