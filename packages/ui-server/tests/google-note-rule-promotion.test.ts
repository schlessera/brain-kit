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
 *
 * The rule is shown a linked file whole, up to the gate's cap, or not at all
 * (#6064): a larger one is copied only where the rule judges no write, a chat
 * that holds no Gmail content.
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
import {
  createTurnTempPromoter,
  prepareWorkerSandbox,
} from "@schlessera/brain-host-runtime/internal";
import { promotionNoteGate } from "../../ui-backend-claude/src/note-rule-reach";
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
      /** What the spawner said its live worker mounts below /tmp, read as the worker started (#6064). */
      let live: readonly string[] | undefined | null = null;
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
        () => {
          live = spawner.tmpMounts();
        },
        view,
      );
      expect(spawner.tmpMounts(), "WORKER_SPAWN_TMP_MOUNTS_NONE_BEFORE").toBe(undefined);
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
      // Known while the worker runs, and gone once it has exited: then no name in /tmp is its own.
      expect(live, "WORKER_SPAWN_TMP_MOUNTS_LIVE").toBeArray();
      expect(spawner.tmpMounts(), "WORKER_SPAWN_TMP_MOUNTS_CLEARED").toBe(undefined);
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

// #6064 item 3: the rule is shown a linked file whole, up to its cap, or not at all.
test("a linked file too large to show the rule is copied only where the chat holds no Gmail content; a smaller one is judged whole", async () => {
  const repo = resolve(import.meta.dir, "../../..");
  mkdirSync(join(repo, "tmp"), { recursive: true });
  const root = mkdtempSync(join(repo, "tmp/odysseus-note-cap-")),
    brain = join(root, "brain"),
    tmp = join(root, "tmp");
  const turnId = "8b7c6d5e-4f3a-4b2c-8d1e-0f9a8b7c6d5e",
    turnDir = `.brain/scratch/turns/${turnId}`;
  mkdirSync(join(brain, ".brain/scratch"), { recursive: true });
  mkdirSync(join(tmp, "brain-worker-scratch"), { recursive: true });
  // Above the gate's 1 MiB cap and holding no Gmail id: only the cap can refuse it.
  const log = "Odysseus: the crew rowed past Scylla.\n".repeat(30_000);
  writeFileSync(join(tmp, "brain-worker-scratch/log.txt"), log);
  writeFileSync(join(tmp, "brain-worker-scratch/ids.md"), `Thread ${THREAD} has the plan.\n`);
  const answer = "[log](/tmp/brain-worker-scratch/log.txt) [ids](/tmp/brain-worker-scratch/ids.md)";
  const turn = {
    principalId: "odysseus",
    sessionId: () => "ithaca",
    posture: "interactive" as const,
    isCurrent: () => true,
    connectedPrincipals: () => ["odysseus"],
  };
  /** The outcome of promoting the answer's links under the real guard over a chat in `state`. */
  async function promote(content: boolean) {
    rmSync(join(brain, turnDir), { recursive: true, force: true });
    const guard = createGoogleNoteGuard({
      principal: (id) => (id === "odysseus" ? "owner" : "not_owner"),
      store: {
        state: () => ({ marked: content, covered: true, content, gaps: [] }),
        load: () => ({
          ids: new Set(content ? [idPrint(THREAD)] : []),
          bodies: [],
          malformed: false,
        }),
        markGap: async () => {},
      },
    });
    const shown: number[] = [];
    const gate = promotionNoteGate(
      (write) => {
        shown.push(String((write.input as { content?: unknown }).content).length);
        return guard.check(turn, write);
      },
      () => {},
    );
    const promoter = createTurnTempPromoter({
      brain,
      tmp,
      turnId,
      scratch: "/tmp/brain-worker-scratch",
      scratchWritable: true,
      ...(gate ? { gate } : {}),
    });
    await promoter.check(answer);
    promoter.rewrite(answer);
    return {
      shown,
      outcome: promoter.records.map((record) => [
        record.source.split("/").pop(),
        record.kind === "promotion" ? "promoted" : record.reason,
      ]),
    };
  }
  try {
    expect(log.length, "PROMOTION_NOTE_CAP_FIXTURE_ABOVE").toBeGreaterThan(1024 * 1024);
    const gmail = await promote(true);
    expect(gmail.outcome, "PROMOTION_NOTE_CAP_REFUSES_IN_GMAIL_CHAT").toEqual([
      ["log.txt", "google_note_rule"],
      ["ids.md", "google_note_rule"],
    ]);
    // The large file is never handed to the rule; the small one is, whole.
    expect(Math.max(...gmail.shown), "PROMOTION_NOTE_CAP_NEVER_SHOWN_LARGE").toBeLessThan(1024);
    expect(gmail.shown, "PROMOTION_NOTE_CAP_SMALL_SHOWN_WHOLE").toContain(38);
    const quiet = await promote(false);
    expect(quiet.outcome, "PROMOTION_NOTE_CAP_COPIES_WITHOUT_GMAIL").toEqual([
      ["log.txt", "promoted"],
      ["ids.md", "promoted"],
    ]);
    expect(
      readFileSync(join(brain, turnDir, "log.txt"), "utf8"),
      "PROMOTION_NOTE_CAP_COPY_WHOLE",
    ).toBe(log);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// #6064 item 3: what the gate asks about a file too large to show is a probe, never a write anyone sees.
test("the probe for a file too large to show raises no card, and refuses wherever the rule checks a write", async () => {
  const destination = ".brain/scratch/turns/8b7c6d5e-4f3a-4b2c-8d1e-0f9a8b7c6d5e/log.txt";
  const large = { source: "/tmp/brain-worker-scratch/log.txt", destination };
  // More than forty words: where the record is full, a write of them raises the card.
  const mail = Array.from(
    { length: 6 },
    () => "the crew rowed past Scylla toward Ithaca at dawn",
  ).join(" ");
  const chats = {
    gmail: { marked: true, covered: true, content: true, gaps: [] },
    full: { marked: true, covered: true, content: true, gaps: ["record_full"] },
    unrecorded: { marked: true, covered: false, content: false, gaps: [] },
    quiet: { marked: false, covered: false, content: false, gaps: [] },
  } as const;
  const seen: Record<string, { cleared: boolean; cards: number; reports: string[] }> = {};
  let control = 0;
  for (const [name, state] of Object.entries(chats)) {
    const cards: unknown[] = [],
      reports: string[] = [];
    const guard = createGoogleNoteGuard({
      principal: (id) => (id === "odysseus" ? "owner" : "not_owner"),
      store: {
        state: () => ({ ...state, gaps: [...state.gaps] }),
        load: () => ({ ids: new Set([idPrint(THREAD)]), bodies: [], malformed: false }),
        markGap: async () => {},
      },
      report: (message) => reports.push(message),
    });
    // An interactive turn of the owner's with a screen connected: a card could be shown.
    const turn = {
      principalId: "odysseus",
      sessionId: () => "ithaca",
      posture: "interactive" as const,
      isCurrent: () => true,
      connectedPrincipals: () => ["odysseus"],
      requestPermission: async (request: unknown) => {
        cards.push(request);
        return { behavior: "deny" as const, userDenied: true };
      },
    };
    const gate = promotionNoteGate(
      (write) => guard.check(turn as never, write),
      () => {},
    )!;
    seen[name] = { cleared: await gate.checkUnread!(large), cards: cards.length, reports };
    // The control: on this turn, a write the rule cannot check against the record does raise a card.
    if (name === "full") {
      const before = cards.length;
      await gate.check({ ...large, content: Buffer.from(mail) });
      control = cards.length - before;
    }
  }
  expect(control, "PROMOTION_PROBE_CONTROL_CARD_RAISED").toBe(1);
  expect(
    Object.fromEntries(Object.entries(seen).map(([name, { cards }]) => [name, cards])),
    "PROMOTION_PROBE_NO_CARD",
  ).toEqual({ gmail: 0, full: 0, unrecorded: 0, quiet: 0 });
  expect(
    Object.fromEntries(Object.entries(seen).map(([name, { cleared }]) => [name, cleared])),
    "PROMOTION_PROBE_REFUSED_WHERE_CHECKED",
  ).toEqual({ gmail: false, full: false, unrecorded: false, quiet: true });
  // The host log names only the chat's unknown coverage, as any check there does: never the probe as a write.
  expect(
    Object.values(seen).flatMap(({ reports }) => reports),
    "PROMOTION_PROBE_LOGGED_ONLY_COVERAGE",
  ).toEqual([
    expect.stringContaining("the record was full when a result came"),
    expect.stringContaining("the chat is marked as holding Google data but has no record"),
  ]);
});
