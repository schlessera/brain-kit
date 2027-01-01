/**
 * The frames the host sends for a recorded chat: one transcript, each backend's
 * own reader and the real `sendSessionHistory`. It reads one JSON request on
 * stdin and writes the frames as one JSON line. It has no network and no key.
 */
import {
  readRecorded,
  type RecordedBackend,
  type RecordedTurn,
} from "../../../../tests/helpers/recorded-history.js";
import { sendSessionHistory } from "../../../ui-server/src/ws/history.js";

export interface HistoryRequest {
  backend: RecordedBackend;
  sessionId: string;
  turns: RecordedTurn[];
  /** What the page sent to read the history. */
  resume?: Record<string, unknown>;
  compact?: boolean;
}

async function historyFrames(request: HistoryRequest): Promise<string[]> {
  const { backend, sessionId, turns, resume, compact } = request;
  const frames: string[] = [];
  sendSessionHistory(
    { send: (frame: string) => void frames.push(frame) } as never,
    sessionId,
    await readRecorded(backend, turns),
    undefined,
    undefined,
    resume?.pageId ? (resume as never) : undefined,
    null,
    { resume, compact } as never,
  );
  return frames;
}

if (import.meta.main)
  process.stdout.write(`${JSON.stringify(await historyFrames(await Bun.stdin.json()))}\n`);
