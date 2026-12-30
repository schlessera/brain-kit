import { lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { isWithin, resolveContainedSync } from "@schlessera/brain-common/internal/safe-path";
import { discover, evidence, repo, verifiedCommits } from "../catalog";
import { buildPages } from "./pages";

export function exportPages(dir: string, files: Map<string, string>) {
  const path = resolve(dir),
    website = join(repo, "website");
  let root = path;
  while (!lstatSync(root, { throwIfNoEntry: false })) root = dirname(root);
  const resolved = resolveContainedSync(root, relative(root, path), {
    missingRoot: "refuse",
    danglingLinks: "refuse",
    components: "final",
  });
  if (
    !resolved.ok ||
    isWithin(website, path) ||
    isWithin(realpathSync(website), resolved.canonical)
  )
    throw Error("Export requires a directory outside website/");
  const out = resolved.canonical;
  mkdirSync(out, { recursive: true });
  if (readdirSync(out).length) throw Error("Choose an empty export directory");
  for (const [name, body] of files) {
    const file = join(out, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body, { flag: "wx" });
  }
}
const types: Record<string, string> = {
  html: "text/html",
  js: "text/javascript",
  css: "text/css",
  json: "application/json",
};
export function listen(files: Map<string, string>) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      const name = path.slice(1) + (path.endsWith("/") ? "index.html" : "");
      const body = files.get(name);
      if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405 });
      if (body === undefined) return new Response(null, { status: 404 });
      return new Response(req.method === "HEAD" ? null : body, {
        headers: {
          "Content-Type": types[name.split(".").at(-1)!] + "; charset=utf-8",
          "Content-Security-Policy":
            "default-src 'self'; connect-src 'none'; img-src 'self' data: blob:; frame-ancestors 'none'",
          "Cache-Control": "no-store",
        },
      });
    },
  });
}
if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.length && !(args.length === 2 && args[0] === "--export" && args[1]))
    throw Error("Usage: bun run evals:view [--export <dir>]");
  const catalog = discover();
  if (!verifiedCommits(catalog.flatMap((s) => s.sets.flatMap(evidence))))
    console.error("eval-viewer: recording commits not verified, the Git history is incomplete");
  const files = await buildPages(catalog);
  if (args.length) exportPages(args[1], files);
  else {
    let server: ReturnType<typeof listen>;
    try {
      server = listen(files);
    } catch (error) {
      console.error(
        "eval-viewer: could not bind 127.0.0.1 (" +
          ((error as NodeJS.ErrnoException).code ?? "unknown") +
          ")",
      );
      process.exit(1);
    }
    const scenarios = JSON.parse(files.get("index.json")!).scenarios as { id: string }[];
    const runs = scenarios.reduce(
      (n, s) => n + JSON.parse(files.get(s.id + ".json")!).runs.length,
      0,
    );
    console.log("eval-viewer: listening " + server.url.href);
    console.log(
      "eval-viewer: " +
        scenarios.length +
        " scenarios · " +
        runs +
        " runs · recorded evidence only · Ctrl-C to stop",
    );
    async function shutdown() {
      await server.stop(true);
      console.log("eval-viewer: stopped");
      process.exit(0);
    }
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }
}
