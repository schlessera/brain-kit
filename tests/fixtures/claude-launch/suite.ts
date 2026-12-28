/** The same test file, inside `offlineClaudeSuite`. */
import { expect } from "bun:test";
import { offlineClaudeSuite } from "../../helpers/offline-claude-suite";
import { launch } from "./launch";

const { test } = offlineClaudeSuite(import.meta.path);

for (const how of ["spawn", "shell", "sdk"] as const)
  test(`a turn started by ${how}`, async () => {
    expect(await launch(how)).toBeGreaterThan(0);
  });
