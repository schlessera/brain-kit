import {
  CommandPalette,
  Overlay,
  type PaletteGroup,
  type PaletteItem,
} from "@schlessera/brain-ui-kit";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useInboxStore } from "../../stores/inbox-store.js";
import { useUIStore } from "../../stores/ui-store.js";
import { useChatStore, activeChat } from "../../stores/chat-store.js";
import { useFinePointer } from "../../hooks/use-fine-pointer.js";
import { useHandoffStore } from "../../stores/handoff-store.js";
import { HANDOFF_ENTRY_LABEL, useHandoffEntry } from "../../hooks/use-handoff-entry.js";
import { useBrainUiRoot } from "../../root-context.js";
import { useMediaQuery } from "../../hooks/use-media-query.js";
import { useDesktopRoutes } from "./desktop-routes.js";

/** What an opening collected before this component could be drawn (#6599). */
export interface HeldPalette {
  /** The text typed in the meantime. */
  query: string;
  /** Its caret or selection, as `setSelectionRange` takes it. */
  selection: Parameters<HTMLInputElement["setSelectionRange"]>;
  /** What had the focus at the opening. */
  opener: HTMLElement | null;
}

export function DesktopPaletteBody({
  open,
  held = null,
}: {
  open: boolean;
  held?: HeldPalette | null;
}) {
  const setPaletteOpen = useUIStore((s) => s.setPaletteOpen);
  const root = useBrainUiRoot();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const eligible = useMediaQuery("(min-width: 480px)");
  const [restoreFocus, setRestoreFocus] = useState(true);
  const afterClose = useRef<(() => void) | undefined>(undefined);

  const clearMessages = useChatStore((s) => s.clearMessages);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const hasSettledTurn = useChatStore((s) =>
    activeChat(s).messages.some((m) => m.role === "assistant" && !m.isStreaming),
  );
  const handoff = useHandoffEntry(activeSessionId, hasSettledTurn);
  // Local mode drafts no summary (#3139), so opening the review spends nothing there.
  const summarizes = useHandoffStore((s) => s.summarySupported !== false);
  const finePointer = useFinePointer();
  const routes = useDesktopRoutes();
  const inboxOnline = useInboxStore((s) => s.online);

  const dismiss = useCallback(() => {
    setRestoreFocus(true);
    afterClose.current = undefined;
    setPaletteOpen(false);
  }, [setPaletteOpen]);
  function run(fn: () => void) {
    return () => {
      setRestoreFocus(false);
      afterClose.current = fn;
      setPaletteOpen(false);
    };
  }
  function onAfterClose() {
    const next = afterClose.current;
    afterClose.current = undefined;
    next?.();
  }

  // However it closed, the next opening starts from an empty query and restores focus on dismiss.
  const [prevOpen, setPrevOpen] = useState(false);
  if (prevOpen !== open) {
    setPrevOpen(open);
    if (open) {
      setRestoreFocus(true);
      if (held) setQuery(held.query);
    } else {
      setQuery("");
      setSelected(0);
    }
  }
  // Runs after the overlay's own effect has focused the field.
  useLayoutEffect(() => {
    if (open && held) boxRef.current?.querySelector("input")?.setSelectionRange(...held.selection);
  }, [open, held]);

  type CommandEntry = Omit<PaletteItem, "onClick"> & { action: () => void };
  const jumpTo: CommandEntry[] = [
    ...routes.destinations.map((d) => ({
      icon: d.icon,
      label: d.label,
      tone: d.tone,
      ...(finePointer ? { shortcut: d.key } : {}),
      action: d.go,
    })),
    {
      icon: "ledger",
      label: "Storage",
      tone: "neutral",
      action: () => root.stores.ui.getState().openSettings("storage"),
    },
    {
      icon: "health",
      label: "System",
      tone: "neutral",
      action: () => root.stores.ui.getState().openSettings("system"),
    },
    { icon: "graph", label: "Graph", tone: "purple", action: routes.graph },
    {
      icon: "compose",
      label: "New chat",
      tone: "amber",
      action: routes.inChat(clearMessages),
    },
  ];
  const ask: CommandEntry[] = [
    { icon: "search", label: "Search the brain", tone: "teal", action: routes.search },
    // Stats uses REST and can show the loaded client identity offline.
    {
      icon: "ledger",
      label: "Brain statistics",
      tone: "neutral",
      why: routes.isStreaming ? "a turn is running" : undefined,
      action: routes.stats,
    },
  ];
  const runGroup: CommandEntry[] = [
    {
      icon: "repeat",
      label: "Sync the brain",
      tone: "amber",
      effect: "sync",
      why: routes.why,
      action: routes.sync,
    },
    {
      icon: "sunrise",
      label: "Daily briefing",
      tone: "gold",
      why: routes.why,
      action: routes.briefing,
    },
    {
      icon: "confirm",
      label: "Start hygiene review",
      tone: "teal",
      why: inboxOnline ? undefined : "needs the host",
      action: () => {
        root.stores.ui.getState().setActiveView("activity");
        root.stores.ui.getState().requestHygieneReview();
      },
    },
    { icon: "add", label: "Add a note", tone: "teal", action: routes.add },
    // A chat with a selected session can continue on another backend (#61).
    // Opening its review drafts a summary with a model, so it spends.
    ...(handoff.shown
      ? [
          {
            icon: "share" as const,
            label: HANDOFF_ENTRY_LABEL,
            tone: "teal" as const,
            ...(summarizes ? { cost: "spends" } : {}),
            ...(handoff.why ? { why: handoff.why } : {}),
            action: routes.inChat(handoff.open),
          },
        ]
      : []),
  ];
  const q = query.trim().toLowerCase();
  const groups: PaletteGroup[] = [
    { label: "Jump to", items: jumpTo },
    { label: "Ask", items: ask },
    { label: "Run", items: runGroup },
  ]
    .map((g) => ({
      label: g.label,
      items: (q ? g.items.filter((it) => it.label.toLowerCase().includes(q)) : g.items).map(
        ({ action, ...item }) => ({ ...item, onClick: run(action) }),
      ),
    }))
    .filter((g) => g.items.length > 0);
  const count = groups.reduce((n, g) => n + g.items.length, 0);

  if (open && !eligible && !restoreFocus) {
    setRestoreFocus(true);
  }

  useEffect(() => {
    if (open && !eligible) {
      afterClose.current = undefined;
      setPaletteOpen(false);
    }
  }, [open, eligible, setPaletteOpen]);

  function onKeyDown(e: ReactKeyboardEvent) {
    const target = e.target as HTMLElement;
    if (target.tagName !== "INPUT") return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      boxRef.current?.querySelector<HTMLElement>('[role="option"][tabindex="0"]')?.focus();
    } else if (e.key === "Enter") {
      e.preventDefault();
      boxRef.current?.querySelector<HTMLElement>('[role="option"][tabindex="0"]')?.click();
    }
  }

  return (
    <Overlay
      open={open && eligible}
      variant="dialog"
      placement="top"
      size="lg"
      label="Command palette"
      data-palette=""
      onClose={dismiss}
      returnFocus={restoreFocus && held ? () => held.opener : restoreFocus}
      onAfterClose={onAfterClose}
    >
      <div ref={boxRef} onKeyDown={onKeyDown}>
        <CommandPalette
          query={query}
          onQueryChange={(value) => {
            setQuery(value);
            setSelected(0);
          }}
          groups={groups}
          selected={Math.min(selected, Math.max(0, count - 1))}
          footHint="↑↓ move · ⏎ run · esc close"
          footMeta={count === 1 ? "1 command" : `${count} commands`}
          onSelect={setSelected}
          onClose={dismiss}
        />
      </div>
    </Overlay>
  );
}
