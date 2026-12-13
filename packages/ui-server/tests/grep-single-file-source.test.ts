import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { outputTaintSignals, searchOutputContext } from "../src/activity/ingestion-taint";
import { createUiDb } from "../src/db/client";
import { createGovernanceWrites } from "../src/governance/event-writes";
import { createSafetyCollector } from "../src/governance/safety-collector";
import { safetyCatalogCreated, safetyRecords } from "../src/governance/safety-store";

const brain = "/srv/odysseus/brain";

/** The installed Claude Grep's content envelope for one file: no filenames, numbered rows only. */
const singleFileContent = (rows: readonly string[]) =>
  JSON.stringify({
    mode: "content",
    numFiles: 0,
    filenames: [],
    content: rows.join("\n"),
    numLines: rows.length,
    totalLines: rows.length,
  });

const headingRows = ["1:# Voyage home", "13:## Status", "21:## Crew", "34:### Ithaca"];

/** A chat with no worker view: the collector has a brain path and nothing else (#6024). */
async function viewlessChat(brainPath: string) {
  const db = createUiDb(":memory:");
  const writes = createGovernanceWrites(db);
  const bindingId = crypto.randomUUID();
  await writes.safetyBegin({
    turnId: "voyage-viewless",
    bindingId,
    sessionId: null,
    principalId: "odysseus",
    backendId: "claude",
    at: Date.UTC(2026, 6, 12),
  });
  db.exec(
    "INSERT INTO sessions(id,created_at,last_active_at) VALUES('ithaca',0,0); INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('ithaca','odysseus',0)",
  );
  safetyCatalogCreated(db, "ithaca", "odysseus", "voyage-viewless");
  await writes.bind("voyage-viewless", "ithaca");
  const collector = createSafetyCollector(db, writes, {
    turnId: "voyage-viewless",
    bindingId,
    backendId: "claude",
    sessionId: () => "ithaca",
    brainPath,
    shellProxied: () => true,
    signal: new AbortController().signal,
  });
  let call = 0;
  const occurrences = () =>
    safetyRecords(db, "ithaca")
      .filter((record) => record.kind === "occurrence")
      .map((record) => ({
        source: (record.payload as { source: string }).source,
        detector: (record.payload as { occurrence: { detector: string } }).occurrence.detector,
      }));
  return {
    db,
    /** Run one content Grep naming `path` and return the occurrences it newly recorded. */
    async grep(path: string, output: string) {
      const id = `grep_${++call}`;
      const before = occurrences().length;
      collector.admitting?.(id, "Grep");
      await collector.begin(id, "Grep", {
        pattern: "^#{2,4}",
        path,
        output_mode: "content",
      });
      await collector.result(id, "Grep", output, true);
      return occurrences().slice(before);
    },
  };
}

test("Grep and Glob output naming only canonical brain paths raises no input (#6024)", () => {
  expect(
    outputTaintSignals(
      "Glob",
      JSON.stringify({
        durationMs: 3,
        numFiles: 2,
        filenames: [`${brain}/projects/active/voyage.md`, `${brain}/people/penelope.md`],
        truncated: false,
      }),
      brain,
      () => false,
      searchOutputContext("Glob", { pattern: "**/*.md" }),
    ),
    "CANONICAL_GLOB_RAISES_NOTHING",
  ).toEqual([]);
  for (const mode of ["files_with_matches", "content"] as const)
    expect(
      outputTaintSignals(
        "Grep",
        mode === "content"
          ? JSON.stringify({
              mode,
              numFiles: 0,
              filenames: [],
              content: `${brain}/projects/active/voyage.md:13:## Status\n${brain}/people/penelope.md:2:## Loom`,
              numLines: 2,
              totalLines: 2,
            })
          : JSON.stringify({
              mode,
              numFiles: 2,
              filenames: [`${brain}/projects/active/voyage.md`, `${brain}/people/penelope.md`],
            }),
        brain,
        () => false,
        searchOutputContext("Grep", { pattern: "^#{2,4}", output_mode: mode }),
      ),
      `CANONICAL_GREP_${mode.toUpperCase()}_RAISES_NOTHING`,
    ).toEqual([]);
});

test("single-file content Grep in a chat without a worker view attributes its rows to the named file (#6024)", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-single-grep-"));
  const outside = mkdtempSync(join(tmpdir(), "odysseus-single-grep-outside-"));
  const chat = await viewlessChat(root);
  try {
    mkdirSync(join(root, "projects/active"), { recursive: true });
    mkdirSync(join(root, "workspaces/voyage"), { recursive: true });
    const note = join(root, "projects/active/voyage-home.md");
    writeFileSync(note, "# Voyage home\n");
    const workspaceNote = join(root, "workspaces/voyage/log.md");
    writeFileSync(workspaceNote, "# Log\n");
    writeFileSync(join(outside, "sirens.md"), "# Sirens\n");
    const escaping = join(root, "projects/active/sirens.md");
    symlinkSync(join(outside, "sirens.md"), escaping);

    expect(
      await chat.grep(note, singleFileContent(headingRows)),
      "CANONICAL_SINGLE_FILE_GREP_RAISES_NOTHING",
    ).toEqual([]);

    expect(
      await chat.grep(workspaceNote, singleFileContent(["1:# Log"])),
      "WORKSPACE_SINGLE_FILE_GREP_RAISES_WORKSPACE_READ",
    ).toEqual([
      { source: "workspace_read", detector: "tool_file_input" },
      { source: "workspace_read", detector: "tool_search_output" },
    ]);

    // Today's behaviour stays for everything the host cannot prove is one brain file.
    for (const [label, path] of [
      ["SYMLINK_LEAVING_THE_BRAIN", escaping],
      ["MISSING_PATH", join(root, "projects/active/lost.md")],
      ["DIRECTORY", join(root, "projects/active")],
    ] as const)
      expect(
        await chat.grep(path, singleFileContent(headingRows)),
        `${label}_KEEPS_ONE_UNKNOWN`,
      ).toEqual([{ source: "legacy_unknown", detector: "tool_search_output" }]);
  } finally {
    chat.db.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("the host-proven file is attributed only for the filename-less numbered shape (#6024)", () => {
  const note = `${brain}/projects/active/voyage-home.md`;
  const context = (input: Record<string, unknown> = {}) => ({
    ...searchOutputContext("Grep", {
      path: note,
      output_mode: "content",
      ...input,
    }),
    singleFile: note,
  });
  expect(
    outputTaintSignals("Grep", singleFileContent(headingRows), brain, () => false, context()),
    "NUMBERED_ROWS_ATTRIBUTE_TO_THE_FILE",
  ).toEqual([]);
  expect(
    outputTaintSignals(
      "Grep",
      singleFileContent(["12-## Crew", "13:## Status", "--", "40:## Ithaca"]),
      brain,
      () => false,
      context({ "-C": 1 }),
    ),
    "CONTEXT_ROWS_ATTRIBUTE_TO_THE_FILE",
  ).toEqual([]);
  expect(
    outputTaintSignals(
      "Grep",
      singleFileContent(headingRows),
      brain,
      (path) => path === "projects/active/voyage-home.md",
      context(),
    ),
    "A_MARKED_FILE_STAYS_MARKED",
  ).toEqual([
    {
      source: "user_marked",
      detector: "explicit_untrusted_input",
      key: "projects/active/voyage-home.md",
    },
  ]);
  for (const [label, rows, input] of [
    ["UNNUMBERED_ROW", ["## Status"], { "-n": false }],
    ["CONTEXT_ROW_WITHOUT_CONTEXT", ["12-## Crew", "13:## Status"], {}],
    ["FILENAME_ROW", [`${brain}/workspaces/voyage/log.md:1:# Log`], {}],
  ] as const)
    expect(
      outputTaintSignals("Grep", singleFileContent(rows), brain, () => false, context(input))
        .filter((signal) => signal.source === "legacy_unknown")
        .map((signal) => signal.key),
      `${label}_STAYS_UNKNOWN`,
    ).toEqual(["unknown_remainder"]);
});
