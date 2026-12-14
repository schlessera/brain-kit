import { expect } from "bun:test";
import { runCliInProcess } from "./cli-in-process-runner";

/**
 * Prepare a fresh, nonempty brain through the real keyless CLI. Each caller
 * owns its root and finishes writing its config before this first import.
 * Keep process-boundary and reindexing checks on the spawned bin.
 */
export async function indexFixture(root: string): Promise<number> {
  const { code, stderr, stdout } = await runCliInProcess(root, ["index", "--json"]);
  expect(code, stderr).toBe(0);
  const { added } = JSON.parse(stdout);
  expect(added, "fresh fixture has indexed documents").toBeGreaterThan(0);
  return added;
}
