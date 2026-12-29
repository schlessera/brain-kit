/** C1: this process has a database open before the bootstrap is imported. */
import { test } from "bun:test";

test("the server starts although the library came too late", async () => {
  const { first } = await import("./opens-a-database.js");
  await import("../../../src/db/sqlite-bootstrap.js");
  await (await import("./report.js")).report(first);
});
