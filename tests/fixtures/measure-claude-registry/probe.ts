// Runs inside `captureOffline` (tests/helpers/provider-history.ts) with a
// stand-in `/mnt/c/Windows/System32` whose `reg.exe` records each call in a
// `calls` file beside itself, for
// scripts/tests/measure-claude-registry-isolation-runtime.test.ts (#6117 F1).
// It starts the installed Claude CLI twice with the same environment, which
// says it runs under WSL: once directly, as the control that shows the CLI
// queries the registry through that `reg.exe`, and once relaunched into the
// measurement isolation, through the same guarded relaunch a measurement uses.
// Nothing listens on the CLI's loopback model, and the network is loopback only.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  hostIsolation,
  relaunchIsolated,
  WSL_SYSTEM32,
} from "../../../scripts/measure/claude-runtime-isolation.ts";

const scratch = process.argv[2]!;
const root = resolve(import.meta.dir, "../../..");
const cli = Bun.resolveSync(
  `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`,
  root,
);
const CALLS = join(WSL_SYSTEM32, "calls");

/** The calls the stand-in `reg.exe` has recorded so far, one argument list each. */
function calls(): string[] {
  return existsSync(CALLS) ? readFileSync(CALLS, "utf8").split("\n").filter(Boolean) : [];
}

/** A fresh home and cwd for one run, and the environment the CLI gets. */
function stage(label: string) {
  const cwd = join(scratch, `${label}-cwd`);
  const home = join(scratch, `${label}-home`);
  mkdirSync(cwd);
  mkdirSync(home);
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: home,
    WSL_DISTRO_NAME: "Ithaca",
    ANTHROPIC_API_KEY: "odysseus-bogus-key",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
    CLAUDE_CODE_MAX_RETRIES: "0",
  };
  return { cwd, env, out: join(scratch, `${label}.json`) };
}

/** Runs the CLI's print mode with `out` as its stdout. */
const printTo = (out: string) => [
  "/bin/sh",
  "-c",
  'exec "$0" -p "Who waits on Ithaca?" --output-format json </dev/null >"$1"',
  cli,
  out,
];

/** The result line's shape, or the raw text when it is not one. */
function result(out: string): unknown {
  const text = existsSync(out) ? readFileSync(out, "utf8") : "";
  try {
    const { type, subtype, is_error } = JSON.parse(text);
    return { type, subtype, is_error };
  } catch {
    return { unparsed: text.slice(0, 500) };
  }
}

const control = stage("control");
const direct = Bun.spawn(printTo(control.out), {
  cwd: control.cwd,
  env: control.env,
  stdout: "inherit",
  stderr: "inherit",
});
const controlExit = await direct.exited;
const controlCalls = calls();

const isolated = stage("isolated");
const isolatedExit = await relaunchIsolated("measure-claude-runtime.ts", printTo(isolated.out), {
  ...hostIsolation,
  view: { ...hostIsolation.view, env: isolated.env },
  cwd: () => isolated.cwd,
});
const isolatedCalls = calls().slice(controlCalls.length);

writeFileSync(
  join(scratch, "requests.json"),
  JSON.stringify({
    control: { exit: controlExit, calls: controlCalls, result: result(control.out) },
    isolated: { exit: isolatedExit, calls: isolatedCalls, result: result(isolated.out) },
  }),
);
