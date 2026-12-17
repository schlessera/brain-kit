export type ColorScheme = "light" | "dark";

function prefersDark(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
    );
  } catch {
    return false;
  }
}

/**
 * Which half the document is showing: the root's computed `color-scheme`,
 * with `light dark` (the kit's `data-theme="system"`) and anything else the
 * browser reports (`normal`, `only light`) settled by `prefers-color-scheme`.
 */
export function documentColorScheme(): ColorScheme {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return "dark";
  const declared = getComputedStyle(document.documentElement).colorScheme?.trim() ?? "";
  const words = declared.split(/\s+/).filter((w) => w === "light" || w === "dark");
  if (words.length === 1) return words[0] as ColorScheme;
  return prefersDark() ? "dark" : "light";
}
