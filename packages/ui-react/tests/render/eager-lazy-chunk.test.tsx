import { registerDom, unregisterDom } from "./dom.js";
registerDom();

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { Component, StrictMode, useEffect, useRef, useState, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import type { ShowBlockPayload } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { MessageBlock, VoiceProvidersResponse } from "@schlessera/brain-ui-sdk/protocol";
import {
  eagerLazyChunk,
  isStaleChunk,
  RELOAD_MARKER_KEY,
  StaleChunkError,
} from "../../src/lib/lazy-chunk.js";
import { PageBoundary } from "../../src/components/layout/page-boundary.js";
import { SubagentView } from "../../src/components/chat/subagent-view.js";
import { ToolCallEntry } from "../../src/components/chat/tool-call-entry.js";
import { LAZY_CHAT_SLOTS } from "../../src/components/chat/chat-slots-lazy.js";
import { LazyDeliveredExchangeInner } from "../../src/components/chat/delivered-exchange-lazy.js";
import { Composer } from "../../src/components/chat/composer.js";
import {
  ChatProfileSlotProvider,
  type ChatProfileSlot,
} from "../../src/components/chat/chat-policy-state.js";
import { runStats } from "../../src/components/chat/use-chat-commands.js";
import {
  loadHeavyRenderers,
  resetHeavyRenderers,
} from "../../src/components/chat/renderers/heavy-loader.js";
import { Placeholder } from "@schlessera/brain-ui-kit";
import { BrainMarkdownView } from "../../src/components/chat/brain-markdown-view.js";
import { MarkdownContentView } from "../../src/components/chat/markdown-content-view.js";
import {
  useStorageGuidance,
  watchStorageGuidance,
} from "../../src/components/settings/storage/use-storage-guidance.js";
import { useDictationCore } from "../../src/voice/use-dictation-core.js";
import { acknowledge } from "../../src/voice/dictation-providers.js";
import { DraftIndicator } from "../../src/components/chat/draft-indicator.js";
import { createGoogleUnknownChangesPanel } from "../../src/components/chat/google-unknown-changes.js";
import { createGoogleUnknownChangesInner } from "../../src/components/chat/google-unknown-changes-inner.js";
import { TurnJournal } from "../../src/components/chat/turn-journal.js";
import { DesktopPaletteBody } from "../../src/components/layout/desktop-palette-body.js";
import { createLazyDesktopPalette } from "../../src/components/layout/desktop-palette-lazy.js";
import { LazyChunkBoundary } from "../../src/components/layout/lazy-chunk-boundary.js";
import { PolicyProposalReview } from "../../src/components/settings/policy-proposal-review.js";
import { createMarkdownFallbackLoader } from "../../src/components/chat/use-markdown-highlight.js";
import { useNow } from "../../src/hooks/use-now.js";
import { useNotificationZoneRefresh } from "../../src/hooks/use-notification-zone.js";
import { formatRelativeTime } from "../../src/lib/format-time.js";
import { openApifySettings } from "../../src/lib/apify-focus.js";
import type { LocalWork } from "../../src/lib/local-work.js";
import { SettingsPanel } from "../../src/components/settings/settings-panel.js";
import { StorageTab } from "../../src/components/settings/storage-tab.js";
import { paneTime, storagePaneFixture } from "../fixtures/storage-pane.js";
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import { useUIStore } from "../../src/stores/ui-store.js";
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
      sessionStorage.removeItem(RELOAD_MARKER_KEY);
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
      sessionStorage.removeItem(RELOAD_MARKER_KEY);
      console.error = prevError;
      root.dispose();
    }
  });

  test("SubagentView focuses BackButton once lazy chunk resolves without needing spanId to change", async () => {
    const root = createBrainUiRoot();
    let resolveView!: (mod: { default: typeof SubagentView }) => void;
    const LazySub = eagerLazyChunk<typeof SubagentView>(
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
          <LazySub
            spanId="span-1"
            backRef={(el) => {
              backRef.current = el;
              capturedBack = el;
            }}
          />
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
    resetHeavyRenderers();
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

      // Browser `online` event automatically retries the heavy pack, registers Gmail, and renders safe visible-invisibles fallback.
      const retryBtn = Array.from(view.container.querySelectorAll('[role="button"], button')).find(
        (b) => b.textContent?.trim() === "Retry",
      );
      expect(retryBtn).toBeDefined();
      act(() => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(
        () => {
          expect(view.container.querySelector('[role="alert"]')).toBeNull();
          expect(view.container.textContent).toContain("U+202E");
          expect(view.container.querySelector('button[aria-label="Copy output"]')).not.toBeNull();
        },
        { timeout: 5_000 },
      );
      await act(async () => {
        view.unmount();
      });
    } finally {
      resetHeavyRenderers();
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

  test("TurnJournal preserves unconfirmed revert operation state across Disclosure collapse and reopen", async () => {
    const requests: Array<{ method: string; path: string; body?: unknown }> = [];
    let failRevertPost = true;
    let postedOpId: string | null = null;
    const root = createBrainUiRoot({
      storage: null,
      request: async (url, init) => {
        const path = new URL(String(url), "http://localhost/").pathname;
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ method, path, body });
        if (path.endsWith("/journal")) {
          return Response.json({
            sessionId: "s-1",
            turnId: "t-1",
            summary: {
              state: "complete",
              changedFiles: 1,
              keptFiles: 1,
              steeringFiles: 0,
              costUsd: 0.01,
              costIsEstimate: false,
              actor: "interactive",
              observedAt: 1_783_860_000_000,
            },
            changes: [
              {
                sequence: 1,
                path: "notes/voyage.md",
                class: "content",
                actor: "interactive",
                before: { bytes: 10, hash: "aaa", kind: "file" },
                after: { bytes: 20, hash: "bbb", kind: "file" },
              },
            ],
            missing: [],
          });
        }
        if (path.endsWith("/revert/plan")) {
          const parsedUrl = new URL(String(url), "http://localhost/");
          const action = parsedUrl.searchParams.get("action") ?? "revert";
          return Response.json({
            sessionId: "s-1",
            turnId: "t-1",
            action,
            paths: action === "revert" ? [{ path: "notes/voyage.md", state: "eligible" }] : [],
          });
        }
        if (method === "GET" && path.endsWith("/revert")) {
          return Response.json({ receipt: null });
        }
        if (method === "POST" && path.endsWith("/revert")) {
          postedOpId = (body as { id: string }).id;
          if (failRevertPost) {
            throw new TypeError("network drop during revert POST");
          }
        }
        if (method === "GET" && postedOpId && path.endsWith(`/revert/${postedOpId}`)) {
          return Response.json({
            id: postedOpId,
            sourceTurnId: "t-1",
            journalTurnId: `revert_${postedOpId}`,
            action: "revert",
            state: "complete",
            undoAvailable: false,
            paths: [{ path: "notes/voyage.md", state: "reverted" }],
            error: null,
          });
        }
        return Response.json({}, { status: 404 });
      },
    });
    try {
      const view = render(
        <BrainUiProvider root={root}>
          <TurnJournal
            sessionId="s-1"
            turnId="t-1"
            summary={{
              state: "complete",
              changedFiles: 1,
              keptFiles: 1,
              steeringFiles: 0,
              costUsd: 0.01,
              costIsEstimate: false,
              actor: "interactive",
              observedAt: 1_783_860_000_000,
              profile: null,
              model: null,
              policyHash: null,
              sharedAttribution: false,
            }}
          />
        </BrainUiProvider>,
      );

      const summaryToggle = () =>
        view.container.querySelector<HTMLElement>(
          "[data-turn-journal] [role='button'][aria-expanded]",
        )!;
      // Open disclosure
      fireEvent.click(summaryToggle());
      const reviewBtn = await waitFor(
        () => {
          const btn = view.container.querySelector<HTMLElement>(
            "[data-revert-review] button, [data-revert-review] [role='button']",
          );
          expect(btn).not.toBeNull();
          return btn!;
        },
        { timeout: 5_000 },
      );

      // Open whole-turn revert review and trigger a lost POST (outcome unknown)
      fireEvent.click(reviewBtn);
      const confirmBtn = await waitFor(
        () => {
          const btn = Array.from(
            document.querySelectorAll<HTMLElement>("button, [role='button']"),
          ).find((el) => el.textContent?.trim() === "Revert 1 file");
          expect(btn).toBeDefined();
          return btn!;
        },
        { timeout: 5_000 },
      );
      fireEvent.click(confirmBtn);
      await waitFor(
        () => {
          expect(view.container.querySelector("[data-revert-receipt='unknown']")).not.toBeNull();
          expect(postedOpId).not.toBeNull();
        },
        { timeout: 5_000 },
      );

      // Collapse and reopen Disclosure: unconfirmed operation state must survive.
      fireEvent.click(summaryToggle());
      await waitFor(() => expect(view.container.querySelector("[data-revert-receipt]")).toBeNull());

      fireEvent.click(summaryToggle());
      const checkBtn = await waitFor(
        () => {
          expect(view.container.querySelector("[data-revert-receipt='unknown']")).not.toBeNull();
          const reviewAfter = view.container.querySelector<HTMLElement>(
            "[data-revert-review] button, [data-revert-review] [role='button']",
          )!;
          expect(reviewAfter.hasAttribute("disabled")).toBe(true);
          const btn = Array.from(
            view.container.querySelectorAll<HTMLElement>("button, [role='button']"),
          ).find((el) => el.textContent?.trim() === "Check again");
          expect(btn).toBeDefined();
          return btn!;
        },
        { timeout: 5_000 },
      );

      // Check again polls the original operation ID and settles without a duplicate POST.
      failRevertPost = false;
      fireEvent.click(checkBtn);
      await waitFor(
        () => {
          expect(view.container.querySelector("[data-revert-receipt='complete']")).not.toBeNull();
        },
        { timeout: 5_000 },
      );
      expect(
        requests.filter((r) => r.method === "POST" && r.path.endsWith("/revert")),
      ).toHaveLength(1);
      expect(
        requests.some((r) => r.method === "GET" && r.path.endsWith(`/revert/${postedOpId}`)),
      ).toBe(true);

      await act(async () => {
        view.unmount();
      });
    } finally {
      root.dispose();
    }
  });

  test("PolicyProposalReview autoFocus moves focus after async eagerLazyChunk load", async () => {
    let resolveLoad!: (mod: { default: typeof PolicyProposalReview }) => void;
    const LazyReview = eagerLazyChunk<typeof PolicyProposalReview>(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const view = render(
      <LazyReview
        marker="google"
        autoFocus
        review={{
          requestId: "google-async-1",
          turnId: "settings-google-1",
          path: "context/policies/governance.md",
          state: "pending",
          rationale: "Set Gmail reads to Allow.",
          baseHash: "a".repeat(64),
          proposedHash: "b".repeat(64),
          frontmatterDiff: "+ read: allow",
          bodyChanged: false,
          bodyDiff: "",
          sections: ["google.modes.read"],
          message: "Policy pending.",
          warnings: [],
        }}
        deciding={false}
        onApprove={() => {}}
        onDecline={() => {}}
      />,
    );
    expect(view.container.querySelector("[data-google-review]")).toBeNull();
    await act(async () => {
      resolveLoad({ default: PolicyProposalReview });
      await Promise.resolve();
    });
    const reviewEl = view.container.querySelector("[data-google-review]");
    expect(reviewEl).not.toBeNull();
    expect(document.activeElement).toBe(reviewEl);
    await act(async () => {
      view.unmount();
    });
  });

  test("LazyDesktopPalette recovers cleanly on reopen after an offline chunk load failure", async () => {
    const root = createBrainUiRoot({ storage: null });
    const prevError = console.error;
    console.error = () => {};
    const prevOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
    let attempts = 0;
    const TestPalette = createLazyDesktopPalette(async () => {
      attempts++;
      if (attempts === 1) {
        throw new TypeError("Failed to fetch dynamically imported module");
      }
      return {
        default: ({ open }: { open: boolean }) =>
          open ? <div data-palette-recovered="">Command palette ready</div> : null,
      };
    });
    try {
      Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
      const view = render(
        <BrainUiProvider root={root}>
          <TestPalette />
        </BrainUiProvider>,
      );

      // First open while offline fails and shows offline guidance.
      act(() => {
        root.stores.ui.getState().setPaletteOpen(true);
      });
      await waitFor(
        () => {
          expect(attempts).toBe(1);
          expect(document.body.textContent).toContain("You're offline");
        },
        { timeout: 5_000 },
      );
      expect(document.body.textContent).not.toContain("A new version is ready");

      // Closing the offline overlay must not re-throw or immediately re-fetch while closed.
      const closeBtn = Array.from(
        document.querySelectorAll<HTMLElement>("[role='button'], button"),
      ).find((el) => el.textContent?.trim() === "Close")!;
      expect(closeBtn).toBeDefined();
      fireEvent.click(closeBtn);
      await waitFor(() => expect(root.stores.ui.getState().paletteOpen).toBe(false));
      expect(attempts).toBe(1);

      // Going back online and reopening retries the import and loads cleanly without reload.
      Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
      act(() => {
        root.stores.ui.getState().setPaletteOpen(true);
      });
      await waitFor(
        () => {
          expect(attempts).toBe(2);
          expect(view.container.querySelector("[data-palette-recovered]")?.textContent).toBe(
            "Command palette ready",
          );
        },
        { timeout: 5_000 },
      );
      expect(document.body.textContent).not.toContain("A new version is ready");

      await act(async () => {
        view.unmount();
      });
    } finally {
      if (prevOnLine) {
        Object.defineProperty(navigator, "onLine", prevOnLine);
      } else {
        delete (navigator as unknown as Record<string, unknown>).onLine;
      }
      console.error = prevError;
      root.dispose();
    }
  });

  test("LazyDesktopPalette clears a programmatic open below 480 without waiting for its chunk", async () => {
    const root = createBrainUiRoot({ storage: null });
    const previous = Object.getOwnPropertyDescriptor(window, "matchMedia");
    const real = window.matchMedia.bind(window);
    let loads = 0;
    // A chunk that has not arrived: only the shell can enforce the phone guard.
    const TestPalette = createLazyDesktopPalette(() => {
      loads++;
      return new Promise(() => {});
    });
    try {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: (query: string) =>
          query === "(min-width: 480px)"
            ? Object.assign(real(query), { matches: false })
            : real(query),
      });
      const view = render(
        <BrainUiProvider root={root}>
          <TestPalette />
        </BrainUiProvider>,
      );
      act(() => {
        root.stores.ui.getState().setPaletteOpen(true);
      });
      await waitFor(() => expect(root.stores.ui.getState().paletteOpen).toBe(false));
      expect(loads, "no palette chunk is fetched for a phone").toBe(0);
      expect(view.container.querySelector("[role='dialog']")).toBeNull();
      await act(async () => {
        view.unmount();
      });
    } finally {
      if (previous) Object.defineProperty(window, "matchMedia", previous);
      else delete (window as unknown as Record<string, unknown>).matchMedia;
      root.dispose();
    }
  });

  test("LazyDesktopPalette forgets text typed into a palette that closed before its chunk arrived (#6599)", async () => {
    const root = createBrainUiRoot({ storage: null });
    let arrive!: () => void;
    const TestPalette = createLazyDesktopPalette(
      () =>
        new Promise((resolve) => {
          arrive = () => resolve({ default: DesktopPaletteBody });
        }),
    );
    const field = () => document.querySelector<HTMLInputElement>("dialog input");
    const setOpen = (open: boolean) => act(() => root.stores.ui.getState().setPaletteOpen(open));
    try {
      const view = render(
        <BrainUiProvider root={root}>
          <TestPalette />
        </BrainUiProvider>,
      );
      setOpen(true);
      // React's input polyfill reads a change through the focused field's key events (dom.ts).
      field()!.focus();
      fireEvent.input(field()!, { target: { value: "Graph" } });
      fireEvent.keyUp(field()!);
      // The attribute is React's copy: the property holds the text even if React missed it.
      expect(field()!.getAttribute("value"), "the text is kept while the chunk loads").toBe(
        "Graph",
      );
      setOpen(false);
      await act(async () => {
        arrive();
        await Promise.resolve();
      });
      expect(field(), "an arriving chunk does not open a closed palette").toBeNull();
      setOpen(true);
      expect(document.querySelector("[data-palette]"), "the palette itself").not.toBeNull();
      expect(field()!.value).toBe("");
      await act(async () => {
        view.unmount();
      });
    } finally {
      root.dispose();
    }
  });

  test("DraftIndicator preserves multiline and NUL-containing refusal reasons in details facts", async () => {
    const root = createBrainUiRoot({ storage: null });
    const multilineReason = "Policy rejected draft.\nSecond line detail.\nFakeKey\0FakeValue";
    root.stores.drafts.setState({
      supported: true,
      drafts: {
        "d-1": {
          draftId: "d-1",
          sessionId: null,
          text: "Ship log",
          attachments: [],
          edit: 1,
          editedAt: 1_783_860_000_000,
          host: null,
          uploads: new Map(),
          failure: { kind: "refused", edit: 1, reason: multilineReason },
          savingSince: null,
          conflict: null,
          uncertain: false,
          bind: null,
        },
      },
    });
    try {
      const view = render(
        <BrainUiProvider root={root}>
          <DraftIndicator draftId="d-1" queued={[]} online />
        </BrainUiProvider>,
      );
      const trigger = view.container.querySelector<HTMLButtonElement>("button")!;
      expect(trigger).not.toBeNull();
      fireEvent.click(trigger);
      await act(async () => {
        await Promise.resolve();
      });
      const terms = Array.from(document.querySelectorAll("dt")).map((el) => el.textContent);
      const defs = Array.from(document.querySelectorAll("dd")).map((el) => el.textContent);
      expect(terms).toContain("Brain said");
      expect(terms).not.toContain("FakeKey");
      expect(defs.some((text) => text === multilineReason)).toBe(true);
      await act(async () => {
        view.unmount();
      });
    } finally {
      root.dispose();
    }
  });

  test("LazyChunkBoundary renders fail-closed alert on chunk failure and recovers on Retry and online event", async () => {
    const prevError = console.error;
    console.error = () => {};
    let attempts = 0;
    const LazyRecoverable = eagerLazyChunk(async () => {
      attempts++;
      if (attempts <= 2) throw new TypeError("Failed to fetch dynamically imported module");
      return {
        default: () => <div data-recovered-boundary="">Loaded after reconnect</div>,
      };
    });
    try {
      const view = render(
        <LazyChunkBoundary
          label="test-gate"
          message="Couldn’t load recovery controls. Retry when back online."
        >
          <LazyRecoverable />
        </LazyChunkBoundary>,
      );
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(attempts).toBe(1);
      const alert = view.container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain("Couldn’t load recovery controls.");

      // Manual Retry attempts again (2nd attempt still fails, keeping alert visible).
      const retryBtn = Array.from(
        view.container.querySelectorAll<HTMLElement>("button, [role='button']"),
      ).find((el) => el.textContent?.trim() === "Retry")!;
      expect(retryBtn).toBeDefined();
      await act(async () => {
        fireEvent.click(retryBtn);
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(attempts).toBe(2);
      expect(view.container.querySelector('[role="alert"]')).not.toBeNull();

      // Browser `online` event automatically resets the boundary and recovers cleanly.
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(attempts).toBe(3);
      expect(view.container.querySelector('[role="alert"]')).toBeNull();
      expect(view.container.querySelector("[data-recovered-boundary]")?.textContent).toBe(
        "Loaded after reconnect",
      );
      await act(async () => {
        view.unmount();
      });
    } finally {
      console.error = prevError;
    }
  });

  test("GoogleUnknownChangesPanel and inner Gmail view fail closed on chunk failure without hiding Calendar warnings", async () => {
    const prevError = console.error;
    console.error = () => {};
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        const path = new URL(String(url), "http://localhost/").pathname;
        if (path === "/api/google/status") {
          return Response.json({ account: { state: "available" } });
        }
        if (path.endsWith("/google/inverses")) {
          return Response.json({
            inverses: [],
            truncated: false,
            unknown: {
              count: 2,
              changes: [
                {
                  inverseId: "cal-1",
                  callId: "c-1",
                  turnId: "t-1",
                  operation: "calendar.event.create",
                  cause: "write",
                  expired: false,
                  messageIds: [],
                  draftIds: [],
                  unnamedDraft: false,
                  count: 1,
                },
                {
                  inverseId: "gmail-1",
                  callId: "c-2",
                  turnId: "t-1",
                  operation: "gmail.draft.send",
                  cause: "write",
                  expired: false,
                  messageIds: ["m-1"],
                  draftIds: [],
                  unnamedDraft: false,
                  count: 1,
                },
              ],
            },
          });
        }
        return Response.json({}, { status: 404 });
      },
    });
    let innerAttempts = 0;
    const TestInner = createGoogleUnknownChangesInner(async () => {
      innerAttempts++;
      if (innerAttempts === 1) throw new TypeError("Failed to fetch Gmail view chunk");
      return {
        default: ({ changes }) => (
          <div data-gmail-unknown-recovered="">Gmail unknown: {changes.length}</div>
        ),
      };
    });
    let outerAttempts = 0;
    const TestPanel = createGoogleUnknownChangesPanel(async () => {
      outerAttempts++;
      if (outerAttempts === 1) throw new TypeError("Failed to fetch unknown changes chunk");
      return { default: TestInner };
    });

    root.stores.chat.getState().setActiveSession("sess-g1");
    try {
      const view = render(
        <BrainUiProvider root={root}>
          <TestPanel />
        </BrainUiProvider>,
      );
      // Outer chunk failure must fail closed with a visible alert, never silently null.
      await waitFor(
        () => {
          expect(outerAttempts).toBe(1);
          expect(
            view.container.querySelector('[data-lazy-chunk-error="google-unknown-changes"]'),
          ).not.toBeNull();
          expect(view.container.textContent).toContain(
            "Couldn’t check for unconfirmed Google changes",
          );
        },
        { timeout: 5_000 },
      );

      // Reconnect (`online`) recovers outer chunk; inner Gmail chunk fails while Calendar stays visible.
      act(() => {
        window.dispatchEvent(new Event("online"));
      });
      const gmailAlert = await waitFor(
        () => {
          expect(outerAttempts).toBe(2);
          expect(innerAttempts).toBe(1);
          expect(view.container.querySelector("[data-calendar-unknown]")).not.toBeNull();
          const el = view.container.querySelector('[data-lazy-chunk-error="google-unknown-gmail"]');
          expect(el).not.toBeNull();
          expect(el?.textContent).toContain("1 Gmail change may have happened");
          return el!;
        },
        { timeout: 5_000 },
      );

      // Clicking Retry on the inner Gmail boundary recovers the Gmail view while keeping Calendar.
      const retryBtn = Array.from(
        gmailAlert.querySelectorAll<HTMLElement>("button, [role='button']"),
      ).find((el) => el.textContent?.trim() === "Retry")!;
      fireEvent.click(retryBtn);
      await waitFor(
        () => {
          expect(innerAttempts).toBe(2);
          expect(view.container.querySelector("[data-calendar-unknown]")).not.toBeNull();
          expect(view.container.querySelector("[data-gmail-unknown-recovered]")?.textContent).toBe(
            "Gmail unknown: 1",
          );
        },
        { timeout: 5_000 },
      );

      await act(async () => {
        view.unmount();
      });
    } finally {
      console.error = prevError;
      root.dispose();
    }
  });

  test("GhostBand re-snapshots .bk-ghost-copy layers when Placeholder lines change while loading remains true", () => {
    const view = render(<Placeholder variant="loading" lines={2} />);
    const copiesBefore = Array.from(view.container.querySelectorAll(".bk-ghost-copy"));
    expect(copiesBefore).toHaveLength(3);
    const initialGlyphs = copiesBefore[0]!.querySelectorAll(".bk-ghost-copy-glyph").length;
    expect(initialGlyphs).toBe(2);

    view.rerender(<Placeholder variant="loading" lines={5} />);
    const copiesAfter = Array.from(view.container.querySelectorAll(".bk-ghost-copy"));
    expect(copiesAfter).toHaveLength(3);
    for (const copy of copiesAfter) {
      expect(copy.querySelectorAll(".bk-ghost-copy-glyph")).toHaveLength(5);
    }
    view.unmount();
  });

  test("BrainMarkdownView with entityTags skips CodePre syntax highlighting so entity spans never leak ZWSP markers", async () => {
    const root = createBrainUiRoot({ storage: null });
    try {
      // First load rehype-highlight via a plain (entityTags=false) code fence so the singleton transformer is warm.
      const warmup = render(
        <BrainUiProvider root={root}>
          <BrainMarkdownView content={"```ts\nconst knots = 8;\n```"} streaming={false} />
        </BrainUiProvider>,
      );
      await waitFor(
        () => {
          expect(warmup.container.querySelector("code .hljs-keyword")).not.toBeNull();
        },
        { timeout: 5_000 },
      );
      warmup.unmount();

      // Now render a briefing-style block with entityTags=true containing a fenced code block with an entity tag.
      const view = render(
        <BrainUiProvider root={root}>
          <BrainMarkdownView
            content={"```ts\nconst captain = '<p>Odysseus</p>';\n```"}
            entityTags
            streaming={false}
          />
        </BrainUiProvider>,
      );
      const entitySpan = await waitFor(
        () => {
          const span = view.container.querySelector("code .entity-p");
          expect(span?.textContent).toBe("Odysseus");
          return span!;
        },
        { timeout: 5_000 },
      );
      expect(entitySpan.textContent).toBe("Odysseus");
      expect(view.container.querySelector("code .hljs-string")).toBeNull();
      expect(view.container.textContent).not.toContain("\u200b");
      await act(async () => {
        view.unmount();
      });
    } finally {
      root.dispose();
    }
  });

  test("useMarkdownFallback retries cleanly on browser online event after an offline chunk rejection", async () => {
    let attempts = 0;
    const loader = createMarkdownFallbackLoader(async () => {
      attempts++;
      if (attempts === 1) throw new TypeError("Failed to fetch markdown fallback offline");
      return {
        renderMarkdownFallback: (text: string) => <div data-parsed-fallback="">parsed:{text}</div>,
      };
    });
    function Host() {
      const renderFallback = loader.useFallback(true);
      if (!renderFallback) return <p data-raw-fallback="">raw</p>;
      return <>{renderFallback("A &amp; B", false, [], {})}</>;
    }
    const view = render(<Host />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(attempts).toBe(1);
    expect(view.container.querySelector("[data-raw-fallback]")).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(attempts).toBe(2);
    expect(view.container.querySelector("[data-parsed-fallback]")?.textContent).toBe(
      "parsed:A &amp; B",
    );
    await act(async () => {
      view.unmount();
    });
  });

  test("LazyChunkBoundary dialog variant renders inside an Overlay dialog above viewport with Retry and Close", async () => {
    const prevError = console.error;
    console.error = () => {};
    let attempts = 0;
    let dismissed = 0;
    const LazyModal = eagerLazyChunk(async () => {
      attempts++;
      if (attempts === 1) throw new TypeError("Failed to fetch modal chunk offline");
      return { default: () => <div data-modal-recovered="">Modal loaded</div> };
    });
    try {
      const view = render(
        <LazyChunkBoundary
          label="associate-recordings"
          variant="dialog"
          title="Saved recordings"
          message="Couldn’t load recording association dialog. Retry when back online."
          onDismiss={() => {
            dismissed++;
          }}
        >
          <LazyModal />
        </LazyChunkBoundary>,
      );
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(attempts).toBe(1);
      // Must render inside a real modal dialog overlay, not an inline block pushed below the fold.
      const dialog = document.querySelector("[role='dialog']");
      expect(dialog).not.toBeNull();
      expect(
        dialog?.querySelector('[data-lazy-chunk-error="associate-recordings"]'),
      ).not.toBeNull();
      expect(dialog?.textContent).toContain("Couldn’t load recording association dialog.");

      const retryBtn = Array.from(
        dialog!.querySelectorAll<HTMLElement>("button, [role='button']"),
      ).find((el) => el.textContent?.trim() === "Retry")!;
      expect(retryBtn).toBeDefined();
      await act(async () => {
        fireEvent.click(retryBtn);
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(attempts).toBe(2);
      expect(dismissed).toBe(0);
      expect(view.container.querySelector("[data-modal-recovered]")?.textContent).toBe(
        "Modal loaded",
      );
      await act(async () => {
        view.unmount();
      });
    } finally {
      console.error = prevError;
    }
  });

  test("LazyChunkBoundary invokes onReset on Retry and online recovery and refuses dismiss when onDismiss returns false", async () => {
    const prevError = console.error;
    console.error = () => {};
    let attempts = 0;
    let resets = 0;
    let allowDismiss = false;
    let dismissCalls = 0;
    const LazyHost = eagerLazyChunk(async () => {
      attempts++;
      if (attempts <= 2) throw new TypeError("Failed to fetch editor chunk offline");
      return { default: () => <div data-editor-recovered="">Editor ready</div> };
    });
    try {
      const view = render(
        <LazyChunkBoundary
          label="mask-editor-test"
          variant="dialog"
          title="Image mask editor"
          message="Couldn’t load the mask editor. Retry when back online, or close to cancel."
          onReset={() => {
            resets++;
          }}
          onDismiss={() => {
            dismissCalls++;
            return allowDismiss;
          }}
        >
          <LazyHost />
        </LazyChunkBoundary>,
      );
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(attempts).toBe(1);
      expect(resets).toBe(0);

      // Clicking Close while host delivery returns false must keep the dialog open and show delivery notice.
      const closeBtn = Array.from(
        document.querySelectorAll<HTMLElement>("button, [role='button']"),
      ).find((el) => el.textContent?.trim() === "Close")!;
      await act(async () => {
        fireEvent.click(closeBtn);
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(dismissCalls).toBe(1);
      expect(resets).toBe(0);
      expect(document.querySelector("[data-lazy-chunk-dismiss-error]")?.textContent).toContain(
        "Couldn’t notify the host right now.",
      );
      expect(document.querySelector("[role='dialog']")).not.toBeNull();

      // Clicking Retry resets the boundary (invoking onReset) and retries (attempt 2 fails).
      const retryBtn = Array.from(
        document.querySelectorAll<HTMLElement>("button, [role='button']"),
      ).find((el) => el.textContent?.trim() === "Retry")!;
      await act(async () => {
        fireEvent.click(retryBtn);
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(attempts).toBe(2);
      expect(resets).toBe(1);

      // Browser online event resets the boundary (invoking onReset again) and recovers on attempt 3.
      allowDismiss = true;
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(attempts).toBe(3);
      expect(resets).toBe(2);
      expect(view.container.querySelector("[data-editor-recovered]")?.textContent).toBe(
        "Editor ready",
      );

      await act(async () => {
        view.unmount();
      });
    } finally {
      console.error = prevError;
    }
  });

  test("TurnJournal shares one /api/apify read between ApifyTurnNoticeRow and TurnJournalBody and syncs Check again", async () => {
    const apifyCalls: string[] = [];
    let settled = false;
    const apifyAnswer = () => ({
      state: "ready",
      policy: { grants: [] },
      spend: {
        ledger: "read",
        observed_at: 1_783_860_000_000,
        turn: { settled_usd: settled ? 0.42 : 0, liability_usd: settled ? 0 : 1.15 },
        unresolved: settled
          ? []
          : [
              {
                key: "run-1",
                actor_id: "apify/web-scraper",
                build_number: "1.0.0",
                state: "aborting",
                liability_usd: 1.15,
                abort: "sent",
                remote_outcome_unknown: false,
              },
            ],
      },
    });
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        const parsed = new URL(String(url), "http://localhost/");
        if (parsed.pathname.endsWith("/apify")) {
          apifyCalls.push(parsed.search);
          if (parsed.searchParams.get("refresh") === "1") settled = true;
          return Response.json(apifyAnswer());
        }
        if (parsed.pathname.endsWith("/journal")) {
          return Response.json({
            sessionId: "s-apify",
            turnId: "t-apify",
            summary: {
              state: "complete",
              changedFiles: 0,
              keptFiles: 0,
              steeringFiles: 0,
              costUsd: 0.89,
              costIsEstimate: false,
              actor: "interactive",
              observedAt: 1_783_860_000_000,
              profile: null,
              model: null,
              policyHash: null,
              sharedAttribution: false,
            },
            changes: [],
            missing: [],
          });
        }
        if (parsed.pathname.endsWith("/revert/plan")) {
          return Response.json({
            sessionId: "s-apify",
            turnId: "t-apify",
            action: "revert",
            paths: [],
          });
        }
        if (parsed.pathname.endsWith("/revert")) {
          return Response.json({ receipt: null });
        }
        return Response.json({}, { status: 404 });
      },
    });
    try {
      const view = render(
        <BrainUiProvider root={root}>
          <TurnJournal
            sessionId="s-apify"
            turnId="t-apify"
            summary={{
              state: "complete",
              changedFiles: 0,
              keptFiles: 0,
              steeringFiles: 0,
              costUsd: 0.89,
              costIsEstimate: false,
              actor: "interactive",
              observedAt: 1_783_860_000_000,
              profile: null,
              model: null,
              policyHash: null,
              sharedAttribution: false,
              budget: {
                observedAt: 1_783_860_000_000,
                listPriceCostUsd: 0.89,
                listPriceIsEstimate: false,
                tokens: 1000,
                coverage:
                  "Built-in inference, relayed brain CLI providers and Apify runs this host admitted; other provider and tool spend is not metered",
                scopes: [
                  {
                    scope: "turn",
                    costUsd: 0.89,
                    tokens: 1000,
                    warnUsd: 2,
                    blockUsd: 5,
                    blockTokens: 100_000,
                    apifyUsd: 1.15,
                    unknownRuns: 0,
                    warning: false,
                    blocked: false,
                  },
                ],
              },
            }}
          />
        </BrainUiProvider>,
      );
      // Notice loaded from one /api/apify call.
      const notice = await waitFor(
        () => {
          const el = view.container.querySelector("[data-apify-turn-notice]");
          expect(el).not.toBeNull();
          return el!;
        },
        { timeout: 5_000 },
      );
      expect(apifyCalls).toHaveLength(1);

      // Opening TurnJournalBody + Turn facts must reuse the shared read without a duplicate /api/apify call.
      const disclosure = view.container.querySelector<HTMLElement>(
        "[data-turn-journal] [role='button'][aria-expanded]",
      )!;
      fireEvent.click(disclosure);
      const factsBtn = await waitFor(
        () => {
          const btn = view.container.querySelector<HTMLElement>(
            "button[aria-label='Turn facts'], [role='button'][aria-label='Turn facts']",
          );
          expect(btn).not.toBeNull();
          return btn!;
        },
        { timeout: 5_000 },
      );
      fireEvent.click(factsBtn);
      await waitFor(
        () => {
          const costBefore = view.container.querySelector("[data-apify-turn-cost='known']");
          expect(costBefore?.textContent).toContain("apify/web-scraper");
        },
        { timeout: 5_000 },
      );
      expect(apifyCalls).toHaveLength(1);

      // Clicking Check again on ApifyTurnNotice refreshes BOTH notice (disappears) and ApifyTurnCost!
      const checkBtn = Array.from(
        notice.querySelectorAll<HTMLElement>("button, [role='button']"),
      ).find((el) => el.textContent?.trim() === "Check again")!;
      fireEvent.click(checkBtn);
      await waitFor(
        () => {
          expect(apifyCalls).toHaveLength(2);
          expect(apifyCalls[1]).toContain("refresh=1");
          expect(view.container.querySelector("[data-apify-turn-notice]")).toBeNull();
          expect(
            view.container.querySelector("[data-apify-turn-cost='known']")?.textContent,
          ).not.toContain("apify/web-scraper");
        },
        { timeout: 5_000 },
      );

      await act(async () => {
        view.unmount();
      });
    } finally {
      root.dispose();
    }
  });

  test("useApifyTurn evicts state on unmount to refetch fresh data on remount and refetches on auth epoch change", async () => {
    let unresolved = true;
    const apifyCalls: string[] = [];
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        const parsed = new URL(String(url), "http://localhost/");
        if (parsed.pathname.endsWith("/apify")) {
          apifyCalls.push(parsed.pathname + parsed.search);
          return Response.json({
            state: "configured",
            reason: null,
            account: { id: "IthacaHousehold01", username: "penelope" },
            pending_account: null,
            checked_at: "2026-07-12T09:00:00Z",
            actor_approvals: [],
            policy: {
              path: "context/policies/governance.md",
              hash: "h-1",
              valid: true,
              enabled: true,
              discovery: "ask",
              actors: "ask",
              grants: [],
              limits: null,
              budgets: { turn_usd: 4, session_usd: 20, day_usd: 40 },
            },
            spend: {
              ledger: "read",
              observed_at: "2026-07-12T09:00:00Z",
              coverage: "Observed charges plus estimated platform requests, transfer and storage.",
              day: {
                scope: "day",
                liability_usd: unresolved ? 1.15 : 0,
                charged_usd: 0,
                reserved_usd: unresolved ? 1.15 : 0,
                residual_usd: 0,
                unknown_runs: 0,
                open_runs: unresolved ? 1 : 0,
                operator_resolved: 0,
                runs: 1,
                limit_usd: 4,
              },
              turn: {
                scope: "turn",
                liability_usd: unresolved ? 1.15 : 0,
                charged_usd: 0,
                reserved_usd: unresolved ? 1.15 : 0,
                residual_usd: 0,
                unknown_runs: 0,
                open_runs: unresolved ? 1 : 0,
                operator_resolved: 0,
                runs: 1,
                limit_usd: 4,
              },
              brain_day: null,
              unresolved: unresolved
                ? [
                    {
                      key: "run-1",
                      actor_id: "apify/web-scraper",
                      build_number: "1.0.0",
                      state: "aborting",
                      liability_usd: 1.15,
                      abort: "sent",
                      remote_outcome_unknown: false,
                    },
                  ]
                : [],
            },
          });
        }
        return Response.json({}, { status: 404 });
      },
    });
    const summary = {
      state: "complete" as const,
      changedFiles: 0,
      keptFiles: 0,
      steeringFiles: 0,
      costUsd: 0.89,
      costIsEstimate: false,
      actor: "interactive" as const,
      observedAt: 1_783_860_000_000,
      profile: null,
      model: null,
      policyHash: null,
      sharedAttribution: false,
      budget: {
        observedAt: 1_783_860_000_000,
        listPriceCostUsd: 0.89,
        listPriceIsEstimate: false,
        tokens: 1000,
        coverage:
          "Built-in inference, relayed brain CLI providers and Apify runs this host admitted; other provider and tool spend is not metered" as const,
        scopes: [
          {
            scope: "turn" as const,
            costUsd: 0.89,
            tokens: 1000,
            warnUsd: 2,
            blockUsd: 5,
            blockTokens: 100_000,
            apifyUsd: 1.15,
            unknownRuns: 0,
            warning: false,
            blocked: false,
          },
        ],
      },
    };
    try {
      const first = render(
        <BrainUiProvider root={root}>
          <TurnJournal sessionId="s-evict" turnId="t-evict" summary={summary} />
        </BrainUiProvider>,
      );
      await waitFor(
        () => {
          expect(apifyCalls).toHaveLength(1);
          expect(first.container.querySelector("[data-apify-turn-notice]")).not.toBeNull();
        },
        { timeout: 5_000 },
      );

      // Unmount all subscribers, settle the remote run, and remount on the same root.
      await act(async () => {
        first.unmount();
      });
      unresolved = false;

      const second = render(
        <BrainUiProvider root={root}>
          <TurnJournal sessionId="s-evict" turnId="t-evict" summary={summary} />
        </BrainUiProvider>,
      );
      await waitFor(
        () => {
          expect(apifyCalls).toHaveLength(2);
          expect(second.container.querySelector("[data-apify-turn-notice]")).toBeNull();
        },
        { timeout: 5_000 },
      );

      // Now transition auth epoch while mounted: expire drops state, signedIn refetches for the new epoch.
      root.localWork = {
        snapshotNow: async () => {},
        lock() {},
        resume: async () => true,
        dispose() {},
      } as LocalWork;
      root.stores.connection.getState().setVpnStatus("connected", "odysseus-key");
      unresolved = true;
      await act(async () => {
        await root.authLock.expire();
        root.authLock.dropContext();
      });
      await waitFor(
        () => {
          expect(second.container.querySelector("[data-apify-turn-notice]")).toBeNull();
        },
        { timeout: 5_000 },
      );

      await act(async () => {
        expect(await root.authLock.signedIn("odysseus-key")).toBe(true);
      });
      await waitFor(
        () => {
          expect(apifyCalls).toHaveLength(3);
          expect(second.container.querySelector("[data-apify-turn-notice]")).not.toBeNull();
        },
        { timeout: 5_000 },
      );

      await act(async () => {
        second.unmount();
      });
    } finally {
      root.dispose();
    }
  });

  test("SettingsTabsLayout does not steal focus placed inside a new tabpanel by openApifySettings", async () => {
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        const parsed = new URL(String(url), "http://localhost/");
        if (parsed.pathname.endsWith("/apify")) {
          return Response.json({
            state: "configured",
            reason: null,
            account: { id: "IthacaHousehold01", username: "penelope" },
            pending_account: null,
            checked_at: "2026-07-12T09:00:00Z",
            actor_approvals: [],
            policy: {
              path: "context/policies/governance.md",
              hash: "h-1",
              valid: true,
              enabled: true,
              discovery: "ask",
              actors: "ask",
              grants: [],
              limits: null,
              budgets: { turn_usd: 4, session_usd: 20, day_usd: 40 },
            },
            spend: {
              ledger: "read",
              observed_at: "2026-07-12T09:00:00Z",
              coverage: "Observed charges plus estimated platform requests, transfer and storage.",
              day: {
                scope: "day",
                liability_usd: 0.42,
                charged_usd: 0.42,
                reserved_usd: 0,
                residual_usd: 0,
                unknown_runs: 0,
                open_runs: 0,
                operator_resolved: 0,
                runs: 1,
                limit_usd: 4,
              },
              brain_day: null,
              unresolved: [],
            },
          });
        }
        return Response.json({}, { status: 404 });
      },
    });
    function Harness() {
      const open = useUIStore((s) => s.settingsPanelOpen);
      const setOpen = useUIStore((s) => s.setSettingsPanelOpen);
      return <SettingsPanel open={open} onClose={() => setOpen(false)} />;
    }
    const prevRaf = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
    const prevCaf = Object.getOwnPropertyDescriptor(globalThis, "cancelAnimationFrame");
    let nextId = 1;
    const pending = new Map<number, FrameRequestCallback>();
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      configurable: true,
      writable: true,
      value: (cb: FrameRequestCallback) => {
        const id = nextId++;
        pending.set(id, cb);
        return id;
      },
    });
    Object.defineProperty(globalThis, "cancelAnimationFrame", {
      configurable: true,
      writable: true,
      value: (id: number) => {
        pending.delete(id);
      },
    });
    const flushRaf = () =>
      act(async () => {
        for (const [id, cb] of [...pending.entries()]) {
          pending.delete(id);
          cb(performance.now());
        }
      });
    try {
      // Mount SettingsPanel open on Appearance (so SettingsTabsLayout has previousTab="appearance").
      root.stores.ui.getState().openSettings("appearance");
      const view = render(
        <BrainUiProvider root={root}>
          <Harness />
        </BrainUiProvider>,
      );
      await flushRaf();

      // Switch to Settings › Accounts via openApifySettings("today"); /api/apify settles BEFORE rAF fires.
      act(() => {
        openApifySettings(root, "today");
      });
      const todayHeading = await waitFor(
        () => {
          const el = document.getElementById("apify-today-heading");
          expect(el).not.toBeNull();
          expect(document.activeElement?.id).toBe("apify-today-heading");
          return el!;
        },
        { timeout: 5_000 },
      );
      expect(document.activeElement === todayHeading).toBe(true);

      // Even after any scheduled animation frames fire, focus must remain on the Today heading.
      await flushRaf();
      expect(document.activeElement?.id).toBe("apify-today-heading");
      expect(document.activeElement === todayHeading).toBe(true);

      await act(async () => {
        view.unmount();
      });
    } finally {
      if (prevRaf) Object.defineProperty(globalThis, "requestAnimationFrame", prevRaf);
      else Reflect.deleteProperty(globalThis, "requestAnimationFrame");
      if (prevCaf) Object.defineProperty(globalThis, "cancelAnimationFrame", prevCaf);
      else Reflect.deleteProperty(globalThis, "cancelAnimationFrame");
      root.dispose();
    }
  });

  test("LazyDeliveredExchangeInner withholds data-ask-waiting until the lazy ask-user card chunk has mounted its controls", async () => {
    const root = createBrainUiRoot({ storage: null });
    try {
      const view = render(
        <BrainUiProvider root={root}>
          <LazyDeliveredExchangeInner
            exchange={{
              requestId: "req-ask-lazy",
              questions: [
                {
                  header: "Route",
                  question: "Which harbor should we sail to?",
                  options: [
                    { label: "Ithaca", description: "Home port" },
                    { label: "Pylos", description: "Sandy shore" },
                  ],
                  multiSelect: false,
                },
              ],
            }}
            onAskUserSubmit={() => {}}
            onAskUserCancel={() => {}}
            onAskUserListSubmit={() => {}}
          />
        </BrainUiProvider>,
      );

      // Before the lazy card chunk resolves, an empty [data-ask-waiting] wrapper must NOT exist.
      const before = view.container.querySelector("[data-ask-waiting]");
      if (before) {
        // If already cached, controls must already be inside it; never an empty wrapper.
        expect(
          before.querySelector("button, [role='button'], [role='radio'], input, textarea"),
        ).not.toBeNull();
      } else {
        expect(before).toBeNull();
      }

      const after = await waitFor(
        () => {
          const el = view.container.querySelector("[data-ask-waiting]");
          expect(el).not.toBeNull();
          expect(
            el!.querySelector("button, [role='button'], [role='radio'], input, textarea"),
          ).not.toBeNull();
          return el!;
        },
        { timeout: 5_000 },
      );
      expect(after).not.toBeNull();

      await act(async () => {
        view.unmount();
      });
    } finally {
      root.dispose();
    }
  });

  test("Composer re-publishes ChatProfileSlot under React StrictMode effect replay", async () => {
    const root = createBrainUiRoot({ storage: null });
    let latest: ChatProfileSlot | null = null;
    const slot = {
      value: null as ChatProfileSlot | null,
      publish(next: ChatProfileSlot | null) {
        latest = next;
      },
    };
    try {
      const view = render(
        <StrictMode>
          <BrainUiProvider root={root}>
            <ChatProfileSlotProvider value={slot}>
              <Composer send={() => true} />
            </ChatProfileSlotProvider>
          </BrainUiProvider>
        </StrictMode>,
      );
      await act(async () => {
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(latest).not.toBeNull();
      await act(async () => {
        view.unmount();
      });
      expect(latest).toBeNull();
    } finally {
      root.dispose();
    }
  });

  test("runStats and StatsAnswer work synchronously offline without dynamic chunk imports", async () => {
    const root = createBrainUiRoot({
      storage: null,
      request: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    try {
      await runStats(root, null);
      const draft = root.stores.chat.getState().draft;
      expect(draft).not.toBeNull();
      const assistant = draft!.messages.find((m) => m.role === "assistant");
      expect(assistant).toBeDefined();
      expect(assistant!.content).not.toContain("**Error:**");
      expect(assistant!.statsAnswer?.length).toBeGreaterThan(0);
      const software = assistant!.statsAnswer?.find((s) => s.kind === "software");
      expect(software).toBeDefined();
      expect(software!.kind === "software" && software!.details.state).not.toBe("Checking server");
      expect(assistant!.localExchange?.command).toBe("stats");

      // StatsAnswer must render synchronously on first paint with local software identity (no lazy chunk).
      const StatsAnswerSlot = LAZY_CHAT_SLOTS.StatsAnswer;
      const view = render(
        <BrainUiProvider root={root}>
          <StatsAnswerSlot sections={assistant!.statsAnswer!} />
        </BrainUiProvider>,
      );
      expect(view.container.textContent).toContain("Software");
      await act(async () => {
        view.unmount();
      });
    } finally {
      root.dispose();
    }
  });

  test("useNotificationZoneRefresh reports zone promptly on probe even when requestIdleCallback exists", async () => {
    const zonePosts: string[] = [];
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        const parsed = new URL(String(url), "http://localhost/");
        if (parsed.pathname === "/api/push/zone") {
          zonePosts.push(parsed.pathname);
          return Response.json({ ok: true });
        }
        return Response.json({});
      },
    });
    const prevRic = Object.getOwnPropertyDescriptor(globalThis, "requestIdleCallback");
    const prevCic = Object.getOwnPropertyDescriptor(globalThis, "cancelIdleCallback");
    Object.defineProperty(globalThis, "requestIdleCallback", {
      configurable: true,
      writable: true,
      value: () => 1,
    });
    Object.defineProperty(globalThis, "cancelIdleCallback", {
      configurable: true,
      writable: true,
      value: () => {},
    });
    function ZoneProbe({ count }: { count: number }) {
      useNotificationZoneRefresh(root.api, {
        successfulProbeCount: count,
        connected: true,
        socketOpens: 1,
      });
      return null;
    }
    try {
      const view = render(
        <BrainUiProvider root={root}>
          <ZoneProbe count={1} />
        </BrainUiProvider>,
      );
      await waitFor(
        () => {
          expect(zonePosts).toHaveLength(1);
        },
        { timeout: 5_000 },
      );
      await act(async () => {
        view.unmount();
      });
    } finally {
      if (prevRic) Object.defineProperty(globalThis, "requestIdleCallback", prevRic);
      else Reflect.deleteProperty(globalThis, "requestIdleCallback");
      if (prevCic) Object.defineProperty(globalThis, "cancelIdleCallback", prevCic);
      else Reflect.deleteProperty(globalThis, "cancelIdleCallback");
      root.dispose();
    }
  });

  test("formatRelativeTime formats dates beyond a week with locale-aware Intl.DateTimeFormat", () => {
    const prevDtf = Object.getOwnPropertyDescriptor(Intl, "DateTimeFormat");
    const oldMs = Date.now() - 14 * 86_400_000;
    try {
      Object.defineProperty(Intl, "DateTimeFormat", {
        configurable: true,
        writable: true,
        value: function MockDateTimeFormat() {
          return { format: () => "12.07.2026" };
        },
      });
      expect(formatRelativeTime(oldMs)).toBe("12.07.2026");
    } finally {
      if (prevDtf) Object.defineProperty(Intl, "DateTimeFormat", prevDtf);
    }
  });

  test("MarkdownContentView withholds data-classified-block until lazy BlockCard resolves", async () => {
    let resolveCard!: (mod: { default: (props: ShowBlockPayload) => ReactNode }) => void;
    const LazyInner = eagerLazyChunk<(props: ShowBlockPayload) => ReactNode>(
      () =>
        new Promise((resolve) => {
          resolveCard = resolve;
        }),
    );
    const DeferredBlockCard = Object.assign((props: ShowBlockPayload) => <LazyInner {...props} />, {
      isLoaded: LazyInner.isLoaded,
      subscribe: LazyInner.subscribe,
    });
    const content = "| Island | Host |\n| --- | --- |\n| Aeaea | Circe |";
    const blocks: MessageBlock[] = [
      {
        partIndex: 0,
        start: 0,
        end: content.length,
        confidence: 1,
        block: {
          kind: "table",
          columns: [{ label: "Island" }],
          rows: [{ cells: [{ v: "Aeaea" }] }],
        },
      },
    ];
    const view = render(
      <MarkdownContentView content={content} blocks={blocks} BlockCard={DeferredBlockCard} />,
    );
    // Before the chunk resolves, no empty [data-classified-block] wrapper is exposed.
    expect(view.container.querySelector("[data-classified-block]")).toBeNull();

    await act(async () => {
      resolveCard({
        default: ({ block }) => (
          <div>{block.kind === "table" ? (block.rows[0]?.cells[0]?.v ?? "") : ""}</div>
        ),
      });
      await Promise.resolve();
    });

    const rendered = view.container.querySelector('[data-classified-block="table"]');
    expect(rendered).not.toBeNull();
    expect(rendered?.textContent).toContain("Aeaea");
    view.unmount();

    // Non-lazy BlockCard renders data-classified-block synchronously on first commit.
    const syncView = render(
      <MarkdownContentView
        content={content}
        blocks={blocks}
        BlockCard={({ block }) => (
          <div>{block.kind === "table" ? (block.rows[0]?.cells[0]?.v ?? "") : ""}</div>
        )}
      />,
    );
    expect(
      syncView.container.querySelector('[data-classified-block="table"]')?.textContent,
    ).toContain("Aeaea");
    syncView.unmount();

    // Production LAZY_CHAT_SLOTS.BlockCard exposes the readiness contract read by ClassifiedBlockSlot.
    expect(typeof LAZY_CHAT_SLOTS.BlockCard.isLoaded).toBe("function");
    expect(typeof LAZY_CHAT_SLOTS.BlockCard.subscribe).toBe("function");
  });

  test("useStorageGuidance reuses active or loaded evidence when a guidance-only subscriber mounts later", async () => {
    let guidanceCalls = 0;
    let historyCalls = 0;
    let releaseGuidance!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGuidance = resolve;
    });
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        const pathname = new URL(String(url), "http://localhost/").pathname;
        if (pathname === "/api/storage/guidance") {
          guidanceCalls++;
          if (guidanceCalls === 1) await gate;
          return Response.json({
            version: 1,
            generatedAt: 1_783_814_400_000,
            capacities: [],
          });
        }
        if (pathname === "/api/storage/history") {
          historyCalls++;
          return Response.json({
            version: 1,
            lastObservedAt: 1_783_814_400_000,
            observations: [],
          });
        }
        return new Response(null, { status: 404 });
      },
    });
    const observedPairs: Array<{ hasGuidance: boolean; hasHistory: boolean }> = [];
    function HistoryPane() {
      const value = useStorageGuidance(root, true);
      observedPairs.push({
        hasGuidance: value.guidance !== null,
        hasHistory: value.history !== null,
      });
      return <div data-pane-ready={value.guidance ? "yes" : "no"} />;
    }
    function HeaderIndicator() {
      const value = useStorageGuidance(root, false);
      return <div data-indicator-ready={value.guidance ? "yes" : "no"} />;
    }
    function Host({ showIndicator }: { showIndicator: boolean }) {
      return (
        <BrainUiProvider root={root}>
          <HistoryPane />
          {showIndicator && <HeaderIndicator />}
        </BrainUiProvider>
      );
    }
    try {
      const view = render(<Host showIndicator={false} />);
      await waitFor(() => {
        expect(guidanceCalls).toBe(1);
        expect(historyCalls).toBe(1);
      });

      // Mounting the deferred indicator while the pane's read is still in flight
      // must NOT queue a redundant second refresh behind it.
      view.rerender(<Host showIndicator={true} />);
      await act(async () => {
        releaseGuidance();
        await Promise.resolve();
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(view.container.querySelector('[data-pane-ready="yes"]')).not.toBeNull();
        expect(view.container.querySelector('[data-indicator-ready="yes"]')).not.toBeNull();
      });
      expect(guidanceCalls).toBe(1);
      expect(historyCalls).toBe(1);
      // Atomic commit: guidance and history arrive together with no torn guidance-only render.
      expect(observedPairs.some((p) => p.hasGuidance && !p.hasHistory)).toBe(false);
      expect(observedPairs.some((p) => p.hasGuidance && p.hasHistory)).toBe(true);

      // Remounting the indicator after evidence is already loaded also reuses it.
      view.rerender(<Host showIndicator={false} />);
      view.rerender(<Host showIndicator={true} />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(guidanceCalls).toBe(1);
      expect(historyCalls).toBe(1);
      view.unmount();
    } finally {
      root.dispose();
    }
  });

  test("watchStorageGuidance re-checks authority after 403, after transient 503 with stale guidance, and queues behind in-flight reads", async () => {
    let guidanceCalls = 0;
    let mode: "ok" | "403" | "503" = "ok";
    let holdCall: (() => void) | null = null;
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        const pathname = new URL(String(url), "http://localhost/").pathname;
        if (pathname === "/api/storage/guidance") {
          guidanceCalls++;
          if (holdCall) {
            await new Promise<void>((resolve) => {
              const prev = holdCall;
              holdCall = () => {
                prev?.();
                resolve();
              };
            });
          }
          if (mode === "403") return new Response(null, { status: 403 });
          if (mode === "503") return new Response(null, { status: 503 });
          return Response.json({
            version: 1,
            generatedAt: 1_783_814_400_000,
            capacities: [],
          });
        }
        return new Response(null, { status: 404 });
      },
    });
    let latestRefresh!: () => Promise<void>;
    const setRefresh = (fn: () => Promise<void>) => {
      latestRefresh = fn;
    };
    function Indicator({ onRefresh }: { onRefresh: (fn: () => Promise<void>) => void }) {
      const value = useStorageGuidance(root, false);
      useEffect(() => {
        onRefresh(value.refresh);
      }, [onRefresh, value.refresh]);
      return (
        <div data-error={value.error ?? ""} data-has-guidance={value.guidance ? "yes" : "no"} />
      );
    }
    try {
      const view = render(
        <BrainUiProvider root={root}>
          <Indicator onRefresh={setRefresh} />
        </BrainUiProvider>,
      );
      await waitFor(() => {
        expect(guidanceCalls).toBe(1);
        expect(view.container.querySelector('[data-has-guidance="yes"]')).not.toBeNull();
      });

      // Transient 503 keeps stale guidance non-null while marking error="unavailable".
      mode = "503";
      await act(async () => {
        await latestRefresh();
      });
      expect(view.container.querySelector('[data-error="unavailable"]')).not.toBeNull();
      expect(view.container.querySelector('[data-has-guidance="yes"]')).not.toBeNull();

      // Deep-link watchStorageGuidance must still refresh and clear the transient error.
      mode = "ok";
      let stopUnavailable!: () => void;
      await act(async () => {
        stopUnavailable = watchStorageGuidance(root, () => {});
        await Promise.resolve();
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(guidanceCalls).toBe(3);
        expect(view.container.querySelector('[data-error=""]')).not.toBeNull();
      });
      stopUnavailable();

      // After a 403 refusal, watchStorageGuidance re-checks authority.
      mode = "403";
      await act(async () => {
        await latestRefresh();
      });
      expect(view.container.querySelector('[data-error="forbidden"]')).not.toBeNull();

      // Even if a read is already in flight when navigation fires, watchStorageGuidance queues behind it.
      let releaseInFlight!: () => void;
      holdCall = () => {};
      const inFlight = new Promise<void>((resolve) => {
        releaseInFlight = () => {
          const trigger = holdCall;
          holdCall = null;
          trigger?.();
          resolve();
        };
      });
      let pendingRefresh!: Promise<void>;
      act(() => {
        pendingRefresh = latestRefresh();
      });
      await waitFor(() => {
        expect(guidanceCalls).toBe(5);
      });
      mode = "ok";
      let stopQueued!: () => void;
      act(() => {
        stopQueued = watchStorageGuidance(root, () => {});
      });
      await act(async () => {
        releaseInFlight();
        await inFlight;
        await pendingRefresh;
      });
      await waitFor(() => {
        expect(guidanceCalls).toBe(6);
        expect(view.container.querySelector('[data-error=""]')).not.toBeNull();
      });
      stopQueued();
      view.unmount();
    } finally {
      root.dispose();
    }
  });

  test("useDictationCore(true) does not block pre-registered ASR clients on lazy import and awaits it only when unregistered", async () => {
    const provider: VoiceProvidersResponse["providers"][number] = {
      id: "webspeech",
      label: "Browser speech",
      destination: "Microphone audio goes to this browser's speech service.",
      capabilities: {
        streaming: true,
        interimResults: true,
        keyterms: false,
        endpointing: false,
        savedAudio: false,
        smartTranscription: false,
      },
    };
    const makeRoot = () => {
      const root = createBrainUiRoot({
        storage: null,
        request: async (url) => {
          const pathname = new URL(String(url), "http://localhost/").pathname;
          if (pathname === "/api/voice/providers") {
            return Response.json({
              providers: [provider],
              dictation: {
                saved: "webspeech",
                savedUsable: true,
                host: null,
                effective: "webspeech",
                source: "saved",
                smart: false,
                revision: "1",
              },
            } satisfies VoiceProvidersResponse);
          }
          if (pathname === "/api/voice/session") {
            return Response.json({
              providerId: "webspeech",
              url: "",
              capabilities: {
                streaming: true,
                interimResults: true,
                keyterms: false,
                endpointing: false,
              },
            });
          }
          if (pathname === "/api/voice/overrides") {
            return Response.json({ overrides: [] });
          }
          return new Response(null, { status: 404 });
        },
      });
      acknowledge(root, provider);
      return root;
    };

    // Case A: pre-registered client starts immediately even while the lazy module import stays pending.
    const rootRegistered = makeRoot();
    let startedRegistered = 0;
    rootRegistered.asr.register("webspeech", () => ({
      start: async () => {
        startedRegistered++;
      },
      stop: () => {},
      drainAndStop: async () => {},
    }));
    const neverResolves = () => new Promise<{ registerAsrClients: () => void }>(() => {});
    try {
      const { result, unmount } = renderHook(() => useDictationCore(true, neverResolves), {
        wrapper: ({ children }) => (
          <BrainUiProvider root={rootRegistered}>{children}</BrainUiProvider>
        ),
      });
      await act(async () => {
        await result.current.start();
      });
      expect(startedRegistered).toBe(1);
      unmount();
    } finally {
      rootRegistered.dispose();
    }

    // Case B: unregistered provider awaits the parallel lazy import, registers clients, and starts.
    const rootCold = makeRoot();
    let startedCold = 0;
    let resolveLoader:
      | ((mod: { registerAsrClients: (r?: typeof rootCold) => void }) => void)
      | null = null;
    const deferredLoader = () =>
      new Promise<{ registerAsrClients: (r?: typeof rootCold) => void }>((resolve) => {
        resolveLoader = resolve;
      });
    try {
      const { result, unmount } = renderHook(() => useDictationCore(true, deferredLoader), {
        wrapper: ({ children }) => <BrainUiProvider root={rootCold}>{children}</BrainUiProvider>,
      });
      let startDone = false;
      let startPromise!: Promise<void>;
      act(() => {
        startPromise = result.current.start().then(() => {
          startDone = true;
        });
      });
      await waitFor(() => {
        expect(resolveLoader).not.toBeNull();
      });
      expect(startedCold).toBe(0);
      expect(startDone).toBe(false);

      await act(async () => {
        resolveLoader!({
          registerAsrClients: (target) => {
            target?.asr.register("webspeech", () => ({
              start: async () => {
                startedCold++;
              },
              stop: () => {},
              drainAndStop: async () => {},
            }));
          },
        });
        await startPromise;
      });
      expect(startedCold).toBe(1);
      expect(startDone).toBe(true);
      unmount();
    } finally {
      rootCold.dispose();
    }
  });

  test("StorageTab does not fire a redundant guidance refresh or tear chart now when initial inventory status settles late", async () => {
    const savedNow = Object.getOwnPropertyDescriptor(Date, "now")!;
    let currentTime = paneTime;
    let releaseInitialStatus = () => {};
    let root: ReturnType<typeof createBrainUiRoot> | null = null;
    try {
      Object.defineProperty(Date, "now", { ...savedNow, value: () => currentTime });

      const f = storagePaneFixture({ state: "low", chart: "two-windows" });
      let historyCalls = 0;
      let statusCalls = 0;
      const initialStatusGate = new Promise<void>((resolve) => {
        releaseInitialStatus = resolve;
      });

      root = createBrainUiRoot({
        storage: null,
        request: async (url, init) => {
          const pathname = new URL(String(url), "http://fixture.invalid").pathname;
          if (pathname === "/api/storage/history") {
            historyCalls++;
          }
          // Hold the pane's independent /api/storage inventory load until after
          // the initial guidance/history fetch has rendered the scenario lines.
          if (pathname === "/api/storage" && (init?.method ?? "GET") === "GET") {
            statusCalls++;
            if (statusCalls === 1) await initialStatusGate;
          }
          return f.request(String(url), init);
        },
      });

      const view = render(
        <BrainUiProvider root={root}>
          <StorageTab active />
        </BrainUiProvider>,
      );

      // Initial guidance + history render 2 scenario lines.
      await waitFor(() => {
        expect(historyCalls).toBe(1);
        expect(
          view.container.querySelectorAll('[data-storage-history-section] [data-part="scenario"]'),
        ).toHaveLength(2);
      });

      // Advance the clock by 6 hours before the pane's initial /api/storage
      // inventory load settles (the exact timing window behind #6459).
      currentTime = paneTime + 6 * 3_600_000 + 60_000;
      await act(async () => {
        releaseInitialStatus();
        await Promise.resolve();
        await Promise.resolve();
      });
      // Wait for status to render out-of-date AND let the 1ms staleAfter tick fire.
      await waitFor(() => {
        expect(view.container.querySelector("[data-storage-breakdown-section]")).not.toBeNull();
        expect(view.container.querySelector('[data-storage-status="out-of-date"]')).not.toBeNull();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
      });

      // Race A: initial status settling must NOT trigger a redundant second history read.
      expect(historyCalls).toBe(1);
      // Race B/C: independent statusReceivedAt and statusTickNow must NOT advance the history chart's now ahead of history.
      expect(
        view.container.querySelectorAll('[data-storage-history-section] [data-part="scenario"]'),
      ).toHaveLength(2);

      // A genuine new measurement arriving afterward (Measure again) DOES trigger refreshGuidance.
      const measureBtn = view.getByRole("button", { name: "Measure again" });
      await act(async () => {
        fireEvent.click(measureBtn);
        await Promise.resolve();
      });
      await waitFor(
        () => {
          expect(historyCalls).toBeGreaterThanOrEqual(2);
        },
        { timeout: watchdogMs(5_000) },
      );

      view.unmount();
    } finally {
      releaseInitialStatus();
      Object.defineProperty(Date, "now", savedNow);
      root?.dispose();
    }
  });
});
