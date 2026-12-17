const HEAVY_BARE_NAMES = new Set([
  "show_block",
  "get_current_location",
  "request_image_mask",
  "request_image_markup",
  "brain_google_gmail_search",
  "brain_google_gmail_read",
  "brain_google_calendar_read",
]);

/**
 * True when a tool call name matches one of the heavy built-in renderer packs
 * (`brain-ui`, `apify`, `github`, `gmail`, `calendar`). Kept free of renderer
 * imports so collapsed timelines never pull in `tool-views` or renderer packs.
 */
export function needsHeavyRenderer(name: string): boolean {
  if (
    name === "Apify catalog search" ||
    name === "Apify Actor inspection" ||
    name === "Apify Actor run"
  )
    return true;
  const bare = name.startsWith("mcp__") ? name.split("__").at(-1)! : name;
  return (
    HEAVY_BARE_NAMES.has(bare) ||
    bare.startsWith("brain_github_") ||
    bare.startsWith("brain_apify_")
  );
}
