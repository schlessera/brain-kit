import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { renderFastMarkdown } from "../src/components/chat/fast-markdown.js";

function renderHtml(md: string): string | null {
  const el = renderFastMarkdown(md, {});
  return el === null ? null : renderToStaticMarkup(el);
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

    // Block starts containing `|` immediately after a GFM table terminate the table instead of becoming rows.
    const tableThenBlocks = renderHtml(
      [
        "| Island | Bearing |",
        "| - | - |",
        "| Ithaca | East |",
        "# H | S",
        "> q | r",
        "- a | b",
      ].join("\n"),
    );
    expect(tableThenBlocks).not.toBeNull();
    expect(tableThenBlocks!).toContain("</table>\n<h1>H | S</h1>");
    expect(tableThenBlocks!).toContain("<blockquote><p>q | r</p></blockquote>");
    expect(tableThenBlocks!).toContain("<ul><li>a | b</li></ul>");

    // Thematic break `- - -` inside a list ends the list and renders <hr/> rather than <li>- -</li>.
    const listThenHr = renderHtml(["- Check sails", "- - -"].join("\n"));
    expect(listThenHr).not.toBeNull();
    expect(listThenHr!).toBe("<ul><li>Check sails</li></ul>\n<hr/>");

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
      // Lazy list continuation
      "- first item\nlazy continuation line",
      // 1-3 space indented headings, lists, and blockquotes
      "  # Indented heading",
      "  - Indented bullet",
      "  1. Indented ordered",
      "  > Indented quote",
      // Unsupported constructs on later lines of a block
      "First line\nSecond line[^1]",
      "First line\nSecond\tline",
      "- first\n- second[^1]",
      "| a | b |\n| - | - |\n| 1 | 2[^1] |",
    ]) {
      expect(renderFastMarkdown(tricky, {}), `fallback for: ${tricky}`).toBeNull();
    }
  });
});
