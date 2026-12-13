/**
 * `brain_search` grep and semantic-grep hits and the inputs to review they
 * raise (#6026): none for a canonical document; for a document this turn
 * wrote, the review state of the inputs the turn held when it wrote it.
 */
import { expect, test } from "bun:test";
import { createUiDb } from "../src/db/client";
import { createGovernanceWrites } from "../src/governance/event-writes";
import { createSafetyCollector } from "../src/governance/safety-collector";
import { safetyCatalogCreated, safetyRecords } from "../src/governance/safety-store";

const brain = "/srv/odysseus/brain";

/** A turn of the chat "ithaca" with its safety collector, as the host starts one. */
async function chat(backendId: "claude" | "pi" = "claude") {
  const db = createUiDb(":memory:");
  const writes = createGovernanceWrites(db);
  const bindingId = crypto.randomUUID();
  await writes.safetyBegin({
    turnId: "voyage",
    bindingId,
    sessionId: null,
    principalId: "odysseus",
    backendId,
    at: Date.UTC(2026, 6, 12),
  });
  db.exec(
    "INSERT INTO sessions(id,created_at,last_active_at) VALUES('ithaca',0,0); INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('ithaca','odysseus',0)",
  );
  safetyCatalogCreated(db, "ithaca", "odysseus", "voyage");
  await writes.bind("voyage", "ithaca");
  const collector = createSafetyCollector(db, writes, {
    turnId: "voyage",
    bindingId,
    backendId,
    sessionId: () => "ithaca",
    brainPath: brain,
    shellProxied: () => true,
    signal: new AbortController().signal,
  });
  const occurrences = () =>
    safetyRecords(db, "ithaca")
      .filter((record) => record.kind === "occurrence")
      .map((record) => ({
        id: record.id,
        source: (record.payload as { source: string }).source,
        detector: (record.payload as { occurrence: { detector: string } }).occurrence.detector,
      }));
  let call = 0;
  let sequence = 999_000;
  /** Run one call through admission and result; the occurrences it newly recorded. */
  const run = async (tool: string, input: Record<string, unknown>, output: string) => {
    const id = `call_${++call}`;
    const before = occurrences().length;
    collector.admitting?.(id, tool);
    await collector.begin(id, tool, input);
    await collector.result(id, tool, output, true);
    return occurrences()
      .slice(before)
      .map(({ source, detector }) => ({ source, detector }));
  };
  return {
    collector,
    run,
    /** A web page the model read: one input to review. */
    fetch: () =>
      run("WebFetch", { url: "https://sirens.example/song", prompt: "Read it" }, "The song."),
    /** The owner accepts every unresolved input of the chat, as one review each. */
    acceptAll() {
      const owner = (
        db
          .query("SELECT history_owner_id FROM safety_sessions WHERE session_id='ithaca'")
          .get() as { history_owner_id: string }
      ).history_owner_id;
      for (const { id } of occurrences())
        db.query("INSERT INTO safety_decisions VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(
          crypto.randomUUID(),
          id,
          "ithaca",
          owner,
          "1",
          String(sequence++),
          "odysseus",
          crypto.randomUUID(),
          1,
          "safe",
          "owner_history",
        );
    },
    /** The model writes one note with the native Write tool. */
    write: (path: string) =>
      run("Write", { file_path: `${brain}/${path}`, content: "Calypso offers the tools.\n" }, ""),
  };
}

/** The brain MCP server's grep result naming these paths, as Claude's hook passes it on. */
function grepResult(paths: readonly string[]): string {
  const structured = {
    results: [],
    matches: paths.map((path) => ({ path, line: 6, text: "Calypso", before: [], after: [] })),
    warnings: [],
  };
  return JSON.stringify([{ type: "text", text: JSON.stringify(structured) }]);
}

const grep = { query: "Calypso", mode: "grep" };
const LINKED = [{ source: "web_fetch", detector: "tool_search_output" }];

test("a grep hit in a canonical document raises no input, with or without inputs held", async () => {
  const c = await chat();
  expect(
    await c.run("mcp__brain__brain_search", grep, grepResult(["projects/active/raft/plan.md"])),
    "CANONICAL_HIT_IN_A_CLEAN_CHAT_RAISES_NOTHING",
  ).toEqual([]);
  expect(await c.fetch()).toEqual([{ source: "web_fetch", detector: "tool_web_input" }]);
  expect(
    await c.run("mcp__brain__brain_search", grep, grepResult(["projects/active/raft/plan.md"])),
    "CANONICAL_HIT_WITH_A_PENDING_INPUT_RAISES_NOTHING",
  ).toEqual([]);
});

test("a hit in a document the turn wrote while holding a pending input is an input of its source", async () => {
  const c = await chat();
  await c.fetch();
  expect(await c.write("notes/sirens.md")).toEqual([]);
  expect(
    await c.run("mcp__brain__brain_search", grep, grepResult(["notes/sirens.md"])),
    "TURN_WRITTEN_HIT_IS_LINKED_TO_THE_PENDING_INPUT",
  ).toEqual(LINKED);
  expect(
    await c.run(
      "mcp__brain__brain_search",
      { query: "Calypso", mode: "semantic-grep" },
      JSON.stringify([
        {
          type: "text",
          text: JSON.stringify({
            results: [],
            passages: [
              {
                path: "notes/sirens.md",
                heading: "(intro)",
                start_line: 6,
                end_line: 6,
                score: 0.5,
                content: "Calypso offers the tools.",
              },
            ],
            warnings: [],
          }),
        },
      ]),
    ),
    "TURN_WRITTEN_PASSAGE_IS_LINKED_TO_THE_PENDING_INPUT",
  ).toEqual(LINKED);
  // A result with no hit, and the same document through another mode, raise nothing new.
  expect(await c.run("mcp__brain__brain_search", grep, grepResult([]))).toEqual([]);
  expect(
    await c.run(
      "mcp__brain__brain_search",
      { query: "Calypso", mode: "fts" },
      JSON.stringify({ results: [{ path: "notes/sirens.md" }], warnings: [] }),
    ),
  ).toEqual([]);
});

test("a hit in a document written while every held input was accepted is clean", async () => {
  const c = await chat();
  await c.fetch();
  c.acceptAll();
  await c.write("notes/sirens.md");
  expect(
    await c.run("mcp__brain__brain_search", grep, grepResult(["notes/sirens.md"])),
    "TURN_WRITTEN_HIT_WITH_ACCEPTED_INPUTS_IS_CLEAN",
  ).toEqual([]);
});

test("the inputs held when the document was written decide, not the ones that came after", async () => {
  const c = await chat();
  await c.write("notes/sirens.md");
  await c.fetch();
  expect(
    await c.run("mcp__brain__brain_search", grep, grepResult(["notes/sirens.md"])),
    "WRITTEN_BEFORE_ANY_INPUT_IS_CLEAN",
  ).toEqual([]);
  // A pending input held at a later write of the same document links it again.
  await c.write("notes/sirens.md");
  expect(await c.run("mcp__brain__brain_search", grep, grepResult(["notes/sirens.md"]))).toEqual(
    LINKED,
  );
  // Accepting it afterwards makes the hit clean.
  c.acceptAll();
  expect(await c.run("mcp__brain__brain_search", grep, grepResult(["notes/sirens.md"]))).toEqual(
    [],
  );
});

test("a call that may have written anywhere links every later hit to the inputs held then", async () => {
  const c = await chat();
  await c.fetch();
  await c.run("Bash", { command: "sed -i s/a/b/ notes/*.md" }, "");
  expect(
    await c.run("mcp__brain__brain_search", grep, grepResult(["projects/active/raft/plan.md"])),
    "UNATTRIBUTED_WRITE_LINKS_A_HIT",
  ).toEqual(LINKED);
  // An unknown tool's output cannot narrow what it wrote, whatever it prints.
  const d = await chat();
  await d.fetch();
  await d.run(
    "Bash",
    { command: "./tidy-notes" },
    JSON.stringify({ path: "notes/a.md", changes: [{ path: "notes/a.md" }] }),
  );
  expect(
    await d.run("mcp__brain__brain_search", grep, grepResult(["projects/active/raft/plan.md"])),
    "UNKNOWN_TOOL_OUTPUT_DOES_NOT_NARROW_ITS_WRITES",
  ).toEqual(LINKED);
  expect(await c.run("mcp__brain__brain_search", grep, grepResult([]))).toEqual([]);
});

test("an archived note is tracked at the destination brain_archive reports", async () => {
  const c = await chat();
  await c.fetch();
  const moved = JSON.stringify([
    {
      type: "text",
      text: JSON.stringify({ path: "projects/archive/raft.md", status: "archived", moved: true }),
    },
  ]);
  expect(
    await c.run("mcp__brain__brain_archive", { path: "projects/active/raft.md" }, moved),
  ).toEqual([]);
  expect(
    await c.run(
      "mcp__brain__brain_search",
      { ...grep, include_archived: true },
      grepResult(["projects/archive/raft.md"]),
    ),
    "ARCHIVED_DESTINATION_IS_LINKED",
  ).toEqual(LINKED);
});

test("a write still in flight counts as writing every document until its result", async () => {
  const c = await chat();
  // No input yet when the write begins: the one arriving during it still counts.
  // The write has begun and not reported when a concurrent grep's result is recorded.
  c.collector.admitting?.("write_late", "Write");
  await c.collector.begin("write_late", "Write", {
    file_path: `${brain}/notes/sirens.md`,
    content: "Calypso.\n",
  });
  await c.fetch();
  expect(
    await c.run("mcp__brain__brain_search", grep, grepResult(["projects/active/raft/plan.md"])),
    "IN_FLIGHT_WRITE_LINKS_A_CONCURRENT_HIT",
  ).toEqual(LINKED);
  await c.collector.result("write_late", "Write", "", true);
  expect(
    await c.run("mcp__brain__brain_search", grep, grepResult(["projects/active/raft/plan.md"])),
    "A_REPORTED_WRITE_NARROWS_TO_ITS_PATH",
  ).toEqual([]);
  expect(await c.run("mcp__brain__brain_search", grep, grepResult(["notes/sirens.md"]))).toEqual(
    LINKED,
  );
});

test("a write the backend denied before it ran writes nothing", async () => {
  const c = await chat();
  c.collector.admitting?.("write_denied", "Write");
  await c.collector.begin("write_denied", "Write", {
    file_path: `${brain}/notes/sirens.md`,
    content: "Calypso.\n",
  });
  await c.collector.refused?.("write_denied", true);
  await c.fetch();
  expect(
    await c.run("mcp__brain__brain_search", grep, grepResult(["projects/active/raft/plan.md"])),
    "DENIED_WRITE_LEAVES_CANONICAL_HITS_CLEAN",
  ).toEqual([]);
});

test("the host's application result names what it wrote, and only that is linked", async () => {
  const c = await chat();
  await c.fetch();
  const applied = (ok: boolean, changes: string[], outcome?: Record<string, unknown>) =>
    JSON.stringify([
      {
        type: "text",
        text: JSON.stringify({
          ok,
          message: ok ? "Applied." : "Refused.",
          changes: changes.map((path) => ({ path, contentHash: ok ? "0".repeat(64) : null })),
          ...(outcome ? { outcome } : {}),
        }),
      },
    ]);
  await c.run(
    "mcp__brain-ui__brain_add",
    { content: "Calypso offers the tools." },
    applied(true, ["notes/calypso-offer.md"], { path: "notes/calypso-offer.md" }),
  );
  await c.run(
    "mcp__brain-ui__brain_archive",
    { path: "projects/active/raft.md", expectedBaseHash: "0".repeat(64) },
    applied(true, ["projects/active/raft.md", "projects/archive/raft.md"]),
  );
  await c.run("mcp__brain-ui__brain_add", { content: "Refused." }, applied(false, []));
  for (const path of ["notes/calypso-offer.md", "projects/archive/raft.md"])
    expect(
      await c.run("mcp__brain__brain_search", grep, grepResult([path])),
      `HOST_WRITE_OF_${path}_IS_LINKED`,
    ).toEqual(LINKED);
  expect(
    await c.run("mcp__brain__brain_search", grep, grepResult(["projects/active/raft/plan.md"])),
    "HOST_WRITES_LEAVE_OTHER_HITS_CLEAN",
  ).toEqual([]);
});

test("a canonical hit whose text names a document the turn wrote stays clean", async () => {
  const c = await chat();
  await c.fetch();
  await c.write("notes/sirens.md");
  const naming = JSON.stringify([
    {
      type: "text",
      text: JSON.stringify({
        results: [],
        matches: [
          {
            path: "context/current-focus.md",
            line: 4,
            text: "See notes/sirens.md for the song.",
            before: ["notes/sirens.md"],
            after: [],
          },
        ],
        warnings: [],
      }),
    },
  ]);
  expect(
    await c.run("mcp__brain__brain_search", grep, naming),
    "STRUCTURED_TEXT_NAMING_A_WRITTEN_PATH_IS_CLEAN",
  ).toEqual([]);
});

test("pi's brain_search text is read the same way", async () => {
  const c = await chat("pi");
  await c.fetch();
  await c.run("write_file", { path: "notes/sirens.md", content: "Calypso.\n" }, "Wrote it.");
  expect(
    await c.run(
      "brain_search",
      grep,
      "notes/sirens.md-5-\nnotes/sirens.md:6:Calypso offers the tools.\nnotes/sirens.md-7-",
    ),
    "PI_TURN_WRITTEN_HIT_IS_LINKED",
  ).toEqual(LINKED);
  expect(
    await c.run("brain_search", grep, "projects/active/raft/plan.md:15:Calypso's adze"),
  ).toEqual([]);
  expect(
    await c.run(
      "brain_search",
      grep,
      "context/current-focus.md:4:See notes/sirens.md:6: for the song.",
    ),
    "PI_TEXT_NAMING_A_WRITTEN_PATH_IS_CLEAN",
  ).toEqual([]);
  expect(
    await c.run(
      "brain_search",
      { query: "Calypso", mode: "semantic-grep" },
      "- notes/sirens.md:6-6 [(intro)]\nCalypso offers the tools.",
    ),
    "PI_PASSAGE_IN_A_WRITTEN_NOTE_IS_LINKED",
  ).toEqual(LINKED);
  expect(await c.run("brain_search", grep, "No matches found.")).toEqual([]);
});
