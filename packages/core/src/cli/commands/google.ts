import { googleApprovals, googleWrites } from "../../lib/google/approvals.js";
import { GOOGLE_VIEWS, type GoogleView } from "@schlessera/brain-common/internal/google-operations";
import {
  createStandaloneGoogle,
  printedGoogleJson,
  type GoogleEnvelope,
  type GoogleReadCommand,
  type StandaloneGoogle,
} from "../../lib/google/standalone.js";
import { inert } from "../../lib/google/approval.js";
import { readGoogleToolCatalogs } from "../../lib/google/tool-catalog.js";
import { parseArgs, UsageError } from "../io.js";
import type { CoreCommand } from "../types.js";

const USAGE = `brain google <command> [--json]

  approvals                                        List remembered approvals
  revoke <approval-id>                             Revoke a remembered approval
  writes                                           List this brain's standalone Gmail writes
  status [--catalog]                               Report policy, home, identity and scopes
  connect [address] [--write] [--remote [--auth-url URL]] [--credentials FILE]
                                                   Connect a Desktop OAuth client
  disconnect [--yes]                               Revoke the grant at Google and empty the home
  calendar calendars [--view V] [--limit N] [--cursor C]
  calendar events --start S --end E [--calendar HANDLE] [--view V] [--limit N] [--cursor C]
  calendar freebusy --start S --end E [--calendar HANDLE,… | --attendees ADDR,… [--duration-minutes N]]
  gmail search <query…> [--view V] [--limit N]
  gmail read thread <id> [--view V] [--cursor C]
  gmail read message <id> [--view V] [--body-offset N]
  gmail read draft <id> [--view V]
  gmail labels
  gmail modify <message-id…> [--add LABELS] [--remove LABELS]
  gmail draft create|update|reply [id] [--to ADDR,…] [--cc ADDR,…]
      [--bcc ADDR,…] [--subject TEXT] --body TEXT
  gmail send <draft-id> | trash <message-id…>

Calendar defaults to primary and the structured view. Use RFC 3339 times with
offsets. Calendar handles and page cursors expire after one hour. Reuse a
cursor with the same options. Only calendars and events allow --view content.
Incomplete busy intervals and suggestions cannot establish free time.

gmail modify and gmail draft create run card-less only under the policy's
google.standalone.reversible: allow, with BRAIN_GOOGLE_LEDGER set, in a
standalone home: a host home refuses them, as it refuses disconnect. A draft
update needs a hosted card, and draft reply a hosted conversation. Send and
trash always need the owner's card in a hosted conversation, so they refuse
here before any credential, ledger or request. Writes lists the undo record
BRAIN_GOOGLE_LEDGER keeps for each such write: its state, and why and when one
whose record could not be read was set aside. Approvals and writes read that
ledger, and nothing else, without changing it: they list nothing when its
file does not exist, and refuse when BRAIN_GOOGLE_LEDGER is unset.

Status is local. --catalog also lists the live tools of each Google MCP
server the policy turns on and compares them with the tools brain google
calls: ones missing from the list, listed with an input they no longer
accept, and listed ones it does not call. Names only; it calls no tool, and
sends nothing while status says the credential is unavailable.

Connect prints an authorization URL on stderr; open it in your browser.
--remote saves a ten-minute attempt; finish it with the same command plus
--auth-url URL. --credentials reads a Desktop client JSON; reconnect can reuse
its saved client. Connect asks for read access. With Gmail, --write also asks for its
modify scope, which every Gmail write needs, and a write on a connection
without it refuses. Reads use the governance policy and structured or content
views (default content for Gmail). Google approvals use the controlling terminal and
decline without one. Search returns one page; --cursor refuses because host
cursors require a server conversation. A thread read returns its first page,
which lists every message id (messages_listed); --cursor refuses for the same
reason, so read the rest with read message. A message body cut to fit one
result continues with --body-offset set to the result's next_body_offset.
Each read and search result is held to 40,000 characters as --json prints
it, its line end included.

Disconnect revokes the grant at Google, then deletes the home's Google files,
even when Google cannot be reached, and the account's undo records in
BRAIN_GOOGLE_LEDGER. It lists them and asks on the controlling terminal;
--yes skips the question, and without a terminal it refuses. A host home is
refused: the server's disconnect action purges the server's data too.

The home is BRAIN_UI_GOOGLE_HOME when set, else BRAIN_GOOGLE_HOME,
else $XDG_DATA_HOME/brain/google, else ~/.local/share/brain/google.
Set BRAIN_UI_GOOGLE_TOKEN_KEY for the host home, or BRAIN_GOOGLE_TOKEN_KEY
for standalone (at least 32 characters). A local agent with shell access
is inside the standalone boundary; this CLI has no session taint.

With --json, commands print { ok, operation, data } or { ok: false, operation,
error: { code, reason, message } }; a modify that stopped part way adds
partial, a draft write whose outcome is unknown or whose undo record could
not be kept adds the draft_id Google returned, and a modify over the policy's
google.limits.items_per_call adds count and limit to its error. Otherwise
successes print their data and refusals print their message on stderr.
Commands exit 0 or 1; disconnect exits 1 unless its status is complete.`;

/** A test's standalone service factory. */
export const googleCommandDeps: { create: (root: string) => StandaloneGoogle } = {
  create: (root) => createStandaloneGoogle({ root }),
};

const COMMON = ["json", "human"];
const READ_TARGETS = {
  thread: "gmail.thread.get",
  message: "gmail.message.get",
  draft: "gmail.draft.get",
} as const;

function only(
  flags: Record<string, string | boolean>,
  allowed: readonly string[],
  command: string,
): void {
  for (const key of Object.keys(flags))
    if (![...COMMON, ...allowed].includes(key))
      throw new UsageError(`Unsupported brain google ${command} flag: --${key}`);
}

function text(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new UsageError(`--${name} needs a value.`);
  return value;
}

function viewOf(flags: Record<string, string | boolean>): GoogleView | undefined {
  const value = text(flags, "view");
  if (value === undefined) return undefined;
  if (!(GOOGLE_VIEWS as readonly string[]).includes(value))
    throw new UsageError(`--view is ${GOOGLE_VIEWS.join(" or ")}.`);
  return value as GoogleView;
}

function limitOf(flags: Record<string, string | boolean>): number | undefined {
  const value = text(flags, "limit");
  if (value === undefined) return undefined;
  if (!/^\d{1,3}$/u.test(value)) throw new UsageError("--limit needs a whole number.");
  return Number(value);
}

// JSON already escapes C0 controls. Escape the remaining terminal controls as
// JSON escapes too, preserving the original values when a consumer parses them.
// A read's result is fitted to the budget as this prints it (#6039).
const safeJson = printedGoogleJson;

function human(envelope: GoogleEnvelope): void {
  if (!envelope.ok) {
    console.error(
      `Refused (${envelope.error.code}${envelope.error.reason ? `: ${envelope.error.reason}` : ""}): ${inert(envelope.error.message)}`,
    );
    if (envelope.partial)
      console.error(
        `Changed: ${envelope.partial.changed_message_ids.join(", ") || "none"}. Unchanged: ${envelope.partial.unchanged_message_ids.join(", ") || "none"}. Unknown: ${envelope.partial.unknown_message_ids.join(", ") || "none"}.`,
      );
    // A draft Google confirmed whose undo record was lost was verified; any other one was not (#5577).
    if (envelope.draft_id)
      console.error(
        `Draft: ${envelope.draft_id}${envelope.error.reason === "recording_unavailable" ? "" : " (not verified)"}.`,
      );
    return;
  }
  console.log(safeJson(envelope.data));
}

export const googleCommand: CoreCommand = {
  flags: {
    boolean: ["catalog", "remote", "write", "yes"],
    value: [
      "add",
      "attendees",
      "auth-url",
      "bcc",
      "body",
      "body-offset",
      "calendar",
      "cc",
      "credentials",
      "cursor",
      "duration-minutes",
      "end",
      "limit",
      "remove",
      "start",
      "subject",
      "to",
      "view",
    ],
  },
  summary:
    "Google Workspace: status, connect, disconnect, Calendar reads, Gmail reads and reversible Gmail writes",
  helpBlock: USAGE,
  async run(args, cli) {
    const { args: positional, flags } = parseArgs(args, true, googleCommand.flags.value);
    const [word, ...rest] = positional;
    if (!word) throw new UsageError(`Usage: ${USAGE.split("\n")[0]}`);
    const service = () => googleCommandDeps.create(cli.brain.root);
    let envelope: GoogleEnvelope;
    switch (word) {
      case "approvals":
      case "revoke":
        only(flags, [], word);
        if (
          (word === "approvals" && rest.length) ||
          (word === "revoke" && (rest.length !== 1 || !/^[a-zA-Z0-9-]{1,128}$/.test(rest[0]!)))
        )
          throw new UsageError("Usage: brain google approvals | revoke <approval-id> [--json]");
        envelope = googleApprovals(cli.brain.root, word, rest[0]);
        break;
      case "writes":
        only(flags, [], "writes");
        if (rest.length) throw new UsageError("brain google writes takes no arguments.");
        envelope = googleWrites(cli.brain.root);
        break;
      case "status": {
        only(flags, ["catalog"], "status");
        if (rest.length) throw new UsageError("brain google status takes no arguments.");
        const google = service();
        // Only on request: without --catalog, status sends Google nothing (#5604). The check never changes status's own answer.
        if (flags.catalog !== true) {
          envelope = await google.status();
          break;
        }
        const inspection = await google.inspection();
        envelope = inspection.status;
        if (envelope.ok)
          envelope = {
            ...envelope,
            data: {
              ...(envelope.data as Record<string, unknown>),
              catalog: await readGoogleToolCatalogs(inspection),
            },
          };
        break;
      }
      case "connect": {
        only(flags, ["write", "remote", "auth-url", "credentials"], "connect");
        if (rest.length > 1)
          throw new UsageError(
            "Usage: brain google connect [address] [--write] [--remote [--auth-url URL]] [--credentials FILE]",
          );
        const authUrl = text(flags, "auth-url");
        if (authUrl !== undefined && flags.remote !== true)
          throw new UsageError("--auth-url finishes a brain google connect --remote.");
        const credentials = text(flags, "credentials");
        envelope = await service().connect({
          ...(rest[0] ? { address: rest[0] } : {}),
          write: flags.write === true,
          remote: flags.remote === true,
          ...(authUrl !== undefined ? { authUrl } : {}),
          ...(credentials ? { credentials } : {}),
        });
        break;
      }
      case "disconnect":
        only(flags, ["yes"], "disconnect");
        if (rest.length) throw new UsageError("brain google disconnect takes no arguments.");
        envelope = await service().disconnect({ yes: flags.yes === true });
        break;
      case "calendar": {
        const [target, ...extra] = rest;
        if (
          extra.length ||
          (target !== "calendars" && target !== "events" && target !== "freebusy")
        )
          throw new UsageError("Usage: brain google calendar calendars|events|freebusy …");
        const page = ["view", "limit", "cursor"];
        const range = ["start", "end", "calendar"];
        only(
          flags,
          target === "calendars"
            ? page
            : target === "events"
              ? [...range, ...page]
              : [...range, "view", "attendees", "duration-minutes"],
          "calendar " + target,
        );
        const calendar = text(flags, "calendar"),
          attendees = text(flags, "attendees"),
          duration = text(flags, "duration-minutes");
        if (duration !== undefined && !/^\d{1,4}$/.test(duration))
          throw new UsageError("--duration-minutes needs a whole number.");
        const view = viewOf(flags),
          limit = limitOf(flags),
          cursor = text(flags, "cursor");
        envelope = await service().calendar({
          target,
          ...(view !== undefined ? { view } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
          ...(target === "calendars"
            ? {}
            : { start: text(flags, "start"), end: text(flags, "end") }),
          ...(target === "events" ? { calendar: calendar ?? "primary" } : {}),
          ...(target === "freebusy" && (calendar !== undefined || attendees === undefined)
            ? { calendars: (calendar ?? "primary").split(",") }
            : {}),
          ...(attendees !== undefined ? { attendees: attendees.split(",") } : {}),
          ...(duration !== undefined ? { duration_minutes: Number(duration) } : {}),
        });
        break;
      }
      case "gmail": {
        const [verb, ...words] = rest;
        if (verb === "send" || verb === "trash") {
          only(flags, [], "gmail irreversible write");
          if (!words.length || (verb === "send" && words.length !== 1))
            throw new UsageError("The command needs its target id(s).");
          envelope = await service().write(
            verb === "send" ? "gmail.draft.send" : "gmail.trash",
            verb === "trash" ? { message_ids: words } : { draft_id: words[0] },
          );
          break;
        }
        if (verb === "modify") {
          only(flags, ["add", "remove"], "gmail modify");
          if (!words.length) throw new UsageError("gmail modify needs message ids.");
          const add = text(flags, "add"),
            remove = text(flags, "remove");
          envelope = await service().write("gmail.modify", {
            message_ids: words,
            ...(add !== undefined ? { add_label_ids: add.split(",") } : {}),
            ...(remove !== undefined ? { remove_label_ids: remove.split(",") } : {}),
          });
          break;
        }
        if (verb === "draft") {
          only(flags, ["to", "cc", "bcc", "subject", "body"], "gmail draft");
          const [action, id, ...extra] = words;
          if (
            (action !== "create" && action !== "update" && action !== "reply") ||
            extra.length ||
            (action === "create" ? id !== undefined : id === undefined)
          )
            throw new UsageError(
              "Usage: brain google gmail draft create|update|reply [id] --to ADDRESS --subject TEXT --body TEXT",
            );
          const input: Record<string, unknown> = {
            action,
            ...(id ? (action === "reply" ? { message_id: id } : { draft_id: id }) : {}),
          };
          for (const key of ["to", "cc", "bcc", "subject", "body"]) {
            const value = text(flags, key);
            if (value !== undefined)
              input[key] = ["to", "cc", "bcc"].includes(key) ? value.split(",") : value;
          }
          envelope = await service().write("gmail.draft.save", input);
          break;
        }
        let operation: GoogleReadCommand;
        let input: Record<string, unknown>;
        if (verb === "search") {
          only(flags, ["view", "limit", "cursor"], "gmail search");
          if (!words.length)
            throw new UsageError(
              "brain google gmail search needs a query (Gmail search syntax; put -- before words that start with --).",
            );
          const view = viewOf(flags);
          const limit = limitOf(flags);
          const cursor = text(flags, "cursor");
          operation = "gmail.search";
          input = {
            query: words.join(" "),
            ...(view ? { view } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(cursor !== undefined ? { cursor } : {}),
          };
        } else if (verb === "read") {
          const [target, id, ...extra] = words;
          if (!target || !(target in READ_TARGETS) || id === undefined || extra.length)
            throw new UsageError(
              "Usage: brain google gmail read thread|message|draft <id> [--view structured|content] [--cursor C] [--body-offset N]",
            );
          // A thread pages with --cursor, a message's body with --body-offset (#6012).
          only(
            flags,
            [
              "view",
              ...(target === "thread" ? ["cursor"] : []),
              ...(target === "message" ? ["body-offset"] : []),
            ],
            `gmail read ${target}`,
          );
          const view = viewOf(flags);
          const cursor = text(flags, "cursor");
          const offset = text(flags, "body-offset");
          if (offset !== undefined && !/^\d{1,15}$/u.test(offset))
            throw new UsageError("--body-offset needs a whole number.");
          operation = READ_TARGETS[target as keyof typeof READ_TARGETS];
          input = {
            target,
            id,
            ...(view ? { view } : {}),
            ...(cursor !== undefined ? { cursor } : {}),
            ...(offset !== undefined ? { body_offset: Number(offset) } : {}),
          };
        } else if (verb === "labels") {
          only(flags, [], "gmail labels");
          if (words.length) throw new UsageError("brain google gmail labels takes no arguments.");
          operation = "gmail.labels.list";
          input = { target: "labels" };
        } else {
          throw new UsageError("Usage: brain google gmail search|read|labels …");
        }
        envelope = await service().read(operation, input);
        break;
      }
      default:
        throw new UsageError(`Unknown brain google command: ${word}. ${USAGE.split("\n")[0]}`);
    }
    if (cli.json) console.log(safeJson(envelope));
    else human(envelope);
    // A disconnect that left the grant at Google or a file in the home has a step left for the owner.
    if (envelope.ok && envelope.operation === "disconnect")
      return (envelope.data as { status?: unknown }).status === "complete" ? 0 : 1;
    return envelope.ok ? 0 : 1;
  },
};
