import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/**
 * The notice slot beside the composer is in the initial chat shell, while the
 * handoff sheet loads as its own chunk (`import("./handoff-sheet.js")` in
 * chat-page). A static import from the notice's graph into the sheet would
 * pull it back into the shell (#6391, #5695). Bun's own parser reads each
 * module's runtime imports; type-only imports are erased, as the bundler
 * erases them.
 */
const SRC = resolve(import.meta.dir, "../src");
const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

function resolveModule(from: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(from), specifier).replace(/\.js$/, "");
  for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, "index.ts")])
    if (existsSync(candidate)) return candidate;
  return null;
}

/** Every repo module a static (non-dynamic) runtime import chain reaches from `entry`. */
function staticGraph(entry: string): Set<string> {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const transpiler = file.endsWith(".tsx") ? transpilers.tsx : transpilers.ts;
    for (const imported of transpiler.scan(readFileSync(file, "utf8")).imports) {
      if (imported.kind === "dynamic-import") continue;
      const next = resolveModule(file, imported.path);
      if (next) queue.push(next);
    }
  }
  return seen;
}

test("the composer notice slot never statically reaches the lazily loaded handoff sheet", () => {
  const graph = staticGraph(join(SRC, "components/chat/state-room-notice.tsx"));
  const reached = [...graph].map((file) => relative(SRC, file));
  expect(reached).toContain("components/chat/notice-state.ts");
  expect(reached).not.toContain("components/chat/handoff-sheet.tsx");
});

test("the graph walk sees the sheet when a module does import it statically", () => {
  // The check could be red: chat-page lazy-loads the sheet, but the sheet's own
  // entry module reaches itself and its static imports.
  const graph = staticGraph(join(SRC, "components/chat/handoff-sheet.tsx"));
  expect([...graph].map((file) => relative(SRC, file))).toContain(
    "components/chat/handoff-sheet.tsx",
  );
});
