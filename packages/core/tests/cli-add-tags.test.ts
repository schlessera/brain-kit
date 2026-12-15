/**
 * `brain add --tags` splits the list the way `brain_add` does (#4711): trimmed,
 * empties dropped, and a list with nothing left means no tags were given, so
 * the classifier's tags apply.
 */
import { expect, test } from "bun:test";
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter } from "@schlessera/brain-common/internal/frontmatter";
import { initContext } from "../src/lib/context";
import { openDatabase } from "../src/lib/db";
import { addDocument, splitTags } from "../src/lib/ops/write";
import { cleanup, makeTempBrain, runCli } from "./cli-harness";

const CONTENT = "Penelope unravels the shroud at night while the suitors feast in the hall";

// Keep the corpus taxonomy. Tag selection needs no existing documents, so
// the first index run only has to read the capture itself.
function brain(): string {
  const root = makeTempBrain({ empty: true });
  copyFileSync(
    join(import.meta.dir, "../fixtures/corpus/brain.config.ts"),
    join(root, "brain.config.ts"),
  );
  return root;
}

function savedTags(root: string, path: string): unknown {
  return parseFrontmatter(readFileSync(join(root, path), "utf8"), { dataOnly: true }).data.tags;
}

async function cliAdd(tags: string): Promise<unknown> {
  const root = brain();
  try {
    const result = await runCli(root, ["add", CONTENT, "--tags", tags, "--json"]);
    expect(result.code, result.stderr).toBe(0);
    const out = JSON.parse(result.stdout);
    expect(out).toMatchObject({ action: "created", type: "note", title: CONTENT, indexed: true });
    expect(out).not.toHaveProperty("indexError");
    return savedTags(root, out.path);
  } finally {
    cleanup(root);
  }
}

test.concurrent("brain add --tags drops an empty tag between commas", async () => {
  expect(await cliAdd(" a,, b , ")).toEqual(["a", "b"]);
});

test.concurrent("brain add --tags with only commas writes the classifier's tags, as brain_add does", async () => {
  // Both entry points use the same classifier. Check each against the first
  // five eligible words so a shared regression cannot pass by agreement.
  const expected = ["penelope", "unravels", "shroud", "night", "suitors"];
  expect(await cliAdd(",")).toEqual(expected);

  const root = brain();
  try {
    const context = await initContext({ root });
    const db = openDatabase(context.dbPath);
    try {
      const outcome = await addDocument(
        { db, root, taxonomy: context.taxonomy },
        { content: CONTENT, tags: splitTags(",") },
      );
      expect(outcome.indexed, outcome.indexError).toBe(true);
      expect(savedTags(root, outcome.path)).toEqual(expected);
    } finally {
      db.close();
    }
  } finally {
    cleanup(root);
  }
});
