/**
 * The Google note rule's registry of module tools on the real host (#5612).
 *
 * Its read is bounded, and the bound ends the read's CLI run, not only the
 * wait for it: past it, the `brain module list` process is stopped and its
 * shared hold on the writer gate released, so an exclusive writer is not kept
 * waiting by a listing nobody reads. The real brain client and host boundary,
 * on the host-process path (a never-governed fixture), with a real writer gate
 * and a fake brain CLI whose module listing never answers.
 *
 * `createApp` gives its own guard the brain client's module listing: a tool the
 * listing names, under a prefix that is not the brain's MCP server's, is
 * checked in a chat that read mail.
 *
 * Keyless and offline. Odysseus fixtures only.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchdogMs } from "../../../scripts/test-deadlines";
import { until } from "../../../tests/helpers/until";
import * as brainClient from "../src/brain/client.js";
import { createHostBoundary } from "../src/brain/host-boundary.js";
import { createWriterGate } from "../src/brain/writer-gate.js";
import { createUiDb } from "../src/db/client.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import type { GoogleNoteTurn } from "../src/google/note-guard.js";
import { googleNoteModuleToolsOf } from "../src/google/note-module-tools.js";
import { createGoogleNotePrints } from "../src/google/note-prints.js";
import { bodyPrints, idPrint } from "../src/google/note-rule.js";
import { installFakeBrain } from "./helpers/fake-brain-cli";
import { httpContractApp } from "./helpers/http-contract-app.js";

const { createBrainClient } = brainClient;
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const LETTER =
  "Telemachus, the ship is provisioned and the crew will be at the harbour at first light. Take the twenty oars from the storehouse behind the palace, and leave the bronze ones for Eumaeus. Mentor will meet you at the harbour with the charts of the coast toward Pylos. Do not tell the suitors where you are going, and do not let your mother see you leave; she will only worry, and her weaving is not done.";
const THREAD = "19a0c3d2e4f50601";

/** The pids of this fake CLI's running module listings, from the process table (only processes this test started). */
function listings(cli: string): number[] {
  return readdirSync("/proc").flatMap((pid) => {
    if (!/^\d+$/.test(pid)) return [];
    try {
      const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      return argv.includes(cli) && argv.includes("module") ? [Number(pid)] : [];
    } catch {
      return [];
    }
  });
}

test("a registry read past its bound ends its CLI run: the process stops and an exclusive writer gets the gate", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-note-registry-"));
  const brain = join(root, "brain");
  mkdirSync(brain);
  mkdirSync(join(root, "state"));
  const cli = installFakeBrain(brain, {
    body: `if (args[0] === "module") setInterval(() => {}, 1000); else console.log("{}");`,
  });
  const dbPath = join(root, "state/ui.db");
  const db = createUiDb(dbPath);
  const gate = createWriterGate(db, brain, { pollMs: 5 });
  cleanups.push(() => {
    // Only the listings this test's own fake CLI started.
    for (const pid of listings(cli)) process.kill(pid, "SIGKILL");
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const boundary = createHostBoundary({
    brainPath: brain,
    dbPath,
    requireGate: true,
    gate: () => gate,
    workerHost: () => ({ ok: false, requirement: "fictional never-governed fixture" }),
  });
  const reports: string[] = [];
  // The bound must outlast the fake CLI's start, so the run is admitted and running when it ends; a process
  // boundary, so controlled time cannot stand in for it. The product's own 5 s is pinned in the unit file.
  const tools = googleNoteModuleToolsOf(
    createBrainClient({ brainPath: brain, boundary }),
    (message) => reports.push(message),
    watchdogMs(1_000),
  )!;
  let bounded = false;
  const settled = tools.settle(tools.mark()).then(() => {
    bounded = true;
  });
  await until(() => listings(cli).length > 0 || bounded, "the module listing started");
  expect([listings(cli).length, bounded], "NOTE_REGISTRY_RUN_STARTED_BEFORE_ITS_BOUND").toEqual([
    1,
    false,
  ]);
  expect(gate.holders(), "NOTE_REGISTRY_RUN_HOLDS_THE_GATE_SHARED").toMatchObject([
    { mode: "shared" },
  ]);
  await settled;
  expect(reports, "NOTE_REGISTRY_BOUND_REPORTED").toEqual([
    expect.stringContaining("no answer in time"),
  ]);
  await until(() => listings(cli).length === 0, "the module listing ended").catch(() => {});
  expect(listings(cli), "NOTE_REGISTRY_BOUND_ENDS_THE_RUN").toEqual([]);
  const writer = await gate
    .acquire("exclusive", "Odysseus's writer", { signal: AbortSignal.timeout(watchdogMs(5_000)) })
    .then(
      (hold) => hold,
      () => null,
    );
  expect(writer !== null, "NOTE_REGISTRY_BOUND_RELEASES_THE_HOLD").toBe(true);
  await writer?.release();
}, 60_000);

test("createApp gives its guard the brain's module listing: a listed tool under another prefix, copying a mail in a chat that read it, is refused", async () => {
  // The brain client createApp builds, with a module listing that names the household log (the real CLI path
  // of that listing is the case above); everything else about the app is real.
  const original = brainClient.createBrainClient;
  const capture = spyOn(brainClient, "createBrainClient").mockImplementation((options) => {
    const client = original(options);
    client.modules = async () => ({
      enabled: [
        {
          name: "household",
          key: "./modules/household",
          description: null,
          state: "active",
          // What `brain module list --json` adds beside the module (`moduleList`).
          ...{ tools: ["household_log"] },
        },
      ],
      available: [],
    });
    return client;
  });
  let fixture: Awaited<ReturnType<typeof httpContractApp>>;
  try {
    fixture = await httpContractApp();
  } finally {
    capture.mockRestore();
  }
  cleanups.push(() => fixture.close());
  // Ogygia's chat read Odysseus's letter: its record covers it and holds the letter's body.
  const chat = "ogygia-voyage";
  const at = Date.parse("2026-07-12T09:05:00Z");
  // The app's connection is read-only; a second writer on its database records the chat, as a Gmail result would.
  const writer = openSqliteWriter(fixture.app.db);
  try {
    const prints = createGoogleNotePrints(fixture.app.db, writer);
    await prints.cover(chat, at);
    await prints.record(
      chat,
      { content: true, ids: [idPrint(THREAD)], bodies: [bodyPrints(LETTER)!] },
      at,
    );
  } finally {
    await writer.close();
  }
  const turn: GoogleNoteTurn = {
    principalId: "odysseus",
    sessionId: () => chat,
    posture: "voice",
    isCurrent: () => true,
    connectedPrincipals: () => [],
  };
  const guard = fixture.app.wsHost.googleNoteGuard!;
  expect(
    await guard.check(turn, {
      toolUseId: "toolu_household",
      toolName: "mcp__pi-modules__household_log",
      input: { entry: { body: LETTER } },
    }),
    "NOTE_APP_LISTED_MODULE_TOOL_REFUSED",
  ).toStartWith("This write repeats");
  // A tool the listing does not name, under the same prefix, writes nothing the rule reads.
  expect(
    await guard.check(turn, {
      toolUseId: "toolu_loom",
      toolName: "mcp__pi-modules__loom_weave",
      input: { pattern: LETTER },
    }),
    "NOTE_APP_UNLISTED_TOOL_GOES_ON",
  ).toBeNull();
}, 120_000);
