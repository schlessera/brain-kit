import { watchdogMs } from "../../../../scripts/test-deadlines.js";

/**
 * Watchdog for a poll that waits on a deferred chunk. Since #6391 the palette
 * body, the lazy panels and sheets, and the tool call and approval cards load
 * on first use, and the browser runner serves each chunk on demand, which can
 * take seconds under shard load (#6522, #6534). Vitest's 1 s default is below
 * that. This is not a product timing: nothing promises a lazy surface within a
 * given time (docs/process/testing.md#watchdogs-and-product-timings).
 */
export const CHUNK_POLL = { timeout: watchdogMs(5_000) } as const;
