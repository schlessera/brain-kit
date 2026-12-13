import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { runLoadedModules } from "../../tests/helpers/loaded-modules";
import { git } from "../../packages/core/tests/git-fixture";

import { scanRepo, scanText } from "../checks/check-invisibles";

// Built numerically so this test file never contains the characters it asserts
// on — lint scans this test file too.
const NUL = String.fromCharCode(0x00);
const ZWSP = String.fromCharCode(0x200b);
const NBSP = String.fromCharCode(0x00a0);
const BOM = String.fromCharCode(0xfeff);

describe("scanText", () => {
  test("allows tab, newline and carriage return", () => {
    expect(scanText("a.ts", "const a = 1;\n\tconst b = 2;\r\n")).toEqual([]);
  });

  test("allows ordinary unicode", () => {
    expect(scanText("a.ts", 'const s = "héllo — wörld ✓";\n')).toEqual([]);
  });

  test("flags a raw NUL, the byte that makes grep skip a file", () => {
    const findings = scanText("a.ts", `const k = "x${NUL}y";\n`);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.name).toBe("NUL");
    expect(findings[0]!.line).toBe(1);
  });

  test("flags zero-width and non-breaking invisibles", () => {
    const names = scanText("a.ts", `a${ZWSP}b${NBSP}c${BOM}\n`).map((f) => f.name);
    expect(names).toEqual(["ZERO WIDTH SPACE", "NO-BREAK SPACE", "BYTE ORDER MARK"]);
  });

  test("reports the line the character is actually on", () => {
    const findings = scanText("a.ts", `one\ntwo\nthr${NUL}ee\n`);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.line).toBe(3);
    expect(findings[0]!.column).toBe(4);
  });

  test("an escaped NUL in source passes the check", () => {
    // What the fix looks like: the source spells the escape, the runtime string
    // still contains the character.
    const escapedSource = 'const k = "x\\u0000y";\n';
    expect(scanText("a.ts", escapedSource)).toEqual([]);
  });
});

describe("repository", () => {
  test("scans tracked and untracked text while excluding binary, deleted and ignored files (#4674)", async () => {
    const root = mkdtempSync(join(tmpdir(), "invisibles-gate-"));
    try {
      git(root, "init", "--quiet");
      mkdirSync(join(root, "nested"));
      writeFileSync(join(root, ".gitignore"), "ignored.ts\n");
      writeFileSync(join(root, "clean.ts"), 'const hero = "Odysseus";\n');
      writeFileSync(join(root, "nested/dirty.ts"), `clean\nx${NUL}y\n`);
      writeFileSync(join(root, "image.png"), NUL);
      writeFileSync(join(root, "deleted.ts"), NUL);
      git(root, "add", ".");
      rmSync(join(root, "deleted.ts"));
      writeFileSync(join(root, "ignored.ts"), NUL);
      writeFileSync(join(root, "untracked.ts"), NUL);
      expect(scanRepo(root)).toEqual([
        { file: "nested/dirty.ts", line: 2, column: 2, name: "NUL", codepoint: 0 },
        { file: "untracked.ts", line: 1, column: 1, name: "NUL", codepoint: 0 },
      ]);
      const child = await runLoadedModules(["scripts/checks/check-invisibles.ts", root], {
        cwd: resolve(import.meta.dir, "../.."),
        env: { PATH: process.env.PATH ?? "" },
      });
      expect(child.code, child.stderr).toBe(1);
      expect(child.stderr).toContain("nested/dirty.ts:2:2: NUL");
      expect(child.modules).toContain("scripts/lib/source.ts");
      expect(
        child.modules.filter((path) => path.includes("node_modules/typescript/")),
        "LISTING_FILES_NEEDS_NO_COMPILER",
      ).toEqual([]);
      const hint = child.stderr.match(/write it as (\S+) instead/)?.[1];
      expect(hint).toBe("\\u0000");
      expect(JSON.parse(`"x${hint}y"`)).toBe(`x${NUL}y`);
      writeFileSync(join(root, "nested/dirty.ts"), `clean\nx${hint}y\n`);
      writeFileSync(join(root, "untracked.ts"), "clean\n");
      expect(scanRepo(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
