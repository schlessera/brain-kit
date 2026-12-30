import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repo } from "../catalog";

// Run after the public build. Check the build inputs as well as shipped bytes.
export function checkPublic(root = join(repo, "website")) {
  let outputs = 0;
  for (const dir of ["src", "scripts", "dist"]) {
    const paths = new Bun.Glob("**/*").scanSync({ cwd: join(root, dir), onlyFiles: true });
    for (const name of paths) {
      const text = readFileSync(join(root, dir, name), "utf8");
      if (dir === "dist") outputs++;
      if (
        /(^|\/)evals?(\/|\.html|$)/i.test(name) ||
        /data-eval-viewer|evals\/viewer|(?:href|src)=["'][^"' ]*\/evals?(?:\/|["'?#])/i.test(text)
      )
        throw Error("Eval viewer in public tree: " + dir + "/" + name);
    }
  }
  if (!outputs) throw Error("Build website first");
  return outputs;
}
if (import.meta.main) console.log("Inspected " + checkPublic() + " public files");
