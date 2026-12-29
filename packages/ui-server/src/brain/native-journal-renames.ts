/** Where the names in one sealed delta came from and ended up, in linear work (#4331). */
import { isWithin } from "@schlessera/brain-common/internal/safe-path";

export interface NamedOperation {
  paths: readonly string[];
  rename?: { from: string; to: string };
}

interface Node {
  /** What this name stands for; null for a name that stands for nothing, undefined for its parent's. */
  name?: string | null;
  children?: Map<string, Node>;
}

/** Names that follow directory renames: one step per path component, however long the history. */
class NameTree {
  private readonly root: Node = { name: "" };
  steps = 0;

  /** The name this path stands for, or null when nothing in the other root had it. */
  resolve(path: string): string | null {
    const parts = path.split("/");
    let node: Node | undefined = this.root,
      name: string | null = "",
      rest = 0;
    for (let index = 0; index < parts.length; index++) {
      this.steps++;
      node = node.children?.get(parts[index]!);
      if (!node) break;
      if (node.name === undefined) continue;
      name = node.name;
      rest = index + 1;
    }
    if (name === null) return null;
    return [...(name ? [name] : []), ...parts.slice(rest)].join("/");
  }

  /** Moves everything named under `from` to `to`; `from` then stands for nothing until it is named again. */
  move(from: string, to: string): void {
    const name = this.resolve(from);
    const children = this.replace(from, { name: null })?.children;
    this.replace(to, { name, children });
  }

  private replace(path: string, next: Node): Node | undefined {
    const parts = path.split("/"),
      last = parts.pop()!;
    let node = this.root;
    for (const part of parts) {
      this.steps++;
      node.children ??= new Map();
      let child = node.children.get(part);
      if (!child) node.children.set(part, (child = {}));
      node = child;
    }
    this.steps++;
    node.children ??= new Map();
    const previous = node.children.get(last);
    node.children.set(last, next);
    return previous;
  }
}

/**
 * The names, in each sealed root, of everything the delta names inside the
 * excluded area or names outside it after moving it out. A name belongs to the
 * moment of its own operation: earlier renames give its name before, later
 * ones its name after, and a name used twice is never mistaken for its first
 * owner. `steps` counts the name components visited.
 */
export function createExcludedNames(excluded: string) {
  const operations: { names: string[]; to?: string; rename?: NamedOperation["rename"] }[] = [];
  const before = new Set<string>();
  const origins = new NameTree();
  let recorded = false;
  const note = (path: string): boolean => {
    const origin = origins.resolve(path);
    const inside = origin !== null && isWithin(excluded, origin);
    if (!inside && !isWithin(excluded, path)) return false;
    if (origin !== null) before.add(origin);
    recorded = true;
    return true;
  };
  return {
    add({ paths, rename }: NamedOperation): void {
      const names = paths.filter((path) => path !== rename?.to && note(path));
      if (rename) origins.move(rename.from, rename.to);
      const to = rename && paths.includes(rename.to) && note(rename.to) ? rename.to : undefined;
      if (names.length || rename) operations.push({ names, to, rename });
    },
    resolve(): { before: ReadonlySet<string>; after: ReadonlySet<string>; steps: number } {
      const after = new Set<string>(),
        finals = new NameTree();
      const settle = (path: string) => {
        const final = finals.resolve(path);
        if (final !== null) after.add(final);
      };
      if (recorded)
        for (const { names, to, rename } of operations.toReversed()) {
          if (to !== undefined) settle(to);
          if (rename) finals.move(rename.to, rename.from);
          for (const name of names) settle(name);
        }
      return { before, after, steps: origins.steps + finals.steps };
    },
  };
}
