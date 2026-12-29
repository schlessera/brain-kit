/** What storage refused at startup is settled while the host runs, and stays counted until then (#4437). */
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { JournalStorageUnavailable } from "../src/brain/journal-accounting.js";
import { JournalCapacityError } from "../src/brain/journal-objects.js";
import { SELF } from "../src/brain/writer-gate.js";
import { createSettingsWrites } from "../src/db/settings-writes.js";
import {
  codeMetadata,
  inBrainCodeJournal,
  refusingWriter,
} from "./helpers/code-checkout-journal.js";

for (const refusal of [
  new JournalCapacityError(),
  new JournalStorageUnavailable("Poseidon holds the harbour"),
])
  test(`records startup could not settle are settled while idle, without a restart: ${refusal.constructor.name}`, async () => {
    const f = inBrainCodeJournal();
    let journal = f.journal;
    const turns = ["aeaea", "ogygia", "scheria"];
    for (const turn of turns) {
      await journal.begin(turn, codeMetadata, () => {});
      await journal.finish(turn);
    }
    // Two turns and a revert of a process that is gone, and one of each whose process runs.
    const interrupt = (turn: string, start: string) => ({
      sql: "UPDATE turn_journal_turns SET ended_at=NULL,state='recording',pid=?,pid_start=? WHERE turn_id=?",
      params: [SELF.pid, start, turn],
    });
    const revert = (id: string, start: string) => ({
      sql: "INSERT INTO turn_journal_code_reverts(id,principal_id,session_id,turn_id,checkout,state,pid,pid_start) VALUES (?,'odysseus','ithaca','scheria','workspaces/argo','applying',?,?)",
      params: [id, SELF.pid, start],
    });
    await journal.writeOperation([
      interrupt("aeaea", "retired-owner"),
      interrupt("ogygia", "retired-owner"),
      interrupt("scheria", SELF.start),
      revert("left", "retired-owner"),
      revert("running", SELF.start),
    ]);
    await journal.close();
    let refusing = true;
    const { writer, opened, close } = refusingWriter(f, (_name, statements) =>
      refusing && statements.some((entry) => /SET state='(partial|unknown)'/.test(entry.sql))
        ? refusal
        : undefined,
    );
    const published: string[] = [];
    try {
      journal = f.open({ writer, changed: (turn) => published.push(turn) });
      await journal.ready;
      const status = () => journal.cleanupStatus();
      expect(status().deferredRecovery, "EVERY_UNSETTLED_RECORD_IS_COUNTED").toMatchObject({
        unresolvedRecords: 3,
        firstCause: {
          step: "interrupted_turn",
          turnId: "aeaea",
          errorClass: refusal.constructor.name,
          cause: refusal.message,
        },
      });
      expect(
        opened.filter((url) => url.includes("settings-writes")),
        "ALL_DEFERRALS_SHARE_ONE_SETTINGS_CHANNEL",
      ).toHaveLength(1);

      const later = { kind: "checkpoint_release_retry", cause: "Aeolus let the winds out" };
      await createSettingsWrites(f.db, writer).setSetting("journal.cleanup.lastFailure", later);
      await journal.maintain();
      expect(status().deferredRecovery.unresolvedRecords, "A_LATER_FAILURE_ERASES_NONE").toBe(3);
      expect(status().lastFailure, "A_REPEATED_REFUSAL_REPLACES_NO_LATER_FAILURE").toEqual(later);

      refusing = false;
      await journal.maintain();
      const row = (turn: string) =>
        f.db
          .query(
            "SELECT state,ended_at IS NOT NULL AS ended FROM turn_journal_turns WHERE turn_id=?",
          )
          .get(turn);
      for (const turn of ["aeaea", "ogygia"])
        expect(row(turn), "THE_NEXT_IDLE_PASS_ENDS_THE_TURN").toEqual({
          state: "partial",
          ended: 1,
        });
      expect(
        f.db.query("SELECT id,state FROM turn_journal_code_reverts ORDER BY id").all(),
        "ONLY_THE_LEFT_REVERT_IS_MARKED",
      ).toEqual([
        { id: "left", state: "unknown" },
        { id: "running", state: "applying" },
      ]);
      expect(row("scheria"), "A_LIVE_PROCESS_KEEPS_ITS_TURN").toEqual({
        state: "recording",
        ended: 0,
      });
      expect(published, "ITS_CLIENTS_HEAR_ABOUT_IT").toEqual(["aeaea", "ogygia"]);
      expect(status().deferredRecovery).toEqual({ unresolvedRecords: 0, firstCause: null });
    } finally {
      await journal.close();
      await close();
      f.maintenance.cleanup();
      await f.native.close();
      f.db.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });
