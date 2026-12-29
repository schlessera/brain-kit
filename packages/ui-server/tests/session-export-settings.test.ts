/**
 * Which files the application itself names to an export as settings (#2776):
 * no list is given here, only the variables an operator moves them with. The
 * places are fictional, and nothing is read from them.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WORKER_DATA_ROOT,
  WORKER_STATE,
  WORKER_XDG_DIRS,
} from "@schlessera/brain-host-runtime/internal";
import { PI_WORKER_STATE } from "../../ui-backend-pi/src/worker-protocol.js";
import { PI_WORKER_SETTINGS } from "../src/session-evidence/settings-places.js";
import {
  type Call,
  outcomes,
  recordCalls,
  type Runtime,
  transcriptOf,
} from "./helpers/evidence-calls.js";
import { ActivityRows, evidenceStream } from "./helpers/evidence-fixture.js";
import { EXPORTS_PATH, SessionExportApp } from "./helpers/session-export-app.js";
import { seedServingDb } from "./helpers/serving-seed.js";

const SECRET = "olive-tree-bed";
const MOVED = [
  "HOME",
  "XDG_CONFIG_HOME",
  "CLAUDE_CONFIG_DIR",
  "PI_CODING_AGENT_DIR",
  "BRAIN_UI_GOOGLE_HOME",
  "BRAIN_UI_SECRETS_HOME",
] as const;
let root: string, app: SessionExportApp | undefined;
let before: Record<string, string | undefined>;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "session-export-settings-")));
  mkdirSync(join(root, "run"), { mode: 0o700 });
  before = Object.fromEntries(MOVED.map((name) => [name, process.env[name]]));
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  for (const name of MOVED)
    if (before[name] === undefined) delete process.env[name];
    else process.env[name] = before[name];
  rmSync(root, { recursive: true, force: true });
});

/** Starts the app with these variables moved, and exports the calls through it. */
async function exportedByApp(
  runtime: Runtime,
  moved: Partial<Record<(typeof MOVED)[number], string>>,
  paths: (brainPath: string) => readonly string[],
): Promise<Record<string, string[]>> {
  for (const name of MOVED)
    if (name !== "HOME" || moved.HOME) {
      if (moved[name] === undefined) delete process.env[name];
      else process.env[name] = moved[name];
    }
  let text = "";
  app = await SessionExportApp.start(
    {
      id: runtime,
      openEvidence: async () =>
        evidenceStream(text, runtime === "pi" ? "pi-jsonl" : "claude-jsonl"),
    },
    { BRAIN_UI_INBOX_POKE_TOKEN_FILE: join(root, "run/poke-token") },
  );
  const named = paths(join(app.t.root, "brain"));
  const name = runtime === "pi" ? "read_file" : "Read";
  const calls = named.map((path): Call => ({
    name,
    input: { [runtime === "pi" ? "path" : "file_path"]: path },
    output: SECRET,
  }));
  text = transcriptOf(runtime, calls);
  seedServingDb(app.t.app.db, (db) => {
    new ActivityRows(db).root();
    recordCalls(db, calls);
  });
  const send = await app.as(app.owner);
  const { id } = await app.prepared(send);
  const file = await (await send(`${EXPORTS_PATH}/${id}/file`)).text();
  const records = file
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, any>);
  return Object.fromEntries(outcomes({ records }).map((found, index) => [named[index]!, found]));
}
const all = (paths: readonly string[], mark: string) =>
  Object.fromEntries(paths.map((path) => [path, [mark, mark, mark]]));

describe.each(["claude", "pi"] as const)("the %s runtime's calls", (runtime) => {
  test("no settings file of the host, a runtime or a worker is exported, wherever it was moved", async () => {
    const moved = {
      HOME: join(root, "home"),
      XDG_CONFIG_HOME: join(root, "xdg"),
      CLAUDE_CONFIG_DIR: join(root, "claude-home"),
      PI_CODING_AGENT_DIR: join(root, "pi-home"),
      BRAIN_UI_GOOGLE_HOME: join(root, "google-home"),
      BRAIN_UI_SECRETS_HOME: join(root, "secrets-home"),
    };
    mkdirSync(moved.HOME);
    let settings: string[] = [],
      others: string[] = [];
    const found = await exportedByApp(runtime, moved, (brain) => {
      settings = [
        join(root, "run/poke-token"),
        join(moved.PI_CODING_AGENT_DIR, "web-search.json"),
        join(moved.PI_CODING_AGENT_DIR, "models.json"),
        join(moved.XDG_CONFIG_HOME, "pi/web-search.json"),
        join(moved.CLAUDE_CONFIG_DIR, "settings.json"),
        join(moved.CLAUDE_CONFIG_DIR, ".claude.json"),
        join(moved.CLAUDE_CONFIG_DIR, "projects/ithaca/tool-results/1.txt"),
        join(moved.BRAIN_UI_GOOGLE_HOME, "tokens.json"),
        join(moved.BRAIN_UI_SECRETS_HOME, "values.json"),
        "/etc/claude-code/managed-settings.json",
        join(app!.t.root, "ui.db.journal.web-executor/session-1/agent/web-search.json"),
        join(WORKER_STATE, "settings.json"),
        join(PI_WORKER_STATE, "settings.json"),
        join(WORKER_XDG_DIRS.XDG_CONFIG_HOME, "pi/web-search.json"),
        join(moved.HOME, ".local/share/brain/google/tokens.json"),
        "~/.local/share/brain/google/tokens.json",
        "~/pi-state/models.json",
        "~/.claude.json",
        "settings/travel.json",
        join(brain, "settings/travel.json"),
        join(WORKER_DATA_ROOT, "settings/travel.json"),
        // Other ways to write the same places.
        `@${join(moved.PI_CODING_AGENT_DIR, "models.json")}`,
        join(moved.CLAUDE_CONFIG_DIR, "settings.json").toUpperCase(),
        `file://${join(moved.CLAUDE_CONFIG_DIR, "settings.json")}`,
        `${brain}/../../${root.split("/").at(-1)}/claude-home/settings.json`,
        "../claude-home/settings.json",
        "web-search.json",
      ];
      others = [
        "ships/board.md",
        "ships/settings.json",
        "ships/settings/board.json",
        join(WORKER_DATA_ROOT, "ships/board.md"),
        "claude-home/board.md",
        "config/board.md",
        join(brain, "pi-home/models.json"),
        join(root, "claude-home-old/settings.json"),
        join(root, "xdg/fleet/board.json"),
        "/tmp/brain-worker-scratch/board.json",
        "../ships/board.md",
        "~/board.md",
      ];
      return [...settings, ...others];
    });
    expect(found).toEqual({ ...all(settings, "config-path"), ...all(others, "kept") });
  });

  test("the web-search settings are known by each variable that places them", async () => {
    const xdg = join(root, "xdg/pi/web-search.json");
    expect(
      await exportedByApp(runtime, { XDG_CONFIG_HOME: join(root, "xdg") }, () => [xdg]),
    ).toEqual(all([xdg], "config-path"));
  });

  test("a home reached through a link is known by either path", async () => {
    mkdirSync(join(root, "vault"));
    symlinkSync(join(root, "vault"), join(root, "linked"));
    const settings = [
      join(root, "linked/claude/settings.json"),
      join(root, "vault/claude/settings.json"),
    ];
    expect(
      await exportedByApp(
        runtime,
        { CLAUDE_CONFIG_DIR: join(root, "linked/claude") },
        () => settings,
      ),
    ).toEqual(all(settings, "config-path"));
  });
});

test("a pi worker keeps its settings where the export looks for them", () => {
  expect(PI_WORKER_SETTINGS).toBe(PI_WORKER_STATE);
});
