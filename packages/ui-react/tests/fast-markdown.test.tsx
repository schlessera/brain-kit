import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { renderFastMarkdown } from "../src/components/chat/fast-markdown.js";
import { renderMarkdownFallback } from "../src/components/chat/markdown-fallback.js";
import { needsGfm, NO_REHYPE_PLUGINS } from "../src/components/chat/use-markdown-highlight.js";

function renderHtml(md: string): string | null {
  const el = renderFastMarkdown(md, {});
  return el === null ? null : renderToStaticMarkup(el);
}

function renderReferenceHtml(md: string): string {
  return renderToStaticMarkup(<Markdown remarkPlugins={[remarkGfm]}>{md}</Markdown>);
}

describe("renderFastMarkdown", () => {
  test("renders headings, paragraphs, inline formatting, links, images, and plain ampersands", () => {
    const html = renderHtml(
      [
        "# Voyage Log",
        "",
        "Hull & Rigging checked on **2026-07-12** with *calm* winds, ~~fog~~, and `oars`.",
        "",
        "See [Ithaca chart](https://example.test/chart) and ![Mast](https://example.test/mast.png).",
      ].join("\n"),
    );
    expect(html).not.toBeNull();
    expect(html!).toContain("<h1>Voyage Log</h1>");
    expect(html!).toContain("Hull &amp; Rigging");
    expect(html!).toContain("<strong>2026-07-12</strong>");
    expect(html!).toContain("<em>calm</em>");
    expect(html!).toContain("<del>fog</del>");
    expect(html!).toContain("<code>oars</code>");
    expect(html!).toContain('href="https://example.test/chart"');
    expect(html!).toContain('alt="Mast"');
  });

  test("passes raw href to custom link component via data-raw-href", () => {
    let seenRawHref: string | undefined;
    const el = renderFastMarkdown("[Harbour](notes/harbour.md)", {
      a: (props) => {
        seenRawHref = (props as Record<string, string>)["data-raw-href"];
        return <a href={props.href}>{props.children}</a>;
      },
    });
    expect(el).not.toBeNull();
    renderToStaticMarkup(el!);
    expect(seenRawHref).toBe("notes/harbour.md");
  });

  test("renders closed and unclosed fenced code blocks, lists, tasklists, tables, and blockquotes", () => {
    const md = [
      "> Keep the rudder steady.",
      "",
      "- [x] Check sails",
      "- [ ] Lash oars",
      "",
      "| Island | Bearing |",
      "| :--- | ---: |",
      "| Ithaca | East |",
      "",
      "```ts",
      "const knots = 8;",
      "```",
    ].join("\n");
    const html = renderHtml(md);
    expect(html).not.toBeNull();
    expect(html!).toContain("<blockquote>");
    expect(html!).toContain('class="contains-task-list"');
    expect(html!).toContain('type="checkbox"');
    expect(html!).toContain("<table>");
    expect(html!).toContain('style="text-align:right"');
    expect(html!).toContain('class="language-ts"');
    expect(html!).toContain("const knots = 8;");

    const unclosed = renderHtml("```js\nconst course = 'north';");
    expect(unclosed).not.toBeNull();
    expect(unclosed!).toContain('class="language-js"');
    expect(unclosed!).toContain("const course = &#x27;north&#x27;;");
  });

  test("handles 1-dash GFM tables and closing fences with extra backticks or 1-3 leading spaces", () => {
    const table = renderHtml(
      ["| Island | Bearing |", "| - | -: |", "| Ithaca | East |"].join("\n"),
    );
    expect(table).not.toBeNull();
    expect(table!).toContain("<table>");
    expect(table!).toContain('style="text-align:right"');

    const extraBackticks = renderHtml(
      ["```ts", "const knots = 8;", "````", "", "After."].join("\n"),
    );
    expect(extraBackticks).not.toBeNull();
    expect(extraBackticks!).toContain(
      '<pre><code class="language-ts">const knots = 8;\n</code></pre>',
    );
    expect(extraBackticks!).toContain("<p>After.</p>");

    const indentedClose = renderHtml(
      ["```ts", "const knots = 8;", "   ```", "", "After."].join("\n"),
    );
    expect(indentedClose).not.toBeNull();
    expect(indentedClose!).toContain(
      '<pre><code class="language-ts">const knots = 8;\n</code></pre>',
    );
    expect(indentedClose!).toContain("<p>After.</p>");

    // 4-space indented backticks inside a fence are content, not a closing fence (CommonMark §4.5).
    const fourSpaceContent = renderHtml(["```ts", "    ```", "const knots = 8;", "```"].join("\n"));
    expect(fourSpaceContent).not.toBeNull();
    expect(fourSpaceContent!).toContain("    ```\nconst knots = 8;\n");

    // CommonMark §4.2: trailing # without preceding space stays part of heading text.
    expect(renderHtml("## C#")).toBe("<h2>C#</h2>");
    expect(renderHtml("## C# ##")).toBe("<h2>C#</h2>");

    // Tight non-blank lines after a GFM table or list (block starts or thematic breaks) fall back to react-markdown.
    expect(
      renderHtml(
        [
          "| Island | Bearing |",
          "| - | - |",
          "| Ithaca | East |",
          "# H | S",
          "> q | r",
          "- a | b",
        ].join("\n"),
      ),
    ).toBeNull();
    expect(renderHtml(["- Check sails", "- - -"].join("\n"))).toBeNull();

    // Blank-line-separated table, heading, quote, and list stay on the fast path.
    const spacedBlocks = renderHtml(
      [
        "| Island | Bearing |",
        "| - | - |",
        "| Ithaca | East |",
        "",
        "# H | S",
        "",
        "> q | r",
        "",
        "- a | b",
      ].join("\n"),
    );
    expect(spacedBlocks).not.toBeNull();
    expect(spacedBlocks!).toContain("</table>\n<h1>H | S</h1>");
    expect(spacedBlocks!).toContain("<blockquote><p>q | r</p></blockquote>");
    expect(spacedBlocks!).toContain("<ul><li>a | b</li></ul>");

    // Link label with inline code containing `]` parses cleanly without truncating the label.
    const codeInLink = renderHtml("[`a]b`](notes/file.md)");
    expect(codeInLink).not.toBeNull();
    expect(codeInLink!).toContain(
      '<a href="notes/file.md" data-raw-href="notes/file.md"><code>a]b</code></a>',
    );

    // Bracketed markdown link `[[foo](notes/a.md)]` parses the inner link while `[[wikilink]]` stays plain.
    const bracketedLink = renderHtml("[[foo](notes/a.md)] and [[wikilink]]");
    expect(bracketedLink).not.toBeNull();
    expect(bracketedLink!).toContain('[<a href="notes/a.md" data-raw-href="notes/a.md">foo</a>]');
    expect(bracketedLink!).toContain("[[wikilink]]");

    // Closing fence with trailing tab (CommonMark §4.5) closes cleanly without swallowing following prose.
    const tabClose = renderHtml(["```ts", "const knots = 8;", "```\t", "", "After."].join("\n"));
    expect(tabClose).not.toBeNull();
    expect(tabClose!).toContain('<pre><code class="language-ts">const knots = 8;\n</code></pre>');
    expect(tabClose!).toContain("<p>After.</p>");

    // Single isolated tilde, inline multiplication, and snake_case stay on the fast path.
    expect(renderHtml("About ~50% of 2 * 3 * 4 snake_case_items")).toBe(
      "<p>About ~50% of 2 * 3 * 4 snake_case_items</p>",
    );

    // CommonMark §4.2: `#`-only ATX bodies render as empty headings; trailing single spaces in paragraphs trim.
    expect(renderHtml("# #")).toBe("<h1></h1>");
    expect(renderHtml("# ##")).toBe("<h1></h1>");
    expect(renderHtml("## ###")).toBe("<h2></h2>");
    expect(renderHtml("hello \nworld")).toBe("<p>hello\nworld</p>");
    // CommonMark §2.2: non-ASCII NBSP (`\u00a0`) is preserved, never stripped as indentation or blank line.
    expect(renderHtml("\u00a0leading nbsp\u00a0")).toBe("<p>\u00a0leading nbsp\u00a0</p>");
    expect(renderHtml("` \u00a0 `")).toBe("<p><code>\u00a0</code></p>");

    // Case-insensitive GFM autolink trigger and pipeless colon-aligned 1-column tables in needsGfm.
    expect(needsGfm("WWW.EXAMPLE.COM")).toBe(true);
    expect(needsGfm("HTTP://EXAMPLE.COM")).toBe(true);
    for (const pipelessTable of [
      "Col\n:---:\nval",
      "Col\n:---\nval",
      "Col\n---:\nval",
      "| Col |\n:---:\nval",
      "> Col\n> :---:\n> val",
    ]) {
      expect(needsGfm(pipelessTable), `needsGfm for ${JSON.stringify(pipelessTable)}`).toBe(true);
      const fallbackHtml = renderToStaticMarkup(
        renderMarkdownFallback(pipelessTable, needsGfm(pipelessTable), NO_REHYPE_PLUGINS, {}),
      );
      expect(fallbackHtml).toContain("<table>");
    }
  });

  test("falls back to null on raw HTML, HTML entities, footnotes, reference links, autolinks, unsafe URLs, and CommonMark/GFM edge cases", () => {
    for (const tricky of [
      "Inline <span>html</span> tag",
      "Entity &amp; reference",
      "Numeric &#39; entity",
      "Footnote reference[^1]",
      "Reference [link][ref]",
      "Bare autolink https://example.test/voyage",
      "    indented code block",
      "Escaped \\*asterisk\\*",
      "~~~js\ntilde fence\n~~~",
      "Setext heading\n---",
      // Angle-bracket destinations, entities in href/alt, and unsafe image/link protocols
      "[Chart](<https://example.test/chart>)",
      "[Chart](https://example.test/?a=1&amp;b=2)",
      "![Hull &amp; Mast](https://example.test/mast.png)",
      "![Chart](data:image/svg+xml,<svg/>)",
      "![Chart](blob:https://example.test/1234)",
      "[Click](javascript:alert(1))",
      "[Nested [inner](https://example.test/a)](https://example.test/b)",
      // Fence info strings with spaces & indented opening fences
      "```ts title=voyage\nconst x = 1;\n```",
      "  ```ts\n  const x = 1;\n  ```",
      // Emphasis wrapping inline code or links with markers, single-tilde GFM, and punctuation-preceded _
      "Check *`oars`* before launch",
      "Check **`a**b`** before launch",
      "Check ~~`a~~b`~~ before launch",
      "**[foo](notes/a**b.md)**",
      "~~[foo](notes/a~~b.md)~~",
      "Single ~deleted~ text",
      "Punctuation foo-_bar_ emphasis",
      "Double __bold__ underscore",
      // CommonMark §6.2 flanking rules and newline-adjacent emphasis/strikethrough
      "foo*, bar*",
      "**foo:**bar**",
      "foo**(bar)**",
      "a *\nb*",
      "a ~~\nb~~",
      // GFM §4.10 pipe table continued by non-pipe line
      "| A | B |\n| - | - |\n| 1 | 2 |\nTotal",
      // Lazy list continuation, nested block constructs in list items, empty markers, empty task item
      "- first item\nlazy continuation line",
      "- # Heading",
      "1. # H1",
      "- > Quote",
      "- - Nested",
      "1. 1. Nested",
      "-     code",
      "> - # Heading",
      "-",
      "*",
      "+",
      "1.",
      "1)",
      "- [x] ",
      // CommonMark §5.2 paragraph interruption and tight blockquote/list + pipe table
      "hello\n2. world",
      "hello\n0. world",
      "hello\n* ",
      "hello\n1. ",
      "> quote\n| a | b |\n| - | - |\n| 1 | 2 |",
      "- item\n| a | b |\n| - | - |\n| 1 | 2 |",
      "a | b\n- | -\n1 | 2",
      // List item with pipe followed by delimiter-shaped line
      "- a | b\n--- | ---",
      "1. a | b\n--- | ---",
      "> - a | b\n> --- | ---",
      // 1-column GFM tables omitting `|` on header line or colon-aligned delimiter line
      "a\n|---|\nb",
      "a\n|---",
      "intro\na\n|---|\nb",
      "> a\n> |---|\n> b",
      "Col\n:---:\nval",
      "Col\n:---\nval",
      "Col\n---:\nval",
      "| Col |\n:---:\nval",
      "| Col |\n:---\nval",
      "| Col |\n---:\nval",
      "intro\nCol\n:---:\nval",
      "> Col\n> :---:\n> val",
      // ASCII control characters in unbracketed destinations (CommonMark §6.3) and NUL (§2.3)
      "[click](https://example.com/a\u001fb)",
      "![img](foo\u001fbar.png)",
      "null\u0000byte",
      "```js\na\u0000b\n```",
      "```js\u0000\na\n```",
      // Unicode punctuation before _, overlapping **/*, unmatched **/* or ~~/~, uppercase/1-char-TLD/underscored GFM autolinks, multi-line code spans
      "“_foo_”",
      "—_foo_—",
      "**foo *bar** baz*",
      "**foo*",
      "a **foo* b",
      "[**foo*](https://example.com)",
      "~~foo~",
      "a ~~foo~ b",
      "`foo \n bar`",
      "` \n `",
      "HTTP://EXAMPLE.COM",
      "HTTPS://EXAMPLE.COM",
      "WWW.EXAMPLE.COM",
      "a@b.c",
      "mailto:a@b.c",
      "xmpp:foo@bar.x/res",
      "foo@a_b.com",
      // 1-3 space indented headings, lists, and blockquotes
      "  # Indented heading",
      "  - Indented bullet",
      "  1. Indented ordered",
      "  > Indented quote",
      // Underscore emphasis immediately adjacent to inline tokens (`code`, links, bold, strikethrough)
      "_[link](https://example.com)_",
      "_`code`_",
      "_**bold**_",
      "__[link](https://example.com)__",
      "_~~deleted~~_",
      "**foo**_[link](https://example.com)_",
      "(_[link](https://example.com)_)",
      // Unsupported constructs on later lines of a block
      "First line\nSecond line[^1]",
      "First line\nSecond\tline",
      "- first\n- second[^1]",
      "| a | b |\n| - | - |\n| 1 | 2[^1] |",
    ]) {
      expect(renderFastMarkdown(tricky, {}), `fallback for: ${tricky}`).toBeNull();
    }
  });

  test("matches react-markdown exactly on unclosed, empty-line, and blockquote fenced code blocks", () => {
    for (const sample of [
      "```js",
      "```js\n",
      "```js\n\n",
      "```js\n\n\n",
      "```js\na",
      "```js\na\n",
      "```js\na\n\n",
      "```js\na\nb",
      "```js\na\nb\n",
      "```js\n```",
      "```js\n\n```",
      "```js\n\n\n```",
      "```js\na\n```",
      "```js\na\n\n```",
      "```js\n\na\n",
      "```js\n \n",
      "> ```js\n> a",
      "> ```js\n> a\n",
      "> ```js\n> a\n>",
      "> ```js\n> a\n>\n>",
      "> ```js\n> a\n>\n> ```",
    ]) {
      const fast = renderHtml(sample);
      const ref = renderReferenceHtml(sample);
      expect(fast, `fast path for ${JSON.stringify(sample)}`).not.toBeNull();
      // Normalize top-level blockquote newline whitespace around children like react-markdown
      expect(fast!.replace(/<blockquote>\n?|\n?<\/blockquote>/g, (m) => m.replace(/\n/g, ""))).toBe(
        ref.replace(/<blockquote>\n?|\n?<\/blockquote>/g, (m) => m.replace(/\n/g, "")),
      );
    }
  });

  test("matches react-markdown on lone pipe lines before table delimiters and inside table bodies (GFM 4.10)", () => {
    for (const sample of [
      "|\n|---|",
      "|\n|---|\n|1|",
      "hello\n|\n|---|",
      "||\n|---|",
      "| |\n|---|",
      "| a |\n| --- |\n|",
      "| a | b |\n| --- | --- |\n|",
    ]) {
      const fast = renderHtml(sample);
      const ref = renderReferenceHtml(sample);
      if (fast !== null) {
        expect(fast, `fast path parity for ${JSON.stringify(sample)}`).toBe(ref);
      }
    }
  });
});
