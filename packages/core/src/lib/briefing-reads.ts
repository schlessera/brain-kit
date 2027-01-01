/**
 * The index reads `brain briefing` makes for its sections, kept out of the
 * command so the CLI holds no SQL. The silent-edit section reads
 * `silentEdits` (hygiene.ts), the one query hygiene shares.
 */
import type { Database } from "bun:sqlite";
import { nullable, rowShape, text } from "@schlessera/brain-common/internal/sqlite-rows";

const focusLinkedDocumentRow = rowShape<FocusLinkedDocument>("focus linked document", {
  path: text,
  title: text,
  type: text,
  updated: text,
  summary: nullable(text),
});
const deadlineRow = rowShape<DeadlineRow>("deadline", {
  deadline: text,
  path: text,
  title: text,
  summary: nullable(text),
});
const overdueReviewRow = rowShape<OverdueReviewRow>("overdue review", {
  next_review: text,
  path: text,
  title: text,
});

/** A document the focus document links to. */
interface FocusLinkedDocument {
  path: string;
  title: string;
  type: string;
  updated: string;
  summary: string | null;
}

/** Every indexed document `path` wiki-links to, most recently updated first. */
export function focusLinkedDocuments(db: Database, path: string): FocusLinkedDocument[] {
  return focusLinkedDocumentRow.all(
    db
      .prepare(
        `SELECT d.path, d.title, d.type, d.updated, d.summary
       FROM links l
       JOIN documents d ON d.id = l.target_id
       WHERE l.source_id = (SELECT id FROM documents WHERE path = ?)
       ORDER BY d.updated DESC`,
      )
      .all(path),
  );
}

/** A non-archived document with a deadline. */
interface DeadlineRow {
  deadline: string;
  path: string;
  title: string;
  summary: string | null;
}

/** Non-archived documents whose deadline falls in `from`..`to` (inclusive), soonest first. */
export function upcomingDeadlines(db: Database, from: string, to: string): DeadlineRow[] {
  return deadlineRow.all(
    db
      .prepare(
        `SELECT deadline, path, title, summary FROM documents
       WHERE deadline >= ? AND deadline <= ? AND status != 'archived'
       ORDER BY deadline ASC`,
      )
      .all(from, to),
  );
}

/** A non-archived document whose `next_review` has passed. */
interface OverdueReviewRow {
  next_review: string;
  path: string;
  title: string;
}

/** Non-archived documents whose `next_review` is before `today`, longest overdue first. */
export function overdueReviewRows(db: Database, today: string): OverdueReviewRow[] {
  return overdueReviewRow.all(
    db
      .prepare(
        `SELECT next_review, path, title FROM documents
       WHERE next_review IS NOT NULL AND next_review < ? AND status != 'archived'
       ORDER BY next_review ASC`,
      )
      .all(today),
  );
}
