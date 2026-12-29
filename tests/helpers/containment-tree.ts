import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "./temp";

/** Call during file setup so each resolver suite owns its tree and its teardown. */
export function containmentTree() {
  const tempDir = tempDirs({ scope: "file" });
  const base = realpathSync(tempDir("brain-kit-containment-rows-"));
  const root = join(base, "brain");
  const outside = join(base, "brain-other");

  mkdirSync(join(root, "notes/sub"), { recursive: true });
  mkdirSync(outside);
  mkdirSync(join(root, ".brain/scratch"), { recursive: true });
  writeFileSync(join(root, "notes/a.md"), "a");
  writeFileSync(join(root, "file.md"), "f");
  writeFileSync(join(outside, "secret.md"), "s");
  writeFileSync(join(root, ".brain/scratch/s.txt"), "s");
  symlinkSync("notes", join(root, "link-in"));
  symlinkSync(outside, join(root, "link-out"));
  symlinkSync("notes/missing", join(root, "dangling-in"));
  symlinkSync(join(outside, "missing"), join(root, "dangling-out"));
  symlinkSync("cycle-b", join(root, "cycle-a"));
  symlinkSync("cycle-a", join(root, "cycle-b"));
  symlinkSync(outside, join(root, "bounce"));
  symlinkSync(join(root, "notes"), join(outside, "back"));
  symlinkSync("../../notes", join(root, ".brain/scratch/link"));
  symlinkSync(root, join(base, "root-link"));
  return { base, root, outside };
}
