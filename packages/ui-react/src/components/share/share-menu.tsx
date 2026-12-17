import { useBrainUiRoot } from "../../root-context.js";
import { IconButton } from "@schlessera/brain-ui-kit";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { Share2, Loader2, Check, AlertCircle } from "../icons.js";
import { cn } from "../../lib/utils.js";
import { formatBytes } from "../../lib/format-bytes.js";
import { sharePreparedFile, type PrepareControl, type PrepareProgress } from "../../lib/share.js";

export interface ShareOption {
  id: string;
  label: string;
  /** Optional short hint shown below the label. */
  hint?: string;
  /** Async action: returns true on success, false on user-cancel. */
  run: () => Promise<boolean>;
}

/** A prepared file and the title its share sheet carries. */
interface PreparedShare {
  file: File;
  title?: string;
}

/**
 * An option whose file takes time to build: a fetch, a server render or a
 * re-encode (#5861). The menu prepares the file first, showing progress on
 * the option, and shares it while the click's activation is still live. Once
 * that has lapsed the option reads "Ready — tap to share", and the next click
 * shares the kept file at once. The file is kept for the menu's lifetime, so
 * key the menu by the file it shares.
 */
export interface PreparedShareOption {
  id: string;
  label: string;
  hint?: string;
  prepare: (control: Required<PrepareControl>) => Promise<PreparedShare>;
}

export type ShareMenuOption = ShareOption | PreparedShareOption;

const READY_HINT = "Ready — tap to share";

function preparingHint({ loaded, total }: PrepareProgress): string {
  return total ? `Preparing ${formatBytes(loaded)} / ${formatBytes(total)}` : "Preparing…";
}

interface ShareMenuProps {
  options: ShareMenuOption[];
  /** Aria label / tooltip for the trigger button. */
  title?: string;
  /** When provided, override the default icon button with a custom trigger. */
  className?: string;
  /** Open the menu immediately on first mount (used by lazy trigger handoffs). */
  defaultOpen?: boolean;
  /** Called whenever the menu opens or closes. */
  onOpenChange?: (open: boolean) => void;
  /**
   * Optional render-prop for a custom trigger. Receives the click handler plus
   * the status icon, so a custom trigger keeps the busy/done/error feedback
   * instead of silently swallowing it.
   */
  renderTrigger?: (props: {
    onClick: () => void;
    busy: boolean;
    status: Status;
    icon: React.ReactNode;
  }) => React.ReactNode;
}

type Status = "idle" | "busy" | "done" | "error";

/** The horizontal span the menu may paint in: the viewport, narrowed by every clipping ancestor. */
function visibleSpan(element: HTMLElement): { left: number; right: number } {
  let left = 0,
    right = document.documentElement.clientWidth;
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (getComputedStyle(node).overflowX === "visible") continue;
    const rect = node.getBoundingClientRect();
    left = Math.max(left, rect.left);
    right = Math.min(right, rect.right);
  }
  return { left, right };
}

function CustomTrigger({
  renderTrigger,
  onClick,
  busy,
  status,
  icon,
}: {
  renderTrigger: NonNullable<ShareMenuProps["renderTrigger"]>;
  onClick: () => void;
  busy: boolean;
  status: Status;
  icon: React.ReactNode;
}) {
  return renderTrigger({ onClick, busy, status, icon });
}

export function ShareMenu({
  options,
  title = "Share",
  className,
  defaultOpen = false,
  onOpenChange,
  renderTrigger,
}: ShareMenuProps) {
  const root = useBrainUiRoot();
  const lifetime = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [open, setOpen] = useState(defaultOpen);
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState<string | null>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  // The menu hangs from the trigger's right edge; a trigger near the left of a
  // narrow or clipped lane opens it from its left edge instead, so no option is cut off.
  const [align, setAlign] = useState<"end" | "start">("end");
  // Prepared files by option id, and the preparation's abort, for this menu's lifetime.
  const prepared = useRef(new Map<string, PreparedShare>());
  const preparation = useRef(new AbortController());
  const [preparing, setPreparing] = useState<string | null>(null);
  const [progress, setProgress] = useState("");
  const [waiting, setWaiting] = useState<string | null>(null);

  const [prevRoot, setPrevRoot] = useState(root);
  if (prevRoot !== root) {
    setPrevRoot(root);
    setOpen(false);
    setStatus("idle");
    setError(null);
    setAlign("end");
    setPreparing(null);
    setWaiting(null);
  }
  if (!open && align !== "end") {
    setAlign("end");
  }

  const measureMenu = useCallback((menu: HTMLDivElement | null) => {
    if (!menu) return;
    if (menu.getBoundingClientRect().left < visibleSpan(menu).left - 0.5) {
      setAlign("start");
    }
  }, []);

  useEffect(() => {
    lifetime.current++;
    const kept = prepared.current;
    const controller = new AbortController();
    preparation.current = controller;
    const invalidate = () => {
      lifetime.current++;
      clearTimeout(timer.current);
      controller.abort();
      kept.clear();
    };
    return invalidate;
  }, [root]);

  useEffect(() => {
    if (!defaultOpen) return;
    // Restore focus onto the mounted trigger button after lazy placeholder handoff
    // so keyboard/touch users do not drop focus to document.body.
    wrapperRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [defaultOpen]);

  useEffect(() => {
    onOpenChange?.(open);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (!wrapperRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Captured, stopped and prevented: an Escape that dismisses this menu
      // must not also reach whatever the menu is layered over (the diagram
      // viewer closes on Escape too, and dismissing both at once reads as a
      // bug). Stopping alone is not enough under a close watcher: Chromium
      // raises the close request unless the keydown was prevented (#2577).
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  // If there's only one option, the trigger should fire it directly.
  const single = options.length === 1 ? options[0] : null;

  const runOption = async (opt: ShareMenuOption) => {
    if (status === "busy") return;
    const token = ++lifetime.current;
    clearTimeout(timer.current);
    setStatus("busy");
    setError(null);
    try {
      let shared: boolean;
      if ("prepare" in opt) {
        // Nothing awaits before a kept file is shared, so a click on a ready
        // option reaches navigator.share inside its own activation.
        let share = prepared.current.get(opt.id);
        const afterPreparation = !share;
        if (!share) {
          setWaiting(null);
          setOpen(true);
          setPreparing(opt.id);
          setProgress(preparingHint({ loaded: 0 }));
          share = await opt.prepare({
            signal: preparation.current.signal,
            onProgress: (next) => {
              if (token === lifetime.current) setProgress(preparingHint(next));
            },
          });
          if (token !== lifetime.current) return;
          prepared.current.set(opt.id, share);
          setPreparing(null);
        }
        const outcome = await sharePreparedFile(share.file, {
          title: share.title,
          afterPreparation,
        });
        if (token !== lifetime.current) return;
        if (outcome === "activation") {
          setWaiting(opt.id);
          setOpen(true);
          setStatus("idle");
          return;
        }
        shared = outcome === "shared";
      } else {
        setOpen(false);
        shared = await opt.run();
      }
      if (token !== lifetime.current) return;
      setWaiting(null);
      setOpen(false);
      setStatus(shared ? "done" : "idle");
      timer.current = setTimeout(() => {
        if (token === lifetime.current) setStatus("idle");
      }, 1200);
    } catch (err) {
      if (token !== lifetime.current) return;
      // A failure is shown on the trigger; a ready option would offer the same refusal again.
      setPreparing(null);
      setWaiting(null);
      setOpen(false);
      console.error("[share-menu]", err);
      setError(err instanceof Error ? err.message : "Share failed");
      setStatus("error");
      timer.current = setTimeout(() => {
        if (token === lifetime.current) setStatus("idle");
      }, 3000);
    }
  };

  const handleTrigger = () => {
    if (status === "busy") return;
    if (single) {
      void runOption(single);
      return;
    }
    setOpen((v) => !v);
  };

  const icon =
    status === "busy" ? (
      <Loader2 className="h-3.5 w-3.5 animate-spin" />
    ) : status === "done" ? (
      <Check className="h-3.5 w-3.5" />
    ) : status === "error" ? (
      <AlertCircle className="h-3.5 w-3.5 text-destructive" />
    ) : (
      <Share2 className="h-3.5 w-3.5" />
    );

  return (
    <div
      ref={wrapperRef}
      className={cn("relative inline-flex", className)}
      title={error ?? undefined}
    >
      {renderTrigger ? (
        <CustomTrigger
          renderTrigger={renderTrigger}
          onClick={handleTrigger}
          busy={status === "busy"}
          status={status}
          icon={icon}
        />
      ) : (
        <IconButton
          size="sm"
          name={title}
          glyph={icon}
          haspopup="menu"
          expanded={open}
          disabled={status === "busy"}
          onClick={handleTrigger}
        />
      )}
      {open && (!single || preparing !== null || waiting !== null) && (
        <div
          ref={measureMenu}
          role="menu"
          data-align={align}
          className={cn(
            "bk-focus-clip absolute top-full",
            align === "end" ? "right-0" : "left-0",
            "z-popover mt-1 min-w-[12rem] overflow-hidden rounded-lg border border-border bg-background py-1 shadow-lg",
          )}
        >
          {options.map((opt) => {
            const hint =
              opt.id === preparing ? progress : opt.id === waiting ? READY_HINT : opt.hint;
            return (
              <button
                // raw-button: row — two-line menu item with label and optional hint
                key={opt.id}
                role="menuitem"
                aria-busy={opt.id === preparing || undefined}
                onClick={() => void runOption(opt)}
                style={{ "--hv-bg": "var(--bk-color-raised)" } as CSSProperties}
                className="bk-row block w-full px-3 py-2 text-left text-xs text-foreground transition-colors"
              >
                <div className="font-medium">{opt.label}</div>
                {hint && <div className="text-[10px] text-muted-foreground">{hint}</div>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
