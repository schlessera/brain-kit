/**
 * One start of the real server for `scripts/prove-sqlite-library.ts` (#2776):
 * a written Odysseus session with recorded Activity, exported over HTTP. The
 * network guard of the test preload is in force; there is no model and no key.
 */
import { writeFileSync } from "node:fs";
import {
  describeSessionExportRefusal,
  type SessionExportList,
  type SessionExportStatus,
} from "@schlessera/brain-ui-sdk/protocol";
import { ActivityRows, lines } from "../../helpers/evidence-fixture.js";
import { claudeHistory, recordActivity } from "../../helpers/evidence-histories.js";
import { HeldSource } from "../../helpers/exports-fixture.js";
import { seedServingDb } from "../../helpers/serving-seed.js";
import { EXPORTS_PATH, json, SessionExportApp } from "../../helpers/session-export-app.js";
import { askConnection, type LoadedLibrary } from "./ask-connection.js";

/** What one start said about its SQLite, each part read where a person would read it. */
export interface StartReport {
  /** The app's own open connection. Everything else has to agree with it. */
  readonly connection: LoadedLibrary;
  /** The connection opened before the bootstrap, in the two starts that have one. */
  readonly first: LoadedLibrary | null;
  readonly log: readonly string[];
  readonly status: SessionExportList["limits"]["sqlite"];
  readonly exported: SessionExportStatus;
  readonly explanation: string | null;
}

export async function report(first: LoadedLibrary | null = null): Promise<void> {
  const source = new HeldSource();
  source.text = lines(claudeHistory());
  const app = await SessionExportApp.start(source.backend);
  try {
    seedServingDb(app.t.app.db, (db) => recordActivity(new ActivityRows(db)));
    const send = await app.as(app.owner);
    const { limits } = await json<SessionExportList>(await send(EXPORTS_PATH));
    const exported = await app.prepared(send);
    const answer: StartReport = {
      connection: askConnection(app.t.app.db),
      first,
      log: app.t.observability.logs
        .records()
        .map(({ body }) => String(body))
        .filter((line) => line.startsWith("session export:")),
      status: limits.sqlite,
      exported,
      explanation: exported.outcome ? describeSessionExportRefusal(exported.outcome).text : null,
    };
    writeFileSync(process.env.SQLITE_START_REPORT!, JSON.stringify(answer));
  } finally {
    await app.close();
  }
}
