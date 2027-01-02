/** Test-only process receipts, bounded and independent of pipe chunk boundaries. */
import { watchdogMs } from "../../../scripts/test-deadlines";

/**
 * A hang watchdog. It covers a child's whole startup and its ledger work, and
 * the ledger alone may wait 5 s for a lock. It stays below the 30 s test cap so
 * that the evidence below is reported before the runner gives up.
 */
export const RECEIPT_TIMEOUT_MS = 15_000;
const RECEIPT_BYTES = 64 * 1024;
const DIAGNOSTIC_BYTES = 8192;
type LedgerChild = {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  readonly signalCode?: string | null;
  readonly pid?: number;
  readonly exitCode?: number | null;
};

const NEWLINE = 0x0a;
/** `pending` holds bytes an earlier read took past its own line. */
async function readLine(
  stream: ReadableStream<Uint8Array>,
  deadline: Promise<never>,
  capture: (bytes: Uint8Array) => void,
  pending: Uint8Array = new Uint8Array(),
): Promise<{ line: string; rest: Uint8Array }> {
  const reader = stream.getReader();
  let buffer = Buffer.from(pending);
  try {
    while (!buffer.includes(NEWLINE)) {
      const result = await Promise.race([reader.read(), deadline]);
      if (result.done)
        throw new Error(`owned ledger child exited before its receipt: ${buffer.toString("utf8")}`);
      capture(result.value);
      buffer = Buffer.concat([buffer, result.value]);
      if (buffer.byteLength > RECEIPT_BYTES)
        throw new Error("owned ledger child exceeded its receipt byte limit");
    }
    const end = buffer.indexOf(NEWLINE);
    return { line: buffer.toString("utf8", 0, end), rest: buffer.subarray(end + 1) };
  } finally {
    reader.releaseLock();
  }
}

/** Rejects once `ms`, scaled for a loaded run, has passed. */
function receiptDeadline(ms: number) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const bound = watchdogMs(ms);
  const expired = new Promise<never>((_, reject) => {
    timeout = setTimeout(
      () => reject(new Error(`owned ledger child did not report its phase within ${bound} ms`)),
      bound,
    );
  });
  return { expired, clear: () => clearTimeout(timeout) };
}

export async function ledgerLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const deadline = receiptDeadline(RECEIPT_TIMEOUT_MS);
  try {
    return (await readLine(stream, deadline.expired, () => {})).line;
  } finally {
    deadline.clear();
  }
}

const retain = (previous: Buffer, bytes: Uint8Array, limit = DIAGNOSTIC_BYTES) => {
  const tail = bytes.subarray(Math.max(0, bytes.byteLength - limit));
  return Buffer.concat([
    previous.subarray(Math.max(0, previous.length - (limit - tail.byteLength))),
    tail,
  ]);
};
function observeChild(child: LedgerChild, diagnosticBytes: number) {
  let stderr = Buffer.alloc(0),
    stderrError: string | undefined,
    exitStatus: number | null = null;
  const exited = child.exited.then((code) => {
    exitStatus = code;
  });
  const reader = child.stderr.getReader();
  const drained = (async () => {
    try {
      for (;;) {
        const item = await reader.read();
        if (item.done) break;
        stderr = retain(stderr, item.value, diagnosticBytes);
      }
    } catch (error) {
      stderrError = String(error);
    } finally {
      reader.releaseLock();
    }
  })();
  return {
    exited,
    drained,
    pending: new Uint8Array() as Uint8Array,
    cancel() {
      void reader.cancel().catch(() => {});
    },
    evidence() {
      return {
        exitStatus,
        exitCode: child.exitCode,
        signalCode: child.signalCode,
        stderr: stderr.toString("utf8"),
        ...(stderrError ? { stderrError } : {}),
      };
    },
  };
}
const observations = new WeakMap<LedgerChild, ReturnType<typeof observeChild>>();

/**
 * Observe before reading. A smaller nested tail leaves room in its parent diagnostic.
 * A child may report several phases: each call returns its next line.
 */
export async function ledgerChildLine(
  child: LedgerChild,
  phase: string,
  diagnosticBytes = DIAGNOSTIC_BYTES,
  timeoutMs = RECEIPT_TIMEOUT_MS,
): Promise<string> {
  let observation = observations.get(child);
  if (!observation) {
    observation = observeChild(child, diagnosticBytes);
    observations.set(child, observation);
  }
  let stdout = Buffer.from(observation.pending);
  const deadline = receiptDeadline(timeoutMs);
  try {
    const { line, rest } = await readLine(
      child.stdout,
      deadline.expired,
      (bytes) => {
        stdout = retain(stdout, bytes, diagnosticBytes);
      },
      observation.pending,
    );
    observation.pending = rest;
    return line;
  } catch (cause) {
    // EOF can precede the exit callback, or a descendant can keep stderr open.
    // Neither diagnostic wait extends the original receipt deadline.
    try {
      await Promise.race([
        Promise.all([observation.exited, observation.drained]),
        deadline.expired,
      ]);
    } catch {
      /* a diagnostic wait that fails leaves the evidence as observed */
    }
    const evidence = {
      phase,
      pid: child.pid,
      ...observation.evidence(),
      stdout: stdout.toString("utf8"),
    };
    observation.cancel();
    throw new Error(`owned ledger child receipt failed: ${JSON.stringify(evidence)}`, { cause });
  } finally {
    deadline.clear();
  }
}

/** The child's retained stderr, once it has exited. `ledgerChildLine` must have read it first. */
export async function ledgerChildStderr(child: LedgerChild): Promise<string> {
  const observation = observations.get(child);
  if (!observation) throw new Error("owned ledger child was never observed");
  await observation.drained;
  return observation.evidence().stderr;
}
