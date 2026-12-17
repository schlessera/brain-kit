import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

test("the walk follows static import chains, and only those", () => {
  // A fixture graph, so the check above could be red: entry reaches target
  // through a static chain; a dynamic import and a type-only import do not count.
  const dir = mkdtempSync(join(tmpdir(), "notice-chunk-"));
  try {
    const write = (name: string, body: string) => writeFileSync(join(dir, name), body);
    write("entry.tsx", 'import { mid } from "./mid.js";\nexport const e = mid;\n');
    write("mid.ts", 'import { target } from "./target.js";\nexport const mid = target;\n');
    write("target.tsx", "export const target = 1;\n");
    write("lazy.ts", 'export const load = () => import("./lazy-target.js");\n');
    write("lazy-target.ts", "export const lazy = 1;\n");
    write(
      "typed.ts",
      'import type { Only } from "./type-target.js";\nexport const t: Only | 1 = 1;\n',
    );
    write("type-target.ts", "export type Only = 2;\n");
    const names = (entry: string) =>
      [...staticGraph(join(dir, entry))].map((file) => relative(dir, file)).sort();
    expect(names("entry.tsx")).toEqual(["entry.tsx", "mid.ts", "target.tsx"]);
    expect(names("lazy.ts")).toEqual(["lazy.ts"]);
    expect(names("typed.ts")).toEqual(["typed.ts"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
