import { describe, expect, test } from "bun:test";

import { stripHtml } from "@schlessera/brain-scrape";

import { htmlToText } from "../src/html-text";

describe("htmlToText", () => {
  test("keeps the tag and block rules of stripHtml", () => {
    const html =
      "<style>p > a {}</style><h2>Crew &amp; oars</h2>\n\n\n<ul><li>Row</li><li>Sail&nbsp; &nbsp;on</li></ul>" +
      '<p title="a &gt; b">x < y<br/>&quot;port&quot; &#39;bow&#39; &#x27;aft&#x27; hull&#x2F;keel</p><script>1</script>';
    expect(htmlToText(html)).toBe(stripHtml(html));
    expect(htmlToText(html)).toBe(
      "Crew & oars\n\n Row\n Sail on\n x < y\n\"port\" 'bow' 'aft' hull/keel",
    );
  });

  test("an entity written as text is decoded once (#1816)", () => {
    const written = "&amp; &lt; &gt; &quot; &#39; &nbsp; &#x27; &#x2F; &#38; &amp;lt;";
    expect(htmlToText(`<p>${written.replaceAll("&", "&amp;")}</p>`)).toBe(written);
  });

  test.each(["R&D", "Row & sail; on", "&", "&;", "&&amp", "&oar;"])(
    "%s stays as written",
    (text) => {
      expect(htmlToText(text)).toBe(text);
    },
  );
});
