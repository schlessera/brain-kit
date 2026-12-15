/**
 * `brain read-many` (#3642): the CLI front door of the bounded multi-read.
 * The same operation as `brain_read_many`, so the operation's own tests carry
 * the caps and kinds; these assert the CLI envelope, its input forms and
 * that invalid input is a usage error that prints nothing on stdout.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";

import { BRAIN_BIN, cleanup, keylessEnv, makeTempBrain, runCli } from "./cli-harness";
import { runCliInProcess } from "./cli-in-process-runner";

const path = "me/identity.md";
const identity = readFileSync(join(import.meta.dir, "../fixtures/corpus", path), "utf8");
const sha256 = new Bun.CryptoHasher("sha256").update(identity).digest("hex");

let root: string;
beforeAll(() => {
  root = makeTempBrain();
});
afterAll(() => cleanup(root));

describe("brain read-many --json", () => {
  test("paths as arguments: one compact envelope, items in order, the counted text exactly", async () => {
    const r = await runCli(root, ["read-many", path, "../escape.md", path, "--json"]);
    expect(r.code, r.stderr).toBe(0);
    const out = r.stdout.replace(/\n$/, "");
    const body = JSON.parse(out);
    expect(out).toBe(JSON.stringify(body));
    expect(Object.keys(body)).toEqual([
      "items",
      "truncated",
      "max_total_chars",
      "max_item_chars",
      "warnings",
    ]);
    expect(body).toMatchObject({ truncated: true, max_total_chars: 24_000, max_item_chars: 8_000 });
    expect(body.items).toEqual([
      { index: 0, path, kind: "full", sha256, content: identity },
      expect.objectContaining({ index: 1, path: "../escape.md", kind: "error", code: "refused" }),
      { index: 2, path, kind: "duplicate", of: 0 },
    ]);
    expect(body.warnings).toEqual([]);
    expect(out).not.toContain(root);
  });

  test("an absolute path inside the brain is taken as brain-relative, as brain read takes it", async () => {
    const r = await runCli(root, ["read-many", join(root, path), "--json"]);
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).items).toEqual([
      { index: 0, path, kind: "full", sha256, content: identity },
    ]);
  });

  test("--input takes the brain_read_many input, sections and caps included", async () => {
    const input = join(root, "read-many-input.json");
    const section = "Reaching Odysseus";
    writeFileSync(
      input,
      JSON.stringify({
        requests: [
          { path, section },
          { path, offset: 1 },
        ],
        max_total_chars: 2_000,
        max_item_chars: 900,
      }),
    );
    const r = await runCli(root, ["read-many", "--input", input, "--json"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.trimEnd().length).toBeLessThanOrEqual(2_000);
    const body = JSON.parse(r.stdout);
    expect(body.items.map((i: { kind: string }) => i.kind)).toEqual(["full", "partial"]);
    const start = identity.indexOf(`## ${section}\n`);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(body).toMatchObject({ max_total_chars: 2_000, max_item_chars: 900, truncated: true });
    expect(body.items[0]).toEqual({
      index: 0,
      path,
      section,
      kind: "full",
      sha256,
      content: identity.slice(start),
    });
    const page = body.items[1];
    expect(page).toMatchObject({ index: 1, path, offset: 1, sha256 });
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(900);
    expect(page.next.offset).toBeGreaterThan(0);
    expect(page.text.length).toBeGreaterThan(0);
    expect(identity).toStartWith(page.text);
    // Resume the file-input page over the real stdin pipe, using the reported version.
    const proc = Bun.spawn(["bun", BRAIN_BIN, "read-many", "--stdin", "--json"], {
      env: keylessEnv(root),
      stdin: Buffer.from(
        JSON.stringify({ requests: [{ path, ...page.next, expected_sha256: page.sha256 }] }),
      ),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(code, stderr).toBe(0);
    const rest = JSON.parse(stdout);
    expect(rest.truncated).toBe(false);
    expect(rest.items).toHaveLength(1);
    expect(rest.items[0]).toMatchObject({ kind: "partial", path, sha256, ...page.next });
    expect(page.text + rest.items[0].text).toBe(identity);
  });

  test("the cap flags apply to argument paths and are refused, not clamped, out of range", async () => {
    const ok = await runCli(root, [
      "read-many",
      path,
      "--max-total-chars",
      "2000",
      "--max-item-chars",
      "600",
      "--json",
    ]);
    expect(ok.code, ok.stderr).toBe(0);
    const body = JSON.parse(ok.stdout);
    expect(body).toMatchObject({ max_total_chars: 2_000, max_item_chars: 600, truncated: true });
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ kind: "outline", path, sha256 });
    expect(JSON.stringify(body.items[0]).length).toBeLessThanOrEqual(600);
    // Exercise argument variants through the same command parser without a new bin per value.
    for (const [args, reason] of [
      [["--max-total-chars", "100"], "invalid max_total_chars"],
      [["--max-total-chars", "40001"], "invalid max_total_chars"],
      [["--max-total-chars", "2000abc"], "--max-total-chars must be a whole number"],
      [["--max-item-chars", "511"], "invalid max_item_chars"],
      [
        ["--max-total-chars", "2000", "--max-item-chars", "2001"],
        "must not exceed max_total_chars",
      ],
    ] as const) {
      const r = await runCliInProcess(root, ["read-many", path, ...args, "--json"]);
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain(reason);
    }
  });

  test("no request, too many, or two input forms at once are usage errors", async () => {
    const empty = await runCli(root, ["read-many", "--json"]);
    expect(empty.code).toBe(1);
    expect(empty.stdout).toBe("");
    expect(empty.stderr).toContain("Usage: brain read-many");

    const missing = join(root, "missing.json");
    for (const [args, reason] of [
      [Array.from({ length: 21 }, () => path), "invalid requests"],
      [[path, "--input", "x.json"], "Usage: brain read-many"],
      [["--input"], "--input needs a file"],
      [["--input", missing], "cannot read --input"],
      [["--stdin", "--input", missing], "Usage: brain read-many"],
      [["--input", missing, "--max-item-chars", "600"], "go in the JSON input"],
      [["--input", join(root, path)], "--input is not valid JSON"],
    ] as const) {
      const r = await runCliInProcess(root, ["read-many", ...args, "--json"]);
      expect(r.code, args.join(" ").slice(0, 60)).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain(reason);
    }
  });

  test("human mode labels each item", async () => {
    const r = await runCli(root, ["read-many", path, "../escape.md", path, "--human"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toStartWith(`=== [0] ${path} (full, sha256 ${sha256})\n${identity}\n`);
    expect(r.stdout).toContain("=== [1] ../escape.md (refused)");
    expect(r.stdout).toEndWith(`=== [2] ${path} (same as [0])\n`);
  });
});
