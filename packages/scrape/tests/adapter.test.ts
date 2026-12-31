/**
 * The seam itself: selector-driven extraction, and the runner's promise that
 * `needsBrowser` is the only thing deciding how an adapter is served.
 */
import { describe, expect, spyOn, test } from "bun:test";
import * as browserFactory from "../src/browser/session.js";

import { runAdapters } from "../src/adapter/runner.js";
import { extractCards, type SiteSelectors } from "../src/adapter/selectors.js";
import { ok, partial, type SiteAdapter } from "../src/adapter/types.js";
import { ScrapeClient } from "../src/fetch/http.js";
import {
  parseHtml,
  parseRssItems,
  parseRssItemsDecoded,
  parseRssItemsWithHtmlDescription,
  stripHtml,
} from "../src/index.js";

const LISTING = `
<html><body>
  <article class="card">
    <a href="/job/1">Senior Platform Engineer</a>
    <span class="company">Ithaca Shipwrights GmbH</span>
    <span class="loc">Remote</span>
  </article>
  <article class="card">
    <a href="/job/2">Backend Engineer</a>
    <span class="company">Phaeacian Fleet AG</span>
  </article>
  <article class="card">
    <span class="company">No Link Here</span>
  </article>
</body></html>`;

const SELECTORS: SiteSelectors = {
  card: "article.card",
  fields: {
    title: { selector: "a" },
    url: { selector: "a", attr: "href", absolute: true },
    company: { selector: "span.company" },
    location: { selector: "span.loc" },
  },
  required: ["title", "url"],
};

describe("extractCards", () => {
  test("reads each card, absolutizes hrefs, and skips optional fields", () => {
    const records = extractCards(parseHtml(LISTING), SELECTORS, "https://jobs.example.com/list");

    expect(records.length).toBe(2);
    expect(records[0]).toEqual({
      title: "Senior Platform Engineer",
      url: "https://jobs.example.com/job/1",
      company: "Ithaca Shipwrights GmbH",
      location: "Remote",
    });
    // The second card has no .loc — an absent optional field is simply absent.
    expect(records[1]).toStrictEqual({
      title: "Backend Engineer",
      url: "https://jobs.example.com/job/2",
      company: "Phaeacian Fleet AG",
    });
  });

  test("fallbacks cover a site that uses two layouts", () => {
    const html = `<div class="row"><h3 class="new-title">Modern</h3></div>
                  <div class="row"><span class="old-title">Legacy</span></div>`;
    const records = extractCards(
      parseHtml(html),
      {
        card: "div.row",
        fields: {
          title: {
            selector: "h3.new-title",
            fallbacks: [{ selector: "span.old-title" }],
          },
        },
        required: ["title"],
      },
      "https://example.com/",
    );
    expect(records.map((r) => r.title)).toEqual(["Modern", "Legacy"]);
  });

  test("keeps the first usable field per card and requires both title and link", () => {
    const page = parseHtml(`
      <aside><a href="/elsewhere">Outside</a></aside>
      <article data-id=" 1 "><a href=" ../sail "> Sail </a><a href="/other">Other</a>
        <span>Fallback</span><em>Last</em></article>
      <article data-id="2"><a href="//example.org/row"> </a><span> Row </span><em>Other</em></article>
      <article data-id="3"><a href="http://[">Dock</a><em data-url="./port">Port</em></article>
      <article data-id="4"><a>No route</a></article>
      <article data-id="5"><a href="/empty"> </a></article>
      <article data-id="6"><a href="/home"></a><em>Home</em></article>
      <article data-id="7"><a href="/sea">Sea</a></article>`);
    const records = extractCards(
      page,
      {
        card: "article",
        fields: {
          id: { attr: "data-id" },
          title: { selector: "a", fallbacks: [{ selector: "span" }, { selector: "em" }] },
          url: {
            selector: "a",
            attr: "href",
            absolute: true,
            fallbacks: [{ selector: "em", attr: "data-url", absolute: true }],
          },
          local: { selector: "a", attr: "href" },
          note: { selector: "em" },
        },
        required: ["title", "url"],
      },
      "https://example.org/voyage/list",
    );
    expect(records).toStrictEqual([
      { id: "1", title: "Sail", url: "https://example.org/sail", local: "../sail", note: "Last" },
      {
        id: "2",
        title: "Row",
        url: "https://example.org/row",
        local: "//example.org/row",
        note: "Other",
      },
      {
        id: "3",
        title: "Dock",
        url: "https://example.org/voyage/port",
        local: "http://[",
        note: "Port",
      },
      { id: "6", title: "Home", url: "https://example.org/home", local: "/home", note: "Home" },
      { id: "7", title: "Sea", url: "https://example.org/sea", local: "/sea" },
    ]);
  });

  test("without required fields even a card with no usable values survives", () => {
    expect(
      extractCards(
        parseHtml("<li></li><li>Ithaca</li>"),
        {
          card: "li",
          fields: { title: {} },
        },
        "https://example.org/",
      ),
    ).toStrictEqual([{}, { title: "Ithaca" }]);
  });
});

describe("stripHtml", () => {
  test("keeps heading, paragraph, list and line breaks while removing hidden content", () => {
    const fragment = ` <STYLE media="all">hidden
      styles</STYLE><script>hidden()</script><H1>Voyage</H1><p>Sail<br/>west<BR>today</p><li>Row</li><LI>Rest</LI><h6>Port</h6>Ithaca `;
    expect(stripHtml(fragment)).toBe(
      "Voyage\n\n Sail\nwest\ntoday\n\n Row\n Rest\n Port\n\nIthaca",
    );
  });

  test("normalizes whitespace and decodes escaped text after removing markup", () => {
    expect(
      stripHtml(
        "  A\t  <b>&amp;</b>&nbsp;B\n\n\n\n&lt;port&gt; &quot;row&quot; &#39;oar&#x27;&#x2F;ship  ",
      ),
    ).toBe("A & B\n\n<port> \"row\" 'oar'/ship");
  });

  test("callers keep what it returns: `&amp;` is decoded first, other entities stay (#1816)", () => {
    const written =
      "&amp;amp; &amp;lt; &amp;gt; &amp;quot; &amp;#39; [&amp;nbsp;] &amp;#x27; &amp;#x2F;";
    expect(stripHtml(`<p>${written}</p>`)).toBe("&amp; < > \" ' [ ] ' /");
    const other = "&#38; &#x26; &uuml; &#8217; &apos; &LT;";
    expect(stripHtml(other)).toBe(other);
  });
});

describe("parseRssItems", () => {
  test("flattens namespaced tags, unwraps CDATA, and reads url attributes", () => {
    const xml = `<rss><channel>
      <item>
        <title><![CDATA[Hello & goodbye]]></title>
        <dc:creator>Odysseus</dc:creator>
        <media:content url="https://example.com/img.png"/>
      </item>
    </channel></rss>`;
    expect(parseRssItems(xml)).toEqual([
      {
        title: "Hello & goodbye",
        dc_creator: "Odysseus",
        media_content_url: "https://example.com/img.png",
      },
    ]);
  });

  test("reads items whose tag carries attributes (#2497)", () => {
    const xml = `<rss><channel>
      <item xml:base="https://ithaca.example/"><title>Harbour master</title></item>
      <item
        rdf:about='https://ithaca.example/2'><title>Rigger</title></item >
      <item title="depth > 2 fathoms"><title>Pilot</title></item>
      <item><title>Oar fitter</title></item>
    </channel></rss>`;
    expect(parseRssItems(xml)).toEqual([
      { title: "Harbour master" },
      { title: "Rigger" },
      { title: "Pilot" },
      { title: "Oar fitter" },
    ]);
  });

  test("does not read other elements, or an empty item, as an item (#2497)", () => {
    const xml = `<channel>
      <items><title>A list</title></items>
      <itemfoo><title>Another element</title></itemfoo>
      <item-foo a="1"><title>Another element</title></item-foo>
      <item rdf:about="https://ithaca.example/empty"/>
      <item><title>Rigger</title></item>
    </channel>`;
    expect(parseRssItems(xml)).toEqual([{ title: "Rigger" }]);
  });

  test("keeps feed items separate and ignores channel and non-URL metadata", () => {
    const xml = `<channel><title>Voyage</title>
      <ITEM><title lang="el">  Ithaca  </title>
        <dc:creator>  Penelope </dc:creator><port-name>Harbour</port-name>
        <description> <![CDATA[First
line & sea]]> </description>
        <media:content type="image/png" url="https://example.org/a" />
        <enclosure url="https://example.org/b" length="20" />
        <image width="10" /></ITEM>
      <item><title>Row & sail</title><link>https://example.org/row</link></item>
      </channel>`;
    expect(parseRssItems(xml)).toEqual([
      {
        title: "Ithaca",
        dc_creator: "Penelope",
        "port-name": "Harbour",
        description: "First\nline & sea",
        media_content_url: "https://example.org/a",
        enclosure_url: "https://example.org/b",
      },
      { title: "Row & sail", link: "https://example.org/row" },
    ]);
  });
});

describe("parseRssItemsWithHtmlDescription: the description is the HTML that was sent (#1816)", () => {
  const read = (description: string) =>
    parseRssItemsWithHtmlDescription(`<item><description>${description}</description></item>`)[0]
      .description;

  test.each([
    [
      "each XML reference",
      "&lt;b&gt; &amp; &quot;oar&quot; &apos;s &#8217; &#x1F6F6;",
      '<b> & "oar" \'s \u2019 \u{1f6f6}',
    ],
    ["one level only", "&amp;lt;oar&amp;gt; &amp;amp; &amp;#60;", "&lt;oar&gt; &amp; &#60;"],
    [
      "CDATA as written",
      "<![CDATA[<p>&lt;oar&gt; &amp;amp;</p>]]>",
      "<p>&lt;oar&gt; &amp;amp;</p>",
    ],
    ["a split CDATA end", "<![CDATA[a]]]]><![CDATA[>b]]>", "a]]>b"],
    ["inline markup as written", "<p>&lt;oar&gt; &amp;amp;</p>", "<p>&lt;oar&gt; &amp;amp;</p>"],
    ["a bare ampersand", "Row & sail &lt;br&gt;", "Row & sail <br>"],
    ["an HTML entity XML does not have", "Row&nbsp;on &hellip;", "Row&nbsp;on &hellip;"],
    [
      "numbers that are no character",
      "&#0; &#xD800; &#x110000; &#99999999999;",
      "&#0; &#xD800; &#x110000; &#99999999999;",
    ],
    [
      "inline markup after CDATA",
      "<![CDATA[a]]> <b>&lt;oar&gt;</b>",
      "<![CDATA[a]]> <b>&lt;oar&gt;</b>",
    ],
    ["an unclosed CDATA section", "&lt;b&gt; <![CDATA[oar", "&lt;b&gt; <![CDATA[oar"],
    ["a CDATA start inside CDATA", "<![CDATA[a <![CDATA[ b &lt;]]>", "a <![CDATA[ b &lt;"],
    ["nothing", "", ""],
    ["an empty CDATA section", "<![CDATA[]]>", ""],
  ])("%s", (_, sent, html) => {
    expect(read(sent)).toBe(html);
  });

  test("every other field is what parseRssItems returns", () => {
    const xml = `<item><title>R&amp;D: Rigger</title><link>https://ithaca.example/?a=1&amp;b=2</link>
      <guid>id&#38;1</guid><media:description>&lt;b&gt;</media:description></item>`;
    expect(parseRssItemsWithHtmlDescription(xml)).toEqual([
      {
        title: "R&amp;D: Rigger",
        link: "https://ithaca.example/?a=1&amp;b=2",
        guid: "id&#38;1",
        media_description: "&lt;b&gt;",
      },
    ]);
  });
});

describe("parseRssItemsDecoded: every value has its XML escaping undone once (#6912)", () => {
  const read = (title: string) =>
    parseRssItemsDecoded(`<item><title>${title}</title></item>`)[0].title;

  test.each([
    ["named references", "R&amp;D &lt;oar&gt; &quot;a&quot; &apos;b&apos;", "R&D <oar> \"a\" 'b'"],
    ["numbers", "R&#38;D K&#xFC;ste", "R&D K\u00fcste"],
    ["one level only", "R&amp;amp;D &amp;#38;", "R&amp;D &#38;"],
    ["CDATA as written", "<![CDATA[R&D &amp; oar]]>", "R&D &amp; oar"],
    ["CDATA and references", "<![CDATA[R&D]]> &amp; oar", "R&D & oar"],
    ["a bare ampersand", "Row & sail", "Row & sail"],
    ["an HTML entity XML does not have", "Row&nbsp;on", "Row&nbsp;on"],
    ["an unclosed CDATA section", "R&amp;D <![CDATA[oar", "R&amp;D <![CDATA[oar"],
    ["inline markup", "<b>R&amp;D</b>", "<b>R&amp;D</b>"],
    ["nothing", "", ""],
  ])("%s", (_, sent, text) => {
    expect(read(sent)).toBe(text);
  });

  const xml = `<item><title>R&amp;D</title><link>https://ithaca.example/?a=1&amp;b=2</link>
      <dc:creator>Row &#38; Sail</dc:creator><description>&lt;p&gt;a &amp;amp; b&lt;/p&gt;</description>
      <media:content url="https://ithaca.example/i?a=1&amp;b=2"/></item>
    <item><description><![CDATA[<b>oar</b>]]></description></item><item/><item></item>`;

  test("it covers every field, a description as its HTML and an attribute's address", () => {
    expect(parseRssItemsDecoded(xml)).toEqual([
      {
        title: "R&D",
        link: "https://ithaca.example/?a=1&b=2",
        dc_creator: "Row & Sail",
        description: "<p>a &amp; b</p>",
        media_content_url: "https://ithaca.example/i?a=1&b=2",
      },
      { description: "<b>oar</b>" },
      {},
    ]);
  });

  test("its items and fields line up with the other two functions, which stay as they are", () => {
    const written = {
      title: "R&amp;D",
      link: "https://ithaca.example/?a=1&amp;b=2",
      dc_creator: "Row &#38; Sail",
      media_content_url: "https://ithaca.example/i?a=1&amp;b=2",
    };
    const second = { description: "<b>oar</b>" };
    const raw = "&lt;p&gt;a &amp;amp; b&lt;/p&gt;";
    expect(parseRssItems(xml)).toEqual([{ ...written, description: raw }, second, {}]);
    expect(parseRssItemsWithHtmlDescription(xml)).toEqual([
      { ...written, description: "<p>a &amp; b</p>" },
      second,
      {},
    ]);
  });

  test("each of the three is a callback for map", () => {
    for (const parse of [parseRssItems, parseRssItemsWithHtmlDescription, parseRssItemsDecoded]) {
      expect([xml, xml, xml].map(parse)).toEqual([parse(xml), parse(xml), parse(xml)]);
      expect(parse.length).toBe(1);
    }
  });
});

describe("parseRssItems: a description keeps its XML escaping (#1816)", () => {
  const feed = (description: string) => `<item><description>${description}</description></item>`;

  test.each([
    ["XML references", "&lt;b&gt; &amp;amp; &#60; &#x3c;", "&lt;b&gt; &amp;amp; &#60; &#x3c;"],
    ["one CDATA section", "<![CDATA[<p>&lt;oar&gt;</p>]]>", "<p>&lt;oar&gt;</p>"],
    ["two CDATA sections", "<![CDATA[a]]><![CDATA[b]]>", "a]]><![CDATA[b"],
    ["CDATA and references", "<![CDATA[a]]> &lt;b&gt;", "<![CDATA[a]]> &lt;b&gt;"],
    ["inline markup", "<p>&lt;oar&gt;</p>", "<p>&lt;oar&gt;</p>"],
  ])("%s", (_, sent, returned) => {
    expect(parseRssItems(feed(sent))[0].description).toBe(returned);
  });

  test("it is a callback for map, whose index and array change nothing", () => {
    const sent = ["&lt;a&gt;", "&lt;b&gt;", "&lt;c&gt;"];
    const items = sent.map(feed).map(parseRssItems);

    expect(items).toEqual(sent.map((description) => [{ description }]));
    expect(parseRssItems.length).toBe(1);
  });
});

/** An adapter that records what context it was handed. */
function probe(id: string, needsBrowser: boolean, seen: string[]): SiteAdapter<string> {
  return {
    id,
    name: id,
    needsBrowser,
    needsProxy: false,
    async scrape(ctx) {
      seen.push(`${id}:${ctx.browser ? "browser" : "http"}`);
      return ok([`${id}-item`]);
    },
  };
}

describe("runAdapters", () => {
  test("never launches a browser when no adapter asks for one", async () => {
    const seen: string[] = [];
    const create = spyOn(browserFactory, "createBrowserSession");
    try {
      const outcomes = await runAdapters({
        adapters: [probe("a", false, seen), probe("b", false, seen)],
        client: new ScrapeClient({ respectRobots: false }),
        browser: { executablePath: "/definitely/not/chrome" },
      });
      expect(create).not.toHaveBeenCalled();
      expect(seen).toEqual(["a:http", "b:http"]);
      expect(outcomes).toMatchObject([
        { id: "a", items: ["a-item"], status: "ok", errors: [] },
        { id: "b", items: ["b-item"], status: "ok", errors: [] },
      ]);
    } finally {
      create.mockRestore();
    }
  });

  test("passes the supplied client and each source's own options and preserves its result", async () => {
    const client = new ScrapeClient({ userAgent: "Ithaca/1" });
    const seen: unknown[] = [];
    const source = (id: string): SiteAdapter<string> => ({
      id,
      name: "Voyage",
      needsBrowser: false,
      needsProxy: id === "sea",
      async scrape(ctx, options) {
        seen.push({ id, sameClient: ctx.http === client, options });
        return id === "sea"
          ? partial(["Row", "Sail"], "missing port", "sea-2")
          : ok(["Dock"], "land-3");
      },
    });
    const outcomes = await runAdapters({
      adapters: [source("sea"), source("land")],
      client,
      optionsFor: ({ id }) =>
        id === "sea"
          ? {
              incremental: true,
              cursor: "sea-1",
              queries: ["Ithaca"],
              proxy: "http://example.org",
              fetch: { delayMs: 100 },
            }
          : { cursor: "land-2" },
    });
    expect(seen).toEqual([
      {
        id: "sea",
        sameClient: true,
        options: {
          incremental: true,
          cursor: "sea-1",
          queries: ["Ithaca"],
          proxy: "http://example.org",
          fetch: { delayMs: 100 },
        },
      },
      { id: "land", sameClient: true, options: { cursor: "land-2" } },
    ]);
    expect(outcomes).toMatchObject([
      {
        id: "sea",
        status: "ok",
        items: ["Row", "Sail"],
        errors: ["missing port"],
        cursor: "sea-2",
      },
      { id: "land", status: "ok", items: ["Dock"], errors: [], cursor: "land-3" },
    ]);
  });

  test("measures each source separately including failed attempts", async () => {
    let now = 100;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const outcomes = await runAdapters({
        client: { userAgent: "Ithaca/1" },
        adapters: [
          {
            id: "sea",
            name: "Sea",
            needsBrowser: false,
            needsProxy: false,
            async scrape() {
              now += 13;
              throw "unavailable";
            },
          },
          {
            id: "land",
            name: "Land",
            needsBrowser: false,
            needsProxy: false,
            async scrape({ http }) {
              now += 7;
              return ok([http.userAgent]);
            },
          },
        ],
      });
      expect(outcomes).toEqual([
        { id: "sea", durationMs: 13, status: "not_run", items: [], errors: ["unavailable"] },
        { id: "land", durationMs: 7, status: "ok", items: ["Ithaca/1"], errors: [] },
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  test("a failed browser factory leaves HTTP sources available", async () => {
    const seen: string[] = [];
    const create = spyOn(browserFactory, "createBrowserSession").mockImplementation(() => {
      throw new Error("unavailable");
    });
    try {
      const outcomes = await runAdapters({
        adapters: [
          probe("first", false, seen),
          probe("sea", true, seen),
          probe("last", false, seen),
        ],
      });
      expect(create).toHaveBeenCalledTimes(1);
      expect(seen).toEqual(["first:http", "last:http"]);
      expect(outcomes).toMatchObject([
        { id: "first", items: ["first-item"], status: "ok", errors: [] },
        {
          id: "sea",
          items: [],
          status: "not_run",
          errors: ["sea needs a browser and none is available"],
        },
        { id: "last", items: ["last-item"], status: "ok", errors: [] },
      ]);
    } finally {
      create.mockRestore();
    }
  });

  test("a browser adapter reports rather than crashes when none is available", async () => {
    const seen: string[] = [];
    const outcomes = await runAdapters({
      adapters: [probe("needs-chrome", true, seen), probe("http-only", false, seen)],
      client: new ScrapeClient({ respectRobots: false }),
      browser: false,
    });

    // The HTTP adapter still ran — one site's missing prerequisite is not the
    // run's failure.
    expect(seen).toEqual(["http-only:http"]);
    expect(outcomes).toMatchObject([
      {
        id: "needs-chrome",
        items: [],
        status: "not_run",
        errors: ["needs-chrome needs a browser and none is available"],
      },
      { id: "http-only", items: ["http-only-item"], status: "ok", errors: [] },
    ]);
  });

  test("an adapter that throws is isolated to its own outcome", async () => {
    const exploding: SiteAdapter<string> = {
      id: "boom",
      name: "boom",
      needsBrowser: false,
      needsProxy: false,
      async scrape() {
        throw new Error("site went away");
      },
    };
    const seen: string[] = [];
    const outcomes = await runAdapters({
      adapters: [exploding, probe("fine", false, seen)],
      client: new ScrapeClient({ respectRobots: false }),
    });

    expect(outcomes).toMatchObject([
      { id: "boom", items: [], status: "not_run", errors: ["site went away"] },
      { id: "fine", items: ["fine-item"], status: "ok", errors: [] },
    ]);
  });

  test("needsProxy is honoured the same way as needsBrowser", async () => {
    const outcomes = await runAdapters({
      adapters: [
        {
          id: "proxied",
          name: "Voyage",
          needsBrowser: false,
          needsProxy: true,
          async scrape() {
            return ok(["should not run"]);
          },
        },
      ],
      client: new ScrapeClient({ respectRobots: false }),
    });
    expect(outcomes).toMatchObject([
      {
        id: "proxied",
        status: "not_run",
        items: [],
        errors: ["Voyage needs a proxy and none was configured"],
      },
    ]);
  });

  test("partial() carries what was collected alongside the error", () => {
    const result = partial(["one"], new Error("stopped halfway"), "cursor-9");
    expect(result.status).toBe("ok");
    expect(result.items).toEqual(["one"]);
    expect(result.errors).toEqual(["stopped halfway"]);
    expect(result.cursor).toBe("cursor-9");
  });
});

describe("explicit adapter outcomes", () => {
  test("ok([]) cannot claim a confirmed empty source", () => {
    const result = ok([]);
    expect(result.status).toBe("unparseable");
    expect(result.errors).toEqual(["No items without confirmed-empty evidence"]);
    expect(result.items).toEqual([]);
    expect(partial([], new Error("no readable response")).status).toBe("not_run");
    expect(ok(["one"]).status).toBe("ok");
  });

  test("a run-options failure belongs to its source rather than aborting later sources", async () => {
    const seen: string[] = [];
    const outcomes = await runAdapters({
      adapters: [probe("bad-options", false, seen), probe("later", false, seen)],
      client: new ScrapeClient({ respectRobots: false }),
      browser: false,
      optionsFor(adapter) {
        if (adapter.id === "bad-options") throw new Error("fixture option failure");
        return {};
      },
    });
    expect(outcomes[0]).toMatchObject({
      id: "bad-options",
      items: [],
      status: "not_run",
      errors: ["fixture option failure"],
    });
    expect(outcomes[1]).toMatchObject({ id: "later", items: ["later-item"], status: "ok" });
    expect(seen).toEqual(["later:http"]);
  });

  for (const failOptions of [false, true]) {
    test(`owned browser closes after ${failOptions ? "a source options failure" : "success"}`, async () => {
      const http = new ScrapeClient({ respectRobots: false });
      const seen: string[] = [];
      let closes = 0;
      const browser = {
        async load<T>() {
          return undefined as T;
        },
        async close() {
          closes++;
        },
      };
      const create = spyOn(browserFactory, "createBrowserSession").mockReturnValue(browser);
      try {
        const outcomes = await runAdapters({
          adapters: [probe("browser", true, seen), probe("http", false, seen)],
          client: http,
          optionsFor(adapter) {
            if (failOptions && adapter.id === "browser") throw new Error("fixture options failed");
            return {};
          },
        });
        expect(outcomes.map((outcome) => outcome.status)).toEqual(
          failOptions ? ["not_run", "ok"] : ["ok", "ok"],
        );
        expect(closes).toBe(1);
        expect(create).toHaveBeenCalledTimes(1);
        const options = create.mock.calls[0][0]!;
        expect(options.robots).toBe(http.robots);
        expect(options.rateLimiter).toBe(http.rateLimiter);
        expect(options.userAgent).toBe(http.userAgent);
        expect(options.addressPolicy).toBe(http.addressPolicy);
        expect(seen).toEqual(failOptions ? ["http:http"] : ["browser:browser", "http:http"]);
      } finally {
        create.mockRestore();
      }
    });
  }

  test("needsBrowser limits browser context to the requesting adapter", async () => {
    const seen: string[] = [];
    const browser = {
      async load<T>() {
        return undefined as T;
      },
      async close() {
        throw new Error("caller-owned browser must stay open");
      },
    };
    await runAdapters({
      adapters: [probe("browser", true, seen), probe("http", false, seen)],
      browser,
    });
    expect(seen).toEqual(["browser:browser", "http:http"]);
  });
});
