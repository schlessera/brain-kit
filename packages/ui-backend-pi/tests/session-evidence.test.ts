/** The Pi backend's evidence stream over real session files (#2776). */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { EvidenceStream } from "@schlessera/brain-ui-sdk/server";
import { openPiEvidence } from "../src/session-evidence.js";
import { savePiSession } from "../src/session-storage.js";

const ID = "11111111-1111-4111-8111-111111111111";
const signal = new AbortController().signal;
let root: string, brainPath: string, sessionDir: string;
let held: number, retired: boolean;
const retirement = {
  hold: () => {
    held++;
    return () => void held--;
  },
  isRetired: () => retired,
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pi-evidence-")));
  brainPath = join(root, "ithaca");
  sessionDir = join(root, "sessions");
  mkdirSync(brainPath);
  mkdirSync(sessionDir);
  held = 0;
  retired = false;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const openEvidence = (id = ID) =>
  openPiEvidence({ brainPath, sessionDir, retirement: retirement as never }, id, signal);
const header = (id = ID, cwd = brainPath) => ({
  type: "session",
  version: 3,
  id,
  timestamp: "2026-07-12T08:00:00.000Z",
  cwd,
});
async function read(stream: EvidenceStream | null): Promise<string> {
  const parts: Buffer[] = [];
  for await (const chunk of stream!.chunks()) parts.push(Buffer.from(chunk));
  await stream!.close();
  return Buffer.concat(parts).toString();
}

test("a server-saved session is read whole, with every branch", async () => {
  savePiSession(sessionDir, ID, [header(), { type: "custom", id: "a", parentId: null }]);
  const stream = await openEvidence();
  const stored = readFileSync(join(sessionDir, `${ID}.jsonl`), "utf8");
  expect(stream).toMatchObject({
    kind: "pi-jsonl",
    admitted: { storedBytes: stored.length, compressed: false },
  });
  expect(held).toBe(1);
  expect(await read(stream)).toBe(stored);
  expect(held).toBe(0);
});

test("a session under the SDK's own file name is found by its header", async () => {
  const manager = SessionManager.create(brainPath, sessionDir);
  manager.appendMessage({ role: "user", content: "Where is the oar?", timestamp: 1 } as never);
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "Under the olive." }],
    timestamp: 2,
  } as never);
  expect(await read(await openEvidence(manager.getSessionId()))).toBe(
    readFileSync(manager.getSessionFile()!, "utf8"),
  );
});

test("a transcript of another brain, session or shape is unavailable, and holds nothing", async () => {
  expect(await openEvidence()).toBeNull();
  const path = join(sessionDir, `${ID}.jsonl`);
  savePiSession(sessionDir, ID, [header(ID, join(root, "troy"))]);
  expect(await openEvidence()).toBeNull();
  savePiSession(sessionDir, ID, [header("22222222-2222-4222-8222-222222222222")]);
  expect(await openEvidence()).toBeNull();
  savePiSession(sessionDir, ID, [header()]);
  linkSync(path, join(root, "alias"));
  expect(await openEvidence()).toBeNull();
  rmSync(join(root, "alias"));
  retired = true;
  expect(await openEvidence()).toBeNull();
  retired = false;
  expect(await openEvidence("../ithaca")).toBeNull();
  expect(held).toBe(0);
  renameSync(sessionDir, `${sessionDir}.gone`);
  expect(await openEvidence()).toBeNull();
  writeFileSync(sessionDir, "");
  expect(held).toBe(0);
});
