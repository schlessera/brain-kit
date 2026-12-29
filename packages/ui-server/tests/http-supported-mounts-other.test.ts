import { afterAll, describe, test } from "bun:test";
import { freshMounts } from "./helpers/http-supported-mounts";

describe("fresh mount handlers", () => {
  const mounts = freshMounts(import.meta.file);
  afterAll(mounts.close);
  for (const [index, operation] of mounts.operations.entries()) {
    test(`mounted supported handler: ${operation}`, () => mounts.run(index));
  }
});
