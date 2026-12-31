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

  test.each([
    [
      "named",
      "K&uuml;ste &rsquo;s &hellip; &apos;bow&apos; &LT;oar&GT; &sup2;",
      "K\u00fcste \u2019s \u2026 'bow' <oar> \u00b2",
    ],
    ["decimal", "K&#252;ste &#8217;s &#38; &#128674; &#59;", "K\u00fcste \u2019s & \u{1f6a2} ;"],
    [
      "hexadecimal",
      "K&#xFC;ste &#X2019;s &#x26; &#x1f6a2; &#x3b;",
      "K\u00fcste \u2019s & \u{1f6a2} ;",
    ],
    ["a name that is a semicolon", "oar&semi; sail", "oar; sail"],
    ["two characters from one name", "&NotEqualTilde;", "\u2242\u0338"],
    [
      "numbers that old pages take from windows-1252",
      "the crew&#146;s &#x96; oar",
      "the crew\u2019s \u2013 oar",
    ],
    ["no-break spaces", "a&nbsp;&#160; &#xA0;b&nbsp;", "a b"],
    [
      "hyphenation marks, which a reader does not see",
      "Segel&shy;ma&#173;cher&#8203;ei",
      "Segelmacherei",
    ],
    ["a line break written as a number", "Row&#10;Sail", "Row\nSail"],
  ])("%s entities are decoded as a browser shows them (#6911)", (_, html, text) => {
    expect(htmlToText(html)).toBe(text);
  });

  test("any entity written as text is decoded once (#6911)", () => {
    const written = "&uuml; &#252; &#xfc; &hellip; &apos; &amp;uuml; &#38;uuml;";
    expect(htmlToText(written.replaceAll("&", "&amp;"))).toBe(written);
    expect(htmlToText(written.replaceAll("&", "&#38;"))).toBe(written);
  });

  test.each([
    "Row &uuml sail &copy 1200 BC",
    "?a=1&copy=2&lt=3",
    "&oars; &notit; &gtx; &constructor; &__proto__;",
    "&#0; &#xD800; &#xDFFF; &#x110000; &#99999999999999999999;",
    "&#1; &#x7f; &#xFFFE; &#xFDD0; &#x1FFFF;",
    "&#; &#x; &#xZZ; &# 38; & amp;",
  ])("%s stays as written (#6911)", (text) => {
    expect(htmlToText(text)).toBe(text);
  });
});
