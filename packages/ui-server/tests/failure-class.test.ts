/**
 * A failure's class comes from the host's fixed list (`failureClass`, `packages/ui-server/src/ws/session-run/outcome.ts`):
 * a database refusal is named `SQLiteError`, in process and as it crosses the write worker (#5612 item 89), and a name
 * the list does not hold names nothing.
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { failureClass } from "../src/ws/session-run/outcome.js";

test("a database refusal's class is SQLiteError, in process and as the write worker names it, and an unknown name is none", () => {
  const db = new Database(":memory:");
  let refused: unknown;
  try {
    db.query("SELECT * FROM ithaca_missing").all();
  } catch (error) {
    refused = error;
  } finally {
    db.close();
  }
  expect(failureClass(refused), "FAILURE_CLASS_SQLITE_IN_PROCESS").toBe("SQLiteError");
  // What the write worker's decoder rebuilds: an Error carrying the class name it was sent.
  const decoded = Object.assign(new Error("no such table: ithaca_missing"), {
    name: "SQLiteError",
  });
  expect(failureClass(decoded), "FAILURE_CLASS_SQLITE_ACROSS_THE_WORKER").toBe("SQLiteError");
  const renamed = Object.assign(new Error("Charybdis"), { name: "CharybdisError" });
  expect(failureClass(renamed), "FAILURE_CLASS_UNLISTED_NAME_IS_NONE").toBeUndefined();
  expect(failureClass(new Error("Scylla")), "FAILURE_CLASS_PLAIN_ERROR").toBe("Error");
});
