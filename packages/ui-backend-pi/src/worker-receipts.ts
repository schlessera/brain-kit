/**
 * Receipt persistence and replay for one pi worker session (#2517). The host
 * keeps every server-applied effect's receipt, anchors it to the transcript
 * the worker reports, saves that transcript and retains its display mappings
 * outside it. A committed effect whose call the runtime left unanswered is
 * recovered with its own result once the worker has exited.
 */
import { randomUUID } from "node:crypto";
import { textOfParts, textParts } from "@schlessera/brain-ui-sdk/server";
import type { FileEntry } from "@earendil-works/pi-coding-agent";
import type { BrainApplicationResult } from "@schlessera/brain-ui-sdk/server";
import { sessionReplay } from "@schlessera/brain-ui-sdk/server";
import {
  createTurnTempPromoter,
  WORKER_SCRATCH,
  type WorkerSandbox,
  type WorkerStateHandle,
} from "@schlessera/brain-host-runtime";

import type { CreatePiBackendOptions } from "./backend-options.js";
import type { createPiBridgeTools } from "./bridge-tools.js";
import { appendPiSession, savePiSession } from "./session-storage.js";
import type { TurnContext } from "./turn-context.js";
import { PI_WORKER_STATE } from "./worker-protocol.js";

/** One server-applied effect: what the call asked, what the server answered and where it sits. */
export interface PiApplicationReceipt {
  name: string;
  input: Record<string, unknown>;
  result: BrainApplicationResult;
  anchor?: string | null;
  output?: Awaited<ReturnType<ReturnType<typeof createPiBridgeTools>[number]["execute"]>>;
}

export interface PiWorkerReceipts {
  /** Receipts by tool call id. */
  readonly applications: Map<string, PiApplicationReceipt>;
  /** The worker's latest reported transcript. */
  latestEntries: Record<string, unknown>[];
  /** Length of the held transcript without exposing the mutable array. */
  readonly entryCount?: number;
  /** Extends the held transcript in place so pure-append persistence avoids O(N) prefix copies (#6301). */
  appendEntries?(added: readonly Record<string, unknown>[]): void;
  /** Saves the receipts and the latest transcript; `recoverMissing` answers orphaned committed calls. */
  persist(recoverMissing?: boolean): void;
  /** The answer text of this turn's new assistant entries, as the worker has reported them. */
  answerText(): string;
  /** After the worker exits: persists, promotes what the answer links in turn temp, then closes it. */
  promote(worker: {
    turnTemp: WorkerStateHandle | undefined;
    sandbox: WorkerSandbox;
    closeTurnTemp(): Promise<void>;
  }): Promise<void>;
}

interface PiWorkerReceiptOptions {
  sessionDir: string;
  brainPath: string;
  sessionId: string;
  /** An autonomous turn saves no transcript and no answer. */
  autonomous: boolean;
  /** The resumed transcript, if any. */
  entries: FileEntry[] | undefined;
  /** Exact byte size of `<sessionId>.jsonl` when loaded from the canonical file, enabling append-only persistence (#6081). */
  resumedBytes?: number;
  /** Entries saved before this turn: only their own turn owns their display mappings. */
  resumedIds: Set<unknown>;
  turn: TurnContext;
  backend: Pick<CreatePiBackendOptions, "log">;
}

/** What a transcript entry is to one tool call. `malformed`: its shape is not pi's, so it proves neither. */
type EntryProbe = "match" | "other" | "malformed";
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a runtime entry is an assistant message calling tool `id`. */
export function probeCall(entry: Record<string, unknown>, id: string): EntryProbe {
  if (entry.type !== "message") return "other";
  const { message } = entry;
  if (!isRecord(message) || typeof message.role !== "string") return "malformed";
  if (message.role !== "assistant") return "other";
  if (!Array.isArray(message.content)) return "malformed";
  let probe: EntryProbe = "other";
  for (const part of message.content as unknown[]) {
    if (!isRecord(part) || (part.type === "toolCall" && typeof part.id !== "string"))
      probe = "malformed";
    else if (part.type === "toolCall" && part.id === id) return "match";
  }
  return probe;
}
/** Whether a runtime entry is the result of tool call `id`. */
export function probeAnswer(entry: Record<string, unknown>, id: string): EntryProbe {
  if (entry.type !== "message") return "other";
  const { message } = entry;
  if (!isRecord(message) || typeof message.role !== "string") return "malformed";
  if (message.role !== "toolResult") return "other";
  if (typeof message.toolCallId !== "string") return "malformed";
  return message.toolCallId === id ? "match" : "other";
}

export function createPiWorkerReceipts(options: PiWorkerReceiptOptions): PiWorkerReceipts {
  const {
    sessionDir,
    brainPath,
    sessionId,
    autonomous,
    entries,
    resumedBytes,
    resumedIds,
    turn: turnContext,
  } = options;
  const replayTurnId = randomUUID();
  const display = sessionReplay(sessionDir, brainPath, sessionId);
  const applications = new Map<string, PiApplicationReceipt>();
  const seeded =
    entries && entries.length > 0 && entries[0]?.type === "session"
      ? [...(entries as unknown as Record<string, unknown>[])]
      : undefined;
  let latestEntries: Record<string, unknown>[] = seeded ? [...seeded] : [];
  let latestHasMessage = latestEntries.some((entry) => entry.type === "message");
  // Appends extend the host's saved prefix. A whole snapshot can replace or
  // reorder it, so only entry identity can exclude previous turns after that.
  let resumedLength = latestEntries.length;
  // When `pureAppendLength !== undefined`, the first `pureAppendLength` entries
  // of `latestEntries` are guaranteed identical to the on-disk prefix (`saved.bytes`)
  // because all mutations since the last save went through `appendEntries`.
  let pureAppendLength: number | undefined =
    seeded && resumedBytes !== undefined ? seeded.length : undefined;
  let pureAppendSafe = pureAppendLength !== undefined;
  function currentEntries() {
    const tail = resumedLength ? latestEntries.slice(resumedLength) : latestEntries;
    return resumedIds.size ? tail.filter((entry) => !resumedIds.has(entry.id)) : tail;
  }
  /** What each receipt last retained, so an unchanged one is not written again (#4855). */
  const retained = new Map<
    string,
    {
      receipt: PiApplicationReceipt;
      anchor: string | null | undefined;
      output: string;
      isError: boolean;
    }
  >();
  /**
   * What the session file holds after this turn's last save, by identity, and
   * its size (#4856). Seeded from the loaded canonical resumed transcript so
   * the first new message appends instead of rewriting the whole file (#6081).
   * It can differ from `latestEntries`: it includes a recovered result.
   * Undefined until the first save (when not seeded), and after a failed one.
   */
  let saved: { entries: unknown[]; bytes: number } | undefined =
    seeded && resumedBytes !== undefined
      ? { entries: [...seeded], bytes: resumedBytes }
      : undefined;
  /** Recovered results by call id: a later recovery reuses the same entry. */
  const recovered = new Map<string, Record<string, unknown>>();
  let reportedMalformed = false;
  /**
   * The entry the probe matches. A malformed entry matches nothing, so a
   * committed effect is still recovered, and is reported once per session.
   */
  function findEntry(
    candidates: readonly Record<string, unknown>[],
    probe: typeof probeCall,
    id: string,
  ): Record<string, unknown> | undefined {
    return candidates.find((entry) => {
      const found = probe(entry, id);
      if (found === "malformed" && !reportedMalformed) {
        reportedMalformed = true;
        options.backend.log?.(
          "warn",
          "a pi transcript entry has a shape this version cannot read; tool receipts skip it",
          { "session.id": sessionId },
        );
      }
      return found === "match";
    });
  }
  function persist(recoverMissing = false): void {
    if (autonomous) return;
    // Receipt ownership survives even when no runtime call or snapshot exists.
    // Never synthesize a model call or replace a runtime-written result.
    const candidates = applications.size ? currentEntries() : [];
    for (const [id, receipt] of applications) {
      const called = findEntry(candidates, probeCall, id);
      if (typeof called?.id === "string") receipt.anchor = called.id;
      else if (receipt.anchor === undefined) {
        // Direct effects can precede every native message. Null is an owned
        // session-root position, not an anchor to a later worker snapshot.
        const prior =
          latestEntries.findLast((entry) => entry.type === "message") ??
          entries?.findLast((entry) => entry.type === "message");
        receipt.anchor = typeof prior?.id === "string" ? prior.id : null;
      }
      const output = receipt.output
        ? textOfParts(receipt.output.content, "")
        : JSON.stringify(receipt.result);
      const isError = !receipt.result.ok,
        last = retained.get(id);
      if (
        last?.receipt === receipt &&
        last.anchor === receipt.anchor &&
        last.output === output &&
        last.isError === isError
      )
        continue;
      display.retainReceipt({
        id,
        name: receipt.name,
        input: receipt.input,
        anchor: receipt.anchor,
        turnId: replayTurnId,
        output,
        isError,
      });
      // Recorded only once written: a failed write is attempted again next time.
      retained.set(id, { receipt, anchor: receipt.anchor, output, isError });
    }
    if (!latestHasMessage) {
      if (!latestEntries.some((entry) => entry.type === "message")) return;
      latestHasMessage = true;
    }
    const held = saved;
    if (
      !recoverMissing &&
      held &&
      pureAppendSafe &&
      pureAppendLength !== undefined &&
      held.entries.length === pureAppendLength &&
      latestEntries.length >= pureAppendLength
    ) {
      if (latestEntries.length === pureAppendLength) return;
      const added = latestEntries.slice(pureAppendLength);
      const bytes = appendPiSession(sessionDir, sessionId, held.bytes, added);
      if (bytes !== undefined) {
        for (const entry of added) held.entries.push(entry);
        saved = { entries: held.entries, bytes };
        pureAppendLength = latestEntries.length;
        return;
      }
      pureAppendLength = undefined;
      pureAppendSafe = false;
    }
    const next = [...latestEntries];
    if (recoverMissing)
      for (const [id, receipt] of applications) {
        const called = findEntry(candidates, probeCall, id);
        const answered = findEntry(candidates, probeAnswer, id);
        if (!called || answered) continue;
        // The installed Pi adapter repairs orphaned calls with "No result provided".
        // Preserve the committed effect instead, only after the runtime has exited.
        let result = recovered.get(id);
        if (!result)
          recovered.set(
            id,
            (result = {
              type: "message",
              id: randomUUID(),
              parentId: next.at(-1)?.id ?? null,
              timestamp: new Date().toISOString(),
              message: {
                role: "toolResult",
                toolCallId: id,
                toolName: receipt.name,
                content: receipt.output?.content ?? [
                  { type: "text", text: JSON.stringify(receipt.result) },
                ],
                isError: !receipt.result.ok,
                timestamp: Date.now(),
              },
            }),
          );
        next.push(result);
      }
    // The file grows by lines only while the list extends what it holds;
    // anything else rewrites it whole, as before (#4856).
    if (
      held &&
      held.entries.length <= next.length &&
      held.entries.every((entry, index) => next[index] === entry)
    ) {
      if (held.entries.length === next.length) return;
      const bytes = appendPiSession(
        sessionDir,
        sessionId,
        held.bytes,
        next.slice(held.entries.length),
      );
      if (bytes !== undefined) {
        saved = { entries: next, bytes };
        pureAppendLength = next.length === latestEntries.length ? latestEntries.length : undefined;
        pureAppendSafe = pureAppendLength !== undefined;
        return;
      }
    } else if (
      !held &&
      seeded &&
      next.length === seeded.length &&
      seeded.every((entry, index) => next[index] === entry)
    ) {
      // Nothing was added or recovered beyond the seeded resumed entries (e.g.
      // a legacy filename before any new turn message arrived).
      return;
    }
    saved = undefined; // A failed rewrite leaves the file unknown: the next save rewrites it.
    pureAppendLength = undefined;
    pureAppendSafe = false;
    saved = { entries: next, bytes: savePiSession(sessionDir, sessionId, next) };
    if (next.length === latestEntries.length) {
      pureAppendLength = latestEntries.length;
      pureAppendSafe = true;
    }
  }

  /**
   * Once the worker has exited, copies what this turn's answers link in turn
   * temp into scratch, retains display mappings outside the transcript, and reports each
   * linked file to the host (#1655). Turn temp is removed either way.
   */
  async function promote({
    turnTemp,
    sandbox,
    closeTurnTemp,
  }: Parameters<PiWorkerReceipts["promote"]>[0]): Promise<void> {
    try {
      persist(true);
      if (!turnTemp || autonomous) return;
      // No Google note gate (#6064): every pi write into turn temp met the
      // note rule when it was made. pi's file tools write only inside the
      // brain (`resolveOrThrow`, `./tool-kit.ts`), and every other call, its
      // shell included, is asked of the rule with no exemption for `/tmp`
      // (`decidePiToolPermission`, `./permission-gate.ts`). A shell command
      // that names no Gmail id and copies no mail text by its own words goes
      // on, the shell's accepted risk (`docs/decisions/gmail-note-native-reach.md`).
      const promoter = createTurnTempPromoter({
        brain: sandbox.brain,
        tmp: turnTemp.root,
        turnId: turnContext.turnId,
        scratch: WORKER_SCRATCH,
        exclude: [PI_WORKER_STATE],
        scratchWritable: sandbox.areas.some(
          (area) => area.name === "scratch" && area.mount.writable,
        ),
      });
      for (const entry of currentEntries()) {
        if (entry.type !== "message") continue;
        const message = entry.message as { role?: unknown; content?: unknown } | undefined;
        if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
        for (const [index, part] of (
          message.content as Array<{ type?: unknown; text?: unknown }>
        ).entries()) {
          if (part?.type !== "text" || typeof part.text !== "string") continue;
          await promoter.prepareRecovery(part.text, turnContext.signal ?? undefined);
          const next = promoter.rewrite(part.text);
          if (typeof entry.id === "string") display.retainText(entry.id, index, part.text, next);
        }
      }
      for (const record of promoter.records) {
        try {
          turnContext.bridge?.activity?.(record);
        } catch {
          /* Observability must not fail the observed turn. */
        }
      }
    } catch (failure) {
      options.backend.log?.(
        "warn",
        `promoting linked turn-temp files failed: ${failure instanceof Error ? failure.message : String(failure)}`,
      );
    } finally {
      await closeTurnTemp();
    }
  }
  function answerText(): string {
    const parts: string[] = [];
    for (const entry of currentEntries()) {
      if (entry.type !== "message") continue;
      const message = entry.message as { role?: unknown; content?: unknown } | undefined;
      if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
      parts.push(...textParts(message.content));
    }
    return parts.join("\n");
  }
  return {
    applications,
    get latestEntries() {
      // Exposing the mutable array disables the pure-append shortcut until the
      // next verified persist() so arbitrary external element mutations cannot
      // bypass prefix identity verification.
      pureAppendSafe = false;
      return latestEntries;
    },
    set latestEntries(next) {
      latestEntries = next;
      latestHasMessage = next.some((entry) => entry.type === "message");
      resumedLength = 0;
      pureAppendLength = undefined;
      pureAppendSafe = false;
    },
    get entryCount() {
      return latestEntries.length;
    },
    appendEntries(added) {
      for (const entry of added) {
        latestEntries.push(entry);
        if (!latestHasMessage && entry.type === "message") latestHasMessage = true;
      }
    },
    persist,
    answerText,
    promote,
  };
}
