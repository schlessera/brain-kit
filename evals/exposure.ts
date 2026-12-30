/** Find host paths and tool inputs before evidence reaches a page or the archive. */
type Exposure = { kind: "path" | "tool input"; at: string };
const roots =
  "Users|app|bin|data|dev|etc|home|lib|media|mnt|nix|opt|private|proc|root|run|srv|tmp|usr|var|workspaces?";
// A slash after a word, placeholder, glob or another slash continues a relative path or a URL.
const hostPath = new RegExp(
  [
    "file:/",
    "(?<![\\w.~])~[\\w-]*/",
    "(?<![A-Za-z])[A-Za-z]:[\\\\/](?!/)",
    "\\\\\\\\[\\w.-]+\\\\",
    "(?<![\\w./~>})*\\]-])/(?:[\\w.@+-]+/)+[\\w.@+-]*",
    "(?<![\\w./~})*\\]-])/(?:" + roots + ")(?![\\w-])",
  ].join("|"),
);
const toolInput = /^(?:tool[_-]?(?:input|use|args|arguments|calls)|function[_-]?call)$/i;
function isToolInput(key: string, parent: Record<string, unknown>) {
  const value = parent[key];
  return (
    // A count of tool calls discloses nothing.
    (toolInput.test(key) && value !== null && typeof value !== "number") ||
    (/^(?:input|arguments|args)$/.test(key) && typeof parent.name === "string")
  );
}
/** Returns the value without its tool inputs, and where each exposure was. */
export function screen(value: unknown) {
  const found: Exposure[] = [];
  function visit(v: unknown, at: string): unknown {
    if (typeof v === "string") {
      if (hostPath.test(v)) found.push({ kind: "path", at });
      return v;
    }
    if (!v || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map((item, i) => visit(item, at + "/" + i));
    const entries = v as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(entries).map((key, i) => {
        if (hostPath.test(key)) found.push({ kind: "path", at: at + "/(key " + i + ")" });
        const child = at + "/" + key;
        if (!isToolInput(key, entries)) return [key, visit(entries[key], child)];
        found.push({ kind: "tool input", at: child });
        return [key, "[withheld]"];
      }),
    );
  }
  const kept = visit(value, "");
  return { value: kept, found };
}
