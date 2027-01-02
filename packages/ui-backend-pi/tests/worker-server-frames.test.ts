import { expect, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseServerMessage, PiServerFrameError } from "../src/worker-protocol.js";

const init = (brainPath = "/srv/ithaca") => ({
  type: "init",
  governed: false,
  dataTree: false,
  sharedLock: false,
  backend: { brainPath },
  env: { caps: {} },
  sessionId: "11111111-1111-4111-8111-111111111111",
  resume: false,
  agentFiles: {},
});
const without = (field: string) =>
  Object.fromEntries(Object.entries(init()).filter(([key]) => key !== field));
const image = { type: "image", data: "aXRoYWNh", mimeType: "image/png" };

/** Runs the real worker entry on these frames and returns what it sent back. */
async function worker(frames: (root: string) => unknown[]): Promise<Record<string, unknown>[]> {
  const root = mkdtempSync(join(tmpdir(), "pi-server-frames-"));
  try {
    const paths = ["stdin", "stdout", "stderr"].map((name) => join(root, name));
    writeFileSync(
      paths[0]!,
      frames(root)
        .map((frame) => JSON.stringify(frame) + "\n")
        .join(""),
    );
    // Regular-file stdio also works where the host disallows Bun socket pipes.
    const fds = paths.map((path, index) => openSync(path, index ? "w" : "r"));
    try {
      const child = Bun.spawn(
        [process.execPath, join(import.meta.dir, "fixtures/worker-follow-up-probe.ts"), root],
        { stdin: fds[0], stdout: fds[1], stderr: fds[2] },
      );
      expect(await child.exited, readFileSync(paths[2]!, "utf8")).toBe(0);
    } finally {
      fds.forEach((fd) => closeSync(fd));
    }
    return readFileSync(paths[1]!, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((frame) => frame.type !== "startup_timing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the worker refuses an init without a session id and names the field (#2518)", async () => {
  const frames = await worker((root) => {
    const { sessionId: _, ...malformed } = init(root);
    return [malformed];
  });
  expect(frames, "MALFORMED_INIT_IS_REFUSED_BY_NAME").toEqual([
    {
      type: "error",
      message: "Pi worker refused a malformed init message from the server: sessionId",
    },
  ]);
});

test("a malformed frame after init ends the worker instead of being misread (#2518)", async () => {
  const frames = await worker((root) => [init(root), { type: "followUp", text: 7 }]);
  expect(frames.map((frame) => frame.type)).toEqual(["ready", "error"]);
  expect(frames[1]!.message).toBe(
    "Pi worker refused a malformed followUp message from the server: text",
  );
});

test("every server frame passes unchanged, a resumed transcript included (#2518)", () => {
  const frames = [
    init(),
    { ...init(), entries: [{ type: "session" }, { type: "from-a-later-pi" }], sandboxNote: "" },
    { ...init(), unconfined: true },
    { type: "answer", id: 1 },
    { type: "answer", id: 1, value: null },
    { type: "answer", id: 1, error: "" },
    { type: "thinking", level: "high" },
    { type: "abort" },
    { type: "prompt", text: "Sail" },
    { type: "prompt", text: "Sail", options: { images: [image] } },
    { type: "followUp", text: "Sail", options: { streamingBehavior: "followUp" } },
  ];
  for (const frame of frames) expect(parseServerMessage(frame) as unknown).toBe(frame);
});

test("a malformed server frame names its fields and never repeats a value (#2518)", () => {
  const secret = "secret course";
  const cases: [unknown, string][] = [
    ...Object.keys(init())
      .filter((field) => field !== "type")
      .map((field): [unknown, string] => [
        without(field),
        `malformed init message from the server: ${field}`,
      ]),
    [{ ...init(), backend: { brainPath: 7 } }, ": backend.brainPath"],
    [{ ...init(), env: {} }, ": env.caps"],
    [{ ...init(), entries: secret }, ": entries"],
    [{ ...init(), unconfined: secret }, ": unconfined"],
    [
      { ...init(), relayed: { provider: secret } },
      ": relayed.basePath, relayed.socket, relayed.credential, relayed.providerConfig",
    ],
    [{ ...init(), [secret]: secret }, ": unknown field"],
    [{ type: "answer", id: secret }, ": id"],
    [{ type: "thinking" }, ": level"],
    [{ type: "prompt", options: {} }, ": text"],
    [{ type: "prompt", text: secret, options: { images: [secret] } }, ": options.images.0"],
    [{ type: secret }, "an unknown message from the server"],
    [secret, "an unknown message from the server"],
    [null, "an unknown message from the server"],
  ];
  for (const [frame, ending] of cases) {
    let refusal: unknown;
    try {
      parseServerMessage(frame);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(PiServerFrameError);
    const { message } = refusal as Error;
    expect([message, message.endsWith(ending)]).toEqual([message, true]);
    expect(message).not.toContain(secret);
  }
});
