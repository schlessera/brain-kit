import { openDatabase } from "../../lib/db.js";
import { acceptMtimes } from "../../lib/hygiene.js";
import { recordMtimes } from "../../lib/mtime-operations.js";
import type { CoreCommand } from "../types.js";
import { emit, parseArgs, UsageError } from "../io.js";

const HELP = `brain accept-mtime [--revoke] [path] — acknowledge indexed mechanical edits

Stops silent-edit checks for the exact indexed content of one path or all
documents. Use --revoke to flag those edits again. Index changed files first.
Sync shares an acknowledgement once the exact content is committed. Until then
it exists only in the local index.`;

export const acceptMtimeCommand: CoreCommand = {
  summary: "Acknowledge indexed mechanical edits so silent-edit checks stop flagging them",
  flags: { boolean: ["revoke"], value: [] },
  helpBlock: HELP,
  async run(args, cli) {
    const { args: pos, flags } = parseArgs(args, true, [], acceptMtimeCommand.flags.boolean);
    // Plain `accept-mtime` keeps ignoring these: its output for each input is a
    // contract. `--revoke` has no older callers, so it refuses what it ignores.
    if (flags.revoke) {
      for (const key of Object.keys(flags))
        if (!["json", "human", "revoke"].includes(key))
          throw new UsageError(`Unsupported accept-mtime --revoke flag: --${key}`);
      if (pos.length > 1 || pos[0] === "")
        throw new UsageError("Usage: brain accept-mtime --revoke [path]");
    }
    const db = openDatabase(cli.brain.dbPath);
    try {
      const relPath = pos[0];

      const changed = flags.revoke
        ? recordMtimes(db, "revoke", relPath)
        : // An empty path, like none, accepts every document.
          acceptMtimes(db, relPath || undefined);
      if (relPath && changed === 0) {
        throw new UsageError(`No indexed document found at: ${relPath}`);
      }

      if (flags.revoke) {
        emit(cli.json, { revoked: changed, path: relPath ?? "(all)" }, () => {
          console.log(`Revoked acknowledgement for ${changed} document(s).`);
        });
        return;
      }
      emit(cli.json, { accepted: changed, path: relPath ?? "(all)" }, () => {
        console.log(
          `Acknowledged the indexed content of ${changed} document(s)${relPath ? ` (${relPath})` : ""}.`,
        );
      });
    } finally {
      db.close();
    }
  },
};
