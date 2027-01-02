/// <reference types="@vitest/browser-playwright" />
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import type { BrowserCommand } from "vitest/node";
import { watchdogMs } from "../../../../scripts/test-deadlines.ts";
import type { HistoryRequest } from "../fixtures/history-frames.ts";

/** The frames the real history sender makes of a recorded chat. The sender needs Bun, not the browser. */
export const historyFrames: BrowserCommand<[HistoryRequest], string[]> = (ctx, request) =>
  new Promise((done, fail) => {
    const child = execFile(
      process.env.BUN_BIN ?? "bun",
      [
        "--preload",
        resolve("../../scripts/test-network-child-preload.ts"),
        resolve("../ui-react/tests/fixtures/history-frames.ts"),
      ],
      {
        cwd: resolve("../.."),
        timeout: watchdogMs(30_000, ctx.project.config.env),
        maxBuffer: 32 * 1024 * 1024,
      },
      (error, stdout, stderr) =>
        error ? fail(new Error(`History frames failed: ${stderr}`)) : done(JSON.parse(stdout)),
    );
    child.stdin!.end(JSON.stringify(request));
  });

declare module "vitest/browser" {
  interface BrowserCommands {
    historyFrames: (request: HistoryRequest) => Promise<string[]>;
  }
}
