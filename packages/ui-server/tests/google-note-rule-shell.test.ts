/**
 * The Google note rule's reach over the shell (#6028, ruling O1): the rule
 * exists to keep mail out of notes, so it reaches only a command that may
 * write into the brain. A command the host can show is read-only
 * (`readOnlyShell`) may carry a Gmail id or mail text; any other is checked as
 * before, and its refusal says how far the rule reaches over the shell.
 *
 * The recognizer refuses whatever it cannot model exactly (review F1): a
 * backslash before a line break anywhere, which Bash removes even inside
 * double quotes. It reads the forms the host's RTK rewrite gives the
 * read-only commands as read-only, and no other `rtk` subcommand (review F3).
 *
 * Odysseus fixtures only.
 */
import { describe, expect, test } from "bun:test";
import {
  GOOGLE_NOTE_GUIDANCE,
  GOOGLE_NOTE_SHELL_GUIDANCE,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { createGoogleNoteGuard, type GoogleNoteTurn } from "../src/google/note-guard.js";
import { bodyPrints, idPrint, noteWriteTexts, readOnlyShell } from "../src/google/note-rule.js";

const THREAD = "19a0c3d2e4f50601";
const LETTER =
  "Telemachus, the ship is provisioned and the crew will be at the harbour at first light. Take the twenty oars from the storehouse behind the palace, and leave the bronze ones for Eumaeus. Mentor will meet you at the harbour with the charts of the coast toward Pylos. Do not tell the suitors where you are going, and do not let your mother see you leave; she will only worry, and her weaving is not done.";

describe("a read-only shell command", () => {
  test("one or more read-only commands, joined only by pipes and lists, are read-only", () => {
    for (const command of [
      `grep -rn ${THREAD} notes`,
      `rg ${THREAD} notes`,
      `grep -rln '${THREAD}' notes | head -5`,
      `grep -rn "thread ${THREAD}" notes | wc -l`,
      "cat notes/voyage.md",
      "head -n 20 notes/voyage.md && tail -n 5 notes/voyage.md",
      "ls notes; wc -l notes/voyage.md",
      `find notes -name '*.md' -newer notes/voyage.md`,
      `grep -rn ${THREAD} notes || ls notes`,
      `grep -rn ${THREAD} notes/*.md`,
      `grep -rn ${THREAD} notes\ngrep -rn ${THREAD} journal`,
      `rtk grep -rn ${THREAD} notes`,
      `grep -rn foo\\ bar notes`,
      // A backslash before an ordinary character stays inside double quotes, as in Bash: rg reads a pattern.
      `rg "\\--pre=sh" notes`,
    ])
      expect(readOnlyShell(command), `NOTE_SHELL_READ_ONLY ${command}`).toBe(true);
  });

  test("the forms RTK's rewrite gives the read-only commands are read-only (review F3)", () => {
    // What RTK 0.51's `rtk hook claude` answers for each, as the host's rewrite runs it.
    for (const command of [
      `rtk grep -rn ${THREAD} notes`,
      `rtk rg -n ${THREAD} notes`,
      `rtk read drafts/${THREAD}.md`,
      `rtk read -n drafts/${THREAD}.md`,
      `rtk read drafts/${THREAD}.md --head-lines 5`,
      `rtk read drafts/${THREAD}.md --tail-lines 20`,
      `rtk read drafts/a.md drafts/b.md`,
      "rtk ls -la notes",
      "rtk wc -l notes/voyage.md",
      `rtk find notes -name "*.md"`,
      `rtk read drafts/${THREAD}.md && rtk grep ${THREAD} notes`,
      `cat drafts/${THREAD}.md | rtk grep ${THREAD}`,
    ])
      expect(readOnlyShell(command), `NOTE_SHELL_RTK_READ_ONLY ${command}`).toBe(true);
    for (const command of [
      // Forms the rewrite does not produce, and every other subcommand.
      `rtk cat drafts/${THREAD}.md`,
      `rtk head -n 5 drafts/${THREAD}.md`,
      `rtk tail -n 5 drafts/${THREAD}.md`,
      `rtk proxy cat drafts/${THREAD}.md`,
      "rtk git status",
      `rtk -v read drafts/${THREAD}.md`,
      `read drafts/${THREAD}.md`,
      // `rtk read` takes only the options its help lists, all of which read.
      `rtk read drafts/${THREAD}.md --output notes/copy.md`,
      `rtk read -x drafts/${THREAD}.md`,
      // Screened as the command each runs: `rtk grep` may run ripgrep.
      `rtk grep --pre=sh ${THREAD} notes`,
      `rtk rg --pre sh ${THREAD} notes`,
      `rtk grep -rn ${THREAD} notes/*.md`,
      "rtk find notes -delete",
      "rtk find notes -name *.md",
    ])
      expect(readOnlyShell(command), `NOTE_SHELL_RTK_MAY_WRITE ${JSON.stringify(command)}`).toBe(
        false,
      );
  });

  test("anything the host cannot show is read-only may write into the brain", () => {
    for (const command of [
      "",
      `printf 'thread ${THREAD}\\n' >> notes/voyage.md`,
      `grep -rn ${THREAD} notes > notes/found.md`,
      `grep -rn ${THREAD} notes 2>notes/errors.md`,
      `grep -rn ${THREAD} notes &> notes/found.md`,
      `cat < notes/voyage.md`,
      `grep -rn ${THREAD} notes | tee notes/found.md`,
      `grep -rn ${THREAD} notes |& tee notes/found.md`,
      `echo ${THREAD}`,
      `sed -i 's/x/${THREAD}/' notes/voyage.md`,
      `cp notes/voyage.md notes/copy.md`,
      `cat $(ls notes)`,
      "cat `ls notes`",
      `grep -rn "$THREAD" notes`,
      "grep -rn $THREAD notes",
      `grep -rn ${THREAD} notes & ls`,
      `(grep -rn ${THREAD} notes)`,
      `{ grep -rn ${THREAD} notes; }`,
      `for id in ${THREAD}; do grep -rn $id notes; done`,
      `find notes -name '*.md' -exec sed -i 's/a/b/' {} +`,
      "find notes -delete",
      "find notes -fprint notes/list.md",
      "find notes -name *.md",
      `rg --pre=sh ${THREAD} notes`,
      `rg --pre sh ${THREAD} notes`,
      `LC_ALL=C grep -rn ${THREAD} notes`,
      `/usr/bin/grep -rn ${THREAD} notes`,
      `env grep -rn ${THREAD} notes`,
      `rtk proxy grep -rn ${THREAD} notes`,
      `grep -rn '${THREAD} notes`,
      `grep -rn ${THREAD} notes # > notes/found.md`,
      `cat <<'EOF' > notes/voyage.md\n${THREAD}\nEOF`,
      `rg $'--pre=sh' ${THREAD} notes`,
      `rg $"--pre=sh" ${THREAD} notes`,
    ])
      expect(readOnlyShell(command), `NOTE_SHELL_MAY_WRITE ${JSON.stringify(command)}`).toBe(false);
  });

  test("a backslash before a line break, quoted or not, is not read-only (review F1)", () => {
    for (const command of [
      // Bash removes the pair inside double quotes, so the word it runs is `--pre=sh`.
      `rg "--pr\\\ne=sh" ${THREAD} notes`,
      `find notes "-dele\\\nte"`,
      `rtk grep "--pr\\\ne=sh" ${THREAD} notes`,
      // Unquoted, and inside single quotes, where Bash keeps it: refused alike.
      `grep -rn ${THREAD} \\\nnotes`,
      `rg --pr\\\ne=sh ${THREAD} notes`,
      `grep -rn '${THREAD}\\\n' notes`,
    ])
      expect(
        readOnlyShell(command),
        `NOTE_SHELL_CONTINUATION_MAY_WRITE ${JSON.stringify(command)}`,
      ).toBe(false);
  });

  test("a tail that follows its file never ends, so it is not read-only, in any spelling the shell hands it (#6055)", () => {
    for (const command of [
      "tail -f notes/voyage.md",
      "tail -F notes/voyage.md",
      "tail --follow notes/voyage.md",
      "tail --follow=name notes/voyage.md",
      "tail --follow=descriptor notes/voyage.md",
      // GNU getopt takes any unambiguous prefix of a long option: `--f` is `--follow` for tail.
      "tail --f notes/voyage.md",
      "tail --fol=name notes/voyage.md",
      // Bundled with other options, before or after a count, and in tail's old `-NUMf` form.
      "tail -qf notes/voyage.md",
      "tail -fn 5 notes/voyage.md",
      "tail -n 5 -f notes/voyage.md",
      "tail -5f notes/voyage.md",
      "tail +5f notes/voyage.md",
      // Quote removal is done before the words are read.
      "tail '-f' notes/voyage.md",
      'tail -"f" notes/voyage.md',
      "tail \\-f notes/voyage.md",
      `grep -rn ${THREAD} notes | tail -f`,
      "cat notes/voyage.md && tail -F journal/today.md",
      // A word a glob made could be `-f`: tail takes no unquoted glob.
      "tail -n 5 *",
      "tail notes/*.md",
    ])
      expect(
        readOnlyShell(command),
        `NOTE_SHELL_TAIL_FOLLOW_MAY_WRITE ${JSON.stringify(command)}`,
      ).toBe(false);
    // What ends stays read-only: a count, and another command's follow option, which means a link.
    for (const command of [
      "tail -n 5 notes/voyage.md",
      "tail -c 200 notes/voyage.md",
      "tail notes/voyage.md",
      "tail -- notes/voyage.md",
      `rg --follow ${THREAD} notes`,
      "find -L notes -name '*.md'",
      `rtk read drafts/${THREAD}.md --tail-lines 20`,
    ])
      expect(
        readOnlyShell(command),
        `NOTE_SHELL_TAIL_ENDS_READ_ONLY ${JSON.stringify(command)}`,
      ).toBe(true);
  });

  test("a read-only command writes nothing the rule reads, on either backend", () => {
    for (const shell of ["Bash", "bash"])
      expect(
        noteWriteTexts(shell, { command: `grep -rn ${THREAD} notes` }),
        `NOTE_SHELL_READ_ONLY_NOT_A_WRITE ${shell}`,
      ).toBeNull();
  });
});

/** A chat that read Odysseus's letter, in thread {@link THREAD}, with its owner on screen. */
function gate() {
  const guard = createGoogleNoteGuard({
    principal: (id) => (id === "odysseus" ? "owner" : "not_owner"),
    store: {
      state: () => ({ marked: true, covered: true, content: true, gaps: [] }),
      load: () => ({
        ids: new Set([idPrint(THREAD)]),
        bodies: [bodyPrints(LETTER)!.windows],
        malformed: false,
      }),
      markGap: async () => {},
    },
  });
  const turn: GoogleNoteTurn = {
    principalId: "odysseus",
    sessionId: () => "ithaca",
    posture: "interactive",
    requestPermission: async () => ({ behavior: "deny", message: "No card for a shell." }),
    isCurrent: () => true,
    connectedPrincipals: () => ["odysseus"],
  };
  return { guard, turn };
}

describe("the rule reaches only a shell command that may write into the brain (ruling O1)", () => {
  test("a read-only search of the brain for a thread's id goes on, on either backend", async () => {
    const { guard, turn } = gate();
    for (const toolName of ["Bash", "bash"])
      for (const command of [
        `grep -rn ${THREAD} notes`,
        `rg -l ${THREAD} notes | head -3`,
        `grep -rn '${LETTER}' notes`,
      ])
        expect(
          await guard.check(turn, { toolUseId: "toolu_search", toolName, input: { command } }),
          `NOTE_SHELL_SEARCH_GOES_ON ${toolName} ${command.slice(0, 30)}`,
        ).toBeNull();
  });

  test("a command that may write into the brain and carries an id is refused, with the rule's reach over the shell", async () => {
    const { guard, turn } = gate();
    for (const toolName of ["Bash", "bash"]) {
      const answer = await guard.check(turn, {
        toolUseId: "toolu_append",
        toolName,
        input: { command: `printf 'thread ${THREAD}\\n' >> notes/voyage.md` },
      });
      expect(answer ?? "", `NOTE_SHELL_ID_REFUSED ${toolName}`).toStartWith(
        "This write carries a Gmail id from this chat outside a source line.",
      );
      expect(answer ?? "", `NOTE_SHELL_ID_SHELL_GUIDANCE ${toolName}`).toContain(
        GOOGLE_NOTE_SHELL_GUIDANCE,
      );
      expect(answer ?? "", `NOTE_SHELL_ID_GUIDES ${toolName}`).toEndWith(GOOGLE_NOTE_GUIDANCE);
    }
  });

  test("a redirect of a copied mail into a note is refused, pointing at the file write tool", async () => {
    const { guard, turn } = gate();
    const answer = await guard.check(turn, {
      toolUseId: "toolu_copy",
      toolName: "Bash",
      input: { command: `cat > notes/voyage.md <<'EOF'\n${LETTER}\nEOF` },
    });
    expect(answer ?? "", "NOTE_SHELL_COPY_REFUSED").toStartWith("This write repeats");
    expect(answer ?? "", "NOTE_SHELL_COPY_FILE_WRITE_TOOL").toContain(
      "write the note with a file write tool",
    );
    expect(answer ?? "", "NOTE_SHELL_COPY_GUIDES").toContain(GOOGLE_NOTE_GUIDANCE);
  });

  test("a file write tool's refusal carries no shell reach", async () => {
    const { guard, turn } = gate();
    const answer = await guard.check(turn, {
      toolUseId: "toolu_write",
      toolName: "write_file",
      input: { path: "notes/voyage.md", content: `Thread ${THREAD} has the plan.` },
    });
    expect(answer ?? "", "NOTE_WRITE_ID_REFUSED").toStartWith(
      "This write carries a Gmail id from this chat outside a source line.",
    );
    expect(answer ?? "", "NOTE_WRITE_NO_SHELL_REACH").not.toContain(GOOGLE_NOTE_SHELL_GUIDANCE);
  });
});
