/**
 * Time `parseServerMessage` over one fixed corpus of a streamed turn (#6280).
 *
 *   bun experiments/pwa/parse-frames.ts [schemas.ts ...]
 *
 * Every argument is a checkout's `packages/ui-sdk/src/schemas.ts`, so two
 * revisions parse byte-identical frames in one process, interleaved. Keyless
 * and offline. Prints one JSON line per parser: every round and the median.
 */
import { resolve } from "node:path";

type Parse = (raw: string) => { ok: boolean };
const ROUNDS = 15;
const TURNS = 20;

/** The frames of `TURNS` turns: mostly deltas, with the frames that come between them. */
function corpus(): string[] {
  const frames: unknown[] = [];
  const words = "Sail past the Sirens with wax in every ear but mine, and row on. ".split(" ");
  for (let turn = 0; turn < TURNS; turn++) {
    const scope = { sessionId: "ogygia-raft", turnId: `turn-${turn}` };
    frames.push({ type: "status", status: "thinking", ...scope });
    for (let i = 0; i < 60; i++)
      frames.push({ type: "thinking_delta", text: `${words[i % words.length]} `, ...scope });
    frames.push({ type: "tool_use_start", toolUseId: "rope", toolName: "Bash", ...scope });
    for (let i = 0; i < 30; i++)
      frames.push({
        type: "tool_input_delta",
        toolUseId: "rope",
        partialJson: `"${words[i % words.length]}",`,
        ...scope,
      });
    for (let i = 0; i < 120; i++)
      frames.push({ type: "text_delta", text: `${words[i % words.length]} `, ...scope });
    frames.push({ type: "status", status: "idle", ...scope });
  }
  return frames.map((frame) => JSON.stringify(frame));
}

const paths = process.argv.slice(2);
if (paths.length === 0) paths.push("packages/ui-sdk/src/schemas.ts");
const parsers = await Promise.all(
  paths.map(async (path) => ({
    path,
    parse: ((await import(resolve(path))) as { parseServerMessage: Parse }).parseServerMessage,
    rounds: [] as number[],
  })),
);
const frames = corpus();
for (let round = -3; round < ROUNDS; round++)
  for (const { parse, rounds } of parsers) {
    const from = performance.now();
    for (const raw of frames) if (!parse(raw).ok) throw new Error(`Refused: ${raw}`);
    // The first rounds build the schemas and warm the engine.
    if (round >= 0) rounds.push(performance.now() - from);
  }
for (const { path, rounds } of parsers) {
  const sorted = rounds.toSorted((a, b) => a - b);
  console.log(
    JSON.stringify({
      path,
      bun: Bun.version,
      frames: frames.length,
      bytes: frames.reduce((sum, raw) => sum + Buffer.byteLength(raw), 0),
      medianMs: Number(sorted[sorted.length >> 1]!.toFixed(2)),
      rounds: rounds.map((ms) => Number(ms.toFixed(2))),
    }),
  );
}
