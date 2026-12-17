import { registerDom, unregisterDom } from "./dom.js";
registerDom();

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { Component, Suspense, useRef, useState, type ReactNode } from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import {
  eagerLazyChunk,
  isStaleChunk,
  lazyChunk,
  StaleChunkError,
} from "../../src/lib/lazy-chunk.js";
import { PageBoundary } from "../../src/components/layout/page-boundary.js";
import { SubagentView } from "../../src/components/chat/subagent-view.js";
import { ToolCallEntry } from "../../src/components/chat/tool-call-entry.js";
import { LAZY_CHAT_SLOTS } from "../../src/components/chat/chat-slots-lazy.js";
import { loadHeavyRenderers } from "../../src/components/chat/renderers/heavy-loader.js";
import { BrainMarkdownView } from "../../src/components/chat/brain-markdown-view.js";
import { useNow } from "../../src/hooks/use-now.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import type { ToolCall } from "../../src/stores/chat-store.js";

afterEach(cleanup);
afterAll(unregisterDom);

class CatchBoundary extends Component<
  { onError: (error: unknown) => void; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    this.props.onError(error);
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

describe("eagerLazyChunk", () => {
  test("loads without Suspense, deduplicates preload, and renders resolved component", async () => {
    let calls = 0;
    let resolveLoad!: (mod: { default: (p: { label: string }) => ReactNode }) => void;
    const Lazy = eagerLazyChunk<(p: { label: string }) => ReactNode>(
      () => {
        calls++;
        return new Promise((resolve) => {
          resolveLoad = resolve;
        });
      },
      () => <span data-pending="">loading</span>,
    );

    Lazy.preload();
    Lazy.preload();
    expect(calls).toBe(1);

    const view = render(<Lazy label="Ithaca" />);
    expect(view.container.querySelector("[data-pending]")).not.toBeNull();
    expect(calls).toBe(1);

    await act(async () => {
      resolveLoad({ default: ({ label }) => <div data-loaded="">{label}</div> });
      await Promise.resolve();
    });
    expect(view.container.querySelector("[data-loaded]")?.textContent).toBe("Ithaca");
    view.unmount();

    // Subsequent mounts render synchronously once loaded.
    const second = render(<Lazy label="Ogygia" />);
    expect(second.container.querySelector("[data-loaded]")?.textContent).toBe("Ogygia");
    second.unmount();
  });

  test("wraps rejected dynamic imports in StaleChunkError", async () => {
    let caught: unknown;
    const Lazy = eagerLazyChunk(() =>
      Promise.reject(new TypeError("Failed to fetch dynamically imported module")),
    );
    const view = render(
      <CatchBoundary onError={(err) => (caught = err)}>
        <Lazy />
      </CatchBoundary>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(caught).toBeInstanceOf(StaleChunkError);
    expect(isStaleChunk(caught)).toBe(true);
    view.unmount();
  });

  test("preserves loaded component state across parent re-renders without remounting", async () => {
    let mounts = 0;
    let resolveLoad!: (mod: { default: (p: { label: string }) => ReactNode }) => void;
    const Lazy = eagerLazyChunk<(p: { label: string }) => ReactNode>(() => {
      return new Promise((resolve) => {
        resolveLoad = resolve;
      });
    });

    function StatefulChild({ label }: { label: string }) {
      const [count, setCount] = useState(() => {
        mounts++;
        return 0;
      });
      return (
        <button data-child="" type="button" onClick={() => setCount((c) => c + 1)}>
          {label}:{count}
        </button>
      );
    }

    const view = render(<Lazy label="first" />);
    await act(async () => {
      resolveLoad({ default: StatefulChild });
      await Promise.resolve();
    });

    const btn = view.container.querySelector("[data-child]") as HTMLButtonElement;
    expect(btn.textContent).toBe("first:0");
    expect(mounts).toBe(1);

    fireEvent.click(btn);
    expect(btn.textContent).toBe("first:1");

    // Re-rendering the parent after load must update props in place without remounting.
    view.rerender(<Lazy label="second" />);
    const after = view.container.querySelector("[data-child]") as HTMLButtonElement;
    expect(after).toBe(btn);
    expect(after.textContent).toBe("second:1");
    expect(mounts).toBe(1);
    view.unmount();
  });

  test("PageBoundary renders StaleChunkFallback synchronously without lazy-loading its fallback", () => {
    const root = createBrainUiRoot();
    const prevError = console.error;
    console.error = () => {};
    let reloaded = false;
    function BrokenPage(): ReactNode {
      throw new StaleChunkError(new TypeError("Failed to fetch dynamically imported module"));
    }
    try {
      const view = render(
        <BrainUiProvider root={root}>
          <PageBoundary reload={() => (reloaded = true)}>
            <BrokenPage />
          </PageBoundary>
        </BrainUiProvider>,
      );
      // Fallback must render immediately on the first synchronous commit without Suspense.
      expect(view.container.querySelector("[data-page-fallback]")).not.toBeNull();
      expect(view.container.textContent).toContain("A new version is ready");
      expect(reloaded).toBe(true);
      view.unmount();
    } finally {
      console.error = prevError;
      root.dispose();
    }
  });

  test("SubagentView focuses BackButton once lazy Suspense resolves without needing spanId to change", async () => {
    const root = createBrainUiRoot();
    let resolveView!: (mod: { default: typeof SubagentView }) => void;
    const LazySub = lazyChunk<typeof SubagentView>(
      () =>
        new Promise((resolve) => {
          resolveView = resolve;
        }),
    );
    let capturedBack: HTMLButtonElement | null = null;
    function Host() {
      const backRef = useRef<HTMLButtonElement>(null);
      return (
        <BrainUiProvider root={root}>
          <Suspense fallback={null}>
            <LazySub
              spanId="span-1"
              backRef={(el) => {
                backRef.current = el;
                capturedBack = el;
              }}
            />
          </Suspense>
        </BrainUiProvider>
      );
    }
    try {
      const view = render(<Host />);
      expect(capturedBack).toBeNull();
      await act(async () => {
        resolveView({ default: SubagentView });
        await Promise.resolve();
      });
      expect(capturedBack).not.toBeNull();
      expect(document.activeElement).toBe(capturedBack);
      view.unmount();
    } finally {
      root.dispose();
    }
  });

  test("ToolCallEntry fails closed on Gmail/Calendar rows, surfaces an error + Retry on chunk failure, and recovers on retry", async () => {
    const root = createBrainUiRoot();
    const prevError = console.error;
    console.error = () => {};
    // Fresh root has only core renderers; heavy Gmail/Calendar packs are absent.
    const gmailCall: ToolCall = {
      id: "t-gmail-1",
      name: "brain_google_gmail_read",
      input: { id: "m1" },
      inputJson: '{"id":"m1"}',
      output: "raw-sender-secret \u202e notes/private.md",
      status: "complete",
    };
    const apifyCall: ToolCall = {
      id: "t-apify-1",
      name: "Apify Actor run",
      input: { query: "notes/untrusted-link.md" },
      inputJson: '{"query":"notes/untrusted-link.md"}',
      status: "approved",
    };
    try {
      // Settled output-less heavy rows (e.g. Apify approval) must fail closed on Input too.
      const apifyView = render(
        <BrainUiProvider root={root}>
          <ToolCallEntry
            toolCall={apifyCall}
            backendId="pi"
            onApproval={() => {}}
            slots={LAZY_CHAT_SLOTS}
            rendererRev={0}
          />
        </BrainUiProvider>,
      );
      fireEvent.click(apifyView.container.querySelector("button") as HTMLButtonElement);
      expect(apifyView.container.textContent).not.toContain("notes/untrusted-link.md");
      expect(apifyView.container.textContent).toContain("Loading tool view");
      await act(async () => {
        apifyView.unmount();
      });

      const view = render(
        <BrainUiProvider root={root}>
          <ToolCallEntry
            toolCall={gmailCall}
            backendId="pi"
            onApproval={() => {}}
            slots={LAZY_CHAT_SLOTS}
            rendererRev={0}
          />
        </BrainUiProvider>,
      );
      const toggle = view.container.querySelector("button") as HTMLButtonElement;
      fireEvent.click(toggle);
      // Must fail closed: never render raw output or expose a Copy output button before heavy packs register.
      expect(view.container.textContent).not.toContain("raw-sender-secret");
      expect(view.container.textContent).not.toContain("notes/private.md");
      expect(view.container.querySelector('button[aria-label="Copy output"]')).toBeNull();
      expect(view.container.textContent).toContain("Loading tool view");

      // Simulate a chunk load rejection: still fails closed, surfaces alert + Retry button.
      await act(async () => {
        await loadHeavyRenderers(root.renderers, () =>
          Promise.reject(new TypeError("Failed to fetch heavy chunk")),
        );
      });
      expect(view.container.querySelector('[role="alert"]')?.textContent).toContain(
        "Couldn’t load this tool view.",
      );
      expect(view.container.textContent).not.toContain("raw-sender-secret");
      expect(view.container.querySelector('button[aria-label="Copy output"]')).toBeNull();

      // Clicking Retry loads the heavy pack, registers Gmail, and renders safe visible-invisibles fallback.
      const retryBtn = Array.from(view.container.querySelectorAll('[role="button"], button')).find(
        (b) => b.textContent?.trim() === "Retry",
      );
      expect(retryBtn).toBeDefined();
      await act(async () => {
        fireEvent.click(retryBtn!);
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(view.container.querySelector('[role="alert"]')).toBeNull();
      expect(view.container.textContent).toContain("U+202E");
      expect(view.container.querySelector('button[aria-label="Copy output"]')).not.toBeNull();
      await act(async () => {
        view.unmount();
      });
    } finally {
      console.error = prevError;
      root.dispose();
    }
  });

  test("BrainMarkdownView keeps split blocks mounted without remounting when streaming finishes", async () => {
    const root = createBrainUiRoot();
    const content = "First paragraph.\n\nSecond paragraph.\n\nThird paragraph.";
    try {
      const view = render(
        <BrainUiProvider root={root}>
          <BrainMarkdownView content={content} streaming />
        </BrainUiProvider>,
      );
      const before = Array.from(view.container.querySelectorAll("p"));
      expect(before.length).toBe(3);

      await act(async () => {
        view.rerender(
          <BrainUiProvider root={root}>
            <BrainMarkdownView content={content} streaming={false} />
          </BrainUiProvider>,
        );
      });
      const after = Array.from(view.container.querySelectorAll("p"));
      expect(after.length).toBe(3);
      expect(after[0]).toBe(before[0]);
      expect(after[1]).toBe(before[1]);
      expect(after[2]).toBe(before[2]);
      await act(async () => {
        view.unmount();
      });
    } finally {
      root.dispose();
    }
  });

  test("failed speculative preload does not poison later mount retry", async () => {
    let attempts = 0;
    const Lazy = eagerLazyChunk<(p: { text: string }) => ReactNode>(async () => {
      attempts++;
      if (attempts === 1) throw new TypeError("offline during hover preload");
      return {
        default: ({ text }: { text: string }) => <span data-recovered="">{text}</span>,
      };
    });

    Lazy.preload();
    await new Promise((r) => setTimeout(r, 10));
    expect(attempts).toBe(1);

    const view = render(<Lazy text="back online" />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(attempts).toBe(2);
    expect(view.container.querySelector("[data-recovered]")?.textContent).toBe("back online");
    await act(async () => {
      view.unmount();
    });
  });

  test("preload settling between render and passive effect still renders via useSyncExternalStore", async () => {
    let resolveLoad!: (mod: { default: () => ReactNode }) => void;
    const Lazy = eagerLazyChunk(
      () =>
        new Promise<{ default: () => ReactNode }>((resolve) => {
          resolveLoad = resolve;
        }),
    );

    Lazy.preload();
    // Resolve synchronously inside a sibling layout/render microtask before passive useEffect runs.
    const view = render(<Lazy />);
    await act(async () => {
      resolveLoad({ default: () => <div data-settled="">ready</div> });
      await Promise.resolve();
    });
    expect(view.container.querySelector("[data-settled]")?.textContent).toBe("ready");
    await act(async () => {
      view.unmount();
    });
  });

  test("useNow refreshes immediately when resuming from a paused (intervalMs <= 0) cadence", async () => {
    function Clock({ intervalMs }: { intervalMs: number }) {
      const now = useNow(intervalMs);
      return <span data-now={String(now)} />;
    }

    const view = render(<Clock intervalMs={0} />);
    const initial = Number(view.container.querySelector("[data-now]")?.getAttribute("data-now"));
    await new Promise((r) => setTimeout(r, 25));

    await act(async () => {
      view.rerender(<Clock intervalMs={30_000} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    const resumed = Number(view.container.querySelector("[data-now]")?.getAttribute("data-now"));
    expect(resumed).toBeGreaterThan(initial);
    await act(async () => {
      view.unmount();
    });
  });
});
