import { afterAll, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import { ingest, classifyContent, prepareIngest } from "../src/lib/ingestion";
import { indexAll } from "../src/lib/indexer";
import { openDatabase } from "../src/lib/db";
import { buildTaxonomy } from "../src/lib/taxonomy";
import { brainConfigSchema } from "../src/lib/config";

const taxonomy = buildTaxonomy({
  user: brainConfigSchema.parse({
    taxonomy: {
      types: {
        health: { dir: "health" },
        project: { dir: "projects/active", match: ["projects/"], appendMatch: true },
      },
      classifierHints: {
        health: ["symptom", "appointment", "prescription", "blood pressure"],
      },
    },
  }),
});

const fixtures: string[] = [];
afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

function makeCorpus(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "brain-kit-ingest-test-"));
  fixtures.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

function doc(title: string, type: string, body = "body"): string {
  return [
    "---",
    `type: ${type}`,
    `title: ${title}`,
    'created: "2026-01-01"',
    'updated: "2026-01-02"',
    "tags: [test]",
    "---",
    "",
    body,
    "",
  ].join("\n");
}

describe("classifyContent", () => {
  test("classifies via a taxonomy classifier hint, else the inbox type", () => {
    const db = openDatabase(":memory:");
    expect(classifyContent("Renew my prescription today", db, taxonomy).type).toBe("health");
    expect(classifyContent("just some loose thought", db, taxonomy).type).toBe("note");
    const journal = buildTaxonomy({
      user: brainConfigSchema.parse({
        taxonomy: {
          types: { note: { dir: "notes", inbox: false }, journal: { dir: "journal", inbox: true } },
        },
      }),
    });
    expect(classifyContent("Odysseus sets sail", db, journal).type).toBe("journal");
    db.close();
  });

  test("ranks tags by frequency, folding case and keeping hyphenated words", () => {
    const db = openDatabase(":memory:");
    try {
      const content =
        "The ox at sea watches a bronze mast. Sail-cloth, sail-cloth, MAST, mast, the.";
      expect(classifyContent(content, db, taxonomy).tags).toEqual([
        "mast",
        "sail-cloth",
        "sea",
        "watches",
        "bronze",
      ]);
    } finally {
      db.close();
    }
  });
});

describe("ingest", () => {
  test("rejects an explicit path that escapes the brain root", async () => {
    const root = makeCorpus();
    const db = openDatabase(":memory:");
    await expect(
      ingest({ content: "x", type: "note", path: "../evil.md" }, db, { root, taxonomy }),
    ).rejects.toThrow(/escapes the brain root/);
    await expect(
      ingest({ content: "x", type: "note", path: "/tmp/evil.md" }, db, { root, taxonomy }),
    ).rejects.toThrow(/escapes the brain root/);
    db.close();
  });

  test.serial("creates a new file under the type's canonical directory", async () => {
    const root = makeCorpus();
    const db = openDatabase(join(root, ".brain-index", "brain.db"));
    const path = "notes/route-notes.md";
    const indexed = () =>
      db.prepare("SELECT title, type, content FROM documents WHERE path = ?").get(path);
    const writes: unknown[] = [];
    setSystemTime(new Date("2026-07-12T12:00:00Z"));
    try {
      const out = await ingest({ content: "# Route Notes\n\nSaw an eagle.", type: "note" }, db, {
        root,
        taxonomy,
        written() {
          writes.push({ markdown: readFileSync(join(root, path), "utf8"), row: indexed() });
        },
      });
      expect(out).toEqual({
        action: "created",
        type: "note",
        title: "Route Notes",
        path,
        indexed: true,
      });
      const written = readFileSync(join(root, path), "utf8");
      expect(writes).toEqual([{ markdown: written, row: null }]);
      expect(written).toContain("title: Route Notes");
      expect(written).toContain("created: 2026-07-12");
      expect(written).toContain("updated: 2026-07-12");
      expect(written).toContain("status: active");
      expect(written).toContain("relevance: primary");
      expect(written).toEndWith("# Route Notes\n\nSaw an eagle.\n");
      expect(indexed()).toMatchObject({
        title: "Route Notes",
        type: "note",
        content: expect.stringContaining("Saw an eagle."),
      });
    } finally {
      setSystemTime();
      db.close();
    }
  });

  test("a failed index still reports the completed write exactly once", async () => {
    const root = makeCorpus();
    const db = openDatabase(":memory:");
    try {
      db.run(
        "CREATE TRIGGER refuse_capture BEFORE INSERT ON documents BEGIN SELECT RAISE(ABORT, 'capture refused'); END",
      );
      let writes = 0;
      const out = await ingest({ content: "Sail repairs" }, db, {
        root,
        taxonomy,
        written: () => {
          writes++;
        },
      });
      expect(out).toMatchObject({
        action: "created",
        path: "notes/sail-repairs.md",
        indexed: false,
        indexError: "capture refused",
      });
      expect(writes).toBe(1);
      expect(readFileSync(join(root, out.path), "utf8")).toEndWith("Sail repairs\n");
      expect(db.prepare("SELECT path FROM documents").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("appends into an existing append-match document titled the same", async () => {
    const root = makeCorpus({
      "projects/active/raft.md": doc("Raft", "project", "Original plan."),
    });
    const db = openDatabase(join(root, ".brain-index", "brain.db"));
    // Index so classifyContent can find the existing project by title.
    await indexAll(db, { root, taxonomy, quiet: true });

    // A heading match takes priority over a classifier hint in the body.
    const out = await ingest(
      { content: "## RAFT\n\nAdded a mast support. Check the prescription." },
      db,
      { root, taxonomy },
    );
    const indexed = db
      .prepare("SELECT content FROM documents WHERE path = ?")
      .get("projects/active/raft.md");
    db.close();

    expect(out).toEqual({
      action: "appended",
      path: "projects/active/raft.md",
      title: "Raft",
      type: "project",
      indexed: true,
    });
    const written = readFileSync(join(root, "projects/active/raft.md"), "utf-8");
    expect(written).toContain("Original plan.");
    expect(written).toContain("Added a mast support.");
    expect(written).toContain("Update");
    expect(indexed).toMatchObject({ content: expect.stringContaining("Added a mast support.") });
  });

  test.serial(
    "an append changes only `updated` in the frontmatter and keeps every other byte (#492)",
    async () => {
      const frontmatter = [
        "---",
        "# Kept by hand; brain add must not drop this line.",
        "type: project",
        'title: "Raft"',
        "created: '2026-01-01' # first sketch",
        "updated: 2026-01-02",
        "tags: [shipwork, 'home']",
        "---",
      ];
      const original = [...frontmatter, "", "Original plan.", ""].join("\n");
      const root = makeCorpus({ "projects/active/raft.md": original });
      const db = openDatabase(join(root, ".brain-index", "brain.db"));
      await indexAll(db, { root, taxonomy, quiet: true });

      const date = "2026-07-12";
      setSystemTime(new Date("2026-07-12T12:00:00Z"));
      try {
        const out = await ingest({ content: "Raft\n\nAdded a mast support." }, db, {
          root,
          taxonomy,
        });
        expect(out.action).toBe("appended");
      } finally {
        setSystemTime();
        db.close();
      }
      const written = readFileSync(join(root, "projects/active/raft.md"), "utf-8");
      const expected = [
        ...frontmatter.map((line) => (line.startsWith("updated:") ? `updated: ${date}` : line)),
        "",
        "Original plan.",
        "",
        `## ${date} Update`,
        "",
        "Raft",
        "",
        "Added a mast support.",
        "",
      ].join("\n");
      expect(written).toBe(expected);
    },
  );

  test("rejects an invalid explicit type with the valid list", async () => {
    const root = makeCorpus();
    const db = openDatabase(join(root, ".brain-index", "brain.db"));
    await expect(ingest({ content: "x", type: "bogus" }, db, { root, taxonomy })).rejects.toThrow(
      /Invalid type "bogus"\. Valid types: (?=.*\bhealth\b)(?=.*\bproject\b)/,
    );
    db.close();
  });
});

describe("capture collisions", () => {
  test("distinct and repeated titles create separate documents, including Unicode and empty slugs", async () => {
    const root = makeCorpus();
    const db = openDatabase(join(root, ".brain-index", "brain.db"));
    try {
      const titles = ["C++", "C#", "C++", "日本語", "中文", "!!!", "???", "é", "e\u0301"];
      const paths: string[] = [];
      for (const [i, title] of titles.entries()) {
        const result = await ingest({ content: `Separate body ${i}`, title, type: "note" }, db, {
          root,
          taxonomy,
        });
        expect(result.action).toBe("created");
        expect(result.indexed).toBe(true);
        expect(result.title).toBe(title);
        paths.push(result.path);
      }
      expect(paths).toEqual([
        "notes/c.md",
        "notes/c-2.md",
        "notes/c-3.md",
        "notes/日本語.md",
        "notes/中文.md",
        "notes/untitled.md",
        "notes/untitled-2.md",
        "notes/é.md",
        "notes/é-2.md",
      ]);
      for (const [i, path] of paths.entries()) {
        const body = readFileSync(join(root, path), "utf8");
        expect(body).toContain(`Separate body ${i}`);
        expect(body).not.toContain("## ");
      }
    } finally {
      db.close();
    }
  });

  test("bounds a slug by Unicode code points and drops a separator at the cut", () => {
    const root = makeCorpus();
    const db = openDatabase(":memory:");
    const plan = (title: string) =>
      prepareIngest({ content: "Sail", title }, db, { root, taxonomy });
    try {
      const stem = "𐀀".repeat(59); // Linear B, two UTF-16 units per letter.
      expect(plan(stem + "12").path).toBe(`notes/${stem}1.md`);
      expect(plan(stem + " sail").path).toBe(`notes/${stem}.md`);
    } finally {
      db.close();
    }
  });

  test("only a matching title and type can append, and explicit destinations win", async () => {
    const path = "projects/active/raft.md";
    const root = makeCorpus({ [path]: doc("Raft", "project") });
    const db = openDatabase(":memory:");
    try {
      await indexAll(db, { root, taxonomy, quiet: true });
      const content = "Raft\n\nA new sail.";
      const ctx = { root, taxonomy };
      expect(prepareIngest({ content }, db, ctx).outcome).toMatchObject({
        action: "appended",
        path,
      });
      expect(prepareIngest({ content: "Raft repairs" }, db, ctx).outcome).toMatchObject({
        action: "created",
        type: "note",
        path: "notes/raft-repairs.md",
      });
      expect(prepareIngest({ content, type: "project" }, db, ctx).outcome).toMatchObject({
        action: "created",
        path: "projects/active/raft-2.md",
      });
      expect(prepareIngest({ content, path: "notes/sail.md" }, db, ctx).outcome).toMatchObject({
        action: "created",
        path: "notes/sail.md",
      });
      // Same title on disk, but the indexed project has changed type.
      writeFileSync(join(root, path), doc("Raft", "note"));
      expect(prepareIngest({ content }, db, ctx).outcome).toMatchObject({
        action: "created",
        path: "projects/active/raft-2.md",
      });
    } finally {
      db.close();
    }
  });

  test("explicit title overrides do not append to the content's classified target", async () => {
    const original = doc("Raft", "project", "Original plan.");
    const root = makeCorpus({ "projects/active/raft.md": original });
    const db = openDatabase(join(root, ".brain-index", "brain.db"));
    try {
      await indexAll(db, { root, taxonomy, quiet: true });
      const result = await ingest(
        { content: "Raft\nDifferent project.", title: "Mast Support" },
        db,
        { root, taxonomy },
      );
      expect(result.action).toBe("created");
      expect(result.path).toBe("projects/active/mast-support.md");
      expect(readFileSync(join(root, "projects/active/raft.md"), "utf8")).toBe(original);
    } finally {
      db.close();
    }
  });

  test("a stale classified path cannot append to a renamed document", async () => {
    const root = makeCorpus({ "projects/active/raft.md": doc("Raft", "project") });
    const db = openDatabase(join(root, ".brain-index", "brain.db"));
    try {
      await indexAll(db, { root, taxonomy, quiet: true });
      const replacement = doc("Mast Support", "project", "Do not append here.");
      writeFileSync(join(root, "projects/active/raft.md"), replacement);
      const result = await ingest({ content: "Raft\nNew plan." }, db, { root, taxonomy });
      expect(result.action).toBe("created");
      expect(result.path).toBe("projects/active/raft-2.md");
      expect(readFileSync(join(root, "projects/active/raft.md"), "utf8")).toBe(replacement);
    } finally {
      db.close();
    }
  });

  test("an explicit occupied path fails without replacing its contents", async () => {
    const root = makeCorpus({ "notes/existing.md": doc("Existing", "note", "Keep me.") });
    const before = readFileSync(join(root, "notes/existing.md"), "utf8");
    const db = openDatabase(":memory:");
    try {
      let writes = 0;
      await expect(
        ingest({ content: "Replacement", path: "notes/existing.md" }, db, {
          root,
          taxonomy,
          written: () => {
            writes++;
          },
        }),
      ).rejects.toThrow("already exists");
      expect(writes).toBe(0);
      expect(readFileSync(join(root, "notes/existing.md"), "utf8")).toBe(before);
    } finally {
      db.close();
    }
  });
});
