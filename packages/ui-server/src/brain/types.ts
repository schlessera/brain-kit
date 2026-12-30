import type { BrainSyncOutput } from "./sync-result.js";

export interface BrainDocument {
  path: string;
  title: string;
  type: string;
  status: string;
  relevance: string;
  tags: string | null;
  updated: string;
  summary: string | null;
  deadline: string | null;
  generatedFrom: string | null;
  score: number;
  snippet: string;
}

/**
 * What a `brain sync --json` that exited 0 printed; a failed sync throws
 * `BrainSyncError` instead. `message` is the readable report (and the agent's
 * text); `result` is the structured result, absent when stdout was not one —
 * a CLI older than it, or a malformed document.
 */
export interface BrainSyncResult {
  message: string;
  result?: BrainSyncOutput;
}

/** Outcome of saving content, including a recoverable indexing failure. */
export interface BrainAddResult {
  action: "created" | "appended";
  path: string;
  title: string;
  type: string;
  indexed: boolean;
  indexError?: string;
}
