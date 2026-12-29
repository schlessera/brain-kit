/** C2: an import that opens a database stands before the bootstrap's. Lint refuses this order. */
import { first } from "./opens-a-database.js";
import "../../../src/db/sqlite-bootstrap.js";
import { test } from "bun:test";
import { report } from "./report.js";

test("the server starts although an import opened a database first", () => report(first));
