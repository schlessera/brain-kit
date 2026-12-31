/**
 * Seeing the tag at all, and then finding the nodes inside it.
 *
 * The script openers below are not invented: each one is the literal opener a
 * real board served on 2026-09-22, captured in
 * `packages/module-jobs/tests/fixtures/jsonld/`. What is short here is the
 * BODY, because these tests are about the wrapper and the walk rather than
 * about job vocabulary — detail-page `JobPosting` extraction against the whole
 * captured documents is proved in `packages/module-jobs/tests/enrichment.test.ts`.
 */
import { describe, expect, test } from "bun:test";

import {
  extractJsonLd,
  hasJsonLdType,
  itemListEntries,
  jsonLdByType,
  jsonLdNodes,
} from "../src/parse/jsonld.js";

/**
 * The pattern this replaces, verbatim from
 * the capture-era matcher (
 * https://github.com/schlessera/brain-kit/blob/ba98283cb5fcce90cd7e1bf83cba60672fef48c7/packages/module-jobs/src/adapters/remotelyde.ts#L53
 * ) before it was deleted. Kept so
 * the tolerance claim is measured against the thing that was intolerant,
 * rather than asserted.
 */
const BARE_TAG_ONLY = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g;

function bareTagMatches(html: string): number {
  return html.match(BARE_TAG_ONLY)?.length ?? 0;
}

const POSTING =
  '{"@context":"https://schema.org","@type":"JobPosting","title":"Radar Software Engineer"}';

/** One opener per real board, plus the spellings HTML allows for the same thing. */
const OPENERS: Array<[label: string, opener: string, bareTagSees: boolean]> = [
  ["bare, as the old pattern required", '<script type="application/ld+json">', true],
  ["remotely.de: id first", '<script id="job-posting-jsonld" type="application/ld+json">', false],
  [
    "dice: test hooks after",
    '<script type="application/ld+json" data-testid="jobDetailStructuredData" id="jobDetailStructuredData">',
    false,
  ],
  [
    "simplyhired: framework hook after",
    '<script type="application/ld+json" data-next-head="">',
    false,
  ],
  ["nodesk: unquoted value", "<script type=application/ld+json>", false],
  ["single quotes", "<script type='application/ld+json'>", false],
  ["whitespace around the equals", '<script type = "application/ld+json">', false],
  ["a charset parameter", '<script type="application/ld+json; charset=utf-8">', false],
  ["upper case", '<SCRIPT TYPE="APPLICATION/LD+JSON">', false],
];

describe("extractJsonLd", () => {
  for (const [label, opener, bareTagSees] of OPENERS) {
    test(`extracts a script tag written ${label}`, () => {
      const html = `<html><head>${opener}${POSTING}</script></head><body>x</body></html>`;

      const { documents, errors } = extractJsonLd(html);
      expect(errors).toEqual([]);
      expect(documents).toEqual([JSON.parse(POSTING)]);

      // And the same input against the pattern this replaces.
      expect(bareTagMatches(html)).toBe(bareTagSees ? 1 : 0);
    });
  }

  test("does not mistake data-type for the element's type", () => {
    const html = `<script data-type="application/ld+json" type="text/plain">${POSTING}</script>`;
    expect(extractJsonLd(html).documents).toEqual([]);
  });

  test("ignores scripts that are not JSON-LD", () => {
    const html = `
      <script>window.__DATA__ = {"@type":"JobPosting"};</script>
      <script type="application/json">{"@type":"JobPosting"}</script>
      <script type="application/ld+json">${POSTING}</script>`;
    expect(extractJsonLd(html).documents).toEqual([JSON.parse(POSTING)]);
  });

  test("an empty placeholder tag is not an error", () => {
    const { documents, errors } = extractJsonLd(
      '<script type="application/ld+json">\n  \n</script>',
    );
    expect(documents).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("malformed JSON yields no document and one error, and does not throw", () => {
    const html = '<script type="application/ld+json">{"@type":"JobPosting", "title":}</script>';

    const { documents, errors } = extractJsonLd(html);
    expect(documents).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("JSON-LD script 1");
  });

  test("numbers only JSON-LD scripts and keeps valid documents in order across errors", () => {
    const { documents, errors } = extractJsonLd(`
      <script type="application/ld+jsonx">{"ignored":1}</script>
      <script type="xapplication/ld+json">{"ignored":2}</script>
      <script data-type="application/ld+json">{bad}</script>
      <script type=" application/ld+json ; charset=utf-8 ">[{"name":"Ithaca"}]</script >
      <script type="application/ld+json"> </script>
      <script type=application/ld+json>{</script>
      <script type="application/json">{</script>
      <SCRIPT TYPE='APPLICATION/LD+JSON'>{
        "@graph":[{"name":"Troy"}]
      }</SCRIPT>
      <script type="application/ld+json">]</script>
      <script type="application/ld+json">{"name":"Ithaca"}</script>`);
    expect(documents).toEqual([
      [{ name: "Ithaca" }],
      { "@graph": [{ name: "Troy" }] },
      { name: "Ithaca" },
    ]);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatch(/^JSON-LD script 3 did not parse: \S/);
    expect(errors[1]).toMatch(/^JSON-LD script 5 did not parse: \S/);
  });

  test("one malformed tag costs its own rows and nothing else", () => {
    const html = `
      <script type="application/ld+json">{ truncated</script>
      <script id="second" type="application/ld+json">${POSTING}</script>`;

    const { documents, errors } = extractJsonLd(html);
    expect(documents).toEqual([JSON.parse(POSTING)]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("JSON-LD script 1");
  });
});

describe("jsonLdNodes", () => {
  const posting = { "@type": "JobPosting", title: "Backend Engineer" };

  test("finds the node in each of the four shapes a page serves it in", () => {
    const bare = posting;
    const array = [{ "@type": "BreadcrumbList" }, posting];
    const graph = {
      "@context": "https://schema.org",
      "@graph": [{ "@type": "CollectionPage" }, posting],
    };
    const nested = {
      "@type": "CollectionPage",
      mainEntity: {
        "@type": "ItemList",
        itemListElement: [{ "@type": "ListItem", item: posting }],
      },
    };

    for (const document of [bare, array, graph, nested]) {
      expect(jsonLdByType(document, "JobPosting")).toEqual([posting]);
    }
  });

  test("walks a list of documents, as one page's several script tags give it", () => {
    expect(
      jsonLdByType([{ "@type": "BreadcrumbList" }, { "@graph": [posting] }], "JobPosting"),
    ).toEqual([posting]);
  });

  test("does not descend into @context, which can be an object of terms", () => {
    const document = {
      "@context": { JobPosting: "https://schema.org/JobPosting" },
      "@type": "WebPage",
    };
    expect(jsonLdNodes(document)).toEqual([document]);
  });

  test("matches a @type that is a list, case-insensitively", () => {
    expect(hasJsonLdType({ "@type": ["Thing", "JobPosting"] }, "jobposting")).toBe(true);
    expect(hasJsonLdType({ "@type": "ItemList" }, "JobPosting")).toBe(false);
  });

  test("visits parents and siblings in document order and skips keyword metadata", () => {
    const first = { "@type": ["Thing", null, "JobPosting"], title: "Sail" };
    const second = { "@type": "jobposting", title: "Row" };
    const graph = { "@graph": [first, null, 2, "text", [second]], "@id": { name: "ignored" } };
    const root = { "@context": { "@type": "JobPosting" }, voyage: graph, next: posting };
    expect(jsonLdNodes(root)).toEqual([root, graph, first, second, posting]);
    expect(jsonLdByType(root, "JoBPoStInG")).toEqual([first, second, posting]);
  });

  test("type matching requires a whole string and ignores malformed alternatives", () => {
    expect(hasJsonLdType({ "@type": [false, 42, "Thing"] }, "42")).toBe(false);
    expect(hasJsonLdType({ "@type": "JobPosting" }, "Posting")).toBe(false);
    expect(hasJsonLdType({ "@type": "Job" }, "JobPosting")).toBe(false);
    expect(hasJsonLdType({ "@type": ["JobPosting", "Thing"] }, "JOBPOSTING")).toBe(true);
    expect(hasJsonLdType({ type: "JobPosting" }, "JobPosting")).toBe(false);
  });

  test("includes depth twelve and excludes thirteen through both arrays and objects", () => {
    for (const wrap of [(value: unknown) => [value], (value: unknown) => ({ child: value })]) {
      let node: unknown = posting;
      for (let depth = 0; depth < 12; depth++) node = wrap(node);
      expect(jsonLdByType(node, "JobPosting")).toEqual([posting]);
      expect(jsonLdByType(wrap(node), "JobPosting")).toEqual([]);
    }
  });

  test("stops rather than recursing forever on a deeply nested document", () => {
    let document: Record<string, unknown> = { "@type": "JobPosting" };
    for (let depth = 0; depth < 50; depth++) document = { child: document };
    expect(jsonLdByType(document, "JobPosting")).toEqual([]);
  });
});

describe("itemListEntries", () => {
  test("reads both of the forms an ItemList is written in", () => {
    // Built In writes the payload on the ListItem itself.
    const onTheListItem = {
      "@type": "ItemList",
      itemListElement: [
        {
          "@type": "ListItem",
          position: 1,
          name: "Solutions Architect",
          url: "https://example.test/a",
        },
      ],
    };
    // remotely.de wraps it in `item`.
    const inItem = {
      "@type": "ItemList",
      itemListElement: [
        {
          "@type": "ListItem",
          position: 1,
          item: { "@id": "https://example.test/b", name: "Kundenbetreuer" },
        },
      ],
    };

    expect(itemListEntries(onTheListItem)).toEqual([
      {
        "@type": "ListItem",
        position: 1,
        name: "Solutions Architect",
        url: "https://example.test/a",
      },
    ]);
    expect(itemListEntries(inItem)).toEqual([
      { "@id": "https://example.test/b", name: "Kundenbetreuer" },
    ]);
  });

  test("accepts single entries with and without a wrapper", () => {
    const item = { name: "Ithaca", url: "https://example.org/port" };
    expect(itemListEntries({ itemListElement: item })).toEqual([item]);
    expect(itemListEntries({ itemListElement: { name: "Wrapper", item } })).toEqual([item]);
  });

  test("preserves valid entries in source order among malformed items", () => {
    const entries = [
      null,
      "Troy",
      7,
      false,
      [{ name: "Nested" }],
      { position: 3, name: "Ithaca", description: "Home" },
      { item: null },
      { item: [] },
      { item: "https://example.org/" },
      { item: 0 },
      { position: 1, name: "Wrapper", item: { "@id": "port", name: "Port" } },
      { position: 2, name: "Sea" },
    ];
    expect(itemListEntries({ itemListElement: entries })).toEqual([
      { position: 3, name: "Ithaca", description: "Home" },
      { "@id": "port", name: "Port" },
      { position: 2, name: "Sea" },
    ]);
  });

  test("drops an item that is a bare URL string, which carries nothing to map", () => {
    const breadcrumbs = {
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", name: "Remote jobs", item: "https://example.test/remote-jobs" },
      ],
    };
    expect(itemListEntries(breadcrumbs)).toEqual([]);
  });

  test("a list with no itemListElement is empty, not an exception", () => {
    expect(itemListEntries({ "@type": "ItemList" })).toEqual([]);
  });
});
