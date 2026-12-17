import React, { useEffect, useSyncExternalStore } from "react";
import type { Options as MarkdownOptions } from "react-markdown";
import type {
  MarkdownComponents,
  RehypePlugins,
  renderMarkdownFallback,
} from "./markdown-fallback.js";

export const NO_REHYPE_PLUGINS: NonNullable<MarkdownOptions["rehypePlugins"]> = [];

/** Whether a markdown chunk can contain a fenced code block that rehype-highlight styles. */
export function hasCodeFence(text: string): boolean {
  return text.includes("```") || text.includes("~~~");
}

/**
 * Whether a markdown block can use any GFM syntax extension (tables,
 * strikethrough, footnotes, task-list checkboxes, or autolink literals).
 * Blocks without any trigger character parse identically without remark-gfm.
 */
export function needsGfm(text: string): boolean {
  return (
    text.includes("|") ||
    text.includes(":-") ||
    text.includes("-:") ||
    text.includes("~") ||
    text.includes("[") ||
    text.includes("://") ||
    /www\./i.test(text) ||
    text.includes("@")
  );
}

// ---------------------------------------------------------------------------
// Lazy react-markdown + remark-gfm fallback loader
// ---------------------------------------------------------------------------

type FallbackRenderer = typeof renderMarkdownFallback;

function noopSubscribe(): () => void {
  return () => {};
}

function readNullFallback(): FallbackRenderer | null {
  return null;
}

export function createMarkdownFallbackLoader(
  load: () => Promise<{ renderMarkdownFallback: FallbackRenderer }> = () =>
    import("./markdown-fallback.js"),
) {
  let renderer: FallbackRenderer | null = null;
  let promise: Promise<FallbackRenderer> | null = null;
  const listeners = new Set<() => void>();

  function subscribe(onChange: () => void): () => void {
    listeners.add(onChange);
    return () => {
      listeners.delete(onChange);
    };
  }

  function read(): FallbackRenderer | null {
    return renderer;
  }

  function preload(): Promise<FallbackRenderer> {
    if (renderer) return Promise.resolve(renderer);
    if (!promise) {
      promise = load()
        .then((mod) => {
          renderer = mod.renderMarkdownFallback;
          for (const listener of listeners) listener();
          return renderer;
        })
        .catch((err) => {
          promise = null;
          throw err;
        });
    }
    return promise;
  }

  function trigger(): void {
    if (renderer || promise) return;
    void preload().catch(() => {});
  }

  function useFallback(enabled: boolean): FallbackRenderer | null {
    const loaded = useSyncExternalStore(
      enabled ? subscribe : noopSubscribe,
      enabled ? read : readNullFallback,
      enabled ? read : readNullFallback,
    );
    useEffect(() => {
      if (!enabled || loaded) return;
      trigger();
      if (typeof window === "undefined") return;
      const retry = () => {
        if (!renderer) trigger();
      };
      window.addEventListener("online", retry);
      return () => window.removeEventListener("online", retry);
    }, [enabled, loaded]);
    return enabled ? loaded : null;
  }

  return { preload, useFallback };
}

const defaultMarkdownFallback = createMarkdownFallbackLoader();

/** Load the full react-markdown + remark-gfm fallback chunk on demand. */
export const preloadMarkdownFallback = defaultMarkdownFallback.preload;

export const useMarkdownFallback = defaultMarkdownFallback.useFallback;

export type { MarkdownComponents, RehypePlugins };

// ---------------------------------------------------------------------------
// Lazy rehype-highlight loader (shared singleton for both react-markdown and
// direct fenced-code highlighting without re-parsing surrounding prose).
// ---------------------------------------------------------------------------

interface HastText {
  type: "text";
  value: string;
}

interface HastElement {
  type: "element";
  tagName: string;
  properties?: { className?: string[] | string };
  children?: HastNode[];
}

type HastNode = HastText | HastElement;

interface HastRoot {
  type: "root";
  children: HastNode[];
}

type HighlightTransformer = (tree: HastRoot) => void;

let highlightTransformer: HighlightTransformer | null = null;
let highlightPlugins: NonNullable<MarkdownOptions["rehypePlugins"]> | null = null;
let highlightRequested = false;
const highlightListeners = new Set<() => void>();

function subscribeHighlight(onChange: () => void): () => void {
  highlightListeners.add(onChange);
  return () => {
    highlightListeners.delete(onChange);
  };
}

function readHighlightPlugins(): NonNullable<MarkdownOptions["rehypePlugins"]> {
  return highlightPlugins ?? NO_REHYPE_PLUGINS;
}

function readEmptyPlugins(): NonNullable<MarkdownOptions["rehypePlugins"]> {
  return NO_REHYPE_PLUGINS;
}

function readHighlightTransformer(): HighlightTransformer | null {
  return highlightTransformer;
}

function readNullTransformer(): HighlightTransformer | null {
  return null;
}

function startHighlightLoad(): void {
  if (highlightTransformer || highlightRequested) return;
  highlightRequested = true;
  import("rehype-highlight")
    .then((mod) => {
      const transformer = mod.default() as unknown as HighlightTransformer;
      highlightTransformer = transformer;
      const singletonHighlight = () => transformer;
      highlightPlugins = [
        singletonHighlight as NonNullable<MarkdownOptions["rehypePlugins"]>[number],
      ];
      for (const listener of highlightListeners) listener();
    })
    .catch(() => {
      // Soft-fail: code blocks stay readable, just uncoloured, and retry when back online.
      highlightRequested = false;
    });
}

export function useRehypePlugins(enabled: boolean) {
  const plugins = useSyncExternalStore(
    enabled ? subscribeHighlight : noopSubscribe,
    enabled ? readHighlightPlugins : readEmptyPlugins,
    readEmptyPlugins,
  );
  useEffect(() => {
    if (!enabled || highlightTransformer) return;
    startHighlightLoad();
    if (typeof window === "undefined") return;
    const retry = () => {
      if (!highlightTransformer) startHighlightLoad();
    };
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [enabled, plugins]);
  return enabled ? plugins : NO_REHYPE_PLUGINS;
}

const MAX_HIGHLIGHT_CACHE = 250;
const highlightedCodeCache = new Map<string, { className: string; nodes: React.ReactNode }>();

function hastToReact(nodes: HastNode[] | undefined, prefix = ""): React.ReactNode {
  if (!nodes || nodes.length === 0) return null;
  if (nodes.length === 1 && nodes[0]!.type === "text") return nodes[0]!.value;
  const out: React.ReactNode[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (node.type === "text") {
      out.push(node.value);
    } else if (node.type === "element") {
      const rawClass = node.properties?.className;
      const className = Array.isArray(rawClass)
        ? rawClass.join(" ")
        : typeof rawClass === "string"
          ? rawClass
          : undefined;
      out.push(
        React.createElement(
          node.tagName,
          className ? { key: `${prefix}${i}`, className } : { key: `${prefix}${i}` },
          hastToReact(node.children, `${prefix}${i}.`),
        ),
      );
    }
  }
  return out;
}

/**
 * Highlight one fenced code block directly using the shared `rehype-highlight`
 * transformer, avoiding any re-parse of surrounding markdown prose and
 * deferring the grammar bundle until after first paint.
 */
export function useHighlightedCode(
  language: string | undefined,
  source: string,
  enabled: boolean,
): { className: string; nodes: React.ReactNode } | null {
  const active = enabled && Boolean(language);
  const transformer = useSyncExternalStore(
    active ? subscribeHighlight : noopSubscribe,
    active ? readHighlightTransformer : readNullTransformer,
    readNullTransformer,
  );
  useEffect(() => {
    if (!active || transformer) return;
    // Wait until after the first paint commits before downloading highlight grammars.
    let cancelled = false;
    let raf1 = 0;
    let raf2 = 0;
    let idleId = 0;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (cancelled || highlightTransformer || highlightRequested) return;
      if (typeof requestIdleCallback === "function") {
        idleId = requestIdleCallback(() => startHighlightLoad(), { timeout: 500 });
      } else {
        timerId = setTimeout(() => startHighlightLoad(), 0);
      }
    };
    if (typeof requestAnimationFrame === "function") {
      raf1 = requestAnimationFrame(() => {
        if (cancelled) return;
        raf2 = requestAnimationFrame(schedule);
      });
    } else {
      schedule();
    }
    const retry = () => {
      if (!highlightTransformer) startHighlightLoad();
    };
    if (typeof window !== "undefined") window.addEventListener("online", retry);
    return () => {
      cancelled = true;
      if (raf1) cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
      if (idleId && typeof cancelIdleCallback === "function") cancelIdleCallback(idleId);
      if (timerId !== undefined) clearTimeout(timerId);
      if (typeof window !== "undefined") window.removeEventListener("online", retry);
    };
  }, [active, transformer]);

  if (!active || !transformer || !language) return null;

  const cacheKey = `${language}\0${source}`;
  const cached = highlightedCodeCache.get(cacheKey);
  if (cached) return cached;

  const codeNode: HastElement = {
    type: "element",
    tagName: "code",
    properties: { className: [`language-${language}`] },
    children: [{ type: "text", value: `${source}\n` }],
  };
  const root: HastRoot = {
    type: "root",
    children: [{ type: "element", tagName: "pre", properties: {}, children: [codeNode] }],
  };
  try {
    transformer(root);
  } catch {
    return null;
  }
  const rawClass = codeNode.properties?.className;
  const className = Array.isArray(rawClass)
    ? rawClass.join(" ")
    : typeof rawClass === "string"
      ? rawClass
      : `language-${language}`;
  if (!className.includes("hljs")) return null;
  const result = { className, nodes: hastToReact(codeNode.children) };
  if (highlightedCodeCache.size >= MAX_HIGHLIGHT_CACHE) {
    const oldest = highlightedCodeCache.keys().next().value;
    if (oldest !== undefined) highlightedCodeCache.delete(oldest);
  }
  highlightedCodeCache.set(cacheKey, result);
  return result;
}
