/** Synthetic Odysseus mail on example.com, 2026-07-12, served by the loopback MCP fixture. */
import { GOOGLE_GMAIL_WRITE_SCOPE, writeGoogleTokenFile } from "@schlessera/brain-common/internal/google-token";
import type { McpMessage } from "@schlessera/brain-common/internal/google-mcp";
import { fakeMcp, type Listed, type Step } from "../../../common/tests/support/google-mcp.js";

export const HALL = "19a0c3d2e4f50601";
export const HALL_REPLY = "19a0c3d2e4f50602";
export const SWINE = "19a0c3d2e4f50700";
export const DRAFT = "r-1234567890123456789";
export const MISSING = "19a0c3d2e4f5ffff";
/** Words only the hall thread's text holds: a structured result must never carry them. */
export const HALL_TEXT = ["Suitors at the hall", "penelope@example.com"];

export function ithacaMail(): Record<string, Step> {
  const first: McpMessage = { id: HALL, threadId: HALL, labelIds: ["INBOX", "CATEGORY_PERSONAL"],
    subject: HALL_TEXT[0], sender: HALL_TEXT[1], toRecipients: ["odysseus@example.com"],
    date: "2026-07-12T08:00:00Z", internalDate: "1783843200000", plaintextBody: "The suitors are still at the hall.", snippet: "Penelope waits.",
    addressDisplayNames: [{ emailAddress: HALL_TEXT[1], displayName: "Penelope" }, { emailAddress: "odysseus@example.com", displayName: "Odysseus" }] };
  const reply: McpMessage = { id: HALL_REPLY, threadId: HALL, labelIds: ["INBOX", "UNREAD", "Label_12"],
    subject: HALL_TEXT[0], sender: "telemachus@example.com", toRecipients: ["penelope@example.com"],
    date: "2026-07-12T09:00:00Z", internalDate: "1783846800000", plaintextBody: "I will sail for Pylos.", snippet: "The ship is ready.",
    addressDisplayNames: [{ emailAddress: "telemachus@example.com", displayName: "Telemachus" }] };
  const swine: McpMessage = { id: SWINE, threadId: SWINE, labelIds: ["INBOX", "STARRED"],
    subject: "The swine are fed", sender: "eumaeus@example.com", plaintextBody: "The swine are safe." };
  const hall = { id: HALL, messages: [first, reply], messageCount: 2 };
  const yard = { id: SWINE, messages: [swine], messageCount: 1 };
  return {
    search_threads: { data: { threads: [hall, yard], nextPageToken: "09876543210987654321" } },
    [`get_thread ${HALL}`]: { data: hall }, [`get_thread ${SWINE}`]: { data: yard },
    // A thread read lists the thread, then reads its page's messages one at a time (#6012).
    [`get_message ${HALL}`]: { data: first }, [`get_message ${HALL_REPLY}`]: { data: reply },
    [`get_message ${SWINE}`]: { data: swine },
    [`get_draft ${DRAFT}`]: { data: { ...reply, id: DRAFT, messageId: HALL_REPLY } },
    list_labels: { data: { labels: [{ labelId: "INBOX", name: "INBOX", labelType: "SYSTEM" },
      { labelId: "Label_12", name: "Ithaca/Household", labelType: "USER" }] } },
  };
}

export function calendarCatalog(): Listed[] {
  const string = { type: "string" },
    integer = { type: "integer" },
    page = { pageSize: integer, pageToken: string };
  return [
    { name: "list_calendars", inputSchema: { type: "object", properties: page } },
    {
      name: "list_events",
      inputSchema: {
        type: "object",
        properties: {
          ...page,
          calendarId: string,
          startTime: string,
          endTime: string,
          timeZone: string,
        },
      },
    },
    {
      name: "search_events",
      inputSchema: { type: "object", properties: { ...page, query: string }, required: ["query"] },
    },
    {
      name: "get_event",
      inputSchema: {
        type: "object",
        properties: { calendarId: string, eventId: string },
        required: ["eventId"],
      },
    },
    {
      name: "suggest_time",
      inputSchema: {
        type: "object",
        properties: {
          attendeeEmails: { type: "array", items: string },
          startTime: string,
          endTime: string,
          timeZone: string,
          durationMinutes: integer,
        },
        required: ["attendeeEmails", "startTime", "endTime"],
      },
    },
  ];
}

export function createIthacaMcp(overrides: Record<string, Step | Step[]> = {}, onCall?: (name: string) => void, tools?: Listed[]) {
  const mail = { ...ithacaMail(), ...overrides };
  const fake = fakeMcp({ onCall, tools, respond: (name, args) => {
    const step = mail[`${name} ${args.threadId ?? args.messageId ?? args.draftId}`] ?? mail[name];
    return (Array.isArray(step) ? step.shift() : step) ?? { result: { isError: true } };
  } });
  return { ...fake, callsOf: (name: string) => fake.requests.filter(request => request.method === "tools/call" && request.params.name === name) };
}

/** A governance policy file's front matter enabling Gmail for the configured account, with optional extra keys. */
export function ithacaPolicy(options: { hidden?: string[]; extra?: string } = {}): string {
  return [
    "google:",
    "  enabled: true",
    "  account: odysseus@example.com",
    "  services: [gmail]",
    ...(options.hidden ? ["  gmail:", `    hidden_labels: [${options.hidden.join(", ")}]`] : []),
    ...(options.extra ? [options.extra] : []),
  ].join("\n");
}

/** Two more messages of the hall thread, for a thread longer than one content page (#6012 review F4). */
export const HALL_FEAST = "19a0c3d2e4f50603";
export const HALL_BOW = "19a0c3d2e4f50604";
/**
 * The hall thread grown past one content page (#6012): its listing has no bodies; the first message's long letter
 * fills the page, the feast's answer is over the transport's response cap (a refusal on the page), and the bow's
 * letter waits for the next page, so the first page only lists it.
 */
export function pagedHall(): Record<string, Step> {
  const first = ithacaMail()[`get_message ${HALL}`]!.data as McpMessage;
  const letter = "The suitors feast in the hall while the loom waits for Penelope. ".repeat(500);
  const opening: McpMessage = { ...first, plaintextBody: letter };
  const feast: McpMessage = { ...first, id: HALL_FEAST, subject: "The feast", internalDate: "1783846800000",
    plaintextBody: "The suitors feast. ".repeat(500_000) };
  const bow: McpMessage = { ...first, id: HALL_BOW, subject: "The bow", internalDate: "1783850400000", plaintextBody: letter };
  const listed = [opening, feast, bow].map(({ plaintextBody: _body, ...message }) => message);
  return {
    [`get_thread ${HALL}`]: { data: { id: HALL, messages: listed, messageCount: 3 } },
    [`get_message ${HALL}`]: { data: opening }, [`get_message ${HALL_FEAST}`]: { data: feast },
    [`get_message ${HALL_BOW}`]: { data: bow },
  };
}

/** A full text body beyond the model's cap. */
export function longLetter(chars: number): { text: string; answer: Step } {
  const lines: string[] = [];
  for (let line = 1; lines.join("\n").length < chars; line++) lines.push(`Day ${line}: the ship holds its course for Pylos.`);
  const text = `${lines.join("\n").slice(0, chars - 18)}\nThe end of Pylos.`;
  const message = ithacaMail()[`get_message ${HALL_REPLY}`]!.data as McpMessage;
  return { text, answer: { data: { ...message, plaintextBody: text, sizeEstimate: text.length + 1024 } } };
}

export const GOOGLE_TEST_KEY = "penelope-weaves-by-day-unweaves-by-night-0123";
export const googleTokenFetch = async () => Response.json({ access_token: "loom", token_type: "Bearer", expires_in: 3600 });
/** The grant `brain google connect` stores; a write needs `connect --write`'s grant, with the Gmail write scope (#5518). */
export const GOOGLE_READ_GRANT = ["https://www.googleapis.com/auth/gmail.readonly"];
export const GOOGLE_WRITE_GRANT = [...GOOGLE_READ_GRANT, GOOGLE_GMAIL_WRITE_SCOPE];
export const seedGoogleToken = (home: string, scopes: readonly string[] = GOOGLE_READ_GRANT) => writeGoogleTokenFile(home, {
  version: 1, clientId: "ithaca-client.apps.example.com", clientSecret: "loom-client", refreshToken: "loom-refresh",
  account: { email: "odysseus@example.com" }, scopes: [...scopes],
  connectedAt: "2026-07-12T09:00:00Z",
}, GOOGLE_TEST_KEY);

/**
 * A training gate (#5127) that lets every call run: for tests of what follows
 * it. The gate itself is proven in `google-training.test.ts`.
 */
export const TRAINING_CONFIRMED: import("../../src/google/training.js").GoogleTrainingGate = { admit: async () => ({ ok: true, recheck: () => null }),
  retained: async () => null, holds: () => null };
