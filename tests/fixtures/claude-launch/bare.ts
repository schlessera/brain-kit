/** A test file that starts the CLI outside the isolation, as the next one by mistake might. */
import { expect, test } from "bun:test";
import { launch } from "./launch";

for (const how of ["spawn", "shell", "sdk"] as const)
  test(`a turn started by ${how}`, async () => {
    expect(await launch(how)).toBeGreaterThan(0);
  });
