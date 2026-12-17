import { Suspense, type ReactNode } from "react";
import { useBrainUiRoot } from "../../root-context.js";
import { useUIStore } from "../../stores/ui-store.js";
import type { ActiveView } from "../../stores/ui-state.js";
import { lazyChunk } from "../../lib/lazy-chunk.js";
import { ErrorBoundary } from "./error-boundary.js";

const LazyPageFallback = lazyChunk(() =>
  import("./page-boundary-fallback.js").then((m) => ({ default: m.PageFallback })),
);

/** The visible name of each page (the activity view is labelled Actions, D52). */
const PAGE_NAMES: Record<ActiveView, string> = {
  chat: "Chat",
  graph: "Graph",
  activity: "Actions",
};

/** Component names from a React component stack: identifiers only, never paths or URLs. */
export function componentNames(stack: string | null | undefined, limit = 12): string[] {
  if (!stack) return [];
  const names: string[] = [];
  for (const line of stack.split("\n")) {
    const match = /^\s*(?:at\s+)?([A-Za-z_$][\w$]*)/.exec(line.replace(/^\s*in\s+/, ""));
    if (match && match[1] !== "at" && !names.includes(match[1]!)) names.push(match[1]!);
    if (names.length >= limit) break;
  }
  return names;
}

interface PageBoundaryProps {
  children: ReactNode;
  /** Test hook: observe a reload without navigating. */
  reload?: () => void;
}

/**
 * The boundary inside `AppShell`'s `<main>` (#1377). A page that throws, or a
 * lazy chunk a deploy has replaced, is answered in place of the page while
 * the rail, tab bar and dialogs stay usable. Changing the view or the root
 * (an account switch) resets it.
 */
export function PageBoundary({ children, reload }: PageBoundaryProps) {
  const root = useBrainUiRoot();
  const view = useUIStore((s) => s.activeView);
  return (
    <ErrorBoundary
      resetKeys={[view, root]}
      onError={(error) =>
        console.error(`[boundary:page] The ${PAGE_NAMES[view]} page failed.`, error)
      }
      fallback={(state) => (
        <Suspense fallback={null}>
          <LazyPageFallback {...state} view={view} reload={reload} />
        </Suspense>
      )}
    >
      {children}
    </ErrorBoundary>
  );
}
