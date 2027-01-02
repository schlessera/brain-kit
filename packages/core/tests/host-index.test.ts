/**
 * The host's two index operations (#3138): one builds the same index as the
 * other and differs only in what it does to the generated-text caches.
 */
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { indexBrain, indexBrainKeepingCaches } from "../src/host.js";
import { cleanup, makeTempBrain } from "./cli-harness";

const OLDER = [".context-cache.jsonl", ".asset-cache.jsonl"];
const CURRENT = [".brain-cache/contexts.jsonl", ".brain-cache/assets.jsonl"];
/** A line no document reaches: an ordinary index drops it. */
const line = (name: string) => `${JSON.stringify({ k: `ab:${name}`, v: "A raft at sea" })}\n`;

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(cleanup));

function brain(caches: readonly string[]) {
  const root = makeTempBrain();
  roots.push(root);
  mkdirSync(join(root, ".brain-cache"), { recursive: true });
  for (const name of caches) writeFileSync(join(root, name), line(name));
  return {
    root,
    held: () =>
      caches.map((name) =>
        existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8") : null,
      ),
    write: (title: string, body: string) =>
      writeFileSync(
        join(root, `notes/${title.toLowerCase()}.md`),
        `---\ntype: note\ntitle: ${title}\n---\n\n${body}\n`,
      ),
    rows() {
      const db = new Database(join(root, ".brain-index/brain.db"), { readonly: true });
      try {
        return db.query("SELECT path, title, content_hash FROM documents ORDER BY path").all();
      } finally {
        db.close();
      }
    },
  };
}

for (const [kind, caches] of [
  ["older", OLDER],
  ["current", CURRENT],
] as const)
  test(`indexing for a host that keeps them leaves ${kind} caches byte for byte, in every kind of run`, async () => {
    const kept = brain(caches),
      ordinary = brain(caches),
      same = caches.map(line);
    const step = async (paths?: string[]) => {
      await indexBrainKeepingCaches(kept.root, paths);
      expect(kept.held(), "KEEPS_CACHES").toEqual(same);
      await indexBrain(ordinary.root, paths);
      expect(kept.rows(), "SAME_INDEX").toEqual(ordinary.rows());
    };
    // Nothing indexed yet, so a named path falls back to the complete run.
    await step(["notes/sailmaker.md"]);
    for (const { write } of [kept, ordinary]) {
      write("Sailmaker", "Elpenor mends the sails.");
      write("Oars", "Polites counts the oars.");
    }
    await step(["notes/sailmaker.md"]);
    expect(JSON.stringify(kept.rows()), "ONLY_NAMED_PATHS").not.toContain("notes/oars.md");
    expect(JSON.stringify(kept.rows()), "TARGETED_IS_INDEXED").toContain("notes/sailmaker.md");
    for (const { root } of [kept, ordinary]) rmSync(join(root, "notes/sailmaker.md"));
    await step();
    expect(JSON.stringify(kept.rows()), "COMPLETE_ADDS").toContain("notes/oars.md");
    expect(JSON.stringify(kept.rows()), "COMPLETE_REMOVES").not.toContain("notes/sailmaker.md");
    if (kind === "older") {
      expect(existsSync(join(kept.root, CURRENT[0]!)), "WRITES_NO_NEW_CACHE").toBe(false);
      expect(ordinary.held(), "ORDINARY_MOVES").toEqual([null, null]);
    } else expect(ordinary.held(), "ORDINARY_PRUNES").not.toEqual(same);
  });
