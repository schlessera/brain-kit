/**
 * The Google note rule's reach over the shell (#6028, ruling O1): the rule
 * exists to keep mail out of notes, so it reaches only a command that may
 * write into the brain. A command the host can show is read-only
 * (`readOnlyShell`) may carry a Gmail id or mail text; any other is checked as
 * before, and its refusal says how far the rule reaches over the shell.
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
    ])
      expect(readOnlyShell(command), `NOTE_SHELL_READ_ONLY ${command}`).toBe(true);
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
    ])
      expect(readOnlyShell(command), `NOTE_SHELL_MAY_WRITE ${JSON.stringify(command)}`).toBe(false);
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
