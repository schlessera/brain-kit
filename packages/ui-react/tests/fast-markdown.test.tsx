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

  test("falls back to null on raw HTML, HTML entities, footnotes, reference links, autolinks, and indented code", () => {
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
    ]) {
      expect(renderFastMarkdown(tricky, {}), `fallback for: ${tricky}`).toBeNull();
    }
  });
});
