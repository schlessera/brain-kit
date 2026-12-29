/** Another server process on the same database, stopped in the middle of an export. */
import { SessionExports } from "../../src/session-evidence/exports.js";
import { SETTINGS, TELEMACHUS } from "./exports-fixture.js";

const service = new SessionExports({
  dbPath: process.argv[2]!,
  settings: SETTINGS,
  authorize: () => true,
  backend: () => {
    process.stdout.write("holding\n");
    return new Promise(() => {});
  },
  sqlite: () => ({ version: null, sourceId: null, octetLength: "unknown", checkedAt: "" }),
});
const result = service.start(TELEMACHUS);
if ("refused" in result) throw new Error(JSON.stringify(result.refused));
setInterval(() => {}, 1_000);
