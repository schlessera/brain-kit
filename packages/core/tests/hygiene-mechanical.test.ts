import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import * as dbModule from "../src/lib/db";
import * as indexer from "../src/lib/indexer";
import { cleanup, makeTempBrain } from "./cli-harness";
import { runCliInProcess } from "./cli-in-process-runner";

type Files = Record<string, string>;
const cases = ["mechanical-hygiene", "decisive"].flatMap(
  (name) =>
    JSON.parse(
      readFileSync(join(import.meta.dir, "../../../evals/cases/842-" + name + ".json"), "utf8"),
    ).cases,
) as { id: string; mtime: string; inboxDir: string; files: Files; expected: Files }[];
const day = "2026-07-12";
let root: string;
afterEach(() => cleanup(root));
function brain(files: Files, mtime: string, inboxDir = "notes") {
  root = makeTempBrain({ empty: true });
  writeFileSync(
    join(root, "brain.config.json"),
    JSON.stringify({ taxonomy: { types: { note: { dir: inboxDir, inbox: true } } } }),
  );
  for (const [path, raw] of Object.entries(files)) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, raw);
    utimesSync(file, new Date(mtime), new Date(mtime));
  }
}
const snapshot = (files: Files) =>
  Object.fromEntries(
    Object.keys(files).map((path) => {
      const file = join(root, path);
      return [
        path,
        { raw: readFileSync(file, "utf8"), mtime: statSync(file, { bigint: true }).mtimeNs },
      ];
    }),
  );
async function run(token?: string, status = 0) {
  const args = token === undefined ? ["--dry-run"] : ["--apply", "--expect-preview", token];
  const r = await runCliInProcess(root, ["hygiene", "mechanical", "--now", day, ...args, "--json"]);
  expect(r.code, r.stderr + " " + r.stdout).toBe(status);
  return JSON.parse(r.stdout);
}
for (const c of cases)
  test("mechanical: " + c.id, async () => {
    const unsupported = ["ambiguous-wiki-link", "mixed-safe-and-ambiguous-rows"].includes(c.id);
    const expected = unsupported ? c.files : c.expected;
    brain(c.files, c.mtime, c.inboxDir);
    const before = snapshot(c.files);
    const preview = await run();
    const paths = Object.keys(c.files).filter((p) => c.files[p] !== expected[p]);
    expect(preview.status).toBe("preview");
    expect(preview.proposals.map((p: { path: string }) => p.path)).toEqual(paths);
    expect(preview.previewToken).toMatch(/^[a-f0-9]{64}$/);
    expect(snapshot(c.files)).toEqual(before);
    if (unsupported)
      expect(preview.manual).toContainEqual(
        expect.objectContaining({
          path: "context/_index.md",
          message: expect.stringMatching(/link|title/i),
        }),
      );
    const applied = await run(preview.previewToken);
    expect(applied.applied).toEqual(paths);
    const after = snapshot(c.files);
    for (const [path, text] of Object.entries(expected)) {
      expect(after[path].raw).toEqual(text);
      if (!paths.includes(path)) expect(after[path]).toEqual(before[path]);
    }
    const repeat = await run();
    expect(repeat.proposals).toEqual([]);
    expect((await run(repeat.previewToken)).applied).toEqual([]);
    expect(snapshot(c.files)).toEqual(after);
  });
const table = cases.find((c) => c.id === "single-status-column")!;
const index = "context/_index.md",
  detail = "context/raft.md";
test("a reversed index date and lagging row are refused together", async () => {
  const files = {
    ...table.files,
    [index]: table.files[index].replace("created: 2026-07-01", "created: 2026-07-08"),
  };
  brain(files, table.mtime);
  const before = snapshot(files);
  const preview = await run();
  expect(preview.manual).toContainEqual(
    expect.objectContaining({ path: index, message: expect.stringContaining("combined") }),
  );
  expect((await run(preview.previewToken)).applied).toEqual([]);
  expect(snapshot(files)).toEqual(before);
});
for (const change of ["source", "detail", "mtime", "config"])
  test("stale " + change + " refuses before publication", async () => {
    brain(table.files, table.mtime);
    const preview = await run();
    const path = join(root, change === "source" ? index : detail);
    if (change === "mtime") utimesSync(path, 1, 1);
    else if (change === "config")
      writeFileSync(
        join(root, "brain.config.json"),
        '{"taxonomy":{"types":{"note":{"dir":"context/raft"}}}}',
      );
    else writeFileSync(path, readFileSync(path, "utf8") + "\nA later observation.\n");
    const before = snapshot(table.files);
    expect(await run(preview.previewToken, 1)).toMatchObject({ status: "stale", applied: [] });
    expect(snapshot(table.files)).toEqual(before);
  });

test("an apply always needs a matching preview and a real UTC day", async () => {
  brain(table.files, table.mtime);
  const before = snapshot(table.files);
  for (const args of [
    [],
    ["--apply"],
    ["--dry-run", "--apply"],
    ["--now", "2026-02-29", "--dry-run"],
  ]) {
    const result = await runCliInProcess(root, ["hygiene", "mechanical", ...args, "--json"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Usage:");
  }
  expect(snapshot(table.files)).toEqual(before);
});
test("inbox directory stays protected with alternative match prefixes", async () => {
  const data = cases.find((c) => c.id === "configured-inbox")!;
  brain(data.files, data.mtime);
  writeFileSync(
    join(root, "brain.config.json"),
    JSON.stringify({
      taxonomy: { types: { note: { dir: "capture", match: ["incoming"], inbox: true } } },
    }),
  );
  expect((await run()).proposals).toEqual([]);
});

function hasTempSibling(dir: string): boolean {
  return readdirSync(dir, { withFileTypes: true }).some((entry) =>
    entry.isDirectory() ? hasTempSibling(join(dir, entry.name)) : entry.name.endsWith(".tmp"),
  );
}

// --- F3: Healthy and registry-owned indexes produce no false manual findings ---

test("fixture corpus yields no proposals and no false manual findings", async () => {
  root = makeTempBrain({ empty: true });
  cpSync(join(import.meta.dir, "../fixtures/corpus"), root, { recursive: true });
  const preview = await run();
  expect(preview.proposals).toEqual([]);
  expect(preview.manual).toEqual([]);
});

test("fresh registry-owned pipeline index yields no manual finding and reconcile opens nothing", async () => {
  const files: Files = {
    "career/opportunities/_index.md": [
      "---",
      "type: index",
      'title: "Opportunity Pipeline"',
      "created: 2026-07-01",
      "updated: 2026-07-12",
      "tags: [job-search]",
      "status: active",
      "relevance: primary",
      "registry:",
      "  columns: [link, stage, fit, next_step, deadline, updated]",
      "  where: { stage: [researching, applied, screening, interviewing, offer, closed] }",
      "  sort: -updated",
      "  split: { key: stage, tables: { Active: [researching, applied, screening, interviewing, offer], Closed: [closed] } }",
      "---",
      "",
      "<!-- brain:generated:registry -->",
      "## Active",
      "",
      "| Link | Stage | Fit | Next step | Deadline | Updated |",
      "| --- | --- | --- | --- | --- | --- |",
      "| [[career/opportunities/ithaca/status]] | applied | — | — | — | 2026-07-05 |",
      "<!-- /brain:generated:registry -->",
      "",
    ].join("\n"),
    "career/opportunities/ithaca/status.md": [
      "---",
      "type: opportunity",
      "title: Ithaca",
      "status: active",
      "stage: applied",
      "created: 2026-07-01",
      "updated: 2026-07-10",
      "---",
      "",
      "Odysseus tracks the berth.",
      "",
    ].join("\n"),
  };
  brain(files, "2026-07-12T10:00:00Z");
  const preview = await run();
  expect(preview.proposals).toEqual([]);
  expect(preview.manual).toEqual([]);
  const extraPath = join(root, "extra.json");
  writeFileSync(extraPath, JSON.stringify(preview.manual));
  const reconciled = await runCliInProcess(root, [
    "hygiene",
    "reconcile",
    "--extra",
    extraPath,
    "--json",
  ]);
  expect(reconciled.code, reconciled.stderr).toBe(0);
  const rec = JSON.parse(reconciled.stdout);
  expect(
    rec.detected.filter((d: { category: string }) => d.category === "mechanical-review"),
  ).toEqual([]);
});

test("healthy table with unknown columns is silent while lagging unsupported fixtures stay manual", async () => {
  brain(
    {
      "context/_index.md": [
        "---",
        "type: index",
        "title: Voyage notes",
        "status: active",
        "created: 2026-07-01",
        "updated: 2026-07-10",
        "---",
        "",
        "| Link | Status | Updated | Owner |",
        "| --- | --- | --- | --- |",
        "| [Raft](raft.md) | active | 2026-07-10 | Odysseus |",
        "",
      ].join("\n"),
      "context/raft.md": [
        "---",
        "type: context",
        "title: Raft",
        "status: active",
        "created: 2026-07-01",
        "updated: 2026-07-10",
        "---",
        "",
        "Odysseus inspects the joinery.",
        "",
      ].join("\n"),
    },
    "2026-07-10T10:00:00Z",
  );
  const healthy = await run();
  expect(healthy.proposals).toEqual([]);
  expect(healthy.manual).toEqual([]);

  for (const id of [
    "unknown-column",
    "multiple-columns",
    "duplicate-target",
    "ambiguous-wiki-link",
    "mixed-safe-and-ambiguous-rows",
    "excluded-detail",
    "pylos-archived-detail",
    "invalid-detail-status",
  ]) {
    cleanup(root);
    const c = cases.find((item) => item.id === id)!;
    brain(c.files, c.mtime, c.inboxDir);
    const preview = await run();
    expect(preview.proposals, id).toEqual([]);
    expect(preview.manual.length, id).toBeGreaterThan(0);
  }
});

test("registry index with reversed date or lagging hand-written table outside region is manual", async () => {
  const baseIndex = [
    "---",
    "type: index",
    "title: Pipeline",
    "status: active",
    "created: 2026-07-10",
    "updated: 2026-07-01",
    "registry:",
    "  columns: [link, status, updated]",
    "---",
    "",
    "<!-- brain:generated:registry -->",
    "| Link | Status | Updated |",
    "| --- | --- | --- |",
    "| [[context/raft]] | active | 2026-07-01 |",
    "<!-- /brain:generated:registry -->",
    "",
  ].join("\n");
  const raft = [
    "---",
    "type: context",
    "title: Raft",
    "status: active",
    "created: 2026-07-01",
    "updated: 2026-07-10",
    "---",
    "",
    "Odysseus inspects the hull.",
    "",
  ].join("\n");
  brain({ "context/_index.md": baseIndex, "context/raft.md": raft }, "2026-07-10T10:00:00Z");
  const reversed = await run();
  expect(reversed.proposals).toEqual([]);
  expect(reversed.manual).toContainEqual(
    expect.objectContaining({
      path: "context/_index.md",
      message: "Generated or registry-owned document",
    }),
  );

  cleanup(root);
  const outsideLagIndex =
    baseIndex.replace(
      "created: 2026-07-10\nupdated: 2026-07-01",
      "created: 2026-07-01\nupdated: 2026-07-10",
    ) +
    "\n| Link | Status | Updated |\n| --- | --- | --- |\n| [Raft](raft.md) | draft | 2026-07-01 |\n";
  brain({ "context/_index.md": outsideLagIndex, "context/raft.md": raft }, "2026-07-10T10:00:00Z");
  const outside = await run();
  expect(outside.proposals).toEqual([]);
  expect(outside.manual).toContainEqual(
    expect.objectContaining({
      path: "context/_index.md",
      message: "Generated or registry-owned document",
    }),
  );
});

// --- F4: Date repair acknowledges its own mtime without hiding later edits ---

const oldDateDoc = [
  "---",
  "type: context",
  "title: Ogygia log",
  "status: active",
  "created: 2026-05-15",
  "updated: 2026-05-01",
  "---",
  "",
  "Odysseus checks the tide.",
  "",
].join("\n");

const dbFile = () => join(root, ".brain-index", "brain.db");

test("date repair acknowledges its write so reconcile opens no silent edit, while later edits are detected", async () => {
  brain({ "context/log.md": oldDateDoc }, "2026-06-01T12:00:00Z");
  // Dry run creates no database.
  const preview = await run();
  expect(preview.proposals).toEqual([
    { path: "context/log.md", fix: "Set created and updated to 2026-06-01" },
  ]);
  expect(existsSync(dbFile())).toBe(false);

  const applied = await run(preview.previewToken);
  expect(applied.status).toBe("applied");
  expect(applied.applied).toEqual(["context/log.md"]);
  expect(applied.warnings).toEqual([]);
  expect(existsSync(dbFile())).toBe(true);

  const reconciled = await runCliInProcess(root, ["hygiene", "reconcile", "--dry-run", "--json"]);
  expect(reconciled.code, reconciled.stderr).toBe(0);
  const firstDetected = JSON.parse(reconciled.stdout).detected as {
    category: string;
    path: string;
  }[];
  expect(
    firstDetected.filter((d) => d.category === "silent-edit" && d.path === "context/log.md"),
  ).toEqual([]);

  // A subsequent owner edit changes bytes and must still trigger silent-edit detection.
  writeFileSync(
    join(root, "context/log.md"),
    readFileSync(join(root, "context/log.md"), "utf8") + "\nOwner added a note later.\n",
  );
  const afterEdit = await runCliInProcess(root, ["hygiene", "reconcile", "--dry-run", "--json"]);
  expect(afterEdit.code, afterEdit.stderr).toBe(0);
  const secondDetected = JSON.parse(afterEdit.stdout).detected as {
    category: string;
    path: string;
  }[];
  expect(
    secondDetected.some((d) => d.category === "silent-edit" && d.path === "context/log.md"),
  ).toBe(true);
});

test("an edit between publication and indexing is not accepted and warns", async () => {
  brain({ "context/log.md": oldDateDoc }, "2026-06-01T12:00:00Z");
  const preview = await run();
  const realRename = fs.renameSync;
  let injected = false;
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    realRename(from, to);
    if (!injected && String(to) === join(root, "context/log.md")) {
      injected = true;
      writeFileSync(
        join(root, "context/log.md"),
        readFileSync(join(root, "context/log.md"), "utf8") + "\nConcurrent owner edit.\n",
      );
    }
  });
  try {
    const applied = await run(preview.previewToken);
    expect(injected).toBe(true);
    expect(applied.status).toBe("applied");
    expect(applied.applied).toEqual(["context/log.md"]);
    expect(applied.warnings).toEqual([
      expect.stringContaining("context/log.md changed after its date repair was written"),
    ]);
  } finally {
    spy.mockRestore();
  }
  const reconciled = await runCliInProcess(root, ["hygiene", "reconcile", "--dry-run", "--json"]);
  expect(reconciled.code, reconciled.stderr).toBe(0);
  const detected = JSON.parse(reconciled.stdout).detected as { category: string; path: string }[];
  expect(detected.some((d) => d.category === "silent-edit" && d.path === "context/log.md")).toBe(
    true,
  );
});

test("an unreadable index refuses before any date write, and stale/empty runs never create brain.db", async () => {
  brain({ "context/log.md": oldDateDoc }, "2026-06-01T12:00:00Z");
  const preview = await run();
  expect(existsSync(dbFile())).toBe(false);
  // Stale token never opens or creates brain.db.
  expect(await run("0".repeat(64), 1)).toMatchObject({ status: "stale", applied: [] });
  expect(existsSync(dbFile())).toBe(false);

  // Making .brain-index/brain.db a directory prevents opening the index and refuses before any write.
  mkdirSync(dbFile(), { recursive: true });
  const before = snapshot({ "context/log.md": oldDateDoc });
  const refused = await run(preview.previewToken, 1);
  expect(refused).toMatchObject({
    status: "refused",
    applied: [],
    warnings: [expect.stringContaining("cannot open the index")],
  });
  expect(snapshot({ "context/log.md": oldDateDoc })).toEqual(before);

  // Empty batch never creates brain.db.
  cleanup(root);
  const cleanDoc = oldDateDoc.replace("updated: 2026-05-01", "updated: 2026-05-20");
  brain({ "context/log.md": cleanDoc }, "2026-05-20T12:00:00Z");
  const emptyPreview = await run();
  expect(emptyPreview.proposals).toEqual([]);
  expect(await run(emptyPreview.previewToken)).toMatchObject({ status: "applied", applied: [] });
  expect(existsSync(dbFile())).toBe(false);
});

test("interrupted batch still acknowledges completed date repairs", async () => {
  const files: Files = {
    "context/a-log.md": oldDateDoc,
    "context/b-index/_index.md": table.files[index],
    "context/b-index/raft.md": table.files[detail],
  };
  brain(files, "2026-06-01T12:00:00Z");
  const preview = await run();
  expect(preview.proposals.map((p: { path: string }) => p.path)).toEqual([
    "context/a-log.md",
    "context/b-index/_index.md",
  ]);
  const realRename = fs.renameSync;
  let injected = false;
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    realRename(from, to);
    if (!injected && String(to) === join(root, "context/a-log.md")) {
      injected = true;
      writeFileSync(
        join(root, "context/b-index/raft.md"),
        readFileSync(join(root, "context/b-index/raft.md"), "utf8") + "\nChanged mid-batch.\n",
      );
    }
  });
  try {
    const res = await run(preview.previewToken, 1);
    expect(injected).toBe(true);
    expect(res).toMatchObject({
      status: "interrupted",
      applied: ["context/a-log.md"],
      warnings: [],
    });
    expect(readFileSync(join(root, "context/b-index/_index.md"), "utf8")).toBe(table.files[index]);
  } finally {
    spy.mockRestore();
  }
  const reconciled = await runCliInProcess(root, ["hygiene", "reconcile", "--dry-run", "--json"]);
  expect(reconciled.code, reconciled.stderr).toBe(0);
  const detected = JSON.parse(reconciled.stdout).detected as { category: string; path: string }[];
  expect(
    detected.filter((d) => d.category === "silent-edit" && d.path === "context/a-log.md"),
  ).toEqual([]);
});

test("reindex failure after date repair keeps applied accurate, warns with recovery commands and exits 2", async () => {
  brain({ "context/log.md": oldDateDoc }, "2026-06-01T12:00:00Z");
  const preview = await run();
  let seenOptions: { embeddings?: boolean } | undefined;
  const spy = spyOn(indexer, "indexAll").mockImplementation(async (_db, opts) => {
    seenOptions = opts;
    throw new Error("simulated reindex failure");
  });
  try {
    const res = await run(preview.previewToken, 2);
    expect(seenOptions?.embeddings).toBe(false);
    expect(res).toMatchObject({
      status: "applied",
      applied: ["context/log.md"],
      warnings: [expect.stringMatching(/brain index.*brain accept-mtime/)],
    });
  } finally {
    spy.mockRestore();
  }
});

// --- F5: Prove the verify guard before and during publication ---

for (const kind of ["detail", "config", "mtime"] as const) {
  test(
    "verify refuses when " + kind + " changes while first temporary sibling is staged",
    async () => {
      brain(table.files, table.mtime);
      const preview = await run();
      const before = snapshot(table.files);
      const realOpen = fs.openSync;
      let injected = false;
      const spy = spyOn(fs, "openSync").mockImplementation(((
        ...args: Parameters<typeof fs.openSync>
      ) => {
        const fd = realOpen(...args);
        if (!injected && typeof args[0] === "string" && args[0].endsWith(".tmp")) {
          injected = true;
          if (kind === "detail")
            writeFileSync(
              join(root, detail),
              readFileSync(join(root, detail), "utf8") + "\nStaged detail edit.\n",
            );
          else if (kind === "config")
            writeFileSync(
              join(root, "brain.config.json"),
              '{"taxonomy":{"types":{"note":{"dir":"notes","inbox":true}}},"extra":true}',
            );
          else
            utimesSync(
              join(root, index),
              new Date("2026-07-12T00:00:00Z"),
              new Date("2026-07-12T00:00:00Z"),
            );
        }
        return fd;
      }) as typeof fs.openSync);
      try {
        const res = await run(preview.previewToken, 1);
        expect(injected).toBe(true);
        expect(res).toMatchObject({ status: "refused", applied: [] });
        expect(readFileSync(join(root, index), "utf8")).toBe(before[index].raw);
        expect(hasTempSibling(root)).toBe(false);
      } finally {
        spy.mockRestore();
      }
    },
  );
}

test("verify initial loop refuses both patches when B's detail changes during initial check of A", async () => {
  const files: Files = {
    "a/_index.md": table.files[index],
    "a/raft.md": table.files[detail],
    "b/_index.md": table.files[index],
    "b/raft.md": table.files[detail],
  };
  brain(files, table.mtime);
  const preview = await run();
  expect(preview.proposals.map((p: { path: string }) => p.path)).toEqual([
    "a/_index.md",
    "b/_index.md",
  ]);
  const realRead = fs.readFileSync;
  let aDetailReads = 0;
  let injected = false;
  const spy = spyOn(fs, "readFileSync").mockImplementation(((
    ...args: Parameters<typeof fs.readFileSync>
  ) => {
    const out = realRead(...args);
    if (String(args[0]) === join(root, "a/raft.md")) {
      aDetailReads++;
      // Read 1 is the scan pass; read 2 is the initial verify(A) loop before any staging.
      if (aDetailReads === 2 && !injected) {
        injected = true;
        writeFileSync(
          join(root, "b/raft.md"),
          realRead(join(root, "b/raft.md"), "utf8") + "\nEdited during initial verify of A.\n",
        );
      }
    }
    return out;
  }) as typeof fs.readFileSync);
  try {
    const res = await run(preview.previewToken, 1);
    expect(injected).toBe(true);
    expect(res).toMatchObject({ status: "refused", applied: [] });
    expect(readFileSync(join(root, "a/_index.md"), "utf8")).toBe(table.files[index]);
    expect(readFileSync(join(root, "b/_index.md"), "utf8")).toBe(table.files[index]);
    expect(hasTempSibling(root)).toBe(false);
  } finally {
    spy.mockRestore();
  }
});

for (const kind of ["detail", "config"] as const) {
  test("verify interrupts after A's rename when B's " + kind + " changes", async () => {
    const files: Files = {
      "a/_index.md": table.files[index],
      "a/raft.md": table.files[detail],
      "b/_index.md": table.files[index],
      "b/raft.md": table.files[detail],
    };
    brain(files, table.mtime);
    const preview = await run();
    expect(preview.proposals.map((p: { path: string }) => p.path)).toEqual([
      "a/_index.md",
      "b/_index.md",
    ]);
    const realRename = fs.renameSync;
    let injected = false;
    const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      realRename(from, to);
      if (!injected && String(to) === join(root, "a/_index.md")) {
        injected = true;
        if (kind === "detail")
          writeFileSync(
            join(root, "b/raft.md"),
            readFileSync(join(root, "b/raft.md"), "utf8") + "\nEdited after A rename.\n",
          );
        else
          writeFileSync(
            join(root, "brain.config.json"),
            '{"taxonomy":{"types":{"note":{"dir":"notes","inbox":true}}},"afterA":true}',
          );
      }
    });
    try {
      const res = await run(preview.previewToken, 1);
      expect(injected).toBe(true);
      expect(res).toMatchObject({ status: "interrupted", applied: ["a/_index.md"] });
      expect(readFileSync(join(root, "a/_index.md"), "utf8")).toBe(table.expected[index]);
      expect(readFileSync(join(root, "b/_index.md"), "utf8")).toBe(table.files[index]);
      expect(hasTempSibling(root)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
}

// --- F2: Optional missing status in eligible non-inbox documents ---

test("non-inbox document without status is silent when healthy and repairs reversed dates without inserting status", async () => {
  const healthyDoc = [
    "---",
    "type: context",
    "title: Loose idea",
    "created: 2026-07-01",
    "updated: 2026-07-05",
    "---",
    "",
    "Odysseus notes a hull improvement.",
    "",
  ].join("\n");
  brain(
    {
      "context/loose-idea.md": healthyDoc,
      "context/null-status.md": healthyDoc.replace(
        "updated: 2026-07-05",
        "updated: 2026-07-05\nstatus:",
      ),
      "context/blank-status.md": healthyDoc.replace(
        "updated: 2026-07-05",
        'updated: 2026-07-05\nstatus: ""',
      ),
    },
    "2026-07-05T12:00:00Z",
  );
  const preview = await run();
  expect(preview.proposals).toEqual([]);
  expect(preview.manual).toEqual([]);
  const extraPath = join(root, "extra.json");
  writeFileSync(extraPath, JSON.stringify(preview.manual));
  const reconciled = await runCliInProcess(root, [
    "hygiene",
    "reconcile",
    "--extra",
    extraPath,
    "--dry-run",
    "--json",
  ]);
  expect(reconciled.code, reconciled.stderr).toBe(0);
  expect(
    JSON.parse(reconciled.stdout).detected.filter(
      (d: { category: string }) => d.category === "mechanical-review",
    ),
  ).toEqual([]);

  // Same non-inbox document with reversed dates repairs exact bytes without inventing a status line.
  cleanup(root);
  const reversed = healthyDoc
    .replace("created: 2026-07-01", "created: 2026-07-08")
    .replace("updated: 2026-07-05", "updated: 2026-07-02");
  brain({ "context/loose-idea.md": reversed }, "2026-07-10T12:00:00Z");
  const revPreview = await run();
  expect(revPreview.manual).toEqual([]);
  expect(revPreview.proposals).toEqual([
    { path: "context/loose-idea.md", fix: "Set created and updated to 2026-07-10" },
  ]);
  const applied = await run(revPreview.previewToken);
  expect(applied.status).toBe("applied");
  expect(applied.applied).toEqual(["context/loose-idea.md"]);
  expect(readFileSync(join(root, "context/loose-idea.md"), "utf8")).toBe(
    reversed
      .replace("created: 2026-07-08", "created: 2026-07-10")
      .replace("updated: 2026-07-02", "updated: 2026-07-10"),
  );
  expect(readFileSync(join(root, "context/loose-idea.md"), "utf8")).not.toContain("status:");
});

test("explicit unsupported status stays manual, statusless detail never edits a lagging row, and statusless index repairs from explicit detail", async () => {
  const unknownDoc = [
    "---",
    "type: context",
    "title: Bad status",
    "status: unknown",
    "created: 2026-07-01",
    "updated: 2026-07-05",
    "---",
    "",
    "Odysseus marks an unknown state.",
    "",
  ].join("\n");
  brain({ "context/bad.md": unknownDoc }, "2026-07-05T12:00:00Z");
  const badPreview = await run();
  expect(badPreview.proposals).toEqual([]);
  expect(badPreview.manual).toContainEqual(
    expect.objectContaining({
      path: "context/bad.md",
      message: "Expected calendar dates and a supported status",
    }),
  );

  // Lagging row whose detail lacks status stays manual with bytes unchanged; healthy table is silent.
  cleanup(root);
  const statuslessDetail = [
    "---",
    "type: context",
    "title: Raft",
    "created: 2026-07-01",
    "updated: 2026-07-10",
    "---",
    "",
    "Odysseus checks the oars.",
    "",
  ].join("\n");
  const laggingIndex = [
    "---",
    "type: index",
    "title: Voyage",
    "created: 2026-07-01",
    "updated: 2026-07-01",
    "---",
    "",
    "| Link | Status | Updated |",
    "| --- | --- | --- |",
    "| [Raft](raft.md) | draft | 2026-07-01 |",
    "",
  ].join("\n");
  brain(
    { "context/_index.md": laggingIndex, "context/raft.md": statuslessDetail },
    "2026-07-10T12:00:00Z",
  );
  const beforeLag = snapshot({
    "context/_index.md": laggingIndex,
    "context/raft.md": statuslessDetail,
  });
  const lagPreview = await run();
  expect(lagPreview.proposals).toEqual([]);
  expect(lagPreview.manual).toContainEqual(
    expect.objectContaining({
      path: "context/_index.md",
      message: "Invalid or unsupported row or detail fields",
    }),
  );
  expect(
    snapshot({ "context/_index.md": laggingIndex, "context/raft.md": statuslessDetail }),
  ).toEqual(beforeLag);

  // Same table without lag is silent.
  cleanup(root);
  const healthyIndex = laggingIndex.replace("2026-07-01 |", "2026-07-10 |");
  brain(
    { "context/_index.md": healthyIndex, "context/raft.md": statuslessDetail },
    "2026-07-10T12:00:00Z",
  );
  const healthyPreview = await run();
  expect(healthyPreview.proposals).toEqual([]);
  expect(healthyPreview.manual).toEqual([]);

  // An index without status can still be repaired from a detail with an explicit valid status.
  cleanup(root);
  const explicitDetail = statuslessDetail.replace("title: Raft", "title: Raft\nstatus: active");
  brain(
    { "context/_index.md": laggingIndex, "context/raft.md": explicitDetail },
    "2026-07-10T12:00:00Z",
  );
  const idxPreview = await run();
  expect(idxPreview.manual).toEqual([]);
  expect(idxPreview.proposals).toHaveLength(1);
  const idxApplied = await run(idxPreview.previewToken);
  expect(idxApplied.status).toBe("applied");
  expect(readFileSync(join(root, "context/_index.md"), "utf8")).toContain(
    "| [Raft](raft.md) | active | 2026-07-10 |",
  );
  expect(readFileSync(join(root, "context/_index.md"), "utf8")).not.toContain("status:");
});

test("EROFS exits 2 with read_only_brain before writes, preserves interrupted envelope and date ack on partial write, and keeps EACCES exit 1", async () => {
  const erofs = (target: unknown) =>
    Object.assign(new Error(`EROFS: read-only file system, open '${String(target)}'`), {
      code: "EROFS",
      path: String(target),
    });
  const eacces = (target: unknown) =>
    Object.assign(new Error(`EACCES: permission denied, open '${String(target)}'`), {
      code: "EACCES",
      path: String(target),
    });
  const revA = [
    "---",
    "type: context",
    "title: Alpha",
    "status: active",
    "created: 2026-07-10",
    "updated: 2026-07-05",
    "---",
    "",
    "Alpha notes.",
    "",
  ].join("\n");
  const revB = [
    "---",
    "type: context",
    "title: Beta",
    "status: active",
    "created: 2026-07-10",
    "updated: 2026-07-05",
    "---",
    "",
    "Beta notes.",
    "",
  ].join("\n");

  // 1. EROFS on opening index before writes: exit 2, read_only_brain, bytes unchanged.
  brain({ "context/a.md": revA }, "2026-07-10T12:00:00Z");
  const pDb = await run();
  const beforeDb = snapshot({ "context/a.md": revA });
  const spyDb = spyOn(dbModule, "openDatabase").mockImplementation((path) => {
    throw erofs(path);
  });
  try {
    const res = await runCliInProcess(root, [
      "hygiene",
      "mechanical",
      "--now",
      day,
      "--apply",
      "--expect-preview",
      pDb.previewToken,
      "--json",
    ]);
    expect(res.code, res.stderr).toBe(2);
    expect(JSON.parse(res.stdout)).toMatchObject({
      schema_version: 1,
      ok: false,
      error: { code: "read_only_brain" },
    });
  } finally {
    spyDb.mockRestore();
  }
  expect(snapshot({ "context/a.md": revA })).toEqual(beforeDb);

  // 2. EROFS on first staged write: exit 2, read_only_brain, bytes unchanged.
  cleanup(root);
  brain({ "context/a.md": revA }, "2026-07-10T12:00:00Z");
  const p1 = await run();
  const before1 = snapshot({ "context/a.md": revA });
  const realOpen = fs.openSync;
  const spyOpen1 = spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
    if (String(target).endsWith(".tmp")) throw erofs(target);
    return realOpen(target, flags, mode as never);
  });
  try {
    const res = await runCliInProcess(root, [
      "hygiene",
      "mechanical",
      "--now",
      day,
      "--apply",
      "--expect-preview",
      p1.previewToken,
      "--json",
    ]);
    expect(res.code, res.stderr).toBe(2);
    expect(JSON.parse(res.stdout)).toMatchObject({
      schema_version: 1,
      ok: false,
      error: { code: "read_only_brain" },
    });
  } finally {
    spyOpen1.mockRestore();
  }
  expect(snapshot({ "context/a.md": revA })).toEqual(before1);

  // 3. EROFS after first published file: exit 2, interrupted with applied prefix, and first date repair is still acknowledged.
  cleanup(root);
  brain({ "context/a.md": revA, "context/b.md": revB }, "2026-07-10T12:00:00Z");
  const p2 = await run();
  expect(p2.proposals).toHaveLength(2);
  let staged = 0;
  const spyOpen2 = spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
    if (String(target).endsWith(".tmp")) {
      if (staged >= 1) throw erofs(target);
      staged++;
    }
    return realOpen(target, flags, mode as never);
  });
  try {
    const res = await runCliInProcess(root, [
      "hygiene",
      "mechanical",
      "--now",
      day,
      "--apply",
      "--expect-preview",
      p2.previewToken,
      "--json",
    ]);
    expect(res.code, res.stderr).toBe(2);
    expect(JSON.parse(res.stdout)).toMatchObject({
      status: "interrupted",
      applied: [p2.proposals[0].path],
    });
  } finally {
    spyOpen2.mockRestore();
  }
  const rec = await runCliInProcess(root, ["hygiene", "reconcile", "--dry-run", "--json"]);
  expect(rec.code, rec.stderr).toBe(0);
  const silentEdits = JSON.parse(rec.stdout).detected.filter(
    (d: { category: string; path: string }) =>
      d.category === "silent-edit" && d.path === p2.proposals[0].path,
  );
  expect(silentEdits).toEqual([]);

  // 4. EACCES on first staged write: still exit 1 with refused.
  cleanup(root);
  brain({ "context/a.md": revA }, "2026-07-10T12:00:00Z");
  const p3 = await run();
  const spyOpen3 = spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
    if (String(target).endsWith(".tmp")) throw eacces(target);
    return realOpen(target, flags, mode as never);
  });
  try {
    const res = await runCliInProcess(root, [
      "hygiene",
      "mechanical",
      "--now",
      day,
      "--apply",
      "--expect-preview",
      p3.previewToken,
      "--json",
    ]);
    expect(res.code, res.stderr).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({
      status: "refused",
      applied: [],
    });
  } finally {
    spyOpen3.mockRestore();
  }
});

test("manual index-lag entries reuse detector identities across single, multi-row, registry and dismissed reconciliation", async () => {
  const alpha = [
    "---",
    "type: context",
    "title: Alpha",
    "status: draft",
    "created: 2026-07-01",
    "updated: 2026-07-10",
    "tags: [voyage]",
    "---",
    "",
    "Alpha detail.",
    "",
  ].join("\n");
  const beta = [
    "---",
    "type: context",
    "title: Beta",
    "status: active",
    "created: 2026-07-01",
    "updated: 2026-07-10",
    "tags: [voyage]",
    "---",
    "",
    "Beta detail.",
    "",
  ].join("\n");

  // 1. Single lagging wiki-link row: reconcile --extra produces ONE finding with identical ID & fingerprint, and dismissal holds.
  const wikiIndex = [
    "---",
    "type: index",
    "title: Projects",
    "status: active",
    "created: 2026-07-01",
    "updated: 2026-07-05",
    "tags: [voyage]",
    "---",
    "",
    "| Link | Status | Updated |",
    "| --- | --- | --- |",
    "| [[context/alpha]] | active | 2026-07-05 |",
    "",
  ].join("\n");
  brain({ "context/_index.md": wikiIndex, "context/alpha.md": alpha }, "2026-07-10T12:00:00Z");
  const preview1 = await run();
  expect(preview1.proposals).toEqual([]);
  expect(preview1.manual).toEqual([
    {
      path: "context/_index.md",
      category: "index-lag",
      evidence: "[[context/alpha]]",
      message: "Unsupported link, use a literal relative Markdown file",
    },
  ]);
  const extraPath = join(root, "extra.json");
  writeFileSync(extraPath, JSON.stringify(preview1.manual));
  const recWithout = await runCliInProcess(root, ["hygiene", "reconcile", "--dry-run", "--json"]);
  expect(recWithout.code, recWithout.stderr).toBe(0);
  const recWith = await runCliInProcess(root, [
    "hygiene",
    "reconcile",
    "--extra",
    extraPath,
    "--dry-run",
    "--json",
  ]);
  expect(recWith.code, recWith.stderr).toBe(0);
  const isLagOrMech = (d: { path: string; category: string }) =>
    d.path === "context/_index.md" &&
    (d.category === "index-lag" || d.category === "mechanical-review");
  const detWithout = JSON.parse(recWithout.stdout).detected.filter(isLagOrMech);
  const detWith = JSON.parse(recWith.stdout).detected.filter(isLagOrMech);
  expect(detWith).toHaveLength(1);
  expect(detWith[0].id).toBe(detWithout[0].id);
  expect(detWith[0].fingerprint).toBe(detWithout[0].fingerprint);
  expect(detWith[0].category).toBe("index-lag");

  // Reconcile (write), dismiss the finding, then reconcile again with --extra: stays dismissed, no duplicate opened.
  const recApply = await runCliInProcess(root, [
    "hygiene",
    "reconcile",
    "--extra",
    extraPath,
    "--json",
  ]);
  expect(recApply.code, recApply.stderr).toBe(0);
  const dismiss = await runCliInProcess(root, [
    "hygiene",
    "dismiss",
    detWith[0].id,
    "--expect-fingerprint",
    detWith[0].fingerprint,
    "--reason",
    "Owner keeps wiki-link summary",
    "--json",
  ]);
  expect(dismiss.code, dismiss.stderr).toBe(0);
  const recAfterDismiss = await runCliInProcess(root, [
    "hygiene",
    "reconcile",
    "--extra",
    extraPath,
    "--json",
  ]);
  expect(recAfterDismiss.code, recAfterDismiss.stderr).toBe(0);
  const afterDismiss = JSON.parse(recAfterDismiss.stdout);
  expect(afterDismiss.opened).toBe(0);
  expect(afterDismiss.reopened).toBe(0);
  const listed = await runCliInProcess(root, ["hygiene", "list", "--state", "open", "--json"]);
  expect(listed.code, listed.stderr).toBe(0);
  expect(JSON.parse(listed.stdout).entries.filter(isLagOrMech)).toEqual([]);

  // 2. Two lagging rows (mixed literal + wiki-link): two index-lag entries matching detector IDs, refusal reason preserved in manual.
  cleanup(root);
  const mixedIndex = [
    "---",
    "type: index",
    "title: Mixed",
    "status: active",
    "created: 2026-07-01",
    "updated: 2026-07-05",
    "tags: [voyage]",
    "---",
    "",
    "| Link | Status | Updated |",
    "| --- | --- | --- |",
    "| [Alpha](alpha.md) | active | 2026-07-05 |",
    "| [[context/beta]] | draft | 2026-07-05 |",
    "",
  ].join("\n");
  brain(
    { "context/_index.md": mixedIndex, "context/alpha.md": alpha, "context/beta.md": beta },
    "2026-07-10T12:00:00Z",
  );
  const preview2 = await run();
  expect(preview2.proposals).toEqual([]);
  expect(preview2.manual).toHaveLength(2);
  expect(preview2.manual.every((m: { category: string }) => m.category === "index-lag")).toBe(true);
  expect(
    preview2.manual.every(
      (m: { message: string }) =>
        m.message === "Unsupported link, use a literal relative Markdown file",
    ),
  ).toBe(true);
  const extra2 = join(root, "extra2.json");
  writeFileSync(extra2, JSON.stringify(preview2.manual));
  const r2Without = await runCliInProcess(root, ["hygiene", "reconcile", "--dry-run", "--json"]);
  const r2With = await runCliInProcess(root, [
    "hygiene",
    "reconcile",
    "--extra",
    extra2,
    "--dry-run",
    "--json",
  ]);
  const idsWithout = JSON.parse(r2Without.stdout)
    .detected.filter(isLagOrMech)
    .map((d: { id: string }) => d.id)
    .sort();
  const idsWith = JSON.parse(r2With.stdout)
    .detected.filter(isLagOrMech)
    .map((d: { id: string }) => d.id)
    .sort();
  expect(idsWithout).toHaveLength(2);
  expect(idsWith).toEqual(idsWithout);

  // 3. Registry index: lagging hand-written table outside region joins as index-lag; reversed registry date stays mechanical-review.
  cleanup(root);
  const regIndexLag = [
    "---",
    "type: index",
    "title: Registry Lag",
    "status: active",
    "created: 2026-07-01",
    "updated: 2026-07-05",
    "tags: [voyage]",
    "registry:",
    "  columns: [link, status, updated]",
    "---",
    "",
    "| Link | Status | Updated |",
    "| --- | --- | --- |",
    "| [Alpha](alpha.md) | active | 2026-07-05 |",
    "",
    "<!-- brain:generated:registry -->",
    "",
    "| link | status | updated |",
    "| --- | --- | --- |",
    "| [[context/alpha]] | draft | 2026-07-10 |",
    "",
    "<!-- /brain:generated:registry -->",
    "",
  ].join("\n");
  const regReversed = [
    "---",
    "type: index",
    "title: Registry Reversed",
    "status: active",
    "created: 2026-07-10",
    "updated: 2026-07-05",
    "tags: [voyage]",
    "registry:",
    "  columns: [link, status, updated]",
    "---",
    "",
    "<!-- brain:generated:registry -->",
    "",
    "| link | status | updated |",
    "| --- | --- | --- |",
    "| [[context/alpha]] | draft | 2026-07-10 |",
    "",
    "<!-- /brain:generated:registry -->",
    "",
  ].join("\n");
  brain(
    {
      "context/_index.md": regIndexLag,
      "context/alpha.md": alpha,
      "other/_index.md": regReversed,
    },
    "2026-07-10T12:00:00Z",
  );
  const preview3 = await run();
  expect(preview3.manual).toContainEqual(
    expect.objectContaining({
      path: "context/_index.md",
      category: "index-lag",
      evidence: "[Alpha](alpha.md)",
    }),
  );
  expect(preview3.manual).toContainEqual(
    expect.objectContaining({
      path: "other/_index.md",
      category: "mechanical-review",
    }),
  );
  const extra3 = join(root, "extra3.json");
  writeFileSync(extra3, JSON.stringify(preview3.manual));
  const r3Without = await runCliInProcess(root, ["hygiene", "reconcile", "--dry-run", "--json"]);
  const r3With = await runCliInProcess(root, [
    "hygiene",
    "reconcile",
    "--extra",
    extra3,
    "--dry-run",
    "--json",
  ]);
  const r3LagWithout = JSON.parse(r3Without.stdout).detected.filter(
    (d: { path: string; category: string }) =>
      d.path === "context/_index.md" && d.category === "index-lag",
  );
  const r3LagWith = JSON.parse(r3With.stdout).detected.filter(
    (d: { path: string }) => d.path === "context/_index.md",
  );
  expect(r3LagWith.filter((d: { category: string }) => d.category === "mechanical-review")).toEqual(
    [],
  );
  expect(
    r3LagWith
      .filter((d: { category: string }) => d.category === "index-lag")
      .map((d: { id: string }) => d.id),
  ).toEqual(r3LagWithout.map((d: { id: string }) => d.id));
});

test("manual validation-overlapping entries join existing validation IDs while silent mechanical issues stay mechanical-review", async () => {
  brain(
    {
      "context/bad-status.md": [
        "---",
        "type: context",
        "title: Bad status",
        "status: unknown",
        "created: 2026-07-01",
        "updated: 2026-07-05",
        "tags: [voyage]",
        "---",
        "",
        "Body.",
        "",
      ].join("\n"),
      "context/missing-created.md": [
        "---",
        "type: context",
        "title: Missing created",
        "status: active",
        "updated: 2026-07-05",
        "tags: [voyage]",
        "---",
        "",
        "Body.",
        "",
      ].join("\n"),
      "context/bad-yaml.md": "---\ntype: context\ntitle: [unclosed\n---\n\nBody.\n",
      "context/unclosed-invalid-yaml.md": "---\ntype: context\ntitle: [unclosed\n\nBody.\n",
      "context/unclosed-valid-yaml.md":
        "---\ntype: context\ntitle: Unclosed\ncreated: 2026-07-01\nupdated: 2026-07-05\ntags: [voyage]\n",
      "context/malformed-date.md": [
        "---",
        "type: context",
        "title: Bad date",
        "status: active",
        "created: 2026-07-01",
        "updated: 2026-02-30",
        "tags: [voyage]",
        "---",
        "",
        "Body.",
        "",
      ].join("\n"),
    },
    "2026-07-10T12:00:00Z",
  );
  const preview = await run();
  expect(preview.manual).toContainEqual(
    expect.objectContaining({
      path: "context/bad-status.md",
      category: "invalid-field",
      evidence: "status",
    }),
  );
  expect(preview.manual).toContainEqual(
    expect.objectContaining({
      path: "context/missing-created.md",
      category: "required-field",
      evidence: "created",
    }),
  );
  expect(preview.manual).toContainEqual(
    expect.objectContaining({
      path: "context/bad-yaml.md",
      category: "frontmatter",
      evidence: "",
    }),
  );
  expect(preview.manual).toContainEqual(
    expect.objectContaining({
      path: "context/unclosed-invalid-yaml.md",
      category: "frontmatter",
      evidence: "",
    }),
  );
  expect(preview.manual).toContainEqual(
    expect.objectContaining({
      path: "context/unclosed-valid-yaml.md",
      category: "mechanical-review",
    }),
  );
  expect(preview.manual).toContainEqual(
    expect.objectContaining({
      path: "context/malformed-date.md",
      category: "mechanical-review",
    }),
  );

  // Reconcile with --extra must join the four validation-overlapping files into exact existing IDs & fingerprints.
  const extraPath = join(root, "extra-val.json");
  writeFileSync(extraPath, JSON.stringify(preview.manual));
  const rWithout = await runCliInProcess(root, ["hygiene", "reconcile", "--dry-run", "--json"]);
  const rWith = await runCliInProcess(root, [
    "hygiene",
    "reconcile",
    "--extra",
    extraPath,
    "--dry-run",
    "--json",
  ]);
  expect(rWithout.code, rWithout.stderr).toBe(0);
  expect(rWith.code, rWith.stderr).toBe(0);
  const byPath = (rawJson: string, path: string) =>
    JSON.parse(rawJson)
      .detected.filter((d: { path: string }) => d.path === path)
      .map((d: { id: string; fingerprint: string; category: string }) => ({
        id: d.id,
        fingerprint: d.fingerprint,
        category: d.category,
      }));
  for (const p of [
    "context/bad-status.md",
    "context/missing-created.md",
    "context/bad-yaml.md",
    "context/unclosed-invalid-yaml.md",
  ]) {
    expect(byPath(rWith.stdout, p)).toEqual(byPath(rWithout.stdout, p));
  }
  expect(
    byPath(rWith.stdout, "context/malformed-date.md").some(
      (d: { category: string }) => d.category === "mechanical-review",
    ),
  ).toBe(true);
  expect(
    byPath(rWith.stdout, "context/unclosed-valid-yaml.md").some(
      (d: { category: string }) => d.category === "mechanical-review",
    ),
  ).toBe(true);
});

test("reversed index date repairs and acknowledges when pipes or current tables have no lag, while real lag stays combined manual review", async () => {
  const detailDoc = [
    "---",
    "type: context",
    "title: Raft",
    "status: active",
    "created: 2026-07-01",
    "updated: 2026-07-05",
    "tags: [voyage]",
    "---",
    "",
    "Odysseus inspects the hull.",
    "",
  ].join("\n");

  // 1. Reversed index date with piped wiki-link prose (no table): date-only repair applies and acknowledges mtime.
  const pipedProseIndex = [
    "---",
    "type: index",
    "title: Voyage notes",
    "status: active",
    "created: 2026-07-08",
    "updated: 2026-07-05",
    "tags: [voyage]",
    "---",
    "",
    "See [[context/raft|the raft]] for build notes.",
    "",
  ].join("\n");
  brain(
    { "context/_index.md": pipedProseIndex, "context/raft.md": detailDoc },
    "2026-07-10T12:00:00Z",
  );
  const p1 = await run();
  expect(p1.manual).toEqual([]);
  expect(p1.proposals).toEqual([
    { path: "context/_index.md", fix: "Set created and updated to 2026-07-10" },
  ]);
  const a1 = await run(p1.previewToken);
  expect(a1.status).toBe("applied");
  expect(a1.applied).toEqual(["context/_index.md"]);
  expect(readFileSync(join(root, "context/_index.md"), "utf8")).toBe(
    pipedProseIndex
      .replace("created: 2026-07-08", "created: 2026-07-10")
      .replace("updated: 2026-07-05", "updated: 2026-07-10"),
  );
  const rec1 = await runCliInProcess(root, ["hygiene", "reconcile", "--dry-run", "--json"]);
  expect(rec1.code, rec1.stderr).toBe(0);
  expect(
    JSON.parse(rec1.stdout).detected.filter(
      (d: { category: string; path: string }) =>
        d.category === "silent-edit" && d.path === "context/_index.md",
    ),
  ).toEqual([]);

  // 2. Reversed index date with a fully current table (no lag): date-only repair applies, keeps table, acknowledges mtime.
  cleanup(root);
  const currentTableIndex = [
    "---",
    "type: index",
    "title: Voyage index",
    "status: active",
    "created: 2026-07-08",
    "updated: 2026-07-05",
    "tags: [voyage]",
    "---",
    "",
    "| Link | Status | Updated |",
    "| --- | --- | --- |",
    "| [Raft](raft.md) | active | 2026-07-05 |",
    "",
  ].join("\n");
  brain(
    { "context/_index.md": currentTableIndex, "context/raft.md": detailDoc },
    "2026-07-10T12:00:00Z",
  );
  const p2 = await run();
  expect(p2.manual).toEqual([]);
  expect(p2.proposals).toEqual([
    { path: "context/_index.md", fix: "Set created and updated to 2026-07-10" },
  ]);
  const a2 = await run(p2.previewToken);
  expect(a2.status).toBe("applied");
  expect(a2.applied).toEqual(["context/_index.md"]);
  expect(readFileSync(join(root, "context/_index.md"), "utf8")).toBe(
    currentTableIndex
      .replace("created: 2026-07-08", "created: 2026-07-10")
      .replace("updated: 2026-07-05", "updated: 2026-07-10"),
  );
  const rec2 = await runCliInProcess(root, ["hygiene", "reconcile", "--dry-run", "--json"]);
  expect(rec2.code, rec2.stderr).toBe(0);
  expect(
    JSON.parse(rec2.stdout).detected.filter(
      (d: { category: string; path: string }) =>
        d.category === "silent-edit" && d.path === "context/_index.md",
    ),
  ).toEqual([]);

  // 3. Reversed index date with a real lagging wiki-link row still refuses combined review with unchanged bytes.
  cleanup(root);
  const laggingWikiIndex = currentTableIndex.replace(
    "| [Raft](raft.md) | active | 2026-07-05 |",
    "| [[context/raft]] | draft | 2026-07-04 |",
  );
  brain(
    { "context/_index.md": laggingWikiIndex, "context/raft.md": detailDoc },
    "2026-07-10T12:00:00Z",
  );
  const beforeLag = snapshot({
    "context/_index.md": laggingWikiIndex,
    "context/raft.md": detailDoc,
  });
  const p3 = await run();
  expect(p3.proposals).toEqual([]);
  expect(p3.manual).toContainEqual(
    expect.objectContaining({
      path: "context/_index.md",
      category: "mechanical-review",
      message: "Review combined date and table edits together",
    }),
  );
  expect(snapshot({ "context/_index.md": laggingWikiIndex, "context/raft.md": detailDoc })).toEqual(
    beforeLag,
  );
});
