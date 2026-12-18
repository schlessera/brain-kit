/**
 * The fixed "Shareable output" guidance (#5704, maintainer ruling 2026-12-09):
 * infer that a file is to be kept or handed on and build it in the brain, use
 * scratch only for previews, share-and-forget output and work in progress a
 * later answer needs (as the sandbox note says, #5707), and point to Keep in
 * brain where the brain cannot take the file. The text is fixed per session,
 * so it states the condition rather than varying with the profile.
 */
import { expect, test } from "bun:test";
import { BRAIN_UI_SYSTEM_PROMPT_APPEND } from "../src/server/system-prompt.js";

/** The section as one line, so a rewrap of the source does not fail the assertions. */
const section = (() => {
  const start = BRAIN_UI_SYSTEM_PROMPT_APPEND.indexOf("# Shareable output");
  const end = BRAIN_UI_SYSTEM_PROMPT_APPEND.indexOf("# Working in the open");
  expect(start, "SHAREABLE_OUTPUT_SECTION").toBeGreaterThan(-1);
  return BRAIN_UI_SYSTEM_PROMPT_APPEND.slice(start, end).replace(/\s+/g, " ");
})();

test("a file to keep or hand on is built at a brain path, and its path is stated", () => {
  expect(section, "KEEP_BUILDS_IN_BRAIN").toContain(
    "When a request implies keeping or handing on a file (it is for someone else, or the user wants to keep it), build it at a brain path, not in scratch, and state the path.",
  );
});

test("the deliverables folder comes from the brain's CLAUDE.md, asked once and recorded there", () => {
  expect(section, "KEEP_DELIVERABLES_FOLDER").toContain(
    "If the brain's `CLAUDE.md` names a folder for deliverables, use it. If not, ask once and record the answer in `CLAUDE.md`; where you cannot write that file, name the folder you used and suggest the user add it.",
  );
});

test("a read-only brain or a binary file is built in scratch and the user is pointed to Keep in brain", () => {
  expect(section, "KEEP_STRICT_OR_BINARY_POINTS_TO_KEEP").toContain(
    "Where a brain path is not possible, because the brain is read-only here (`write_file` and `edit_file` take text only) or the file is binary (a PNG, a PDF), build it in scratch, link it, and tell the user to use **Keep in brain…** in the file viewer to keep it.",
  );
});

test("scratch is only for previews, share-and-forget output and work in progress a later answer needs", () => {
  expect(section, "KEEP_SCRATCH_ONLY_FOR_NOW").toContain(
    "Use the brain's scratch area, `.brain/scratch/` (`brain render --scratch`, `brain image --scratch`), only for previews, share-and-forget output and work in progress a later answer in this conversation needs.",
  );
  expect(section).toContain("Scratch files are never committed and are pruned after 7 days.");
});

test("a named import format is produced in the form that imports cleanly", () => {
  expect(section, "KEEP_IMPORT_FORMAT").toContain(
    "When the user names a format they will import elsewhere (a Google Doc, a slide deck), produce the format that imports cleanly and say which.",
  );
});

test("the guidance carries no per-turn facts", () => {
  // Fixed per session (docs/decisions/session-prompt-context.md): no profile, path or count is interpolated.
  expect(section).not.toMatch(/\$\{|strict|governed/);
});
