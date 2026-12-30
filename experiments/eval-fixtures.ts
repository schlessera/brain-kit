import { canonical, sha256 } from "../evals/catalog";
import type { Run } from "../evals/results";
// Simulate the import boundary for synthetic runs before testing selection.
export function fixtureRun({ coverage: _, ...data }: Run): Run {
  return { ...data, coverage: sha256(canonical(data)) };
}
