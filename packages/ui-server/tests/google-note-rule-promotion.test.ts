/**
 * The Gmail note rule on promotion (#6062 review F1). A launched worker's own
 * `/tmp` is beyond the rule for Claude's native writes (ruling O2), but a file
 * the answer links there is copied into the brain once the worker exits
 * (`.brain/scratch/turns/<turnId>/`, #1655). Before it is, the host's note
 * guard is asked about it as a `Write` of its bytes there: a file holding a
 * Gmail id from a read in the same chat stays in turn temp, refused as
 * `google_note_rule`, and the other file the answer links is still copied.
 *
 * A real worker under the launcher, the Claude backend's promotion, and the
 * host's real note guard over a chat that read the thread. Keyless and
 * offline. Odysseus fixtures only.
 */
import { expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { prepareWorkerSandbox } from "@schlessera/brain-host-runtime/internal";
import { createWorkerSpawn } from "../../ui-backend-claude/src/worker-spawn";
import {
  createFixtureWorkerStartupView,
  prepareFixtureNativeWorkerOutput,
} from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import * as nativeOutput from "../../host-runtime/src/server/worker-native-output.js";
import { createGoogleNoteGuard } from "../src/google/note-guard";
import { idPrint } from "../src/google/note-rule";

const THREAD = "19a0c3d2e4f50601";

test.skipIf(process.platform !== "linux" || !Bun.which("bwrap"))(
  "a linked turn-temp file holding a Gmail id this chat read is not copied into the brain; the other linked file is",
  async () => {
    const repo = resolve(import.meta.dir, "../../..");
    mkdirSync(join(repo, "tmp"), { recursive: true });
    const root = mkdtempSync(join(repo, "tmp/odysseus-note-promotion-")),
      brain = join(root, "brain"),
      saved = join(root, "config"),
      home = join(root, "home");
    mkdirSync(join(brain, ".brain/scratch"), { recursive: true });
    mkdirSync(saved);
    mkdirSync(home);
    writeFileSync(join(saved, "settings.json"), "{}");
    const turnId = "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d",
      session = "55555555-5555-4555-8555-555555555555";
    const project = `projects/${realpathSync(brain).replace(/[^a-zA-Z0-9]/g, "-")}`;
    const answer =
      "The plan: [ids](/tmp/brain-worker-scratch/ids.md) and [voyage](/tmp/brain-worker-scratch/report.pdf).";
    const entry = {
      type: "assistant",
      uuid: "66666666-6666-4666-8666-666666666666",
      sessionId: session,
      message: { role: "assistant", content: [{ type: "text", text: answer }] },
    };
    // This chat read the thread: its record holds the thread's id.
    const guard = createGoogleNoteGuard({
      principal: (id) => (id === "odysseus" ? "owner" : "not_owner"),
      store: {
        state: () => ({ marked: true, covered: true, content: true, gaps: [] }),
        load: () => ({ ids: new Set([idPrint(THREAD)]), bodies: [], malformed: false }),
        markGap: async () => {},
      },
    });
    const turn = {
      principalId: "odysseus",
      sessionId: () => "ithaca",
      posture: "interactive" as const,
      isCurrent: () => true,
      connectedPrincipals: () => ["odysseus"],
    };
    const asked: { toolName: string; input: unknown }[] = [];
    const records: unknown[] = [];
    const view = createFixtureWorkerStartupView(brain);
    const outputSpy = spyOn(nativeOutput, "prepareNativeWorkerOutput").mockImplementation(
      prepareFixtureNativeWorkerOutput,
    );
    try {
      const sandbox = prepareWorkerSandbox(brain, {
        maintenance: {
          startupView: view,
          tempDomain: { statePath: join(view.storage.root, "maintenance-state.db") },
        },
      });
      const spawner = createWorkerSpawn(
        brain,
        {},
        new AbortController().signal,
        undefined,
        sandbox,
        undefined,
        {
          turnId,
          report: (found) => records.push(...found),
          log: () => {},
          // The bridge's rule, as the host wires it: the note guard over this turn's chat.
          noteRule: (write) => {
            asked.push({ toolName: write.toolName, input: write.input });
            return guard.check(turn, write);
          },
        },
        {},
        undefined,
        undefined,
        view,
      );
      const program = `import * as fs from "node:fs";
      fs.writeFileSync(process.env.BRAIN_WORKER_SCRATCH + "/ids.md", "Thread ${THREAD} has the plan.\\n");
      fs.writeFileSync(process.env.BRAIN_WORKER_SCRATCH + "/report.pdf", "Odysseus: the voyage report.");
      const dir = process.env.CLAUDE_CONFIG_DIR + "/${project}";
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(dir + "/${session}.jsonl", ${JSON.stringify(`${JSON.stringify(entry)}\n`)});`;
      const child = spawner.spawn({
        command: process.execPath,
        args: ["-e", program],
        env: { CLAUDE_CONFIG_DIR: saved, HOME: home },
        signal: new AbortController().signal,
      } as never);
      child.stdin.end();
      const code = await new Promise((done, reject) => {
        child.once("exit", done);
        child.once("error", reject);
      });
      await spawner.finish();
      expect(code, "PROMOTION_NOTE_RULE_WORKER_EXITED").toBe(0);
      const turnDir = `.brain/scratch/turns/${turnId}`;
      expect(records, "PROMOTION_NOTE_RULE_REFUSES_ID_FILE").toEqual([
        {
          kind: "promotion_refused",
          source: "/tmp/brain-worker-scratch/ids.md",
          originalLink: "/tmp/brain-worker-scratch/ids.md",
          reason: "google_note_rule",
          bytes: 38,
          limitBytes: null,
        },
        {
          kind: "promotion",
          source: "/tmp/brain-worker-scratch/report.pdf",
          destination: `${turnDir}/report.pdf`,
          bytes: 28,
          originalLink: "/tmp/brain-worker-scratch/report.pdf",
          rewrittenLink: `${turnDir}/report.pdf`,
        },
      ]);
      expect(existsSync(join(brain, turnDir, "ids.md")), "PROMOTION_NOTE_RULE_ID_FILE_ABSENT").toBe(
        false,
      );
      expect(
        readFileSync(join(brain, turnDir, "report.pdf"), "utf8"),
        "PROMOTION_NOTE_RULE_CLEAN_FILE_COPIED",
      ).toBe("Odysseus: the voyage report.");
      // Asked as the native write a model would name there, with the bytes the copy would hold.
      expect(asked, "PROMOTION_NOTE_RULE_ASKED_AS_WRITE").toEqual([
        {
          toolName: "Write",
          input: { file_path: `${turnDir}/ids.md`, content: `Thread ${THREAD} has the plan.\n` },
        },
        {
          toolName: "Write",
          input: { file_path: `${turnDir}/report.pdf`, content: "Odysseus: the voyage report." },
        },
      ]);
    } finally {
      await view.cleanup();
      outputSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
