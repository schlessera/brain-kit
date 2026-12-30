// Production-sized typed tool outputs for the history replication tests
// (#4652): a GitHub issue read and a Gmail message read in the Odyssey world,
// each validated against its tool's real result schema, so a test can only
// replay what the host really records. Every address is on example.com or a
// reserved `.example` domain and every instant is a literal.

import {
  GITHUB_ISSUE_READ_CONTRACT,
  GITHUB_RESULT_SCHEMAS,
  GITHUB_TOOL_NAMES,
  GMAIL_READ_CONTRACT,
  GMAIL_TOOL_NAMES,
  GOOGLE_RESULT_SCHEMAS,
  visibleToolName,
} from "@schlessera/brain-ui-sdk/tool-contracts";

/** The contracts a typed renderer parses these outputs with, payload included. */
export const GITHUB_READ = {
  ...GITHUB_ISSUE_READ_CONTRACT,
  payload: GITHUB_RESULT_SCHEMAS[GITHUB_TOOL_NAMES.read],
};
export const GMAIL_READ = {
  ...GMAIL_READ_CONTRACT,
  payload: GOOGLE_RESULT_SCHEMAS[GMAIL_TOOL_NAMES.read],
};

/** The names the history records, as the Claude bridge spells them. */
export const GITHUB_READ_NAME = visibleToolName(GITHUB_TOOL_NAMES.read, "mcp__brain-ui__");
export const GMAIL_READ_NAME = visibleToolName(GMAIL_TOOL_NAMES.read, "mcp__brain-ui__");

const FETCHED = "2026-07-12T09:00:00Z";

/** `length` characters of the cellar tally, one numbered night per line. */
function cellarTally(length: number, from = 1): string {
  let out = "";
  for (let night = from; out.length < length; night++)
    out += `Night ${night}: the suitors broached amphora ${night}; the tally and the ledger disagree by one.\n`;
  return out.slice(0, length);
}

/** `length` characters of Calypso's raft log, one numbered log per line. */
function raftLog(length: number): string {
  let out = "";
  for (let log = 1; out.length < length; log++)
    out += `Log ${log}: cut on the point, dried, and lashed to the raft.\n`;
  return out.slice(0, length);
}

const URL_ = (path: string) => `https://github.com/ithaca/hall/${path}`;
const author = (login: string) => ({ login, is_bot: false, author_association: "MEMBER" });

/**
 * A GitHub issue read at the size the host really returns for a busy issue:
 * a 12,000-character body and a full page of 30 comments, about 50 kB.
 */
export function githubIssueRead(number: number): string {
  const body = cellarTally(12_000);
  const comments = Array.from({ length: 30 }, (_, i) => {
    const text = cellarTally(1_100, i * 10 + 1);
    return {
      id: 600_000 + number * 100 + i,
      author: author(i % 2 ? "philoetius" : "eurycleia"),
      created_at: "2026-07-10T21:00:00Z",
      updated_at: "2026-07-10T21:00:00Z",
      body: text,
      body_length: text.length,
      body_truncated: false,
      html_url: URL_(`issues/${number}#issuecomment-${600_000 + number * 100 + i}`),
    };
  });
  const result = GITHUB_RESULT_SCHEMAS[GITHUB_TOOL_NAMES.read].parse({
    ok: true,
    tool: GITHUB_TOOL_NAMES.read,
    result: {
      kind: "issue",
      repository: "ithaca/hall",
      number,
      title: "Suitors keep draining the wine store",
      title_truncated: false,
      state: "open",
      state_reason: null,
      locked: false,
      author: author("eurycleia"),
      labels: { items: [{ name: "stores", color: "0e8a16", description: null }], total_count: 1, has_more: false },
      created_at: "2026-07-06T09:00:00Z",
      updated_at: "2026-07-11T09:00:00Z",
      closed_at: null,
      body,
      body_length: body.length,
      body_truncated: false,
      comments: { items: comments, total_count: 41, has_more: true },
      html_url: URL_(`issues/${number}`),
      fetched_at: FETCHED,
    },
  });
  return JSON.stringify(result);
}

/** A small GitHub issue read: no pass cuts it. */
export function smallGithubIssueRead(): string {
  const body = "Three amphorae a night. The cellar tally no longer matches the ledger.";
  return JSON.stringify(
    GITHUB_RESULT_SCHEMAS[GITHUB_TOOL_NAMES.read].parse({
      ok: true,
      tool: GITHUB_TOOL_NAMES.read,
      result: {
        kind: "issue",
        repository: "ithaca/hall",
        number: 388,
        title: "Suitors keep draining the wine store",
        title_truncated: false,
        state: "open",
        state_reason: null,
        locked: false,
        author: author("eurycleia"),
        labels: { items: [], total_count: 0, has_more: false },
        created_at: "2026-07-06T09:00:00Z",
        updated_at: "2026-07-11T09:00:00Z",
        closed_at: null,
        body,
        body_length: body.length,
        body_truncated: false,
        comments: { items: [], total_count: 0, has_more: false },
        html_url: URL_("issues/388"),
        fetched_at: FETCHED,
      },
    }),
  );
}

/**
 * A Gmail message read at the host's cap: the body cut at 32,768 characters,
 * as the #4210 review reproduced it (about 33 kB once enveloped).
 */
export function gmailMessageRead(index: number): string {
  const full = raftLog(39_000);
  const id = `19a1c6f2a19c${String(index).padStart(4, "0")}`;
  return JSON.stringify(
    GOOGLE_RESULT_SCHEMAS[GMAIL_TOOL_NAMES.read].parse({
      ok: true,
      tool: GMAIL_TOOL_NAMES.read,
      result: {
        kind: "message",
        view: "content",
        message: {
          message_id: id,
          thread_id: "19a1c0de0f2b4a01",
          internal_date: "2026-07-11T16:02:00Z",
          labels: [
            { id: "INBOX", name: "INBOX" },
            { id: "Label_5", name: "Raft" },
          ],
          size_bucket: "under_100kb",
          unread: true,
          starred: false,
          has_attachment: false,
          attachment_count: 0,
          untrusted: {
            body_length: full.length,
            from: "Calypso <calypso@example.com>",
            to: "Odysseus <odysseus@example.com>",
            cc: null,
            bcc: null,
            reply_to: null,
            subject: "Re: The raft",
            date: "Sat, 11 Jul 2026 18:02:00 +0200",
            snippet: "Log 1: cut on the point, dried, and lashed to the raft.",
            body_text: full.slice(0, 32_768),
            body_truncated: true,
            attachments: [],
          },
        },
      },
    }),
  );
}

/** A plain-text output no renderer parses: a long shell log. */
export function shellLog(length: number): string {
  let out = "";
  for (let i = 1; out.length < length; i++)
    out += `[${String(i).padStart(5, "0")}] axe ${i % 12} lined up; bow strung; shot cleared.\n`;
  return out.slice(0, length);
}
