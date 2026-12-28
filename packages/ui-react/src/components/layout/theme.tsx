import type { CSSProperties } from "react";
import { useEffect } from "react";
import { HTML_THEME_COLOR_META, THEME_COLORS } from "@schlessera/brain-ui-kit/brand";
import { useColorScheme } from "../../hooks/use-color-scheme.js";
import { useUIStore, type ThemePreference } from "../../stores/ui-store.js";
import { cn } from "../../lib/utils.js";

/**
 * Writes the stored preference to `<html data-theme>` for the kit's CSS
 * and keeps the first theme-color meta tag in sync with the effective
 * canvas, including OS changes under System. Creates the tag if absent.
 *
 * Runs in an effect, so the first paint of a stored non-default preference
 * can still flash the default. A host that cares puts a one-line inline
 * script in its HTML before the stylesheet:
 *   `document.documentElement.dataset.theme = localStorage.getItem("brain-theme") || "dark"`
 * (with the root's storage prefix, if it sets one). The kit's README says the
 * same; the app cannot do it for the host because the host owns the HTML.
 */
export function useApplyTheme(): void {
  const theme = useUIStore((s) => s.theme);
  const scheme = useColorScheme();
  useEffect(() => {
    if (typeof document === "undefined") return;
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  useEffect(() => {
    if (typeof document === "undefined") return;
    let meta = document.head.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = HTML_THEME_COLOR_META.name;
      document.head.append(meta);
    }
    // A host may select its initial colour by media query. The reader's
    // explicit choice now takes precedence over that condition.
    meta.removeAttribute("media");
    meta.content = THEME_COLORS[scheme];
  }, [scheme]);
}

const OPTIONS: Array<{ id: ThemePreference; label: string; hint: string }> = [
  { id: "system", label: "System", hint: "Follow the device" },
  { id: "light", label: "Paper", hint: "Light, for daylight" },
  { id: "dark", label: "Dark", hint: "The default" },
];

/**
 * The design's three-way toggle, kept in Settings ("respect the system, offer
 * the override"). One radiogroup, three options, no icon: the label is the
 * meaning.
 */
export function ThemeToggle() {
  const theme = useUIStore((s) => s.theme);
  const setTheme = useUIStore((s) => s.setTheme);
  return (
    <div
      role="radiogroup"
      aria-label="Theme"
      className="flex items-center gap-1 rounded-lg border border-border bg-surface p-0.5"
    >
      {OPTIONS.map((o) => (
        <button
          style={
            { "--hv-bg": "var(--bk-hover-veil-strong)" } as CSSProperties
          } /* raw-button: select — Radiogroup theme segment keeps its checked state. */
          key={o.id}
          type="button"
          role="radio"
          aria-checked={theme === o.id}
          title={o.hint}
          onClick={() => setTheme(o.id)}
          className={cn(
            "bk-row rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
            theme === o.id ? "bg-surface-raised text-foreground" : "text-muted-foreground",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
