/**
 * The mutation of C1: the server names the version that was asked for instead
 * of the one its connection found. The proof must call such a server wrong.
 */
import { plugin } from "bun";
import { readFileSync } from "node:fs";

const REAL = "const { version, sourceId, octetLength } = sqlite;";
const LINE = "const library = `SQLite ${sqlite.version ??";
plugin({
  name: "reports-the-request",
  setup(build) {
    build.onLoad({ filter: /session-evidence[\\/]capability\.ts$/ }, ({ path }) => {
      const source = readFileSync(path, "utf8");
      for (const part of [REAL, LINE])
        if (source.split(part).length !== 2) throw new Error(`the mutation no longer fits: ${part}`);
      const asked = "process.env.SQLITE_START_REQUESTED";
      return {
        loader: "ts",
        contents: source
          .replace(REAL, `const { sourceId, octetLength } = sqlite, version = ${asked}!;`)
          .replace(LINE, `const library = \`SQLite \${${asked} ??`),
      };
    });
  },
});
