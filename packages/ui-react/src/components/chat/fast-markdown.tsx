import React from "react";
import type Markdown from "react-markdown";

type MarkdownComponents = NonNullable<React.ComponentProps<typeof Markdown>["components"]>;

/**
 * Fast, spec-faithful CommonMark + GFM renderer for settled (non-streaming)
 * markdown documents without tricky HTML/entity/reference-link constructs.
 *
 * Returns `null` whenever input contains any construct whose full CommonMark
 * or GFM disambiguation belongs to `react-markdown` (raw HTML `<`, entities
 * `&`, backslash escapes `\`, reference links `][` / `]:`, footnotes `[^`,
 * tilde fences `~~~`, tabs, underscore emphasis, bare GFM autolinks, indented
 * code blocks, setext headings, or nested sublists), guaranteeing zero
 * misrenders while rendering typical assistant prose, headings, lists, tables,
 * blockquotes, links, images, and fenced code blocks an order of magnitude
 * faster than `micromark` + `unified`.
 */

const UNSUPPORTED_LINE_RE = /\[\^|\]\s*[:[]|~~~|[\u0000\t\f\v]/;
// Only actual HTML character references (`&amp;`, `&#39;`, `&#x27;`) require
// react-markdown decoding; plain ampersands like `Hull & Rigging` stay fast.
const HTML_ENTITY_RE = /&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/;
const UNSUPPORTED_PLAIN_RE =
  /[<\\]|&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});|(?:^|[\s\p{P}\p{S}])_+(?=[^\s_])/u;
const TRAILING_UNDERSCORE_OPEN_RE = /(?:^|[\s\p{P}\p{S}])_+$/u;
// Superset of GFM §6.5 autolink literals (http/https, www., and emails including 1-letter TLDs and underscored labels).
const BARE_AUTOLINK_RE =
  /(?:https?:\/\/|www\.|[A-Za-z0-9._%+-]+@[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+)/i;
// Matches react-markdown's `defaultUrlTransform` protocol allowlist.
const SAFE_URL_PROTOCOL_RE = /^(?:https?|ircs?|mailto|xmpp):/i;
// CommonMark §4.2: `#` sequence followed by end-of-line or space(s); closing `#` stripped separately.
const ATX_HEADING_RE = /^(#{1,6})(?:$|[ ]+(.*))$/;
const FENCE_OPEN_RE = /^(`{3,})[ ]*([^\s`]*)[ \t]*$/;
const FENCE_ANY_OPEN_RE = /^[ ]{0,3}`{3,}/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,})[ \t]*$/;
const UNICODE_PUNCT_RE = /[\p{P}\p{S}]/u;
const UNICODE_WS_RE = /\s/;

function isLeftFlanking(text: string, start: number, end: number): boolean {
  const before = start > 0 ? text[start - 1]! : " ";
  const after = end < text.length ? text[end]! : " ";
  if (UNICODE_WS_RE.test(after)) return false;
  if (!UNICODE_PUNCT_RE.test(after)) return true;
  return UNICODE_WS_RE.test(before) || UNICODE_PUNCT_RE.test(before);
}

function isRightFlanking(text: string, start: number, end: number): boolean {
  const before = start > 0 ? text[start - 1]! : " ";
  const after = end < text.length ? text[end]! : " ";
  if (UNICODE_WS_RE.test(before)) return false;
  if (!UNICODE_PUNCT_RE.test(before)) return true;
  return UNICODE_WS_RE.test(after) || UNICODE_PUNCT_RE.test(after);
}
const HR_RE = /^(?:\*[ ]*){3,}$|^(?:-[ ]*){3,}$|^(?:_[ ]*){3,}$/;
const SETEXT_RE = /^[ ]{0,3}(?:=+|-+)[ ]*$/;
const EMPTY_LIST_MARKER_RE = /^(?:[-*+]|(?:\d{1,9}[.)]))[ ]*$/;
const UL_ITEM_RE = /^([-*+]) (.*)$/;
const OL_ITEM_RE = /^(\d{1,9})([.)]) (.*)$/;
const TASK_EMPTY_RE = /^\[[ xX]\][ ]*$/;
const TASK_RE = /^\[([ xX])\] (.*\S.*)$/;
const TABLE_SEP_RE = /^\|?[ ]*:?-+:?[ ]*(?:\|[ ]*:?-+:?[ ]*)*\|?$/;
const PIPELESS_ALIGN_SEP_RE = /^[ ]{0,3}(?::-+|:-+:|-+:)[ ]*$/;

/** True when `url` carries a scheme outside react-markdown's `defaultUrlTransform` allowlist. */
function hasUnsafeProtocol(url: string): boolean {
  const colon = url.indexOf(":");
  if (colon === -1) return false;
  const slash = url.indexOf("/");
  const query = url.indexOf("?");
  const hash = url.indexOf("#");
  const firstDelim = Math.min(
    slash === -1 ? Infinity : slash,
    query === -1 ? Infinity : query,
    hash === -1 ? Infinity : hash,
  );
  if (colon > firstDelim) return false;
  return !SAFE_URL_PROTOCOL_RE.test(url);
}

type Align = "left" | "center" | "right" | undefined;

function createTag(
  components: MarkdownComponents,
  tag: keyof React.JSX.IntrinsicElements,
  props: Record<string, unknown> | null,
  children?: React.ReactNode,
  key?: React.Key,
): React.ReactElement {
  const Comp = (components as Record<string, React.ElementType | undefined>)[tag] ?? tag;
  const finalProps = key !== undefined ? { ...(props ?? {}), key } : props;
  return children !== undefined
    ? React.createElement(Comp, finalProps, children)
    : React.createElement(Comp, finalProps);
}

const ASCII_BLANK_RE = /^[ ]*$/;
const isBlankLine = (s: string): boolean => ASCII_BLANK_RE.test(s);
const trimAscii = (s: string): string => s.replace(/^[ ]+|[ ]+$/g, "");
const trimStartAscii = (s: string): string => s.replace(/^[ ]+/, "");
const trimEndAscii = (s: string): string => s.replace(/[ ]+$/, "");

function splitTableRow(line: string): string[] {
  let s = trimAscii(line);
  if (s === "" || s === "|") return [];
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  const cells = s.split("|");
  for (let i = 0; i < cells.length; i++) cells[i] = trimAscii(cells[i]!);
  return cells;
}

function parseTableAlignments(line: string): Align[] | null {
  // A leading `- ` (without `|` or `:`) starts an unordered list in remark-gfm,
  // never a table delimiter row (e.g. `a | b\n- | -\n1 | 2`).
  if (/^[ ]{0,3}-[ ]/.test(line)) return null;
  // Valid 1-column colon-aligned GFM delimiter without pipes (`:---:`, `:---`, `---:`):
  // recognized here so both table detection and paragraph interruption delegate to react-markdown.
  if (PIPELESS_ALIGN_SEP_RE.test(line)) {
    const c = trimAscii(line);
    const left = c.startsWith(":");
    const right = c.endsWith(":");
    return [left && right ? "center" : right ? "right" : "left"];
  }
  if (!line.includes("|") || !TABLE_SEP_RE.test(trimAscii(line))) return null;
  const cols = splitTableRow(line);
  if (cols.length === 0) return null;
  const aligns: Align[] = [];
  for (let i = 0; i < cols.length; i++) {
    const c = cols[i]!;
    if (!/^:?-+:?$/.test(c)) return null;
    const left = c.startsWith(":");
    const right = c.endsWith(":");
    aligns.push(left && right ? "center" : right ? "right" : left ? "left" : undefined);
  }
  return aligns;
}

/**
 * Parse inline markdown into React nodes. Returns `null` if an unsupported
 * inline construct (bare GFM autolink, complex nesting, malformed link) is
 * encountered so the caller can fall back to `react-markdown`.
 */
function parseInline(text: string, components: MarkdownComponents): React.ReactNode[] | null {
  const len = text.length;
  // Ultra-fast path for plain prose with no inline syntax markers.
  let hasSpecial = false;
  for (let i = 0; i < len; i++) {
    const ch = text.charCodeAt(i);
    if (
      ch === 96 /* ` */ ||
      ch === 42 /* * */ ||
      ch === 126 /* ~ */ ||
      ch === 91 /* [ */ ||
      ch === 33 /* ! */
    ) {
      hasSpecial = true;
      break;
    }
  }
  if (!hasSpecial) {
    if (UNSUPPORTED_PLAIN_RE.test(text) || BARE_AUTOLINK_RE.test(text)) return null;
    return [text];
  }

  const out: React.ReactNode[] = [];
  let plainStart = 0;
  let i = 0;
  let key = 0;

  const flushPlain = (end: number): boolean => {
    if (end <= plainStart) return true;
    const slice = text.slice(plainStart, end);
    if (UNSUPPORTED_PLAIN_RE.test(slice) || BARE_AUTOLINK_RE.test(slice)) return false;
    if (end < len && !UNICODE_WS_RE.test(text[end]!) && TRAILING_UNDERSCORE_OPEN_RE.test(slice)) {
      return false;
    }
    out.push(slice);
    return true;
  };

  while (i < len) {
    const ch = text.charCodeAt(i);

    // Inline code span: `...` (1+ backticks)
    if (ch === 96 /* ` */) {
      let ticks = 1;
      while (i + ticks < len && text.charCodeAt(i + ticks) === 96) ticks++;
      const marker = text.slice(i, i + ticks);
      let close = text.indexOf(marker, i + ticks);
      while (
        close !== -1 &&
        ((close > 0 && text.charCodeAt(close - 1) === 96) ||
          (close + ticks < len && text.charCodeAt(close + ticks) === 96))
      ) {
        close = text.indexOf(marker, close + 1);
      }
      if (close !== -1) {
        if (!flushPlain(i)) return null;
        let code = text.slice(i + ticks, close).replace(/\n/g, " ");
        if (
          code.length >= 2 &&
          code.startsWith(" ") &&
          code.endsWith(" ") &&
          !ASCII_BLANK_RE.test(code)
        ) {
          code = code.slice(1, -1);
        }
        out.push(createTag(components, "code", null, code, key++));
        i = close + ticks;
        plainStart = i;
        continue;
      }
      i += ticks;
      continue;
    }

    // Image ![alt](src) or Link [label](href)
    if (ch === 91 /* [ */ || (ch === 33 /* ! */ && i + 1 < len && text.charCodeAt(i + 1) === 91)) {
      const isImage = ch === 33;
      const openBracket = isImage ? i + 1 : i;
      let depth = 1;
      let j = openBracket + 1;
      while (j < len && depth > 0) {
        const c = text.charCodeAt(j);
        if (c === 96 /* ` */) {
          // Skip inline code spans inside link/image labels so `]` inside code
          // does not prematurely terminate the bracket scan.
          let ticks = 1;
          while (j + ticks < len && text.charCodeAt(j + ticks) === 96) ticks++;
          const marker = text.slice(j, j + ticks);
          let close = text.indexOf(marker, j + ticks);
          while (
            close !== -1 &&
            ((close > 0 && text.charCodeAt(close - 1) === 96) ||
              (close + ticks < len && text.charCodeAt(close + ticks) === 96))
          ) {
            close = text.indexOf(marker, close + 1);
          }
          if (close !== -1) {
            j = close + ticks;
            continue;
          }
          j += ticks;
          continue;
        }
        if (c === 91) depth++;
        else if (c === 93) depth--;
        j++;
      }
      if (depth === 0 && j < len && text.charCodeAt(j) === 40 /* ( */) {
        const labelRaw = text.slice(openBracket + 1, j - 1);
        let pDepth = 1;
        let k = j + 1;
        while (k < len && pDepth > 0) {
          const c = text.charCodeAt(k);
          if (c === 40) pDepth++;
          else if (c === 41) pDepth--;
          k++;
        }
        if (pDepth === 0) {
          const destRaw = trimAscii(text.slice(j + 1, k - 1));
          // Delegate empty, control-char, titled, angle-bracket, escaped,
          // entity-encoded, or non-allowlisted-protocol destinations to react-markdown.
          if (
            destRaw.length === 0 ||
            /[\u0000-\u001f\u007f\s"'<>\\]/.test(destRaw) ||
            HTML_ENTITY_RE.test(destRaw) ||
            hasUnsafeProtocol(destRaw)
          )
            return null;
          if (!flushPlain(i)) return null;
          if (isImage) {
            if (UNSUPPORTED_PLAIN_RE.test(labelRaw) || /[\[\]`*~>]/.test(labelRaw)) return null;
            out.push(
              createTag(components, "img", { src: destRaw, alt: labelRaw }, undefined, key++),
            );
          } else {
            if (labelRaw.includes("[")) return null;
            const inner = parseInline(labelRaw, components);
            if (!inner) return null;
            out.push(
              createTag(
                components,
                "a",
                { href: destRaw, "data-raw-href": destRaw },
                inner.length === 1 ? inner[0] : inner,
                key++,
              ),
            );
          }
          i = k;
          plainStart = i;
          continue;
        }
      }
      i++;
      continue;
    }

    // Strikethrough ~~...~~ (and single-tilde ~...~ enabled by remark-gfm -> fallback)
    if (ch === 126 /* ~ */) {
      if (i + 1 < len && text.charCodeAt(i + 1) === 126) {
        if (i + 2 < len && text.charCodeAt(i + 2) === 126) return null;
        const close = text.indexOf("~~", i + 2);
        if (close !== -1 && close > i + 2) {
          if (close + 2 < len && text.charCodeAt(close + 2) === 126) return null;
          const innerText = text.slice(i + 2, close);
          if (
            innerText.includes("`") ||
            innerText.includes("[") ||
            innerText.includes("*") ||
            innerText.includes("~")
          )
            return null;
          if (isLeftFlanking(text, i, i + 2) && isRightFlanking(text, close, close + 2)) {
            if (!flushPlain(i)) return null;
            const inner = parseInline(innerText, components);
            if (!inner) return null;
            out.push(
              createTag(components, "del", null, inner.length === 1 ? inner[0] : inner, key++),
            );
            i = close + 2;
            plainStart = i;
            continue;
          }
        }
        const openBefore = i > 0 ? text[i - 1]! : " ";
        const openAfter = i + 2 < len ? text[i + 2]! : " ";
        if (!(openBefore === " " && openAfter === " ")) {
          if (close !== -1 || text.indexOf("~", i + 2) !== -1) return null;
        }
        i += 2;
        continue;
      }
      // Single-tilde pair `~...~` is GFM strikethrough under remark-gfm; delegate to react-markdown.
      if (text.indexOf("~", i + 1) !== -1) return null;
      i++;
      continue;
    }

    // Bold **...** and Italic *...*
    if (ch === 42 /* * */) {
      if (i + 1 < len && text.charCodeAt(i + 1) === 42) {
        // Triple ***...***: delegate to react-markdown for exact CommonMark nesting.
        if (i + 2 < len && text.charCodeAt(i + 2) === 42) return null;
        const close = text.indexOf("**", i + 2);
        if (close !== -1 && close > i + 2) {
          if (close + 2 < len && text.charCodeAt(close + 2) === 42) return null;
          const innerText = text.slice(i + 2, close);
          if (
            innerText.includes("`") ||
            innerText.includes("[") ||
            innerText.includes("*") ||
            innerText.includes("~")
          )
            return null;
          if (isLeftFlanking(text, i, i + 2) && isRightFlanking(text, close, close + 2)) {
            if (!flushPlain(i)) return null;
            const inner = parseInline(innerText, components);
            if (!inner) return null;
            out.push(
              createTag(components, "strong", null, inner.length === 1 ? inner[0] : inner, key++),
            );
            i = close + 2;
            plainStart = i;
            continue;
          }
        }
        const openBefore = i > 0 ? text[i - 1]! : " ";
        const openAfter = i + 2 < len ? text[i + 2]! : " ";
        if (!(openBefore === " " && openAfter === " ")) {
          if (close !== -1 || text.indexOf("*", i + 2) !== -1) return null;
        }
        i += 2;
        continue;
      }
      // Single *...*
      const close = text.indexOf("*", i + 1);
      if (close !== -1 && close + 1 < len && text.charCodeAt(close + 1) === 42) {
        // Skip over **bold** inside *italic* — delegate complex nesting to react-markdown.
        return null;
      }
      if (close !== -1 && close > i + 1) {
        const innerText = text.slice(i + 1, close);
        // Delegate code spans, links, or overlapping strikethrough inside `*...*`
        // so delimiters inside code/URLs or crossing spans never misrender.
        if (innerText.includes("`") || innerText.includes("[") || innerText.includes("~"))
          return null;
        if (isLeftFlanking(text, i, i + 1) && isRightFlanking(text, close, close + 1)) {
          if (!flushPlain(i)) return null;
          const inner = parseInline(innerText, components);
          if (!inner) return null;
          out.push(createTag(components, "em", null, inner.length === 1 ? inner[0] : inner, key++));
          i = close + 1;
          plainStart = i;
          continue;
        }
        const openBefore = i > 0 ? text[i - 1]! : " ";
        const openAfter = i + 1 < len ? text[i + 1]! : " ";
        if (!(openBefore === " " && openAfter === " ")) return null;
      }
      i++;
      continue;
    }

    i++;
  }

  if (!flushPlain(len)) return null;
  return out;
}

/**
 * True when `lines[idx]` starts a block that interrupts an open paragraph
 * under CommonMark §5.2 / GFM §4.10 (non-empty unordered list, non-empty
 * ordered list starting at 1, heading, fence, blockquote, HR, or pipe table).
 */
function isParagraphInterruptingBlockStart(lines: string[], idx: number): boolean {
  const line = lines[idx]!;
  if (isBlankLine(line)) return true;
  if (line.startsWith("    ")) return true;
  if (FENCE_ANY_OPEN_RE.test(line)) return true;
  const unindented = line.replace(/^[ ]{1,3}/, "");
  if (ATX_HEADING_RE.test(unindented)) return true;
  if (unindented.startsWith(">")) return true;
  if (HR_RE.test(trimAscii(unindented))) return true;
  if (/^[-*+][ ]+\S/.test(unindented)) return true;
  if (/^1[.)][ ]+\S/.test(unindented)) return true;
  if (idx + 1 < lines.length) {
    const aligns = parseTableAlignments(lines[idx + 1]!);
    if (aligns !== null && splitTableRow(unindented).length === aligns.length) {
      return true;
    }
  }
  return false;
}

/** True when a list item's body after the marker's single separator space starts a nested block. */
function startsNestedListBlock(rawAfterSpace: string): boolean {
  if (isBlankLine(rawAfterSpace)) return true;
  // 4+ spaces after the marker's separator space (5+ after marker) = indented code block.
  if (rawAfterSpace.startsWith("    ")) return true;
  const trimmed = trimStartAscii(rawAfterSpace);
  if (FENCE_ANY_OPEN_RE.test(trimmed)) return true;
  if (ATX_HEADING_RE.test(trimmed)) return true;
  if (trimmed.startsWith(">")) return true;
  if (HR_RE.test(trimAscii(trimmed))) return true;
  if (EMPTY_LIST_MARKER_RE.test(trimmed)) return true;
  if (UL_ITEM_RE.test(trimmed) || OL_ITEM_RE.test(trimmed)) return true;
  return false;
}

function parseBlocks(lines: string[], components: MarkdownComponents): React.ReactNode[] | null {
  const nodes: React.ReactNode[] = [];
  const count = lines.length;
  let i = 0;
  let key = 0;

  while (i < count) {
    const line = lines[i]!;
    if (isBlankLine(line)) {
      i++;
      continue;
    }

    // Any leading-space block (1-3 space indented headings/lists/quotes/fences
    // or 4+ space indented code blocks) delegates to react-markdown.
    if (line.startsWith(" ")) return null;

    // Fenced code block ```lang — CommonMark §4.5 treats fence contents
    // literally and extends an unclosed fence to the end of the block, so
    // `<`, `&`, `\`, `\t`, `_`, and mid-stream open fences never need fallback.
    if (line.startsWith("```")) {
      const fence = FENCE_OPEN_RE.exec(line);
      // Info strings with spaces, backticks, escapes, or HTML entities -> react-markdown.
      if (!fence || fence[2]!.includes("\\") || HTML_ENTITY_RE.test(fence[2]!)) return null;
      const fenceTicks = fence[1]!;
      const lang = fence[2] || undefined;
      const bodyLines: string[] = [];
      let closed = false;
      i++;
      while (i < count) {
        const cur = lines[i]!;
        const closeM = FENCE_CLOSE_RE.exec(cur);
        if (closeM && closeM[1]!.length >= fenceTicks.length) {
          closed = true;
          i++;
          break;
        }
        bodyLines.push(cur);
        i++;
      }
      // An unclosed fence's final empty line (split("\n") artifact after `\n` or a
      // bare trailing `>` line in a blockquote) terminates the previous line
      // rather than adding an extra blank line (CommonMark §4.5).
      if (!closed && bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === "") {
        bodyLines.pop();
      }
      const rawCode = bodyLines.join("\n");
      const codeStr = rawCode ? `${rawCode}\n` : "";
      const codeEl = createTag(
        components,
        "code",
        lang ? { className: `language-${lang}` } : null,
        codeStr,
      );
      if (nodes.length > 0) nodes.push("\n");
      nodes.push(createTag(components, "pre", null, codeEl, key++));
      continue;
    }

    if (UNSUPPORTED_LINE_RE.test(line)) return null;

    // ATX Heading # .. ######
    const heading = ATX_HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
      let raw = trimAscii(heading[2] ?? "");
      if (/^#+$/.test(raw)) {
        raw = "";
      } else {
        raw = trimEndAscii(raw.replace(/[ ]+#+$/, ""));
      }
      const children = raw ? parseInline(raw, components) : [];
      if (!children) return null;
      const tag = `h${level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
      if (nodes.length > 0) nodes.push("\n");
      nodes.push(
        createTag(components, tag, null, children.length === 1 ? children[0] : children, key++),
      );
      i++;
      continue;
    }

    // Thematic break --- / *** / ___
    if (HR_RE.test(trimAscii(line))) {
      if (nodes.length > 0) nodes.push("\n");
      nodes.push(createTag(components, "hr", null, undefined, key++));
      i++;
      continue;
    }

    // Standalone empty list marker (`-`, `*`, `+`, `1.`, `1)`) -> react-markdown.
    if (EMPTY_LIST_MARKER_RE.test(line)) return null;

    // Blockquote > ...
    if (line.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < count && lines[i]!.startsWith(">")) {
        const q = lines[i]!;
        if (UNSUPPORTED_LINE_RE.test(q)) return null;
        quoteLines.push(q.startsWith("> ") ? q.slice(2) : q.slice(1));
        i++;
      }
      // Tight non-blank line immediately after a blockquote (lazy continuation or
      // tightly-abutted block): delegate to react-markdown for exact CommonMark/GFM rules.
      if (i < count && !isBlankLine(lines[i]!)) return null;
      const inner = parseBlocks(quoteLines, components);
      if (!inner) return null;
      if (nodes.length > 0) nodes.push("\n");
      nodes.push(createTag(components, "blockquote", null, inner, key++));
      continue;
    }

    // Unordered or Ordered List (checked before GFM tables so `- a | b\n--- | ---`
    // is never misparsed as a table; nested/indented lists fall back to react-markdown).
    const ulMatch = UL_ITEM_RE.exec(line);
    const olMatch = ulMatch ? null : OL_ITEM_RE.exec(line);
    if (ulMatch || olMatch) {
      const isOrdered = olMatch !== null;
      const marker = ulMatch ? ulMatch[1]! : olMatch![2]!;
      const startNum = olMatch ? Number.parseInt(olMatch[1]!, 10) : 1;
      const items: Array<{ text: string; task?: boolean }> = [];
      let loose = false;

      while (i < count) {
        const cur = lines[i]!;
        if (isBlankLine(cur)) {
          // Check if the list continues after blank line (loose list)
          let probe = i + 1;
          while (probe < count && isBlankLine(lines[probe]!)) probe++;
          if (probe < count) {
            const nextCur = lines[probe]!;
            const nextM = isOrdered ? OL_ITEM_RE.exec(nextCur) : UL_ITEM_RE.exec(nextCur);
            const nextMarker = nextM ? (isOrdered ? nextM[2]! : nextM[1]!) : null;
            if (nextM && nextMarker === marker) {
              loose = true;
              i = probe;
              continue;
            }
            if (nextCur.startsWith("  ")) return null;
          }
          break;
        }
        // Nested indented sublists or multi-line continuations: fall back to react-markdown.
        if (cur.startsWith(" ")) return null;
        if (UNSUPPORTED_LINE_RE.test(cur)) return null;
        // Tight thematic break or empty list marker immediately after list -> react-markdown.
        if (HR_RE.test(trimAscii(cur)) || EMPTY_LIST_MARKER_RE.test(cur)) return null;
        const m = isOrdered ? OL_ITEM_RE.exec(cur) : UL_ITEM_RE.exec(cur);
        if (!m) {
          // Any non-blank line interrupting or lazily continuing a list -> react-markdown.
          return null;
        }
        const curMarker = isOrdered ? m[2]! : m[1]!;
        if (curMarker !== marker) return null;
        const rawAfterSpace = isOrdered ? m[3]! : m[2]!;
        // Nested block inside a list item (`- # H`, `- > Q`, `- - sub`, `-     code`, empty `- `).
        if (startsNestedListBlock(rawAfterSpace)) return null;
        const trimmedItem = trimStartAscii(rawAfterSpace);
        if (TASK_EMPTY_RE.test(trimmedItem)) return null;
        let itemText = trimEndAscii(trimmedItem);
        let task: boolean | undefined;
        const taskM = TASK_RE.exec(trimmedItem);
        if (taskM) {
          task = taskM[1] !== " ";
          itemText = trimEndAscii(taskM[2]!);
        }
        items.push({ text: itemText, task });
        i++;
        // Check for indented continuation right after this item
        if (i < count && lines[i]!.startsWith(" ")) return null;
      }

      let hasTask = false;
      const liNodes: React.ReactNode[] = [];
      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx]!;
        const inner = item.text ? parseInline(item.text, components) : [];
        if (!inner) return null;
        if (item.task !== undefined) {
          hasTask = true;
          const checkbox = React.createElement("input", {
            key: "cb",
            type: "checkbox",
            disabled: true,
            checked: item.task,
          });
          const body = [checkbox, " ", ...inner];
          liNodes.push(
            createTag(
              components,
              "li",
              { className: "task-list-item" },
              loose ? createTag(components, "p", null, body) : body,
              idx,
            ),
          );
        } else {
          const content = inner.length === 1 ? inner[0] : inner;
          liNodes.push(
            createTag(
              components,
              "li",
              null,
              loose ? createTag(components, "p", null, content) : content,
              idx,
            ),
          );
        }
      }

      const listProps: Record<string, unknown> = {};
      if (hasTask) listProps.className = "contains-task-list";
      if (isOrdered && startNum !== 1) listProps.start = startNum;
      if (nodes.length > 0) nodes.push("\n");
      nodes.push(
        createTag(
          components,
          isOrdered ? "ol" : "ul",
          Object.keys(listProps).length > 0 ? listProps : null,
          liNodes,
          key++,
        ),
      );
      continue;
    }

    // GFM Pipe Table (also delegates 1-column tables whose header line lacks `|` to react-markdown)
    if (i + 1 < count) {
      const sepLine = lines[i + 1]!;
      const aligns = parseTableAlignments(sepLine);
      if (aligns !== null) {
        const headerCells = splitTableRow(line);
        if (headerCells.length === aligns.length) {
          if (
            !line.includes("|") ||
            !sepLine.includes("|") ||
            sepLine.startsWith(" ") ||
            UNSUPPORTED_LINE_RE.test(sepLine) ||
            line.includes("\\")
          ) {
            return null;
          }
          const thNodes: React.ReactNode[] = [];
          for (let c = 0; c < headerCells.length; c++) {
            const cellChildren = headerCells[c] ? parseInline(headerCells[c]!, components) : [];
            if (!cellChildren) return null;
            const align = aligns[c];
            thNodes.push(
              createTag(
                components,
                "th",
                align ? { style: { textAlign: align } } : null,
                cellChildren.length === 1 ? cellChildren[0] : cellChildren,
                c,
              ),
            );
          }
          i += 2;
          const bodyRows: React.ReactNode[] = [];
          let rowKey = 0;
          while (i < count && !isBlankLine(lines[i]!) && lines[i]!.includes("|")) {
            const rowLine = lines[i]!;
            if (
              FENCE_ANY_OPEN_RE.test(rowLine) ||
              ATX_HEADING_RE.test(rowLine) ||
              rowLine.startsWith(">") ||
              HR_RE.test(trimAscii(rowLine)) ||
              UL_ITEM_RE.test(rowLine) ||
              OL_ITEM_RE.test(rowLine)
            ) {
              break;
            }
            if (
              rowLine.startsWith(" ") ||
              UNSUPPORTED_LINE_RE.test(rowLine) ||
              rowLine.includes("\\")
            ) {
              return null;
            }
            const rowCells = splitTableRow(rowLine);
            const tdNodes: React.ReactNode[] = [];
            for (let c = 0; c < aligns.length; c++) {
              const rawCell = rowCells[c] ?? "";
              const cellChildren = rawCell ? parseInline(rawCell, components) : [];
              if (!cellChildren) return null;
              const align = aligns[c];
              tdNodes.push(
                createTag(
                  components,
                  "td",
                  align ? { style: { textAlign: align } } : null,
                  cellChildren.length === 1 ? cellChildren[0] : cellChildren,
                  c,
                ),
              );
            }
            bodyRows.push(React.createElement("tr", { key: rowKey++ }, tdNodes));
            i++;
          }
          // Tight non-blank line immediately after pipe rows (GFM §4.10 continuation
          // without `|` or tightly-abutted block): delegate to react-markdown.
          if (i < count && !isBlankLine(lines[i]!)) return null;
          const tableChildren = [
            React.createElement("thead", { key: "h" }, React.createElement("tr", null, thNodes)),
            ...(bodyRows.length > 0 ? [React.createElement("tbody", { key: "b" }, bodyRows)] : []),
          ];
          if (nodes.length > 0) nodes.push("\n");
          nodes.push(createTag(components, "table", null, tableChildren, key++));
          continue;
        }
      }
    }

    // Paragraph (contiguous non-blank, non-block-start lines)
    const paraLines: string[] = [trimStartAscii(line)];
    i++;
    while (i < count) {
      const next = lines[i]!;
      if (isBlankLine(next)) break;
      // Setext heading underline right under paragraph text -> delegate to react-markdown
      if (SETEXT_RE.test(next)) return null;
      // Indented continuation line inside a paragraph (CommonMark does not start an indented code block here)
      if (next.startsWith("    ")) return null;
      if (isParagraphInterruptingBlockStart(lines, i)) break;
      // Non-interrupting list markers (`hello\n2. world`, `hello\n* `, `hello\n1. `): delegate to react-markdown.
      const unindentedNext = next.replace(/^[ ]{1,3}/, "");
      if (
        EMPTY_LIST_MARKER_RE.test(unindentedNext) ||
        OL_ITEM_RE.test(unindentedNext) ||
        UL_ITEM_RE.test(unindentedNext)
      ) {
        return null;
      }
      if (UNSUPPORTED_LINE_RE.test(next)) return null;
      // Hard line break via two trailing spaces -> delegate to react-markdown
      if (paraLines[paraLines.length - 1]!.endsWith("  ")) return null;
      paraLines.push(next);
      i++;
    }
    // Multi-line paragraphs with backticks can hold multi-line code spans whose
    // spaces adjacent to line breaks must be preserved per CommonMark §6.1.
    if (paraLines.length > 1) {
      for (let p = 0; p < paraLines.length; p++) {
        if (paraLines[p]!.includes("`")) return null;
      }
      for (let p = 0; p < paraLines.length; p++) {
        paraLines[p] = trimAscii(paraLines[p]!);
      }
    } else {
      paraLines[0] = trimEndAscii(paraLines[0]!);
    }
    const paraText = paraLines.join("\n");
    const children = parseInline(paraText, components);
    if (!children) return null;
    if (nodes.length > 0) nodes.push("\n");
    nodes.push(
      createTag(components, "p", null, children.length === 1 ? children[0] : children, key++),
    );
  }

  return nodes;
}

/**
 * Attempt to render `text` via the fast CommonMark+GFM subset. Returns a React
 * element on success or `null` when `react-markdown` should handle the block.
 */
export function renderFastMarkdown(
  text: string,
  components: MarkdownComponents,
): React.ReactElement | null {
  if (!text) return React.createElement(React.Fragment);
  // CommonMark §2.3 replaces every U+0000 NUL with U+FFFD anywhere in the document (including code fences).
  if (text.includes("\u0000")) return null;
  const normalized = text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
  const lines = normalized.split("\n");
  const blocks = parseBlocks(lines, components);
  if (blocks === null) return null;
  if (blocks.length === 1 && React.isValidElement(blocks[0])) return blocks[0];
  return React.createElement(React.Fragment, null, blocks);
}
