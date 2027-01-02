import { useBrainUiRoot } from "../../root-context.js";
import { useContext, useEffect, useRef, useState } from "react";
import { IconButton } from "@schlessera/brain-ui-kit";
import { Code, ChartNetwork, Expand } from "../icons.js";
import { peekMermaidSvg, renderMermaidSvg } from "../../lib/mermaid.js";
import type { MermaidTheme } from "../../lib/mermaid-theme.js";
import { useColorScheme } from "../../hooks/use-color-scheme.js";
import { ShareMenu } from "../share/share-menu.js";
import { CopyButton } from "./copy-button.js";
import { buildDiagramShareOptions } from "./mermaid-share.js";
import { MarkdownStreaming } from "./markdown-streaming.js";
import { MermaidViewer } from "./mermaid-viewer.js";

/**
 * A ```mermaid fence, rendered as a diagram.
 *
 * Streaming-safe by construction: while the fence is still arriving (or the
 * source is invalid) the raw source shows as an ordinary code block; each
 * debounced parse that succeeds swaps in the fresh SVG, and a parse that
 * fails keeps the last good diagram instead of flashing an error. Renders
 * are cached module-wide, so the per-token re-render of a streaming message
 * costs a cache lookup, not a mermaid parse.
 *
 * The diagram is drawn for the scheme the page is in — mermaid's variables
 * are literal colours, so a theme switch is a re-render (cached per scheme),
 * not a stylesheet change.
 */
export function MermaidBlock({ source, theme }: { source: string; theme?: MermaidTheme }) {
  const root = useBrainUiRoot();
  const screenScheme = useColorScheme();
  const scheme = theme ?? screenScheme;
  // A share block requests paper even on screen. Only the paper effect may
  // produce that SVG, and it must always belong to this exact source.
  const share = scheme === "print";
  const [svg, setSvg] = useState<string | null>(null);
  const streaming = useContext(MarkdownStreaming);
  const [paper, setPaper] = useState<{ source: string; svg: string } | null>(null);
  const printSvg = paper?.source === source ? paper.svg : peekMermaidSvg(source, "print");
  const [showSource, setShowSource] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const latest = useRef(0);
  const lastAttempt = useRef(0);

  const cachedSvg = share ? null : peekMermaidSvg(source, scheme);
  if (cachedSvg && cachedSvg !== svg) {
    setSvg(cachedSvg);
  }
  const displayedSvg = share ? printSvg : (cachedSvg ?? svg);

  useEffect(() => {
    const id = ++latest.current;
    if (scheme === "print" || peekMermaidSvg(source, scheme)) {
      return;
    }
    // Debounce with a throttle floor: a pure debounce would starve during a
    // continuous stream of WS deltas and only render once the stream pauses.
    // Attempting at least every 400ms lets the diagram grow mid-stream while
    // still coalescing per-token churn.
    const wait = Date.now() - lastAttempt.current > 400 ? 0 : 150;
    const t = setTimeout(() => {
      lastAttempt.current = Date.now();
      void renderMermaidSvg(source, scheme).then((result) => {
        if (latest.current !== id || !result) return;
        setSvg(result);
      });
    }, wait);
    return () => clearTimeout(t);
  }, [source, scheme]);

  // Printing cannot wait for beforeprint. Until the current source has a
  // paper rendering, print its code rather than the last good screen diagram.
  useEffect(() => {
    if (streaming || printSvg) return;
    const controller = new AbortController();
    const { signal } = controller;
    const prepare = async () => {
      const result = await renderMermaidSvg(source, "print");
      if (!signal.aborted && result) setPaper({ source, svg: result });
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (typeof globalThis.scheduler?.postTask === "function") {
      void globalThis.scheduler.postTask(prepare, { priority: "background", signal }).catch(() => {
        if (!signal.aborted) timer = setTimeout(prepare, 250);
      });
    } else {
      timer = setTimeout(prepare, 250);
    }
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [source, streaming, printSvg]);

  const diagramReady = displayedSvg !== null;
  const showDiagram = diagramReady && !showSource;

  return (
    // No `overflow-hidden` here: the share menu drops out of the toolbar and a
    // clipping ancestor would cut off its lower entries on a short diagram.
    // Children carry their own padding, so nothing bleeds past the radius.
    <div className="group relative my-3 rounded-lg border border-border bg-surface">
      {showDiagram ? (
        <div
          data-mermaid-print={share ? "" : undefined}
          className={`cursor-zoom-in overflow-x-auto p-4 ${share ? "" : "print:hidden"} [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full`}
          // The whole diagram is the affordance: a phone-sized flowchart is
          // unreadable in place, and the hover toolbar is pointer-only.
          onClick={() => setZoomed(true)}
          dangerouslySetInnerHTML={{ __html: displayedSvg ?? "" }}
        />
      ) : (
        <pre
          data-theme={share ? "print" : undefined}
          className={`overflow-x-auto p-4 font-[family-name:var(--font-mono)] text-[13px] leading-relaxed ${share ? "whitespace-pre-wrap break-words bg-surface text-foreground" : "print:hidden"}`}
        >
          <code>{source}</code>
        </pre>
      )}
      {!share &&
        (!showSource && printSvg ? (
          <div
            data-mermaid-print=""
            className="hidden p-4 print:block [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full"
            dangerouslySetInnerHTML={{ __html: printSvg }}
          />
        ) : (
          <pre
            data-theme="print"
            className="hidden print:block whitespace-pre-wrap break-words bg-surface text-foreground p-4 font-[family-name:var(--font-mono)] text-[13px] leading-relaxed"
          >
            <code>{source}</code>
          </pre>
        ))}
      <div className="print:hidden absolute right-2 top-2 flex items-center gap-1 opacity-0 transition-all focus-within:opacity-100 group-hover:opacity-100">
        {showDiagram && (
          <IconButton
            size="sm"
            tone="overlay"
            name="Open diagram"
            glyph={<Expand />}
            onClick={() => setZoomed(true)}
          />
        )}
        {diagramReady && (
          <ShareMenu
            options={buildDiagramShareOptions(root, source)}
            title="Share diagram"
            renderTrigger={({ onClick, busy, icon }) => (
              <IconButton
                size="sm"
                tone="overlay"
                name="Share diagram"
                glyph={icon}
                haspopup="menu"
                onClick={onClick}
                disabled={busy}
              />
            )}
          />
        )}
        {diagramReady && (
          <IconButton
            size="sm"
            tone="overlay"
            name={showDiagram ? "Show source" : "Show diagram"}
            onClick={() => setShowSource((s) => !s)}
            glyph={showDiagram ? <Code /> : <ChartNetwork />}
          />
        )}
        <CopyButton getText={() => source} size="sm" tone="overlay" />
      </div>
      {zoomed && displayedSvg && (
        <MermaidViewer svg={displayedSvg} source={source} onClose={() => setZoomed(false)} />
      )}
    </div>
  );
}
