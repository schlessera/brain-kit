const RECEIPT = "BRAIN_CHECK_COMMAND ";

/** One `BRAIN_CHECK_COMMAND` receipt as `runCommands` (scripts/ci-runner.ts) prints it. */
export interface PrintedReceipt {
  event: string;
  id: string;
  name: string;
  failed?: string;
  signal?: string | null;
}

/**
 * The receipt on a line of the runner's output. As in `stopFallout`
 * (scripts/ci-runner.ts), it may follow other text on that line. A command
 * writes to the same output, and one that has not ended its line yet leaves
 * the next receipt behind it: `bun test` writes its version line and the line
 * end in two calls (#6617).
 */
export function receiptIn(line: string): PrintedReceipt | undefined {
  const at = line.indexOf(RECEIPT);
  return at < 0 ? undefined : (JSON.parse(line.slice(at + RECEIPT.length)) as PrintedReceipt);
}
