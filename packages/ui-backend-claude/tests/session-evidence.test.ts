/** The Claude backend's evidence stream over real files, live and archived (#2776). */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVIDENCE_CHUNK_BYTES, type EvidenceStream } from "@schlessera/brain-ui-sdk/server";
import { openClaudeEvidence } from "../src/session-evidence.js";
import { archiveIdleSessions, transcriptPaths } from "../src/transcript-archive.js";

const ID = "11111111-1111-4111-8111-111111111111";
const TEXT = `{"type":"user","message":{"content":"Which ships can sail?"}}\n`;
const signal = new AbortController().signal;
let root: string, brainPath: string, live: string, archive: string, path: string;
let env: Record<string, string>;
let held: number, retired: boolean;
const retirement = {
  hold: () => {
    held++;
    return () => void held--;
  },
  isRetired: () => retired,
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "claude-evidence-"));
  brainPath = join(root, "ithaca");
  mkdirSync(brainPath);
  env = { CLAUDE_CONFIG_DIR: join(root, "config") };
  ({ live, archive } = transcriptPaths(brainPath, env));
  mkdirSync(live, { recursive: true });
  path = join(live, `${ID}.jsonl`);
  held = 0;
  retired = false;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const openEvidence = (id = ID, abort = signal) =>
  openClaudeEvidence({ brainPath, env, retirement: retirement as never }, id, abort);
async function read(stream: EvidenceStream): Promise<{ bytes: Buffer; largest: number }> {
  const parts: Buffer[] = [];
  for await (const chunk of stream.chunks()) parts.push(Buffer.from(chunk));
  return { bytes: Buffer.concat(parts), largest: Math.max(0, ...parts.map((part) => part.length)) };
}

test("a live transcript is read as it was when it opened, in bounded chunks", async () => {
  const text = TEXT.repeat(4_000);
  writeFileSync(path, text);
  mkdirSync(join(live, ID, "subagents"), { recursive: true });
  for (const name of ["one", "two"]) writeFileSync(join(live, ID, "subagents", name), TEXT);
  const stream = (await openEvidence())!;
  expect(stream).toMatchObject({
    kind: "claude-jsonl",
    admitted: { storedBytes: text.length, compressed: false },
    subordinateFiles: 2,
  });
  // Later turns are outside the admitted view, and so is a file renamed over it.
  appendFileSync(path, TEXT);
  renameSync(path, `${path}.moved`);
  writeFileSync(path, "another file");
  const { bytes, largest } = await read(stream);
  expect(bytes.toString() === text).toBe(true);
  expect(largest).toBe(EVIDENCE_CHUNK_BYTES);
  expect(held).toBe(1);
  await stream.close();
  await stream.close();
  expect(held).toBe(0);
});

test("a transcript cut while it is read ends early, for the host to refuse", async () => {
  writeFileSync(path, TEXT.repeat(4_000));
  const stream = (await openEvidence())!;
  truncateSync(path, 100);
  expect((await read(stream)).bytes.length).toBe(100);
  await stream.close();
});

test("an archived transcript is read in place, and the archive stays an archive", async () => {
  writeFileSync(path, TEXT);
  const old = new Date("2026-05-01T08:00:00Z");
  utimesSync(path, old, old);
  await archiveIdleSessions({
    brainPath,
    env,
    now: () => Date.parse("2026-07-12T12:00:00Z"),
    listSessionsFn: async () => [
      { sessionId: ID, summary: "Ships", lastModified: old.getTime(), fileSize: 1 } as never,
    ],
  });
  expect(existsSync(path)).toBe(false);
  const stored = join(archive, ID, `${ID}.jsonl.gz`),
    before = readFileSync(stored);
  const stream = (await openEvidence())!;
  expect(stream).toMatchObject({
    kind: "claude-jsonl-gz",
    admitted: { storedBytes: before.length, compressed: true },
  });
  const { bytes } = await read(stream);
  await stream.close();
  expect(Buffer.from(Bun.gunzipSync(new Uint8Array(bytes))).toString()).toBe(TEXT);
  expect(existsSync(path)).toBe(false);
  expect(readFileSync(stored)).toEqual(before);
  // A live copy beside the archive is the newer one.
  writeFileSync(path, `${TEXT}${TEXT}`);
  const newer = (await openEvidence())!;
  expect(newer.kind).toBe("claude-jsonl");
  await newer.close();
  expect(held).toBe(0);
});

test("anything but one plain file of a known session is unavailable, and holds nothing", async () => {
  expect(await openEvidence()).toBeNull();
  expect(await openEvidence("../../ithaca")).toBeNull();
  const other = join(root, "other.jsonl");
  writeFileSync(other, TEXT);
  symlinkSync(other, path);
  expect(await openEvidence()).toBeNull();
  rmSync(path);
  linkSync(other, path);
  expect(await openEvidence()).toBeNull();
  rmSync(path);
  mkdirSync(path);
  expect(await openEvidence()).toBeNull();
  rmSync(path, { recursive: true });
  writeFileSync(path, TEXT);
  retired = true;
  expect(await openEvidence()).toBeNull();
  expect(held).toBe(0);
});

test("cancelling ends the read and releases the session", async () => {
  writeFileSync(path, TEXT.repeat(4_000));
  await expect(openEvidence(ID, AbortSignal.abort())).rejects.toThrow();
  expect(held).toBe(0);
  const stopping = new AbortController(),
    stream = (await openEvidence(ID, stopping.signal))!;
  let chunks = 0;
  const reading = (async () => {
    for await (const _ of stream.chunks()) if (++chunks === 1) stopping.abort();
  })();
  await expect(reading).rejects.toThrow();
  expect(chunks).toBe(1);
  await stream.close();
  expect(held).toBe(0);
});
