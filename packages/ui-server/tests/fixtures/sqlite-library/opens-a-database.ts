/** What a host's own module may do at import: open a database, and so load SQLite. */
import { Database } from "bun:sqlite";
import { askConnection } from "./ask-connection.js";

const database = new Database(":memory:");
export const first = askConnection(database);
