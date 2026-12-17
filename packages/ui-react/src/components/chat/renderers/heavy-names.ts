/**
 * True when a tool call name may match one of the heavy built-in renderer packs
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
    bare.startsWith("brain_google_") ||
    bare.startsWith("brain_github_") ||
    bare.startsWith("brain_apify_") ||
    bare.startsWith("brain_ui_") ||
    bare === "show_block" ||
    bare === "get_current_location" ||
    bare === "request_image_mask" ||
    bare === "request_image_markup" ||
    bare === "ask_user" ||
    bare.startsWith("ask_user_")
  );
}
