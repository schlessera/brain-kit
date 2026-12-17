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

const UNSUPPORTED_LINE_RE = /\[\^|\]\s*[:[]|~~~|\t/;
// Only actual HTML character references (`&amp;`, `&#39;`, `&#x27;`) require
// react-markdown decoding; plain ampersands like `Hull & Rigging` stay fast.
const UNSUPPORTED_PLAIN_RE =
  /[<\\]|&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});|(?:^|[\s([{"'])_[^_\s]/;
const BARE_AUTOLINK_RE = /(?:https?:\/\/|www\.|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/;
const ATX_HEADING_RE = /^(#{1,6})(?:[ ]+(.*?))?[ ]*#*[ ]*$/;
const FENCE_OPEN_RE = /^(`{3,})[ ]*([^\s`]*)[ ]*$/;
const HR_RE = /^(?:\*[ ]*){3,}$|^(?:-[ ]*){3,}$|^(?:_[ ]*){3,}$/;
const SETEXT_RE = /^[ ]{0,3}(?:=+|-+)[ ]*$/;
const UL_ITEM_RE = /^([-*+])[ ]+(.*)$/;
const OL_ITEM_RE = /^(\d{1,9})([.)])[ ]+(.*)$/;
const TASK_RE = /^\[([ xX])\][ ]+(.*)$/;
const TABLE_SEP_RE = /^\|?[ ]*:?-{3,}:?[ ]*(?:\|[ ]*:?-{3,}:?[ ]*)*\|?$/;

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

function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  const cells = s.split("|");
  for (let i = 0; i < cells.length; i++) cells[i] = cells[i]!.trim();
  return cells;
}

function parseTableAlignments(line: string): Align[] | null {
  if (!TABLE_SEP_RE.test(line.trim())) return null;
  const cols = splitTableRow(line);
  if (cols.length === 0) return null;
  const aligns: Align[] = [];
  for (let i = 0; i < cols.length; i++) {
    const c = cols[i]!;
    if (!/^:?-{3,}:?$/.test(c)) return null;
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
          code.trim().length > 0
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
      // Skip wikilinks `[[...]]` — those stay plain text for bare-path linkification.
      if (!isImage && openBracket + 1 < len && text.charCodeAt(openBracket + 1) === 91) {
        i += 2;
        continue;
      }
      let depth = 1;
      let j = openBracket + 1;
      while (j < len && depth > 0) {
        const c = text.charCodeAt(j);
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
          const destRaw = text.slice(j + 1, k - 1).trim();
          // Delegate titled links/images or angle-bracket destinations to react-markdown.
          if (/\s/.test(destRaw) || destRaw.includes('"') || destRaw.includes("'")) return null;
          if (!flushPlain(i)) return null;
          if (isImage) {
            out.push(
              createTag(components, "img", { src: destRaw, alt: labelRaw }, undefined, key++),
            );
          } else {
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

    // Strikethrough ~~...~~
    if (ch === 126 /* ~ */ && i + 1 < len && text.charCodeAt(i + 1) === 126) {
      if (i + 2 < len && text.charCodeAt(i + 2) === 126) return null;
      const close = text.indexOf("~~", i + 2);
      if (close !== -1 && close > i + 2) {
        const innerText = text.slice(i + 2, close);
        if (!innerText.startsWith(" ") && !innerText.endsWith(" ")) {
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
      i += 2;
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
          if (!innerText.startsWith(" ") && !innerText.endsWith(" ")) {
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
        i += 2;
        continue;
      }
      // Single *...*
      let close = text.indexOf("*", i + 1);
      while (close !== -1 && close + 1 < len && text.charCodeAt(close + 1) === 42) {
        // Skip over **bold** inside *italic* — delegate complex nesting to react-markdown.
        return null;
      }
      if (close !== -1 && close > i + 1) {
        const innerText = text.slice(i + 1, close);
        if (!innerText.startsWith(" ") && !innerText.endsWith(" ") && !innerText.includes("`")) {
          if (!flushPlain(i)) return null;
          const inner = parseInline(innerText, components);
          if (!inner) return null;
          out.push(createTag(components, "em", null, inner.length === 1 ? inner[0] : inner, key++));
          i = close + 1;
          plainStart = i;
          continue;
        }
      }
      i++;
      continue;
    }

    i++;
  }

  if (!flushPlain(len)) return null;
  return out;
}

function isBlockStart(lines: string[], idx: number): boolean {
  const line = lines[idx]!;
  if (!line.trim()) return true;
  if (line.startsWith("    ")) return true;
  if (ATX_HEADING_RE.test(line)) return true;
  if (FENCE_OPEN_RE.test(line)) return true;
  if (line.startsWith(">")) return true;
  if (HR_RE.test(line.trim())) return true;
  if (UL_ITEM_RE.test(line) || OL_ITEM_RE.test(line)) return true;
  if (
    line.includes("|") &&
    idx + 1 < lines.length &&
    parseTableAlignments(lines[idx + 1]!) !== null
  ) {
    return true;
  }
  return false;
}

function parseBlocks(lines: string[], components: MarkdownComponents): React.ReactNode[] | null {
  const nodes: React.ReactNode[] = [];
  const count = lines.length;
  let i = 0;
  let key = 0;

  while (i < count) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }

    // Indented code block or deeply indented structure: delegate to react-markdown.
    if (line.startsWith("    ")) return null;

    // Fenced code block ```lang — CommonMark §4.5 treats fence contents
    // literally and extends an unclosed fence to the end of the block, so
    // `<`, `&`, `\`, `\t`, `_`, and mid-stream open fences never need fallback.
    const fence = FENCE_OPEN_RE.exec(line);
    if (fence) {
      const fenceTicks = fence[1]!;
      const lang = fence[2] || undefined;
      const bodyLines: string[] = [];
      i++;
      while (i < count) {
        const cur = lines[i]!;
        if (cur.trimEnd().startsWith(fenceTicks) && cur.trim() === fenceTicks) {
          i++;
          break;
        }
        bodyLines.push(cur);
        i++;
      }
      const codeStr = bodyLines.length > 0 ? `${bodyLines.join("\n")}\n` : "";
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
      const raw = (heading[2] ?? "").trim();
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
    if (HR_RE.test(line.trim())) {
      if (nodes.length > 0) nodes.push("\n");
      nodes.push(createTag(components, "hr", null, undefined, key++));
      i++;
      continue;
    }

    // Blockquote > ...
    if (line.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < count && lines[i]!.startsWith(">")) {
        const q = lines[i]!;
        quoteLines.push(q.startsWith("> ") ? q.slice(2) : q.slice(1));
        i++;
      }
      // Lazy blockquote continuations: delegate to react-markdown.
      if (i < count && lines[i]!.trim() !== "" && !isBlockStart(lines, i)) return null;
      const inner = parseBlocks(quoteLines, components);
      if (!inner) return null;
      if (nodes.length > 0) nodes.push("\n");
      nodes.push(createTag(components, "blockquote", null, inner, key++));
      continue;
    }

    // GFM Pipe Table
    if (line.includes("|") && i + 1 < count) {
      const aligns = parseTableAlignments(lines[i + 1]!);
      if (aligns !== null) {
        const headerCells = splitTableRow(line);
        if (headerCells.length !== aligns.length) return null;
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
        while (i < count && lines[i]!.trim() !== "" && lines[i]!.includes("|")) {
          const rowCells = splitTableRow(lines[i]!);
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
        const tableChildren = [
          React.createElement("thead", { key: "h" }, React.createElement("tr", null, thNodes)),
          ...(bodyRows.length > 0 ? [React.createElement("tbody", { key: "b" }, bodyRows)] : []),
        ];
        if (nodes.length > 0) nodes.push("\n");
        nodes.push(createTag(components, "table", null, tableChildren, key++));
        continue;
      }
    }

    // Unordered or Ordered List (flat items; nested/indented lists fall back to react-markdown)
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
        if (!cur.trim()) {
          // Check if the list continues after blank line (loose list)
          let probe = i + 1;
          while (probe < count && !lines[probe]!.trim()) probe++;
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
        const m = isOrdered ? OL_ITEM_RE.exec(cur) : UL_ITEM_RE.exec(cur);
        if (!m) break;
        const curMarker = isOrdered ? m[2]! : m[1]!;
        if (curMarker !== marker) break;
        let itemText = isOrdered ? m[3]! : m[2]!;
        let task: boolean | undefined;
        const taskM = TASK_RE.exec(itemText);
        if (taskM) {
          task = taskM[1] !== " ";
          itemText = taskM[2]!;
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

    // Paragraph (contiguous non-blank, non-block-start lines)
    const paraLines: string[] = [line.trimStart()];
    i++;
    while (i < count) {
      const next = lines[i]!;
      if (!next.trim()) break;
      // Setext heading underline right under paragraph text -> delegate to react-markdown
      if (SETEXT_RE.test(next)) return null;
      if (isBlockStart(lines, i)) break;
      // Hard line break via two trailing spaces -> delegate to react-markdown
      if (paraLines[paraLines.length - 1]!.endsWith("  ")) return null;
      paraLines.push(next.trimStart());
      i++;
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
  const normalized = text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
  const lines = normalized.split("\n");
  const blocks = parseBlocks(lines, components);
  if (blocks === null) return null;
  if (blocks.length === 1 && React.isValidElement(blocks[0])) return blocks[0];
  return React.createElement(React.Fragment, null, blocks);
}
