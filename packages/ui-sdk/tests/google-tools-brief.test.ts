/**
 * The fixed system brief sends Gmail through the host tools (#4207, plan §9),
 * and states the note rule before the first write (#6034), in the words its
 * refusals use.
 */
import { expect, test } from "bun:test";
import { buildSystemPromptAppend } from "../src/server/index.js";
import {
  GOOGLE_NOTE_GUIDANCE,
  GOOGLE_NOTE_NOTHING_WRITTEN,
  GOOGLE_NOTE_RUN_WORDS,
  GOOGLE_NOTE_SHELL_GUIDANCE,
  GOOGLE_NOTE_SOURCE_LINE,
} from "../src/tool-contracts/index.js";

const PI = {
  search: "brain_google_gmail_search",
  read: "brain_google_gmail_read",
  modify: "brain_google_gmail_modify",
  trash: "brain_google_gmail_trash",
  draft: "brain_google_gmail_draft",
  send: "brain_google_gmail_send",
};
const CLAUDE = Object.fromEntries(
  Object.entries(PI).map(([key, name]) => [key, `mcp__brain-ui__${name}`]),
) as typeof PI;
// Typed loosely, so the option a brief does not know yet is an assertion, not a type error.
const brief = (googleTools?: typeof PI) =>
  buildSystemPromptAppend({ ...(googleTools ? { googleTools } : {}) } as Parameters<
    typeof buildSystemPromptAppend
  >[0]);

test("the brief names the host Gmail tools under the backend's visible names, the structured view and the refusals", () => {
  for (const [label, tools] of [
    ["claude", CLAUDE],
    ["pi", PI],
  ] as const) {
    const text = brief(tools);
    expect(text, `GOOGLE_BRIEF_HEADING ${label}`).toContain(
      "**Gmail goes through the host tools.**",
    );
    for (const name of Object.values(tools))
      expect(text, `GOOGLE_BRIEF_NAMES_TOOLS ${label}`).toContain(`\`${name}\``);
    expect(text, "GOOGLE_BRIEF_NO_CREDENTIAL").toContain(
      "so `curl`, WebFetch and shell commands cannot act as the user on Google.",
    );
    expect(text.replace(/\s+/g, " "), "GOOGLE_BRIEF_STRUCTURED_UNTAINTED").toContain(
      "ask for view structured when ids, labels and dates are enough to act on, which keeps this session untainted, and content only to read what was written.",
    );
    expect(text.replace(/\s+/g, " "), "GOOGLE_BRIEF_REFUSALS").toContain(
      "If these tools answer unavailable, policy_denied or approval_denied, report what they said and stop, except a policy_denied for items_per_call, which asks for a smaller call. brain_busy alone may be called again, once.",
    );
    expect(text, "GOOGLE_BRIEF_READ_APPROVAL").toContain(
      "A read may wait for the owner's approval.",
    );
    expect(text, "GOOGLE_BRIEF_NOTE_RULE").toContain(
      "Save facts, a summary in your own words and short quotes (fewer than 40 words in a row) from mail into notes.",
    );
    expect(text.replace(/\s+/g, " "), "GOOGLE_BRIEF_SOURCE_LINE").toContain(
      'To name the mail, end the note with one source line: `Source: Gmail, <sender\'s display name>, <YYYY-MM-DD>, "<subject>", thread <threadId>, message <message id>`.',
    );
    expect(text.replace(/\s+/g, " "), "GOOGLE_BRIEF_STATES_THE_RULE_FORMAT").toContain(
      `\`${GOOGLE_NOTE_SOURCE_LINE}\``,
    );
    expect(text, "GOOGLE_BRIEF_NO_GOG").not.toContain("`gog`");
    // Fixed text: the same inputs give the same bytes, whatever the policy says.
    expect(brief(tools), `GOOGLE_BRIEF_FIXED ${label}`).toBe(text);
  }
  expect(brief(), "GOOGLE_BRIEF_ONLY_WITH_TOOLS").not.toContain(
    "Gmail goes through the host tools.",
  );
});

// #6034: every rule a note-rule refusal enforces is stated before the first write, in the refusals' own words.
test("the brief states the note rule up front, in the words its refusals use", () => {
  for (const [label, tools] of [
    ["claude", CLAUDE],
    ["pi", PI],
  ] as const) {
    const text = brief(tools).replace(/\s+/g, " ");
    expect(text, `GOOGLE_BRIEF_SHARES_THE_GUIDANCE ${label}`).toContain(GOOGLE_NOTE_GUIDANCE);
    expect(text, `GOOGLE_BRIEF_RUN_NEEDS_THE_CARD ${label}`).toContain(
      `Copying ${GOOGLE_NOTE_RUN_WORDS} words or more needs the owner's note card, which only a file write tool can raise.`,
    );
    expect(text, `GOOGLE_BRIEF_WEB_LINK_ONLY_IN_SOURCE ${label}`).toContain(
      "Gmail ids and web links (a link holds the thread id) go only in that line.",
    );
    expect(text, `GOOGLE_BRIEF_NO_HEADERS_OR_METADATA ${label}`).toContain(
      "Raw message headers and Gmail metadata (a label id, or a history id, internal date or attachment id field) never enter a note.",
    );
    expect(text, `GOOGLE_BRIEF_SOURCE_HOLDS_NO_ADDRESS ${label}`).toContain(
      "the display name and the subject hold no address; a Gmail web link may follow unless it holds one",
    );
    expect(text, `GOOGLE_BRIEF_DO_NOT_REPEAT ${label}`).toContain(
      `A refusal that says "${GOOGLE_NOTE_NOTHING_WRITTEN}" and repeats these rules is final for that input: change the input, do not repeat the call.`,
    );
    expect(text, `GOOGLE_BRIEF_SHELL_REACH ${label}`).toContain(GOOGLE_NOTE_SHELL_GUIDANCE);
    expect(text, `GOOGLE_BRIEF_SHELL_REACH_WORDS ${label}`).toContain(
      "A shell command that may write into the brain cannot carry a Gmail id or mail text; a read-only command can (only grep, rg, cat, head, tail, ls, wc or find, without redirection, variables or substitution, and tail without -f, -F or --follow).",
    );
    // #6077: a tail that follows its file never ends, so the rule checks it (#6055); the brief says so up front.
    expect(GOOGLE_NOTE_SHELL_GUIDANCE, `GOOGLE_BRIEF_SHELL_TAIL_FOLLOW ${label}`).toContain(
      "tail without -f, -F or --follow",
    );
  }
  // A session without the Gmail roster pays nothing for it.
  const without = brief();
  for (const text of [
    "Gmail",
    GOOGLE_NOTE_GUIDANCE,
    GOOGLE_NOTE_SHELL_GUIDANCE,
    GOOGLE_NOTE_NOTHING_WRITTEN,
  ])
    expect(without, "GOOGLE_BRIEF_NOTHING_WITHOUT_GMAIL").not.toContain(text);
});
