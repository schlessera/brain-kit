/**
 * `bun run dev:local`: the interface on this machine, from this checkout's
 * sources, in local mode (#3140, docs/local-development.md).
 *
 * It serves the public app and shell exactly as a host would, on loopback,
 * and adds no fake backend and no test storage. What it may do in the opened
 * repository is `resolveLocalMode`'s decision
 * (`packages/ui-server/src/local/mode.ts`), not this file's.
 *
 * Ownership: everything this command writes is in the state directory, which
 * must be empty or carry its marker. It never deletes that directory, and
 * never writes in a repository named with `--brain`.
 */
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

import { inheritWorkspaceLease } from "./workspace-lease.mjs";

const ROOT = resolve(import.meta.dir, "..");
const MARKER = ".brain-kit-local-development";
const USAGE = `Usage: bun run dev:local (--brain <directory> | --sample) --state <directory> [--trust] [--port <n>]

  --brain <directory>  The brain repository to open. Nothing is opened by default.
  --sample             Open a copy of the fictional Odysseus brain, kept in the state directory.
  --state <directory>  Where this command keeps its database, caches and built interface:
                       a new or empty directory, or one it made earlier, outside the brain.
  --trust              Let the opened repository's code and agents run, for this run only.
  --port <n>           The port on 127.0.0.1 (default 3000; 0 picks a free one).`;

class UsageError extends Error {}

const inside = (parent: string, child: string): boolean => {
  const path = relative(parent, child);
  return path === "" || (path !== ".." && !path.startsWith("../") && !isAbsolute(path));
};

/** The canonical path of something that may not exist yet. */
function canonical(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  return join(canonical(dirname(absolute)), basename(absolute));
}

function readArguments(argv: string[]) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        brain: { type: "string" },
        sample: { type: "boolean" },
        state: { type: "string" },
        trust: { type: "boolean" },
        port: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    }));
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (Boolean(values.brain) === Boolean(values.sample))
    throw new UsageError("Name the repository to open: give either --brain or --sample.");
  if (!values.state)
    throw new UsageError("Give --state, a directory for this command's own files.");
  const port = Number(values.port ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535 || values.port === "")
    throw new UsageError(`--port must be a number from 0 to 65535, got ${values.port}.`);
  const state = canonical(values.state);
  const brain = values.sample ? join(state, "sample-brain") : canonical(values.brain!);
  if (!values.sample) {
    if (!statSync(brain, { throwIfNoEntry: false })?.isDirectory())
      throw new UsageError(`--brain ${values.brain} is not a directory.`);
    if (inside(brain, state) || inside(state, brain))
      throw new UsageError("--state and --brain must be separate: neither may contain the other.");
  }
  return { brain, state, port, sample: values.sample === true, trust: values.trust === true };
}

/** Takes an empty or new directory, or one an earlier run marked as its own. */
function claimState(state: string): void {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const marker = join(state, MARKER);
  if (existsSync(marker)) return;
  if (readdirSync(state).length > 0)
    throw new UsageError(
      `--state ${state} already holds files that this command did not make. Give a new or empty directory.`,
    );
  chmodSync(state, 0o700);
  writeFileSync(marker, "Files of `bun run dev:local`. Delete this directory to start over.\n");
}

/**
 * Git for making the sample. It reads no settings but the sample's own: the
 * developer's could sign its commit, run a hook on it or ignore its files, and
 * an inherited `GIT_DIR` would name another repository.
 */
function git(directory: string, ...args: string[]): void {
  const child = Bun.spawnSync(["git", "-C", directory, ...args], {
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ATTR_NOSYSTEM: "1",
    },
    stdin: "ignore",
    stderr: "pipe",
  });
  if (child.exitCode !== 0)
    throw new Error(`git ${args[0]} failed in the sample brain: ${child.stderr.toString().trim()}`);
}

/** The Odysseus corpus as a brain repository whose `brain` command is this checkout's. */
function createSample(brain: string): void {
  if (existsSync(brain)) return;
  const draft = `${brain}.new`;
  rmSync(draft, { recursive: true, force: true });
  cpSync(join(ROOT, "packages/core/fixtures/corpus"), draft, { recursive: true });
  mkdirSync(join(draft, "node_modules/.bin"), { recursive: true });
  mkdirSync(join(draft, "node_modules/@schlessera"));
  symlinkSync(join(ROOT, "packages/core"), join(draft, "node_modules/@schlessera/brain"));
  const quoted = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`;
  writeFileSync(
    join(draft, "node_modules/.bin/brain"),
    `#!/bin/sh\nexec ${quoted(process.execPath)} ${quoted(join(ROOT, "packages/core/src/cli/brain.ts"))} "$@"\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(draft, ".gitignore"),
    "/node_modules\n/.brain-index/\n/.brain/\n/.brain-ui/\n/.brain-cache/\n",
  );
  git(draft, "init", "-q", "--template=", "-b", "main");
  git(draft, "config", "user.name", "Odysseus");
  git(draft, "config", "user.email", "odysseus@ithaca.invalid");
  git(draft, "add", ".");
  git(draft, "commit", "-qm", "The voyage so far");
  renameSync(draft, brain);
}

/**
 * Search and the graph read the index, which `brain index` makes. It runs only
 * once the sample is trusted, and once in full: the database exists long
 * before it is filled, so a mark written after the command says that it
 * finished. Whatever interrupted it, this process included, leaves no mark,
 * and the next trusted start runs the command again over what is there.
 */
async function indexSample(brain: string): Promise<void> {
  const index = join(brain, ".brain-index"),
    finished = join(index, "sample-indexed");
  if (existsSync(finished) && existsSync(join(index, "brain.db"))) return;
  rmSync(finished, { force: true });
  const child = Bun.spawn([join(brain, "node_modules/.bin/brain"), "index"], {
    cwd: brain,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, BRAIN_ROOT: brain },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  // Stopped here, this command takes its child along: it would otherwise go on writing alone.
  let stopped: "SIGINT" | "SIGTERM" | undefined;
  const stop = (signal: "SIGINT" | "SIGTERM") => {
    stopped ??= signal;
    child.kill("SIGKILL");
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const [errors, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  if (stopped) process.exit(stopped === "SIGINT" ? 130 : 143);
  if (code !== 0) {
    // Never finished, so nothing in it is worth keeping, and it may be what failed.
    rmSync(index, { recursive: true, force: true });
    throw new Error(`The sample brain could not be indexed: ${errors.trim()}`);
  }
  writeFileSync(finished, "`brain index` finished here once.\n");
}

/** Brings the packages' `dist` up to date: the browser resolves it, and the styles exist only there. */
async function buildPackages(): Promise<void> {
  const build = Bun.spawn(
    [process.execPath, join(ROOT, "scripts/build.ts"), "--for", "ui-react,ui-server,core"],
    inheritWorkspaceLease({ cwd: ROOT, stdin: "ignore", stdout: "pipe", stderr: "pipe" }),
  );
  const [out, err, code] = await Promise.all([
    new Response(build.stdout).text(),
    new Response(build.stderr).text(),
    build.exited,
  ]);
  if (code !== 0) throw new Error(`The package build failed (${code}).\n${out}\n${err}`);
}

async function buildClient(directory: string): Promise<void> {
  const { BRAND_ASSET_SPECIFIER, HTML_ICON_LINKS } = await import("@schlessera/brain-ui-kit/brand");
  const built = await Bun.build({
    entrypoints: [join(ROOT, "scripts/local-development/client.tsx")],
    target: "browser",
    splitting: true,
    publicPath: "/",
    define: { "process.env.NODE_ENV": '"production"' },
    outdir: directory,
    naming: { entry: "client.js", chunk: "[name]-[hash].js", asset: "[name]-[hash].[ext]" },
  });
  if (!built.success) throw new Error(`The interface build failed.\n${built.logs.join("\n")}`);
  copyFileSync(join(ROOT, "packages/ui-react/dist/styles.css"), join(directory, "styles.css"));
  copyFileSync(
    Bun.resolveSync("pdfjs-dist/legacy/build/pdf.worker.min.mjs", join(ROOT, "packages/ui-react")),
    join(directory, "pdf.worker.js"),
  );
  for (const { href } of HTML_ICON_LINKS) {
    mkdirSync(dirname(join(directory, href)), { recursive: true });
    copyFileSync(Bun.resolveSync(BRAND_ASSET_SPECIFIER + href, ROOT), join(directory, href));
  }
  const icons = HTML_ICON_LINKS.map(({ href, ...rest }) =>
    [...Object.entries(rest), ["href", `/${href}`]].map(([k, v]) => `${k}="${v}"`).join(" "),
  );
  writeFileSync(
    join(directory, "index.html"),
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <title>brain-kit local</title>
${icons.map((icon) => `    <link ${icon} />`).join("\n")}
    <link rel="stylesheet" href="/styles.css" />
    <style>html, body, #root { height: 100%; margin: 0 } body { font-family: var(--font-body) }</style>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/client.js"></script>
  </body>
</html>
`,
  );
}

async function main(): Promise<void> {
  const { brain, state, port, sample, trust } = readArguments(process.argv.slice(2));
  claimState(state);
  if (sample) createSample(brain);
  if (sample && trust) await indexSample(brain);
  const client = join(state, "client");
  console.log("Building this checkout. The first build takes a while.");
  await buildPackages();
  rmSync(client, { recursive: true, force: true });
  mkdirSync(client);
  await buildClient(client);

  // The repository, the mode and its trust are this command's arguments and
  // never an ambient setting. Everything else, accounts included, stays the
  // developer's own environment.
  delete process.env.BRAIN_UI_LOCAL_TRUST;
  Object.assign(process.env, {
    BRAIN_UI_MODE: "local",
    HOST: "127.0.0.1",
    PORT: String(port),
    BRAIN_PATH: brain,
    BRAIN_ROOT: brain,
    DB_PATH: join(state, "ui.db"),
    VOICE_CACHE_DIR: join(state, "voice"),
    COASTLINE_CACHE_DIR: join(state, "geo"),
    ...(trust && { BRAIN_UI_LOCAL_TRUST: brain }),
    ...(!process.env.AUTH_MODE && !process.env.BRAIN_UI_PASSWORD_HASH && { AUTH_MODE: "none" }),
  });
  const { createApp, createGeminiConversationProvider, MAX_ARCHIVE_BYTES, resolveServerConfig } =
    await import("@schlessera/brain-ui-server");
  const { SHARE_MAX_TOTAL_BYTES } = await import("@schlessera/brain-ui-sdk/protocol");
  const { MAX_CLIENT_FRAME_BYTES } = await import("@schlessera/brain-ui-sdk/schemas");
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  const app = await createApp({
    config: resolveServerConfig(),
    // A host registers a voice service itself; without a key there is none, and nothing else changes.
    ...(geminiKey && { conversationProvider: createGeminiConversationProvider(geminiKey) }),
    appName: "brain-kit local",
    staticRoot: client,
  });
  const loopback = new Set(["127.0.0.1", "localhost"]);
  let server;
  try {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      idleTimeout: 255,
      maxRequestBodySize: Math.max(MAX_ARCHIVE_BYTES, SHARE_MAX_TOTAL_BYTES) + 1_000_000,
      // Without sign-in, a website whose name is pointed at 127.0.0.1 would
      // otherwise be the same origin as this server.
      fetch: (request, bun) =>
        loopback.has(new URL(request.url).hostname)
          ? app.fetch(request, { server: bun })
          : new Response("Open this server as 127.0.0.1 or localhost.\n", { status: 403 }),
      websocket: { ...app.websocket, maxPayloadLength: MAX_CLIENT_FRAME_BYTES + 65_536 },
    });
  } catch (error) {
    await app.close();
    throw error;
  }

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    void server.stop();
    if (app.cancelActiveTurns()) await Bun.sleep(2_000);
    await app.close();
    await server.stop(true);
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  console.log(`
  Open       http://127.0.0.1:${server.port}
  Brain      ${brain}
  Trusted    ${trust ? "yes: this repository's code and agents may run with your access" : "no: files and past sessions only. Restart with --trust to run its code and agents"}
  State      ${state}
  Protection Settings > System lists what this machine provides

Press Ctrl+C to stop.`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  if (error instanceof UsageError) console.error(`\n${USAGE}`);
  process.exit(error instanceof UsageError ? 2 : 1);
}
