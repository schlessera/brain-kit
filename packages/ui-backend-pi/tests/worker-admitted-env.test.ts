import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as worker from "@schlessera/brain-host-runtime/internal";
import { createFixtureWorkerStartupView } from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { openPiWorkerSession } from "../src/worker-session.js";

// The production launch and a real bubblewrap worker; only pi itself is
// replaced, by a peer that reports what it was given (`tests/pi-worker-runtime.test.ts`
// runs the real worker entry and its brain commands).
const SERVER_ENV = {
  PI_CODING_AGENT_DIR: "",
  ANTHROPIC_API_KEY: "sk-odysseus-offline",
  BRAIN_UI_SUBPROCESS_ENV_EXTRA: "ODYSSEY_EMBED_KEY,ODYSSEY_UNSET_KEY,APIFY_TOKEN,bad-name",
  ODYSSEY_EMBED_KEY: "moly-against-circe",
  ODYSSEY_UNLISTED_KEY: "odysseus-unlisted",
  APIFY_TOKEN: "odysseus-host-only",
};
const PEER = `let data = "";
for await (const chunk of process.stdin) {
  data += chunk;
  const end = data.indexOf("\\n");
  if (end < 0) continue;
  const init = JSON.parse(data.slice(0, end));
  const seen = {
    names: init.admittedEnv ?? null,
    held: Object.keys(process.env).filter((name) => /ODYSSEY|APIFY|ENV_EXTRA/.test(name)),
    valueInMessage: data.includes("moly-against-circe"),
  };
  console.log(JSON.stringify({ type: "ready", sessionId: init.sessionId, model: { id: JSON.stringify(seen) }, levels: [], cost: 0 }));
  break;
}
await Bun.sleep(30000);`;

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test.each([
  ["governed", ["ODYSSEY_EMBED_KEY", "ODYSSEY_UNSET_KEY"], ["ODYSSEY_EMBED_KEY"]],
  ["strict", ["ODYSSEY_EMBED_KEY", "ODYSSEY_UNSET_KEY"], ["ODYSSEY_EMBED_KEY"]],
  ["restricted", null, []],
] as const)(
  "a %s pi worker is told the admitted names, never a value",
  async (profile, names, held) => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-admitted-env-")),
      brain = join(root, "brain");
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(brain);
    const env = { ...SERVER_ENV, PI_CODING_AGENT_DIR: join(root, "pi-agent") };
    for (const [name, value] of Object.entries(env)) {
      const previous = process.env[name];
      cleanups.push(() => {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      });
      process.env[name] = value;
    }
    const view = profile === "governed" ? undefined : createFixtureWorkerStartupView(brain);
    cleanups.push(() => view?.cleanup());
    const probe = spyOn(worker.workerHostBoundary, "probe").mockReturnValue({ ok: true });
    cleanups.push(() => probe.mockRestore());
    const launch = spyOn(worker, "launchAgentWorkerAsync").mockImplementation(async (options) => {
      const child = worker.launchAgentWorker({
        ...options,
        command: [process.execPath, "--no-env-file", "-e", PEER],
      });
      cleanups.push(async () => {
        child.kill("SIGKILL");
        await child.exited.catch(() => {});
      });
      return child;
    });
    cleanups.push(() => launch.mockRestore());
    const { session } = await openPiWorkerSession(
      { brainPath: brain, model: "anthropic/claude-sonnet-4-6" },
      join(root, "sessions"),
      {
        workerSandbox: {
          brain,
          profile,
          restricted: profile === "restricted",
          areas: [],
          scratchAliasesRemoved: [],
        },
        workerStartupView: view,
        ...(profile === "restricted"
          ? {
              autonomous: {
                origin: "autonomous" as const,
                persistence: "none" as const,
                containment: "restricted" as const,
                allowedTools: [],
                systemPromptAppend: "Odysseus offline fixture.",
              },
            }
          : {}),
        caps: {
          askUser: false,
          askUserList: false,
          askUserRank: false,
          location: false,
          activity: false,
          mask: false,
        },
      },
    );
    cleanups.push(() => session.dispose());
    const seen = JSON.parse(session.model!.id);
    expect(seen.names, "PI_WORKER_ADMITTED_NAMES").toEqual(names);
    expect(seen.held, "PI_WORKER_HOLDS_ONLY_ADMITTED").toEqual(held);
    expect(seen.valueInMessage, "PI_WORKER_MESSAGE_HAS_NO_VALUE").toBe(false);
  },
);
