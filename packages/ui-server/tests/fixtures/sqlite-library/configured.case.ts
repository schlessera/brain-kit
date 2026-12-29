/** P1–P3: the supported order. The bootstrap is first, so the configured library is the one in use. */
import "../../../src/db/sqlite-bootstrap.js";
import { test } from "bun:test";
import { report } from "./report.js";

test("the server starts and answers for one session", () => report());
