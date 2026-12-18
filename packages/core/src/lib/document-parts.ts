import { toString as mdastToString } from "mdast-util-to-string";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { frontmatterLength } from "@schlessera/brain-common/internal/frontmatter-block";

import { caseFold } from "./case-fold.js";
import { estimateTokens } from "./chunker.js";
import { codeRangesIn } from "./markdown-code.js";

/**
 * Read part of a markdown document: the whole file, one section, or — when the
 * result would exceed a token threshold — its frontmatter and an outline.
 * Shared by `brain read` and the `brain_read` MCP tool so both answer the same
 * way.
 *
 * The body is parsed as GFM (remark-parse and remark-gfm, the parser ui-sdk
 * uses), so a heading is whatever CommonMark says it is: ATX or setext, and
 * never inside code, HTML, a table, a list or a blockquote. Only top-level
 * headings open sections. A section runs from the start of its heading's line
 * to the next top-level heading of the same or a higher level, and is cut
 * from the source by offset, so it comes back byte for byte.
 */

interface DocumentHeading {
  level: number;
  text: string;
  /** Estimated tokens of the section this heading opens, subsections included. */
  tokens: number;
}

interface ReadPartOptions {
  /**
   * Heading of the section to return, compared with each heading's visible
   * text (see `visibleText`) under Unicode canonical caseless matching. The
   * query is taken literally, not parsed as markdown. When two headings match,
   * the first one wins. With no equal heading, a query that leads exactly one
   * heading's text up to a boundary selects it (see `resolveSection`).
   */
  section?: string;
  /** Select only a heading equal to `section`, never one it merely leads. */
  exactSection?: boolean;
  /**
   * The threshold that switches to the outline: a result estimated above it
   * is replaced by the frontmatter and an outline. It is not a cap on the
   * output — a very large frontmatter or a document with very many headings
   * yields an outline larger than it.
   */
  maxTokens?: number;
  /** How the caller asks for a section, e.g. `section: "<heading>"`; the outline's note names it. */
  sectionHint: string;
}

/** An unknown section. The message names every heading the document has. */
export class SectionNotFoundError extends Error {}

/**
 * A section that leads several different headings and equals none. A
 * {@link SectionNotFoundError}, so callers that map an unknown section map
 * this too; the message names only the headings it leads.
 */
export class SectionAmbiguousError extends SectionNotFoundError {}

/*
 * The slice of mdast this reads, typed structurally rather than through
 * `@types/mdast`, as ui-sdk's classification/detect.ts does: a type-only
 * import would still put a bare `mdast` specifier in a published source file.
 */
interface MdNode {
  type: string;
  depth?: number;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: MdNode[];
}

const parser = unified().use(remarkParse).use(remarkGfm);

/**
 * Length of the frontmatter block, by the rule gray-matter applies when core
 * reads a document. It lives with `frontmatterBlock` next to `parseFrontmatter`
 * in brain-common, so every site that finds the fences agrees (#2507).
 */
export { frontmatterLength } from "@schlessera/brain-common/internal/frontmatter-block";

interface LocatedHeading {
  level: number;
  text: string;
  /** Offset in the body where the heading's first line starts. */
  start: number;
}

/** The start of the line holding `offset`, so indentation before a heading is kept. */
function lineStart(body: string, offset: number): number {
  let i = offset;
  while (i > 0 && body[i - 1] !== "\n" && body[i - 1] !== "\r") i--;
  return i;
}

function locateHeadings(body: string): LocatedHeading[] {
  const root = parser.parse(body) as MdNode;
  const headings: LocatedHeading[] = [];
  for (const node of root.children ?? []) {
    const offset = node.position?.start.offset;
    if (node.type !== "heading" || offset === undefined) continue;
    headings.push({
      level: node.depth ?? 1,
      text: visibleText(node),
      start: lineStart(body, offset),
    });
  }
  return headings;
}

/** One top-level block of a markdown body: its node type, a heading's level, and its source span. */
export interface TopLevelBlock {
  type: string;
  depth?: number;
  /** Offset where the block's first line starts. */
  start: number;
  /** Offset just after the block's last character. */
  end: number;
}

/**
 * The body's top-level blocks as GFM parses them (the same parser as the
 * section reader), so a fence, a list or a setext heading is one block with
 * its real extent, whatever its fence length or indentation.
 */
export function topLevelBlocks(body: string): TopLevelBlock[] {
  return blocksIn(body, parser.parse(body) as MdNode);
}

/** A folded hit uses the same source for code ownership and section rendering. */
export function blocksWithCode(body: string) {
  const root = parser.parse(body) as MdNode;
  return { blocks: blocksIn(body, root), code: codeRangesIn(root) };
}

function blocksIn(body: string, root: MdNode): TopLevelBlock[] {
  const blocks: TopLevelBlock[] = [];
  for (const node of root.children ?? []) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    blocks.push({ type: node.type, depth: node.depth, start: lineStart(body, start), end });
  }
  return blocks;
}

/**
 * A heading as a reader sees it: the parser has already resolved emphasis,
 * code spans, links, entities and escapes, and `mdast-util-to-string` keeps
 * the text and image alt text while dropping raw HTML. Brain wiki-links,
 * which plain GFM leaves as text, read as their label: `[[path|label]]` as
 * `label`, `[[path]]` as `path`. Whitespace runs collapse to one space.
 */
function visibleText(heading: MdNode): string {
  return mdastToString(heading, { includeHtml: false })
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
    .replace(/\[\[([^\]]+)\]\]/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function matchKey(text: string): string {
  return caseFold(text.replace(/\s+/g, " ").trim());
}

/** A code point that continues a label: a letter, a combining mark or a digit. */
const LABEL_CONTINUES = /^[\p{L}\p{M}\p{N}]$/u;

/**
 * Which heading `section` selects (#5706). A heading whose match key equals
 * the query's wins, the first of several. Otherwise the candidates are the
 * headings whose key starts with the query's, compared by code point on the
 * NFD keys, where the code point after it does not continue a label, unless
 * the query itself ends in one that does not: so `J` leads `J. Raft` but not
 * `Jobs`, `2` not `20.`, and `E` not `École`, whose NFD key continues with a
 * combining mark. Candidates sharing one key select the first of them; more
 * than one key is ambiguous. An empty query leads nothing.
 */
function resolveSection(
  headings: LocatedHeading[],
  section: string,
  exact: boolean,
): { index: number } | { candidates: number[] } {
  const wanted = matchKey(section);
  const keys = headings.map((h) => matchKey(h.text));
  const equal = keys.indexOf(wanted);
  if (equal !== -1 || exact || wanted === "") return { index: equal };
  const lastIsLabel = LABEL_CONTINUES.test(Array.from(wanted).at(-1)!);
  const candidates: number[] = [];
  keys.forEach((key, i) => {
    if (!key.startsWith(wanted)) return;
    const next = key.codePointAt(wanted.length);
    if (lastIsLabel && next !== undefined && LABEL_CONTINUES.test(String.fromCodePoint(next)))
      return;
    candidates.push(i);
  });
  if (candidates.length === 0) return { index: -1 };
  if (new Set(candidates.map((i) => keys[i])).size === 1) return { index: candidates[0] };
  return { candidates };
}

/** Offset in the body after the section opened by headings[i], or `end` when no later heading closes it. */
function sectionEnd(headings: LocatedHeading[], i: number, end: number): number {
  for (let j = i + 1; j < headings.length; j++) {
    if (headings[j].level <= headings[i].level) return headings[j].start;
  }
  return end;
}

export function readDocumentPart(text: string, opts: ReadPartOptions): string {
  if (
    opts.section === undefined &&
    (opts.maxTokens === undefined || estimateTokens(text) <= opts.maxTokens)
  )
    return text;

  const frontmatter = text.slice(0, frontmatterLength(text));
  const body = text.slice(frontmatter.length);
  // Parsed once, whole: a selected section's subheadings keep what the rest
  // of the document gives them, such as a reference link defined below it.
  let headings = locateHeadings(body);
  let range = { start: 0, end: body.length };
  let result = text;

  if (opts.section !== undefined) {
    const resolved = resolveSection(headings, opts.section, opts.exactSection === true);
    if ("candidates" in resolved) {
      const listed = resolved.candidates.map((c) => `"${headings[c].text}"`).join(", ");
      throw new SectionAmbiguousError(
        `section "${opts.section}" matches several headings: ${listed}`,
      );
    }
    const i = resolved.index;
    if (i === -1) {
      const available = headings.map((h) => `"${h.text}"`).join(", ");
      throw new SectionNotFoundError(
        `section "${opts.section}" not found; ` +
          (available ? `available headings: ${available}` : "the document has no headings"),
      );
    }
    range = { start: headings[i].start, end: sectionEnd(headings, i, body.length) };
    headings = headings.filter((h) => h.start >= range.start && h.start < range.end);
    result = body.slice(range.start, range.end);
  }

  const total = estimateTokens(result);
  if (opts.maxTokens === undefined || total <= opts.maxTokens) return result;

  const outline: DocumentHeading[] = headings.map((h, i) => ({
    level: h.level,
    text: h.text,
    tokens: estimateTokens(body.slice(h.start, sectionEnd(headings, i, range.end))),
  }));
  const scope = opts.section === undefined ? "This document" : `The section "${opts.section}"`;
  const note =
    outline.length > 0
      ? `${scope} is ~${total} tokens, over the ${opts.maxTokens}-token limit. ` +
        `Its outline follows; read one section with ${opts.sectionHint}.`
      : `${scope} is ~${total} tokens, over the ${opts.maxTokens}-token limit, ` +
        `and has no headings to read it by section.`;
  const top = Math.min(...outline.map((h) => h.level));
  const outlineLines = outline.map(
    (h) => `${"  ".repeat(h.level - top)}- ${"#".repeat(h.level)} ${h.text} (~${h.tokens} tokens)`,
  );
  const head = frontmatter ? [frontmatter.replace(/\r?\n$/, ""), ""] : [];
  return [...head, `[${note}]`, "", ...outlineLines].join("\n") + "\n";
}

/** One heading of a {@link DocumentScope} outline. */
interface ScopeHeading {
  level: number;
  /** The heading's visible text, as `section` matches it. */
  text: string;
  /** Estimated tokens of the section this heading opens, subsections included. */
  tokens: number;
}

/** What a document or one section holds, without rendering an outline. */
export interface DocumentScope {
  /** The scope's text: byte for byte what `readDocumentPart` returns for the same `section` and no `maxTokens`. */
  content: string;
  /** The frontmatter block; always the whole document's, also for a section. */
  frontmatter: string;
  /** The top-level headings inside the scope, in document order (a section's own heading first). */
  headings: ScopeHeading[];
}

/**
 * Parse one snapshot for all its `brain_read_many` requests. Each lookup
 * returns the text selected by {@link readDocumentPart} plus its outline,
 * or throws {@link ScopeSectionNotFoundError} with the available headings.
 */
export function createDocumentScopeReader(text: string): (section?: string) => DocumentScope {
  const frontmatter = text.slice(0, frontmatterLength(text));
  const body = text.slice(frontmatter.length);
  const all = locateHeadings(body);
  return (section) => {
    let headings = all;
    let end = body.length;
    let content = text;
    if (section !== undefined) {
      const resolved = resolveSection(all, section, false);
      if ("candidates" in resolved)
        throw new ScopeSectionAmbiguousError(resolved.candidates.map((c) => all[c].text));
      const i = resolved.index;
      if (i === -1) throw new ScopeSectionNotFoundError(all.map((h) => h.text));
      end = sectionEnd(all, i, body.length);
      const start = all[i].start;
      headings = all.filter((h) => h.start >= start && h.start < end);
      content = body.slice(start, end);
    }
    return {
      content,
      frontmatter,
      headings: headings.map((h, i) => ({
        level: h.level,
        text: h.text,
        tokens: estimateTokens(body.slice(h.start, sectionEnd(headings, i, end))),
      })),
    };
  };
}

/**
 * An unknown section for {@link createDocumentScopeReader}, with the headings
 * as data: every heading the document has, or, for its
 * {@link ScopeSectionAmbiguousError} subclass, only the ones the query leads.
 */
export class ScopeSectionNotFoundError extends SectionNotFoundError {
  constructor(readonly available: string[]) {
    super("section not found");
  }
}

/** A section that leads several different headings; `available` lists only those. */
export class ScopeSectionAmbiguousError extends ScopeSectionNotFoundError {}

/**
 * The key two equal section queries share. Equal keys select the same
 * heading; a label and the full heading it leads have different keys.
 */
export function sectionMatchKey(section: string): string {
  return matchKey(section);
}
