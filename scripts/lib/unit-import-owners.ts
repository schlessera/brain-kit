import type { UnitImportGraph } from "../unit-test-consumers";

/** Cycles are finite; helpers need not themselves be runnable test files. */
export function unitImportOwners(
  graph: Pick<UnitImportGraph, "reverse" | "directoryReverse" | "tests">,
  inputs: readonly string[],
): string[] {
  const seen = new Set(inputs),
    pending = [...inputs];
  for (const input of inputs) {
    for (const [dir, owners] of graph.directoryReverse ?? []) {
      if (dir === "." || input === dir || input.startsWith(dir + "/")) {
        for (const owner of owners)
          if (!seen.has(owner)) {
            seen.add(owner);
            pending.push(owner);
          }
      }
    }
  }
  for (let i = 0; i < pending.length; i++)
    for (const owner of graph.reverse.get(pending[i]!) ?? []) {
      if (!seen.has(owner)) {
        seen.add(owner);
        pending.push(owner);
      }
    }
  return graph.tests.filter((file) => seen.has(file));
}
