// Common to the two fresh #838 comparisons. Never install branch-edited skills.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const shipped = "aaed623c9a027dbc51cd06d0c29b1819a1afb9ca";
const skills = {
  "content-hygiene": ["core", "d48d864e6b725ae32f126ab70c0f690a5a7d4df045c2b7c1fbb42f33f1488b6a"],
  "interview-scheduled": [
    "module-jobs",
    "5ddeaa36258c256a099a864c2df75d1bcc1905fb44e60b26379663198a5c8b03",
  ],
  "research-opportunity": [
    "module-jobs",
    "d83a12a4c9e0eaac501e4bd11c98adf95ea822128f3c789544659e658fef8480",
  ],
} as const;
export const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const cached = new Map<string, Record<string, Buffer>>();
export function installSkill(root: string, name: keyof typeof skills) {
  const [pkg, expected] = skills[name];
  const prefix = `packages/${pkg}/skills/${name}/`;
  if (!cached.has(name)) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dirname(import.meta.dir) });
    const paths = git("ls-tree", "-r", "--name-only", shipped, "--", prefix)
      .toString()
      .trim()
      .split("\n");
    const files = Object.fromEntries(
      paths.map((path) => [path.slice(prefix.length), git("show", shipped + ":" + path)]),
    );
    if (!files["SKILL.md"] || hash(files["SKILL.md"]) !== expected)
      throw new Error("Unverified shipped skill");
    cached.set(name, files);
  }
  for (const [path, bytes] of Object.entries(cached.get(name)!)) {
    const full = join(root, ".claude/skills", name, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, bytes, { flag: "wx" });
  }
}

// Include additions and deletions. Compare installed skills separately from content.
export function snapshot(root: string) {
  const files: Record<string, string> = {};
  function walk(dir: string) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files[path] = readFileSync(join(root, path), "utf8");
      else throw new Error("Unexpected entry in measured brain");
    }
  }
  walk("");
  return files;
}

export function changed(before: Record<string, string>, after: Record<string, string>) {
  return Object.keys({ ...before, ...after }).filter((path) => before[path] !== after[path]);
}
