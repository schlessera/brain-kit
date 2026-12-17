import { MarkdownRangeContext, rehypeMarkdownRange } from "./markdown-range.js";
import { useBrainUiRoot } from "../../root-context.js";
import type { BrainUiRoot } from "../../root.js";
import React, {
  Suspense,
  memo,
  useContext,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
} from "react";
import { MAX_TAIL_LAG_MS, splitMarkdownBlocks, tailText } from "./markdown-blocks.js";
import { lazyChunk } from "../../lib/lazy-chunk.js";

import { classifyRepoPath, useFileStore } from "../../stores/file-store.js";
import type { ShareBlock } from "./share-block.js";

const LazyShareBlock = lazyChunk(() =>
  import("./share-block.js").then((m) => ({ default: m.ShareBlock })),
);
import { MarkdownPre, MarkdownTable } from "./brain-markdown-code.js";
import { ENTITY_START, processChildText, renderEntityTags } from "./brain-markdown-entities.js";
import { DirLink, FileLink, MarkdownImage } from "./brain-markdown-links.js";
import { shareBlockRanges } from "./brain-markdown-share.js";
import { renderFastMarkdown } from "./fast-markdown.js";
import { InsideProseLink, ProseLink } from "./prose-link.js";
import { useChatSlots } from "./chat-slots.js";
import type { renderMarkdownFallback } from "./markdown-fallback.js";
import {
  hasCodeFence,
  needsGfm,
  NO_REHYPE_PLUGINS,
  useMarkdownFallback,
  useRehypePlugins,
  type MarkdownComponents,
  type RehypePlugins,
} from "./use-markdown-highlight.js";

export type FallbackRenderer = typeof renderMarkdownFallback;

interface BrainMarkdownViewProps {
  content: string;
  className?: string;
  entityTags?: boolean;
  fileLinks?: boolean;
  /**
   * True (default) splits top-level blocks and defers the growing tail so
   * streaming answers re-parse only their last block. Pass `false` for
   * settled history or static files to skip deferred-tail hook overhead and
   * render via the fast CommonMark+GFM path without pulling in react-markdown.
   */
  streaming?: boolean;
  /** Optional synchronous react-markdown fallback (used by standalone BrainMarkdown & SSR). */
  syncFallback?: FallbackRenderer;
  /** Optional synchronous ShareBlock component (used by standalone BrainMarkdown & SSR). */
  syncShareBlock?: ComponentType<React.ComponentProps<typeof ShareBlock>>;
}

/**
 * Wrap any element's render to process entity markers + file paths in its text
 * children. Inside a prose link no path or wikilink is linkified: a withheld
 * link's text is final (D49 §4), and an anchor inside an anchor is not HTML.
 */
function withTextProcessing<T extends keyof React.JSX.IntrinsicElements>(
  Tag: T,
  opts: { entityTags: boolean; fileLinks: boolean },
) {
  const inLink = { ...opts, fileLinks: false };
  // `node` is react-markdown's hast node, not an attribute.
  return function TextProcessed({
    children,
    node: _node,
    ...props
  }: React.ComponentPropsWithoutRef<T> & { children?: React.ReactNode; node?: unknown }) {
    const inside = useContext(InsideProseLink);
    return React.createElement(
      Tag,
      props as any,
      processChildText(children, inside ? inLink : opts),
    );
  };
}

function buildTextComponents(opts: {
  entityTags: boolean;
  fileLinks: boolean;
}): MarkdownComponents {
  if (!opts.entityTags && !opts.fileLinks) return {};
  return {
    p: withTextProcessing("p", opts),
    li: withTextProcessing("li", opts),
    strong: withTextProcessing("strong", opts),
    em: withTextProcessing("em", opts),
    h1: withTextProcessing("h1", opts),
    h2: withTextProcessing("h2", opts),
    h3: withTextProcessing("h3", opts),
    h4: withTextProcessing("h4", opts),
    td: withTextProcessing("td", opts),
    th: withTextProcessing("th", opts),
    // Paths and wikilinks frequently appear inside inline code spans
    // in brain notes (e.g. `talks/_index.md`). Process code elements
    // too. Note: this also linkifies paths inside fenced code blocks,
    // which is harmless in the brain UI context (paths in shell
    // snippets remain clickable). The known downside is that literal
    // `[[slug]]` syntax shown for teaching purposes will attempt to
    // resolve as a wikilink.
    code: withTextProcessing("code", opts),
  };
}

const TEXT_COMPONENTS: readonly MarkdownComponents[] = [
  {},
  buildTextComponents({ entityTags: false, fileLinks: true }),
  buildTextComponents({ entityTags: true, fileLinks: false }),
  buildTextComponents({ entityTags: true, fileLinks: true }),
];

const ANCHOR_PLAIN = ({
  href,
  children,
  ...props
}: React.ComponentPropsWithoutRef<"a"> & { "data-raw-href"?: string }) => (
  <ProseLink href={props["data-raw-href"] ?? href ?? ""}>{children}</ProseLink>
);

const ANCHOR_FILE_LINKS = ({
  href,
  children,
  ...props
}: React.ComponentPropsWithoutRef<"a"> & { "data-raw-href"?: string }) => {
  const kind = classifyRepoPath(href);
  if (kind === "file") {
    return <FileLink path={href as string}>{children}</FileLink>;
  }
  if (kind === "dir") {
    return <DirLink path={href as string}>{children}</DirLink>;
  }
  return <ProseLink href={props["data-raw-href"] ?? href ?? ""}>{children}</ProseLink>;
};

// Cached per root so every BrainMarkdownView instance on the same root shares
// identical component identities (zero per-message function allocations and
// cross-message / cross-session block element cache reuse).
const rootComponentsCache = new WeakMap<BrainUiRoot, Array<MarkdownComponents | undefined>>();

function getMarkdownComponents(
  root: BrainUiRoot,
  entityTags: boolean,
  fileLinks: boolean,
  textPass: boolean,
): MarkdownComponents {
  let slots = rootComponentsCache.get(root);
  if (!slots) {
    slots = new Array<MarkdownComponents | undefined>(8);
    rootComponentsCache.set(root, slots);
  }
  const key = (entityTags ? 4 : 0) | (fileLinks ? 2 : 0) | (textPass ? 1 : 0);
  let cached = slots[key];
  if (cached) return cached;

  const textIndex = textPass ? (entityTags ? 2 : 0) | (fileLinks ? 1 : 0) : 0;
  const img = ({ src, alt, ...props }: React.ComponentPropsWithoutRef<"img">) => {
    if (typeof src !== "string") {
      return <img {...props} alt={alt ?? ""} loading="lazy" className="my-2 max-w-full rounded" />;
    }
    return <MarkdownImage src={src} alt={alt} imgProps={props} root={root} />;
  };

  cached = {
    ...TEXT_COMPONENTS[textIndex],
    pre: MarkdownPre,
    table: MarkdownTable,
    img,
    a: fileLinks ? ANCHOR_FILE_LINKS : ANCHOR_PLAIN,
  };
  slots[key] = cached;
  return cached;
}

const MAX_BLOCK_CACHE = 800;
const blockElementCache = new WeakMap<
  MarkdownComponents,
  WeakMap<RehypePlugins, Map<string, React.ReactNode>>
>();

function getBlockCache(
  components: MarkdownComponents,
  rehypePlugins: RehypePlugins,
): Map<string, React.ReactNode> {
  let byPlugins = blockElementCache.get(components);
  if (!byPlugins) {
    byPlugins = new WeakMap();
    blockElementCache.set(components, byPlugins);
  }
  let map = byPlugins.get(rehypePlugins);
  if (!map) {
    map = new Map();
    byPlugins.set(rehypePlugins, map);
  }
  return map;
}

/**
 * Core markdown renderer without a static dependency on `react-markdown` or
 * `remark-gfm`. Inside `ChatPage` (`LAZY_CHAT_SLOTS`), settled markdown renders
 * synchronously via `renderFastMarkdown` and loads `markdown-fallback.tsx`
 * lazily only for unsupported CommonMark/GFM constructs or active streaming.
 * Standalone `BrainMarkdown` supplies `syncFallback` so SSR and direct imports
 * remain synchronous.
 */
export const BrainMarkdownView = memo(function BrainMarkdownView({
  content,
  className,
  entityTags = false,
  fileLinks = false,
  streaming = true,
  syncFallback,
  syncShareBlock,
}: BrainMarkdownViewProps) {
  const slots = useChatSlots();
  const effectiveSyncFallback = syncFallback ?? slots?.syncMarkdownFallback;
  const SyncShare = syncShareBlock;
  const range = useContext(MarkdownRangeContext);
  const segments = shareBlockRanges(content);
  if (segments.length > 1 || (segments.length === 1 && segments[0].segment.kind === "share")) {
    return (
      <>
        {segments.map(({ segment: seg, start, end }, i) =>
          seg.kind === "share" ? (
            !range || (end > range.start && end <= range.end) ? (
              <MarkdownRangeContext.Provider key={i} value={null}>
                {SyncShare ? (
                  <SyncShare
                    body={seg.body}
                    format={seg.format}
                    title={seg.title}
                    syncFallback={effectiveSyncFallback}
                  />
                ) : (
                  <Suspense fallback={null}>
                    <LazyShareBlock
                      body={seg.body}
                      format={seg.format}
                      title={seg.title}
                      syncFallback={effectiveSyncFallback}
                    />
                  </Suspense>
                )}
              </MarkdownRangeContext.Provider>
            ) : null
          ) : seg.text.trim() && (!range || (end > range.start && start < range.end)) ? (
            <MarkdownRangeContext.Provider
              key={i}
              value={range ? { start: range.start - start, end: range.end - start } : null}
            >
              <BrainMarkdownInner
                content={seg.text}
                className={className}
                entityTags={entityTags}
                fileLinks={fileLinks}
                streaming={streaming}
                syncFallback={effectiveSyncFallback}
              />
            </MarkdownRangeContext.Provider>
          ) : null,
        )}
      </>
    );
  }
  return (
    <BrainMarkdownInner
      content={content}
      className={className}
      entityTags={entityTags}
      fileLinks={fileLinks}
      streaming={streaming}
      syncFallback={effectiveSyncFallback}
    />
  );
});

const BrainMarkdownInner = memo(function BrainMarkdownInner({
  content,
  className,
  entityTags = false,
  fileLinks = false,
  streaming = true,
  syncFallback,
}: BrainMarkdownViewProps) {
  const root = useBrainUiRoot();
  const processed = entityTags ? renderEntityTags(content) : content;
  const range = useContext(MarkdownRangeContext);
  const ensureWikilinks = useFileStore((s) => s.ensureWikilinks);
  const wikilinkLoaded = useFileStore((s) => s.wikilinkLoaded);
  // Standalone callers supplying `syncFallback` (e.g. BrainMarkdown) keep
  // streaming blocks on react-markdown + rehype-highlight. Lazy ChatPage views
  // (`!syncFallback`) use the fast CommonMark+GFM path for both settled and
  // streaming blocks, highlighting fences directly in `MarkdownPre` and
  // loading react-markdown only for unsupported constructs.
  const hasCode = !entityTags && hasCodeFence(processed);
  const useRehypeHighlight = Boolean(syncFallback) && streaming && hasCode;
  const rehypePlugins = useRehypePlugins(useRehypeHighlight);
  const projectedPlugins = useMemo(
    () =>
      range
        ? [
            [
              rehypeMarkdownRange,
              { source: processed, start: range.start, end: range.end, fileLinks },
            ] as [
              typeof rehypeMarkdownRange,
              { source: string; start: number; end: number; fileLinks: boolean },
            ],
            ...rehypePlugins,
          ]
        : rehypePlugins,
    [processed, range, fileLinks, rehypePlugins],
  );

  const hasWikilink = fileLinks && processed.includes("[[");
  useEffect(() => {
    if (hasWikilink && !wikilinkLoaded) void ensureWikilinks();
  }, [hasWikilink, wikilinkLoaded, ensureWikilinks]);

  const plainComponents = getMarkdownComponents(root, entityTags, fileLinks, false);
  const textPassComponents =
    entityTags || fileLinks
      ? getMarkdownComponents(root, entityTags, fileLinks, true)
      : plainComponents;

  const parseWhole = Boolean(range) || !streaming;
  const blocks = useMemo(
    () => (parseWhole ? [processed] : splitMarkdownBlocks(processed)),
    [processed, parseWhole],
  );
  const skipCache = Boolean(range);

  return (
    <div className={className ?? "brain-prose"}>
      <MarkdownRangeContext.Provider value={null}>
        {blocks.map((text, i) => {
          const needsTextPass =
            (entityTags && text.includes(ENTITY_START)) ||
            (fileLinks && (text.includes("/") || text.includes("[[")));
          const blockRehype = range
            ? projectedPlugins
            : useRehypeHighlight && hasCodeFence(text)
              ? rehypePlugins
              : NO_REHYPE_PLUGINS;
          const blockComponents = needsTextPass ? textPassComponents : plainComponents;
          const useFastStreaming = !syncFallback && !entityTags && blockRehype.length === 0;
          if (!streaming || useFastStreaming) {
            return (
              <React.Fragment key={i}>
                <MarkdownBlock
                  text={text}
                  rehypePlugins={blockRehype}
                  components={blockComponents}
                  skipCache={skipCache}
                  fast={!entityTags && blockRehype.length === 0}
                  range={range}
                  syncFallback={syncFallback}
                />
                {i === blocks.length - 1 ? null : "\n"}
              </React.Fragment>
            );
          }
          return (
            <StreamedBlock
              key={i}
              text={text}
              last={i === blocks.length - 1}
              rehypePlugins={blockRehype}
              components={blockComponents}
              skipCache={skipCache}
              fast={false}
              range={range}
              syncFallback={syncFallback}
            />
          );
        })}
      </MarkdownRangeContext.Provider>
    </div>
  );
});

type BlockProps = {
  text: string;
  rehypePlugins: RehypePlugins;
  components: MarkdownComponents;
  skipCache: boolean;
  fast: boolean;
  range?: { start: number; end: number } | null;
  syncFallback?: FallbackRenderer;
};

const MarkdownBlock = memo(function MarkdownBlock({
  text,
  rehypePlugins,
  components,
  skipCache,
  fast,
  range,
  syncFallback,
}: BlockProps) {
  let cache: Map<string, React.ReactNode> | null = null;
  let cacheKey = "";
  let cachedHit: React.ReactNode | undefined;
  if (!skipCache) {
    cache = getBlockCache(components, rehypePlugins);
    cacheKey = (fast ? "f" : "m") + text;
    cachedHit = cache.get(cacheKey);
  }

  let fastRendered: React.ReactNode = null;
  if (cachedHit === undefined && !skipCache && fast) {
    fastRendered = renderFastMarkdown(text, components);
  }
  const needsAsyncFallback = !syncFallback && cachedHit === undefined && fastRendered === null;
  const asyncFallback = useMarkdownFallback(needsAsyncFallback);
  const fallbackRenderer = syncFallback ?? asyncFallback;

  if (cachedHit !== undefined) {
    if (cache && cache.size > MAX_BLOCK_CACHE / 2) {
      cache.delete(cacheKey);
      cache.set(cacheKey, cachedHit);
    }
    return cachedHit;
  }

  if (fastRendered !== null) {
    if (cache) {
      if (cache.size >= MAX_BLOCK_CACHE) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(cacheKey, fastRendered);
    }
    return fastRendered;
  }

  if (!fallbackRenderer) {
    if (!skipCache && rehypePlugins.length === 0) {
      const immediate = renderFastMarkdown(text, components);
      if (immediate !== null) return immediate;
    }
    const visible = range ? text.slice(Math.max(0, range.start), Math.max(0, range.end)) : text;
    if (!visible) return null;
    const P = (components as Record<string, React.ElementType | undefined>).p ?? "p";
    return React.createElement(P, null, visible);
  }

  const rendered = fallbackRenderer(text, needsGfm(text), rehypePlugins, components);
  if (cache) {
    if (cache.size >= MAX_BLOCK_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(cacheKey, rendered);
  }
  return rendered;
});

const StreamedBlock = memo(function StreamedBlock({
  text,
  last,
  ...rest
}: BlockProps & { last: boolean }) {
  const deferred = useDeferredValue(last ? text : null);
  const [forced, setForced] = useState<string | null>(null);
  const latestText = useRef(text);
  useEffect(() => {
    if (last) latestText.current = text;
  }, [last, text]);
  const shown = last ? tailText(text, deferred, forced, null, 0) : text;
  const behind = last && shown !== text;
  useEffect(() => {
    if (!behind) return;
    const timer = setTimeout(() => {
      setForced(latestText.current);
    }, MAX_TAIL_LAG_MS);
    return () => clearTimeout(timer);
  }, [behind, forced]);
  return (
    <>
      <MarkdownBlock text={shown} {...rest} />
      {/* react-markdown separates top-level blocks with a newline; keep it between ours. */}
      {last ? null : "\n"}
    </>
  );
});
