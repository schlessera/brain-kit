/**
 * A new relayed Claude session gets the runtime's generated title (#5694),
 * from the selected native runtime with only loopback available.
 */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WORKER_EGRESS_DIR } from "@schlessera/brain-host-runtime/internal";

const root = resolve(import.meta.dir, "../../..");
const TITLE = "Harbour notice check";
const RENAME = "Penelope's loom";
/** The issue's cap, as a literal: a test that read the source's constant would move with it. */
const DESCRIPTION_CAP = 2_000;

interface Observed {
  results: number;
  connections: string[];
  relayed: Array<{
    turn: number;
    title: boolean;
    messages: number;
    session?: string;
    mentionsTitle: boolean;
  }>;
  logged: string[];
  titled: Array<string | null>;
  renamed?: Array<string | null>;
  titleEntries: Array<{ type: string; aiTitle?: string; customTitle?: string }>;
  pinned?: string;
}

async function probe(scenario: "rename" | "long" | "absent"): Promise<Observed> {
  const scratch = mkdtempSync(join(tmpdir(), "relayed-title-"));
  try {
    mkdirSync(join(scratch, "egress"));
    // No test fetch instrumentation covers the native executable, so its
    // whole process tree runs with no external route, and without the host's
    // managed settings, which could name another route. A host without
    // them has nothing to mask, and bwrap cannot create the directory there.
    const child = Bun.spawn(
      [
        "bwrap",
        "--unshare-net",
        "--die-with-parent",
        "--bind",
        "/",
        "/",
        "--tmpfs",
        "/run",
        ...(existsSync("/etc/claude-code") ? ["--tmpfs", "/etc/claude-code"] : []),
        "--bind",
        join(scratch, "egress"),
        WORKER_EGRESS_DIR,
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        process.execPath,
        "--preload",
        join(root, "scripts/test-network-child-preload.ts"),
        join(import.meta.dir, "fixtures/relayed-title-probe.ts"),
        scratch,
        scenario,
      ],
      {
        cwd: root,
        env: { PATH: process.env.PATH!, LANG: "C.UTF-8", TMPDIR: tmpdir() },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [out, err, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exit, err || out).toBe(0);
    return JSON.parse(readFileSync(join(scratch, "result.json"), "utf8")) as Observed;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("a new relayed session is listed under its generated title, saved as the runtime's AI title, which a later rename outranks", async () => {
  const observed = await probe("rename");
  expect(observed.pinned, "THE_TURN_IS_RELAYED_WITH_THE_TRAFFIC_PIN").toBe("1");
  expect(observed.results).toBe(2);
  expect(observed.titled, "LIST_TITLE_IS_GENERATED").toEqual([TITLE]);
  expect(
    observed.relayed
      .filter((request) => request.title)
      .map(({ turn, session }) => ({ turn, session })),
    "ONE_TITLE_REQUEST_THROUGH_THE_RELAY",
  ).toEqual([{ turn: 0, session: "Odysseus checks the harbour notice." }]);
  expect(observed.connections, "NO_CONNECTION_BESIDE_THE_RELAY").toEqual([]);
  expect(
    observed.titleEntries.some((entry) => entry.type === "ai-title" && entry.aiTitle === TITLE),
    "SAVED_AS_AI_TITLE",
  ).toBe(true);
  expect(
    observed.titleEntries
      .filter((entry) => entry.type === "custom-title")
      .map((entry) => entry.customTitle),
    "ONLY_THE_RENAME_IS_A_CUSTOM_TITLE",
  ).toEqual([RENAME]);
  expect(observed.renamed, "RENAME_OUTRANKS_GENERATED_TITLE").toEqual([RENAME]);
  // The title helper is its own request: the resumed turn's main request
  // carries the conversation and nothing of the title.
  const resumed = observed.relayed.filter((request) => request.turn === 1);
  expect(
    resumed.map(({ title, messages, mentionsTitle }) => ({
      title,
      messages,
      mentionsTitle,
    })),
    "TITLE_NEVER_ENTERS_PROVIDER_HISTORY",
  ).toEqual([{ title: false, messages: 3, mentionsTitle: false }]);
  expect(observed.logged).toEqual([]);
}, 180_000);

test("a long first prompt sends at most the host's cap to the title request", async () => {
  const observed = await probe("long");
  const sent = observed.relayed
    .filter((request) => request.title)
    .map((request) => request.session ?? "");
  expect(sent).toHaveLength(1);
  expect(sent[0]!.length, "DESCRIPTION_CAPPED_ON_THE_HOST").toBeLessThanOrEqual(DESCRIPTION_CAP);
  expect(sent[0]!.startsWith("Odysseus pastes the harbour log.")).toBe(true);
  expect(observed.titled).toEqual([TITLE]);
}, 120_000);

test("without the SDK's title request the turn completes and the session keeps its first prompt as title", async () => {
  const observed = await probe("absent");
  expect(observed.results, "TURN_COMPLETES").toBe(1);
  expect(observed.relayed.filter((request) => request.title)).toEqual([]);
  expect(observed.titled).toHaveLength(1);
  expect(
    observed.titled[0]!.startsWith("Odysseus checks the harbour notice."),
    "FIRST_PROMPT_TITLE",
  ).toBe(true);
  expect(observed.logged).toHaveLength(1);
}, 120_000);
