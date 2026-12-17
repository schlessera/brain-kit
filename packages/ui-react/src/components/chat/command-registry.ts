interface CommandEntry {
  name: string;
  label: string;
  description: string;
}

export const COMMAND_ENTRIES: readonly CommandEntry[] = [
  { name: "sync", label: "/sync", description: "Sync brain repository" },
  { name: "search", label: "/search", description: "Search knowledge base" },
  { name: "whatsup", label: "/whatsup", description: "Daily briefing" },
  { name: "add", label: "/add", description: "Add a note" },
  { name: "stats", label: "/stats", description: "Brain statistics" },
];

/** The commands a draft's text after `/` could name, in palette order. */
export function matchCommandEntries(filter: string): CommandEntry[] {
  const query = filter.toLowerCase();
  return COMMAND_ENTRIES.filter(
    (cmd) => cmd.name.startsWith(query) || cmd.label.startsWith("/" + query),
  );
}

/** The command a draft names exactly (`/stats`, any case, surrounding space ignored), or null. */
export function exactCommand(draft: string): string | null {
  const name = /^\/([a-z]+)$/i.exec(draft.trim())?.[1]?.toLowerCase();
  return name && COMMAND_ENTRIES.some((cmd) => cmd.name === name) ? name : null;
}
