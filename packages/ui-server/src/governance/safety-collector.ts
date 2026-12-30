/** Concrete turn-bound pre-delivery collector. All decisions remain restrictive. */
import { realpathSync } from "node:fs";
import { SAFETY_ADMISSION_REFUSALS, type BackendBridge } from "@schlessera/brain-ui-sdk/server";
import type { Database } from "bun:sqlite";
import {
  ingestionSignalIdentity,
  inputTaintSignals,
  outputTaintSignals,
  searchOutputComplete,
  searchOutputContext,
  type IngestionSignal,
} from "../activity/ingestion-taint.js";
import {
  checkpointGrepMatches,
  resolveGrepDirectory,
  resolveGrepNote,
  resolveHostGrepFile,
  viewFromCheckpoint,
  type GrepCheckpoint,
} from "../activity/checkpoint-grep.js";
import { hostToolName } from "../agent/host-tool-names.js";
import { createWorkerViewResolver, type WorkerStableView } from "../activity/worker-view.js";

import { isMarkedUntrusted } from "../files/untrusted-marks.js";
import { createCausalAdmissionSafety } from "./causal-admission.js";
import { occurrence } from "./occurrence.js";
import {
  acceptRecordReply,
  governanceWriteDb,
  readRecordingGap,
  type GovernanceWrites,
} from "./event-writes.js";
import {
  SafetyObligationLost,
  SafetyRecordingUnavailable,
  boundedCauseText,
  causeClass,
  safetyProjection,
  scopeOccurrenceIds,
  unresolvedOccurrenceSources,
} from "./safety-store.js";
import { safetyQueue } from "./safety-queue.js";
import { createTurnWrites, isLineSearchCall } from "./turn-write-hits.js";
import type { ReferenceTools } from "../brain/reference-tools.js";
import type { ReferenceInputAdmission } from "../brain/reference-read-trust.js";

const REFERENCE_READS = new Set(["reference_read", "mcp__brain-ui__reference_read"]);
/**
 * The host's own recorder for an immutable read's input (#3615): the read
 * service records the occurrence itself, after it knows the read's verified
 * provenance and before it returns a byte. Enabled per turn only where the
 * turn's reference access carries it; otherwise begin() records the input.
 */
export interface ReferenceInputRecorder {
  enable(): void;
  record(
    toolUseId: string,
    decide: (collectionRevision: string) => ReferenceInputAdmission | null,
  ): Promise<boolean>;
}
const referenceRecorders = new WeakMap<object, ReferenceInputRecorder>();
/** The reference input recorder of a collector this module created. */
export function referenceInputRecorder(collector: unknown): ReferenceInputRecorder | undefined {
  return collector && typeof collector === "object" ? referenceRecorders.get(collector) : undefined;
}

/** The host's own fixed refusal texts for a backend result report: kept verbatim, since they carry no backend value (#5100). */
const HOST_REFUSALS = new Set([
  "Malformed safety result",
  "Replayed pi worker RPC",
  "Pi worker sent a message after turn completion",
]);
/** The keys the host's own result-report schema declares (the Pi worker's rpc frame and its result input); a test holds them to that schema (#5103). */
export const HOST_REPORT_KEYS: ReadonlySet<string> = new Set([
  "type",
  "id",
  "method",
  "toolCallId",
  "toolName",
  "input",
  "output",
  "segments",
  "outputStatus",
  "failed",
  "complete",
  "exitCode",
  "stderr",
  "truncated",
]);
export function createSafetyCollector(
  db: Database,
  writes: GovernanceWrites,
  options: {
    turnId: string;
    bindingId: string;
    backendId: string;
    /** The backend's declared prefix; its names are read in host spelling (`hostToolName`). Absent: they already are. */
    bridgeToolPrefix?: string | null;
    sessionId: () => string | null;
    actor?: "interactive" | "voice";
    brainPath?: string;
    shellProxied: () => boolean;
    signal: AbortSignal;
    onReady?: () => void;
    stop?: (error: Error) => void;
    policyHash?: string | null;
    grepCheckpoint?: GrepCheckpoint;
    /** Immutable worker view for strict/restricted turns; absent for governed (live) turns (G2, G3). */
    workerView?: WorkerStableView;
    referenceReads?: Pick<ReferenceTools, "observeResult">;
  },
): NonNullable<BackendBridge["inputSafety"]> {
  // `admitted`: every input signal of its latest begin() is recorded, and the
  // call owes its result. A result for a call whose begin() failed partway
  // cannot be recorded faithfully. `owed`: its obligation is durable (#3812).
  // `refused`: the backend refused a call with this id, so nothing more for
  // that id is admitted or let run.
  type Operation = {
    generation: symbol;
    tool: string;
    inputHashes: Set<string>;
    inputs: unknown[];
    id: string;
    occurrences: string[];
    inputOccurrences: string[];
    resultStarted: boolean;
    done: boolean;
    admitted: boolean;
    inputsRecorded: boolean;
    signals: IngestionSignal[];
    outputHash?: string;
    cwd?: string;
    cwds: string[];
    cwdConflict: boolean;
    grepInput?: Readonly<Record<string, unknown>>;
    owed: boolean;
    refused: boolean;
    uncertain: boolean;
    searchContext?: ReturnType<typeof searchOutputContext>;
    /** An immutable read whose input the host records (#3615). */
    hostInput?: "awaiting" | "untrusted" | "trusted" | "demoted";
  };
  let hostReferenceInput = false;

  const viewResolver = options.workerView
    ? createWorkerViewResolver(options.workerView)
    : options.grepCheckpoint && options.brainPath
      ? createWorkerViewResolver(viewFromCheckpoint(options.brainPath, options.grepCheckpoint))
      : undefined;
  const brainAliases = (() => {
    const roots = new Set<string>();
    if (options.brainPath) {
      roots.add(options.brainPath);
      try {
        roots.add(realpathSync(options.brainPath));
      } catch {
        /* Logical brain path in fixture without an on-disk directory. */
      }
    }
    if (viewResolver?.brain) roots.add(viewResolver.brain);
    return [...roots];
  })();

  const operations = new Map<string, Operation>();
  // What this turn wrote, and the inputs it held each time (#6026).
  const turnWrites = createTurnWrites(brainAliases);
  /** Stands in for the held inputs of a write whose scope could not be read. */
  const UNREAD_SCOPE = "\u0000unread";
  const heldNow = () => {
    try {
      return scopeOccurrenceIds(db, options.turnId, options.sessionId());
    } catch {
      return [UNREAD_SCOPE];
    }
  };
  const observeTurnWrite = (id: string, tool: string, input: unknown, output: string) =>
    turnWrites.observe(id, tool, input, output, heldNow);
  /** One input per source of the still-unresolved inputs held when the shown documents were written. */
  const turnWriteSignals = (output: string): IngestionSignal[] => {
    const held = turnWrites.heldFor(output, heldNow);
    const sources = new Set<string>();
    if (held.includes(UNREAD_SCOPE)) sources.add("legacy_unknown");
    try {
      for (const row of unresolvedOccurrenceSources(
        db,
        held.filter((id) => id !== UNREAD_SCOPE),
      ))
        sources.add(row.source ?? "legacy_unknown");
    } catch {
      if (held.length) sources.add("legacy_unknown");
    }
    return [...sources].sort().map((source) => ({
      source: source as IngestionSignal["source"],
      detector: "tool_search_output",
      key: "turn_write",
    }));
  };
  // What the backend reported about each id: how many times the runtime asked
  // to admit a call under it, for each tool name it came under, and whether
  // the backend ever let one run. Kept in memory, apart from `operations` and
  // the obligation rows: an admission can be denied before any begin(), so
  // before any row exists (the reviewer's duplicate-id run), and only this
  // collector discharges this turn's obligations; a restart gaps every open
  // obligation whatever these say. Two tool names already make the id
  // unprovable, so a third is not kept.
  const views = new Map<
    string,
    {
      tool: string;
      root: import("@schlessera/brain-ui-sdk/server").AdmissionSafety;
      view: import("@schlessera/brain-ui-sdk/server").AdmissionSafety;
    }
  >();
  const calls = new Map<
    string,
    { tools: Map<string, number>; allowed: boolean; refused?: boolean }
  >();
  // In-process synchronous per-ID latch (#4514): updated synchronously on
  // entry of EVERY event under `toolUseId` (admitting, forAdmission, begin,
  // result, lost, refused, allowed, prepareDispatch, trackHook) so a loss,
  // queued result, or pending reference-read observation can never race behind
  // a non-delivery decision.
  type IdLatch = {
    names: Set<string>;
    begun: boolean;
    allowed: boolean;
    refused: boolean;
    denied: boolean;
    nonDenialRefused: boolean;
    resultSeen: boolean;
    lostSeen: boolean;
    contradicted: boolean;
    activeHooks: number;
    activeBegins: number;
  };
  const latches = new Map<string, IdLatch>();
  const pendingHooks = new Set<Promise<void>>();
  let turnLost = false;
  let pendingLosses = 0;
  let hookOverflow = false;
  const latchFor = (toolUseId: string, tool?: string) => {
    let latch = latches.get(toolUseId);
    if (!latch) {
      if (latches.size >= 2000) return undefined;
      latches.set(
        toolUseId,
        (latch = {
          names: new Set(),
          begun: false,
          allowed: false,
          refused: false,
          denied: false,
          nonDenialRefused: false,
          resultSeen: false,
          lostSeen: false,
          contradicted: false,
          activeHooks: 0,
          activeBegins: 0,
        }),
      );
    }
    if (tool && tool !== "unknown") {
      if (latch.names.size < 2) latch.names.add(tool);
      if (!latch.names.has(tool) || latch.names.size > 1) latch.contradicted = true;
    }
    return latch;
  };
  const trackPending = (toolUseId: string, kind: "hook" | "begin"): (() => void) => {
    const latch = latchFor(toolUseId);
    if (!latch || pendingHooks.size >= 2048) {
      hookOverflow = true;
      if (latch) latch.contradicted = true;
      return () => {};
    }
    if (kind === "hook") latch.activeHooks++;
    else latch.activeBegins++;
    let released = false;
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    pendingHooks.add(wait);
    return () => {
      if (released) return;
      released = true;
      if (kind === "hook") latch.activeHooks = Math.max(0, latch.activeHooks - 1);
      else latch.activeBegins = Math.max(0, latch.activeBegins - 1);
      pendingHooks.delete(wait);
      release();
    };
  };
  // A refusal can prove the call never ran only for an id admitted once,
  // under one tool name, and never allowed.
  const ambiguous = (call: { tools: Map<string, number> } | undefined) =>
    !!call && (call.tools.size > 1 || [...call.tools.values()].some((n) => n > 1));
  const once = (call: { tools: Map<string, number>; allowed: boolean } | undefined) =>
    !!call && !call.allowed && call.tools.size === 1 && [...call.tools.values()][0] === 1;
  // Every tool name observed under each id, from any hook, result or loss
  // report, nested calls included (#4513). Synchronous and memory-only: no
  // database access, no promise. History serves it live; the collection's
  // end writes it once. A fallback name (an empty or "unknown" tool name for
  // a report that lost its own) is no name; an id that can carry no entry
  // join is not tracked. Past 2000 ids or 8 reused ones, the whole turn is
  // unknown.
  const tracker = {
    names: new Map<string, string | null>(),
    reused: new Set<string>(),
    all: false,
    closed: false,
  };
  safetyQueue(db).attribution.set(options.turnId, tracker);
  const observeName = (toolUseId: string, tool: string | undefined) => {
    if (
      tracker.closed ||
      tracker.all ||
      !tool ||
      tool === "unknown" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(toolUseId)
    )
      return;
    const first = tracker.names.get(toolUseId);
    if (first === undefined) {
      if (tracker.names.size < 2000) tracker.names.set(toolUseId, tool);
      else tracker.all = true;
      return;
    }
    if (first === null || first === tool) return;
    tracker.names.set(toolUseId, null);
    if (tracker.reused.size < 8) tracker.reused.add(toolUseId);
    else tracker.all = true;
  };
  const operation = (tool: string): Operation => ({
    generation: Symbol(),
    tool,
    inputHashes: new Set<string>(),
    inputs: [],
    id: crypto.randomUUID(),
    occurrences: [],
    inputOccurrences: [],
    resultStarted: false,
    done: false,
    admitted: false,
    inputsRecorded: false,
    signals: [],
    cwds: [],
    cwdConflict: false,
    owed: false,
    refused: false,
    uncertain: false,
  });
  const observeCwd = (op: Operation, reported: string | undefined) => {
    if (!reported) return;
    if (!op.cwds.includes(reported) && op.cwds.length < 4) op.cwds.push(reported);
    if (op.cwd === undefined) op.cwd = reported;
    else if (op.cwd !== reported) op.cwdConflict = true;
  };
  const base = () => ({
    turnId: options.turnId,
    sessionId: options.sessionId(),
    actor: options.actor ?? ("interactive" as const),
    model: null,
    profile: null,
  });
  const marked = (path: string) => isMarkedUntrusted(db, path);
  const hash = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
  const observed = (
    toolUseId: string,
    detector: Parameters<typeof occurrence>[1],
    operationId: string,
  ) => {
    const item = occurrence(options.bindingId, detector, operationId, "open");
    if (/^[A-Za-z0-9_-]{1,128}$/.test(toolUseId)) item.entry = { kind: "tool", toolUseId };
    item.admission = { trusted: false, policyHash: options.policyHash ?? null, trustRevision: "0" };
    return item;
  };
  const assertLive = () => {
    if (options.signal.aborted) throw new Error("Safety input collection cancelled");
  };
  // `held`: the failure came from begin(), which the backend awaits before it
  // runs the tool. A refused reservation there, with a producer that did stop,
  // delivered nothing: only this turn is refused, its chat keeps no gap (#3812).
  // A result already exists when result() records it, and the runtime may keep
  // it in its own session (the Claude runtime replays it on resume), so every
  // failure there is a loss after delivery and the chat keeps a permanent gap.
  const fail = async (error: unknown, held = false) => {
    const failures = [error];
    try {
      options.stop?.(error instanceof Error ? error : new Error(String(error)));
    } catch (stop) {
      failures.push(stop);
    }
    if (
      held &&
      failures.length === 1 &&
      error instanceof SafetyRecordingUnavailable &&
      error.beforeDelivery
    )
      throw error;
    turnLost = true;
    try {
      await writes.safetyFail(options.turnId, error);
    } catch (notice) {
      throw new AggregateError(
        [...failures, notice],
        `Safety input refused: ${String(error)}; failure notice could not commit`,
      );
    }
    if (failures.length > 1)
      throw new AggregateError(failures, `Safety input refused: ${String(error)}`);
    throw error;
  };
  // A recorded result discharges an obligation, and so does a denial that
  // proves the call never ran (`refused`). A discharge that cannot commit
  // leaves it, and so its chat's gap when the collection ends.
  const discharge = async (op: Operation, neverDelivered?: readonly string[]) => {
    if (!op.owed) return;
    try {
      await writes.safetyDischarge(options.turnId, op.id, neverDelivered);
      op.owed = false;
    } catch {
      /* Still owed: the end gaps it. */
    }
  };
  const tails = new Map<string, Promise<unknown>>();
  let queued = 0;
  // Turn end waits for in-flight results and refusals to settle their obligations.

  const recording = (work: Promise<void>): Promise<void> => {
    const records = safetyQueue(db).recording;
    let mine = records.get(options.turnId);
    if (!mine) records.set(options.turnId, (mine = new Set()));
    const own = mine;
    own.add(work);
    void work
      .finally(() => {
        own.delete(work);
        if (!own.size && records.get(options.turnId) === own) records.delete(options.turnId);
      })
      .catch(() => {});
    return work;
  };
  const serial = <T>(
    id: string,
    work: () => Promise<T>,
    afterFailure = false,
    reject = fail,
  ): Promise<T> => {
    if (queued >= 256) return reject(new Error("Safety collection queue capacity exceeded"));
    queued++;
    // A result runs even after its call's begin() failed: that refusal must not
    // become the result's, which would skip both its record and its gap.
    const prior = tails.get(id) ?? Promise.resolve();
    const result = (afterFailure ? prior.catch(() => {}) : prior).then(work);
    tails.set(id, result);
    void result
      .finally(() => {
        queued--;
        if (tails.get(id) === result) tails.delete(id);
      })
      .catch(() => {});
    return result;
  };
  const rejectReadResult = async (toolUseId: string, tool: string, error: unknown) => {
    // Synchronously latch the ID and turn BEFORE awaiting observeResult so a
    // lost reference read waiting for its observation commit can never let a
    // denial settle non-delivery (#4514).
    turnLost = true;
    pendingLosses++;
    const latch = latchFor(toolUseId, tool);
    if (latch) {
      latch.lostSeen = true;
      latch.contradicted = true;
    }
    // Invalidating first also covers reports lost before result() and ensures
    // failure containment cannot stop the record's owner before this commits.
    const op = operations.get(toolUseId);
    if (op) op.uncertain = true;
    try {
      for (const name of new Set([tool, operations.get(toolUseId)?.tool]))
        if (name)
          await options.referenceReads?.observeResult(options.turnId, toolUseId, name, "", false);
    } catch (observation) {
      pendingLosses--;
      // The stored cause keeps the refusal first, then the observation's failure
      // (#5083), and a lost obligation keeps its class, so its cause stays pinned (#5085).
      const text = (value: unknown) => (value instanceof Error ? value.message : String(value));
      const message = `${text(error)}; reference result uncertainty could not commit (${text(observation)})`;
      return fail(
        error instanceof SafetyObligationLost
          ? Object.assign(new SafetyObligationLost(message), { errors: [error, observation] })
          : new AggregateError([error, observation], message),
      );
    }
    pendingLosses--;
    return fail(error);
  };
  /** A refused report's error by its allowlisted class, its schema paths and,
   * only when it is one of the host's own fixed texts, its message. Backend
   * values, such as a quoted rejected field or a writable `name`, are never
   * kept (#5085, #5091, #5100). */
  const refusedReport = (cause: unknown) => {
    const name = cause instanceof Error ? causeClass(cause) : "unreadable report";
    const issues = (cause as { issues?: unknown } | null)?.issues;
    // The message is read once, from an own data property, and that one value is checked and kept (#5103).
    const own =
      cause instanceof Error ? Object.getOwnPropertyDescriptor(cause, "message") : undefined;
    const message = own && "value" in own && typeof own.value === "string" ? own.value : undefined;
    if (!Array.isArray(issues))
      return message !== undefined && HOST_REFUSALS.has(message) ? `${name}: ${message}` : name;
    // A key the host's own report schema declares keeps its name; an array index its number; anything else is a value (#5103).
    const part = (segment: unknown) =>
      typeof segment === "number" && Number.isSafeInteger(segment)
        ? String(segment)
        : typeof segment === "string" && HOST_REPORT_KEYS.has(segment)
          ? segment
          : "*";
    const path = (issue: unknown) => {
      const parts = (issue as { path?: unknown } | null)?.path;
      return Array.isArray(parts) && parts.length ? parts.map(part).join(".") : "(report)";
    };
    return `${name} at ${[...new Set(issues.map(path))].slice(0, 16).join(", ")}`;
  };
  safetyQueue(db).nonDelivery.set(options.turnId, {
    pendingHooks,
    finalize(timedOut) {
      const liveRecording = safetyQueue(db).recording.get(options.turnId);
      if (
        timedOut ||
        turnLost ||
        hookOverflow ||
        pendingHooks.size > 0 ||
        (liveRecording?.size ?? 0) > 0
      )
        return { candidates: [], lost: pendingLosses > 0 };
      const candidates: { operationId: string; occurrences: string[] }[] = [];
      for (const [toolUseId, op] of operations) {
        if (
          op.owed ||
          op.admitted ||
          !op.inputsRecorded ||
          !op.refused ||
          op.done ||
          op.resultStarted ||
          op.uncertain ||
          op.inputHashes.size !== 1 ||
          op.occurrences.length === 0 ||
          op.signals.length !== op.occurrences.length ||
          !op.signals.every((s) => s.source === "web_fetch" && s.detector === "tool_web_input") ||
          tails.has(toolUseId)
        )
          continue;
        const call = calls.get(toolUseId);
        const latch = latches.get(toolUseId);
        if (
          !once(call) ||
          !call?.tools.has(op.tool) ||
          !latch ||
          !latch.denied ||
          latch.nonDenialRefused ||
          latch.allowed ||
          latch.resultSeen ||
          latch.lostSeen ||
          latch.contradicted ||
          latch.activeHooks > 0 ||
          latch.activeBegins > 0 ||
          latch.names.size !== 1 ||
          !latch.names.has(op.tool)
        )
          continue;
        candidates.push({ operationId: op.id, occurrences: [...op.occurrences] });
      }
      return { candidates, lost: pendingLosses > 0 };
    },
  });
  // Every method that takes a tool name translates it first (#1371).
  const named = (tool: string) => hostToolName(tool, options.bridgeToolPrefix);
  const collector: NonNullable<BackendBridge["inputSafety"]> = {
    forAdmission(toolUseId, tool, root) {
      tool = named(tool);
      observeName(toolUseId, tool);
      latchFor(toolUseId, tool);
      const cached = views.get(toolUseId);
      if (cached) {
        if (cached.tool !== tool || cached.root !== root)
          // The id under another tool name: this call's own state is invalid (#5711).
          throw new Error(SAFETY_ADMISSION_REFUSALS.call_invalid);
        return cached.view;
      }
      if (views.size >= 2000) throw new Error("Causal admission capacity exceeded");
      const view = createCausalAdmissionSafety(db, root, {
        turnId: options.turnId,
        sessionId: options.sessionId,
        writes,
        own: () => {
          const op = operations.get(toolUseId),
            call = calls.get(toolUseId),
            latch = latches.get(toolUseId);
          const unique = !call || (call.tools.size === 1 && call.tools.get(tool) === 1);
          const valid =
            unique &&
            call?.refused !== true &&
            latch?.refused !== true &&
            latch?.resultSeen !== true &&
            latch?.lostSeen !== true &&
            latch?.contradicted !== true &&
            (!op ||
              (op.tool === tool && !op.done && !op.resultStarted && !op.refused && !op.uncertain));
          return { valid, ids: valid && op ? op.inputOccurrences : [] };
        },
      });
      views.set(toolUseId, { tool, root, view });
      return view;
    },
    async ready(backend, version) {
      assertLive();
      await writes.safetyReady(options.turnId, backend, version);
      options.onReady?.();
    },
    async unavailable() {
      turnLost = true;
      return fail(new Error("Input collection is not qualified for this runtime configuration"));
    },
    // Every call begin() admits owes its result's record from the moment its
    // obligation is durable (#3812). Its recorded result discharges it, and so
    // does the one refusal that proves it never ran (`refused`); a rejected
    // begin() does not by itself, since the backend's denial that follows it
    // is that refusal. A begin() rejected before its obligation is durable
    // owes nothing: the backend awaits it before running the tool, and runs
    // nothing on rejection. The obligation is the host's own record, so it
    // holds whatever the runtime delivers: cancellation, abort, a result hook
    // the runtime skips, or process death all leave the gap.
    begin(toolUseId, tool, input, context) {
      tool = named(tool);
      observeName(toolUseId, tool);
      const latch = latchFor(toolUseId, tool);
      if (latch) {
        if (latch.refused || latch.resultSeen || latch.lostSeen || latch.allowed)
          latch.contradicted = true;
        latch.begun = true;
      }
      const current = operations.get(toolUseId);
      if (current) current.generation = Symbol();
      const finishBegin = trackPending(toolUseId, "begin");
      // A call that may write counts as writing anything until its result (#6026).
      turnWrites.begin(toolUseId, tool);
      return serial(toolUseId, async () => {
        assertLive();
        // Refused: the runtime never runs it, and refusing again is no failure.
        if (operations.get(toolUseId)?.refused || latches.get(toolUseId)?.refused)
          throw new Error("Safety operation was refused; the call does not run");
        try {
          const inputHash = hash(JSON.stringify(input)),
            previous = operations.get(toolUseId);
          if (previous && (previous.tool !== tool || previous.done))
            throw new Error("Safety operation identity already completed or changed tool");
          if (!previous && operations.size >= 2000)
            throw new Error("Safety tool operation capacity exceeded");
          const op = previous ?? operation(tool);
          // One result cannot identify which of several logical admissions ended.
          // Repeated hooks of one admission do not increase the runtime's count.
          const currentLatch = latches.get(toolUseId);
          if (
            ambiguous(calls.get(toolUseId)) ||
            currentLatch?.lostSeen ||
            currentLatch?.resultSeen ||
            currentLatch?.contradicted
          )
            op.uncertain = true;
          if (!op.inputHashes.has(inputHash)) {
            if (op.inputHashes.size >= 16)
              throw new Error("Safety input revision capacity exceeded");
            op.inputHashes.add(inputHash);
            op.inputs.push(input);
          }
          const hadCwd = op.cwd;
          const hadCwdConflict = op.cwdConflict;
          const prevCwdCount = op.cwds.length;
          observeCwd(op, context?.cwd);
          const cwdChanged =
            op.cwd !== hadCwd ||
            op.cwdConflict !== hadCwdConflict ||
            op.cwds.length !== prevCwdCount;
          op.admitted = false;
          op.inputsRecorded = false;
          operations.set(toolUseId, op);
          op.searchContext = searchOutputContext(tool, input, options.backendId);
          if (tool === "Grep" && options.backendId === "claude") op.grepInput = input;

          const effectiveCwd = op.cwdConflict ? undefined : op.cwd;
          const pendingIdentities = new Set(op.signals.map(ingestionSignalIdentity));
          const newBeginSignals: Array<{
            signal: IngestionSignal;
            item: ReturnType<typeof observed>;
          }> = [];
          for (const savedInput of cwdChanged ? op.inputs : [input]) {
            for (const signal of inputTaintSignals(
              tool,
              savedInput,
              options.brainPath,
              marked,
              options.shellProxied(),
              effectiveCwd,
              {
                brainAliases,
                cwdConflict: op.cwdConflict,
                conflictCwds: op.cwdConflict ? op.cwds : undefined,
              },
            )) {
              const sigId = ingestionSignalIdentity(signal);
              if (pendingIdentities.has(sigId)) continue;
              // The read service records this input with its verified
              // provenance before returning a byte (#3615).
              if (
                hostReferenceInput &&
                REFERENCE_READS.has(tool) &&
                signal.key === "managed_reference"
              ) {
                op.hostInput ??= "awaiting";
                continue;
              }
              pendingIdentities.add(sigId);
              const item = observed(toolUseId, signal.detector, op.id);
              op.inputOccurrences.push(item.id);
              newBeginSignals.push({ signal, item });
            }
          }
          const canBatchTaint =
            writes.recordBatch !== undefined && governanceWriteDb(writes, ["firstTaint"]) === db;
          const canBatchOblige =
            canBatchTaint && governanceWriteDb(writes, ["firstTaint", "safetyOblige"]) === db;
          if (newBeginSignals.length > 0 && canBatchTaint) {
            const eventBase = base();
            const batch = await writes.recordBatch!(
              newBeginSignals.map(({ signal, item }) => ({
                ...eventBase,
                kind: "taint" as const,
                payload: { source: signal.source, tool, detail: null, occurrence: item },
              })),
              {
                beforeDelivery: true,
                ...(canBatchOblige && !op.owed
                  ? { oblige: { turnId: options.turnId, obligationId: op.id, toolUseId, tool } }
                  : {}),
              },
            );
            if (!Array.isArray(batch?.results) || batch.results.length !== newBeginSignals.length)
              throw new Error("Malformed recording acknowledgment");
            const gapped = readRecordingGap(db, options.turnId) === true;
            for (const res of batch.results) acceptRecordReply(res, { gapped });
            for (const { signal, item } of newBeginSignals) {
              op.occurrences.push(item.id);
              op.signals.push(signal);
            }
            op.inputsRecorded = true;
            if (batch.obliged) op.owed = true;
            else if (batch.obligationError) throw batch.obligationError;
          } else {
            for (const { signal, item } of newBeginSignals) {
              await writes.firstTaint(
                {
                  ...base(),
                  kind: "taint",
                  payload: { source: signal.source, tool, detail: null, occurrence: item },
                },
                { beforeDelivery: true },
              );
              op.occurrences.push(item.id);
              op.signals.push(signal);
            }
            op.inputsRecorded = true;
          }
          if (!op.owed) {
            await writes.safetyOblige(options.turnId, op.id, toolUseId, tool);
            op.owed = true;
          }
          op.admitted = true;
          assertLive();
        } catch (error) {
          return fail(error, true);
        }
      }).finally(finishBegin);
    },
    // A result already exists when it reaches the host, and the runtime may keep
    // it in its session. So nothing between the tool running and its record
    // may skip both: a stopped turn still records it (stopping refuses new
    // tools, never a record; the turn's end waits for a record under way),
    // and any failure leaves its chat a permanent gap.
    result(toolUseId, tool, output, finalized, segments, outputStatus, context) {
      tool = named(tool);
      observeName(toolUseId, tool);
      const latch = latchFor(toolUseId, tool);
      if (latch) {
        latch.resultSeen = true;
        latch.contradicted = true;
      }
      const started = operations.get(toolUseId);
      if (started) started.resultStarted = true;
      const reject = (error: unknown) => rejectReadResult(toolUseId, tool, error);
      return recording(
        serial(
          toolUseId,
          async () => {
            try {
              if (segments && segments.length > 256)
                throw new Error("Safety result segment capacity exceeded");
              const op = operations.get(toolUseId);
              if (!op || op.tool !== tool || !op.admitted)
                throw new Error("Safety result has no admitted operation");
              const outputHash = hash(
                JSON.stringify([
                  output,
                  finalized,
                  segments ?? null,
                  outputStatus === undefined
                    ? null
                    : Object.fromEntries(
                        Object.entries(outputStatus).sort(([a], [b]) =>
                          a < b ? -1 : a > b ? 1 : 0,
                        ),
                      ),
                  context?.cwd ?? null,
                ]),
              );
              const conflicting = op.done && op.outputHash !== outputHash;
              if (op.done && !conflicting) return;
              if (conflicting) {
                op.uncertain = true;
                if (!op.owed) {
                  await writes.safetyOblige(options.turnId, op.id, toolUseId, tool);
                  op.owed = true;
                }
              }
              const eventBase = base();
              type PendingResultTaint = {
                input: import("./events.js").GovernanceEventInput<"taint">;
                occurrenceId: string;
                signal?: IngestionSignal;
                hostInputNext?: Operation["hostInput"];
              };
              const pendingResultTaints: PendingResultTaint[] = [];
              // Each separately delivered external result segment has its own exposure.
              const segmentSignals = op.signals.filter((signal) =>
                [
                  "compute_input",
                  "external_mcp_input",
                  "attachment_input",
                  "tool_web_input",
                ].includes(signal.detector),
              );
              for (const _segment of (segments ?? []).slice(1)) {
                for (const signal of segmentSignals) {
                  const item = observed(toolUseId, signal.detector, op.id);
                  pendingResultTaints.push({
                    input: {
                      ...eventBase,
                      kind: "taint",
                      payload: { source: signal.source, tool, detail: null, occurrence: item },
                    },
                    occurrenceId: item.id,
                  });
                }
              }
              // A read the host never recorded (it refused, or failed before
              // returning) is still workspace input: never a missing occurrence.
              let nextHostInput: Operation["hostInput"] = op.hostInput;
              if (nextHostInput === "awaiting") {
                const item = observed(toolUseId, "tool_file_input", op.id);
                pendingResultTaints.push({
                  input: {
                    ...eventBase,
                    kind: "taint",
                    payload: {
                      source: "workspace_read",
                      tool,
                      detail: null,
                      occurrence: item,
                    },
                  },
                  occurrenceId: item.id,
                  hostInputNext: "untrusted",
                });
                nextHostInput = "untrusted";
              }
              // Record output independently, before the backend releases it to the
              // model. Its bytes already exist, so a refusal here is never "before delivery".
              const outputComplete = searchOutputComplete(
                output,
                outputStatus,
                tool === "grep" && options.backendId === "pi",
              );
              const call = calls.get(toolUseId);
              const hadCwd = op.cwd;
              const hadCwdConflict = op.cwdConflict;
              const prevCwdCount = op.cwds.length;
              observeCwd(op, context?.cwd);
              const effectiveCwd = op.cwdConflict ? undefined : op.cwd;
              if (
                op.cwd !== hadCwd ||
                op.cwdConflict !== hadCwdConflict ||
                op.cwds.length !== prevCwdCount
              ) {
                const knownIdentities = new Set(op.signals.map(ingestionSignalIdentity));
                for (const savedInput of op.inputs) {
                  for (const signal of inputTaintSignals(
                    tool,
                    savedInput,
                    options.brainPath,
                    marked,
                    options.shellProxied(),
                    effectiveCwd,
                    {
                      brainAliases,
                      cwdConflict: op.cwdConflict,
                      conflictCwds: op.cwdConflict ? op.cwds : undefined,
                    },
                  )) {
                    const sigId = ingestionSignalIdentity(signal);
                    if (
                      knownIdentities.has(sigId) ||
                      (nextHostInput !== undefined && signal.key === "managed_reference")
                    )
                      continue;
                    knownIdentities.add(sigId);
                    const item = observed(toolUseId, signal.detector, op.id);
                    pendingResultTaints.push({
                      input: {
                        ...eventBase,
                        kind: "taint",
                        payload: { source: signal.source, tool, detail: null, occurrence: item },
                      },
                      occurrenceId: item.id,
                      signal,
                    });
                  }
                }
              }
              const singleCall =
                !op.uncertain &&
                !op.refused &&
                !op.cwdConflict &&
                call?.tools.size === 1 &&
                call.tools.get(tool) === 1 &&
                op.inputHashes.size === 1;
              const resolvedNote =
                tool === "Grep" &&
                options.backendId === "claude" &&
                singleCall &&
                viewResolver &&
                op.grepInput
                  ? resolveGrepNote(op.grepInput, viewResolver, effectiveCwd)
                  : undefined;
              const directoryVerified = Boolean(
                tool === "Grep" &&
                options.backendId === "claude" &&
                singleCall &&
                viewResolver &&
                op.searchContext?.explicitPath &&
                typeof op.grepInput?.path === "string" &&
                resolveGrepDirectory(op.grepInput.path, viewResolver, effectiveCwd),
              );
              // Without a worker view, the host itself proves a named file (#6024).
              const hostFile =
                tool === "Grep" &&
                options.backendId === "claude" &&
                singleCall &&
                !viewResolver &&
                op.grepInput
                  ? resolveHostGrepFile(op.grepInput, brainAliases, effectiveCwd)
                  : undefined;
              const verified =
                resolvedNote !== undefined &&
                outputComplete !== false &&
                finalized &&
                !segments &&
                call?.tools.size === 1 &&
                call.tools.get(tool) === 1 &&
                !marked(resolvedNote.note) &&
                checkpointGrepMatches(resolvedNote.hostPath, resolvedNote.note, output);
              // The checkpoint proves these are lines of note content, including any
              // path-like text in a numbered context line.
              const signals = verified
                ? []
                : outputTaintSignals(tool, output, options.brainPath, marked, {
                    ...op.searchContext,
                    outputComplete,
                    cwd: effectiveCwd,
                    cwdConflict: op.cwdConflict,
                    conflictCwds: op.cwdConflict ? op.cwds : undefined,
                    brainAliases,
                    directoryVerified,
                    ...(singleCall && viewResolver
                      ? {
                          resolvePath: (candidate: string) =>
                            viewResolver.resolve(candidate, effectiveCwd),
                        }
                      : {}),
                    unverifiedNote: Boolean(resolvedNote),
                    ...(hostFile ? { singleFile: hostFile } : {}),
                  });
              // A grep or semantic-grep hit in a document this turn wrote carries the
              // review state of the inputs held when it wrote it (#6026).
              if (isLineSearchCall(tool, op.inputs.at(-1)))
                signals.push(...turnWriteSignals(output));
              for (const signal of signals) {
                const item = observed(toolUseId, signal.detector, op.id);
                pendingResultTaints.push({
                  input: {
                    ...eventBase,
                    kind: "taint",
                    payload: { source: signal.source, tool, detail: null, occurrence: item },
                  },
                  occurrenceId: item.id,
                });
              }
              await options.referenceReads?.observeResult(
                options.turnId,
                toolUseId,
                tool,
                output,
                finalized && !op.uncertain && outputComplete !== false,
                segments,
              );
              // Trust admitted the prepared bytes. A result that is not exactly
              // them (changed, mixed, unfinished, or contradicted by a later
              // report) is new, untrusted input (#3615).
              if (nextHostInput === "trusted") {
                const delivery = db
                  .query("SELECT delivery FROM reference_reads WHERE turn_id=? AND tool_call_id=?")
                  .get(options.turnId, toolUseId) as {
                  delivery: string;
                } | null;
                if (delivery?.delivery !== "observed") {
                  const item = observed(toolUseId, "tool_file_input", op.id);
                  pendingResultTaints.push({
                    input: {
                      ...eventBase,
                      kind: "taint",
                      payload: {
                        source: "workspace_read",
                        tool,
                        detail: null,
                        occurrence: item,
                      },
                    },
                    occurrenceId: item.id,
                    hostInputNext: "demoted",
                  });
                  nextHostInput = "demoted";
                }
              }
              const state: "finalized" | "interrupted_unknown" =
                finalized && !op.uncertain && !["Bash", "bash"].includes(tool)
                  ? "finalized"
                  : "interrupted_unknown";
              const allOccurrences = [
                ...op.occurrences,
                ...pendingResultTaints.map((entry) => entry.occurrenceId),
              ];
              // A conflicting, repeated or already-uncertain delivery may conflict
              // with an earlier taint_exposure row; keep sequential firstTaint
              // commits so newly discovered untrusted occurrences land before any
              // conflicting exposure retry throws.
              const canBatchResult =
                !conflicting &&
                !op.done &&
                !op.uncertain &&
                writes.recordBatch !== undefined &&
                governanceWriteDb(writes, ["firstTaint", "record"]) === db;
              if (canBatchResult && (pendingResultTaints.length > 0 || allOccurrences.length > 0)) {
                const batchInputs: import("./events.js").GovernanceEventInput<
                  "taint" | "taint_exposure"
                >[] = [
                  ...pendingResultTaints.map((entry) => entry.input),
                  ...allOccurrences.map((id) => ({
                    ...eventBase,
                    kind: "taint_exposure" as const,
                    dedupeKey: id,
                    payload: { occurrenceId: id, state },
                  })),
                ];
                const shouldDischarge = op.owed && !op.uncertain;
                let batch: Awaited<ReturnType<NonNullable<typeof writes.recordBatch>>>;
                try {
                  batch = await writes.recordBatch!(
                    batchInputs,
                    shouldDischarge ? { discharge: op.id } : undefined,
                  );
                  if (!Array.isArray(batch?.results) || batch.results.length !== batchInputs.length)
                    throw new Error("Malformed recording acknowledgment");
                  const gapped = readRecordingGap(db, options.turnId) === true;
                  for (const stored of batch.results) acceptRecordReply(stored, { gapped });
                } catch (error) {
                  // The worker commits this batch's discharge with it, so any outcome
                  // short of a valid acknowledgment, a rejection after the commit
                  // included, leaves the obligation unknown: open it again (idempotent)
                  // so the end still gaps this result (#5077).
                  if (shouldDischarge)
                    await writes
                      .safetyOblige(options.turnId, op.id, toolUseId, tool)
                      .catch((reopen) => {
                        const text = (value: unknown, limit: number) =>
                          boundedCauseText(value, limit);
                        throw new SafetyObligationLost(
                          `Safety result obligation could not be reopened (${text(reopen, 160)}) after its record was not acknowledged (${text(error, 160)})`,
                        );
                      });
                  throw error;
                }
                for (const entry of pendingResultTaints) {
                  op.occurrences.push(entry.occurrenceId);
                  if (entry.signal) op.signals.push(entry.signal);
                  if (entry.hostInputNext) op.hostInput = entry.hostInputNext;
                }
                if (shouldDischarge && batch.discharged) op.owed = false;
              } else {
                for (const entry of pendingResultTaints) {
                  await writes.firstTaint(entry.input);
                  op.occurrences.push(entry.occurrenceId);
                  if (entry.signal) op.signals.push(entry.signal);
                  if (entry.hostInputNext) op.hostInput = entry.hostInputNext;
                }
                // The last exposure commits with the call's discharge, in one
                // transaction: no end and no restart can find the record durable and
                // the call still owed between them, and gap a recorded result.
                for (const [index, id] of op.occurrences.entries()) {
                  const last = index === op.occurrences.length - 1 && op.owed && !op.uncertain;
                  let stored: Awaited<ReturnType<typeof writes.record>>;
                  try {
                    stored = await writes.record(
                      {
                        ...eventBase,
                        kind: "taint_exposure",
                        dedupeKey: id,
                        payload: { occurrenceId: id, state },
                      },
                      last ? { discharge: op.id } : undefined,
                    );
                    acceptRecordReply(stored, {
                      gapped: readRecordingGap(db, options.turnId) === true,
                    });
                  } catch (error) {
                    if (last)
                      await writes
                        .safetyOblige(options.turnId, op.id, toolUseId, tool)
                        .catch((reopen) => {
                          const text = (value: unknown, limit: number) =>
                            boundedCauseText(value, limit);
                          throw new SafetyObligationLost(
                            `Safety result obligation could not be reopened (${text(reopen, 160)}) after its record was not acknowledged (${text(error, 160)})`,
                          );
                        });
                    throw error;
                  }
                  if (last && stored.discharged === true) op.owed = false;
                }
              }
              observeTurnWrite(toolUseId, tool, op.inputs.at(-1), output);
              op.done = true;
              op.outputHash = outputHash;
              if (conflicting) throw new Error("Conflicting safety result delivery");
              // A result with nothing to record is recorded by its discharge alone. A
              // discharge that cannot commit stays owed, which only gaps the chat; it
              // is no loss of this record.
              if (!op.uncertain) await discharge(op);
            } catch (error) {
              return reject(error);
            }
          },
          true,
          reject,
        ),
      );
    },
    trackHook(toolUseId) {
      return trackPending(toolUseId, "hook");
    },
    // The runtime asks to admit one call under this id, for this tool. Counted
    // at once, not queued: a refusal already queued for the id then sees the
    // new admission and proves nothing. An id the collector cannot track keeps
    // no count, so no refusal discharges it.
    admitting(toolUseId, toolName = "") {
      toolName = named(toolName);
      observeName(toolUseId, toolName);
      const latch = latchFor(toolUseId, toolName || undefined);
      let call = calls.get(toolUseId);
      if (!call) {
        if (calls.size >= 2000) return;
        calls.set(toolUseId, (call = { tools: new Map(), allowed: false }));
      }
      if (call.tools.has(toolName) || call.tools.size < 2)
        call.tools.set(toolName, (call.tools.get(toolName) ?? 0) + 1);
      if (latch && ambiguous(call)) latch.contradicted = true;
      const existing = operations.get(toolUseId);
      if (existing && ambiguous(call)) existing.uncertain = true;
    },
    // The backend refused a call with this id; a later begin() or allow for the
    // id is refused too, so a parallel hook or request cannot reopen it. The
    // refusal proves the call never ran, and discharges its obligation, only
    // when it is the backend's own denial (`denied`: a Claude permission
    // callback or PreToolUse hook deny, a Pi permission deny or gate block), of
    // the only admission ever made under the id, under its only tool name, and
    // the backend never let a call under it run. Anything else proves nothing
    // and leaves the obligation to its recorded result: a second admission of
    // the id, under the same tool or another (the Claude runtime admits two
    // calls under one id), an allow followed by a refusal, a rejected request
    // (a stopped turn, a replay). Never rejects.
    refused(toolUseId, denied = false) {
      const l = latchFor(toolUseId);
      if (l) {
        l.refused = true;
        if (denied) l.denied = true;
        else {
          l.nonDenialRefused = true;
          l.contradicted = true;
        }
      }
      const current = operations.get(toolUseId);
      if (current) {
        current.refused = true;
        current.generation = Symbol();
      }
      const call = calls.get(toolUseId);
      if (call) call.refused = true;
      return recording(
        serial(
          toolUseId,
          async () => {
            const op = operations.get(toolUseId);
            const latch = latches.get(toolUseId);
            const proves =
              denied &&
              once(calls.get(toolUseId)) &&
              !!latch &&
              !latch.allowed &&
              !latch.resultSeen &&
              !latch.lostSeen &&
              !latch.nonDenialRefused &&
              !latch.contradicted;
            if (!op) {
              if (operations.size < 2000)
                operations.set(toolUseId, { ...operation(""), refused: true });
              return;
            }
            op.refused = true;
            if (proves && !op.done && !op.resultStarted && !op.uncertain) {
              turnWrites.settle(toolUseId);
              const sameFetch =
                !turnLost &&
                calls.get(toolUseId)?.tools.has(op.tool) &&
                latch.names.size === 1 &&
                latch.names.has(op.tool) &&
                op.inputHashes.size === 1 &&
                op.admitted &&
                op.signals.length > 0 &&
                op.signals.length === op.occurrences.length &&
                op.signals.every(
                  (s) => s.source === "web_fetch" && s.detector === "tool_web_input",
                );
              await discharge(op, sameFetch ? op.occurrences : undefined);
            }
          },
          true,
        ).catch(() => {}),
      );
    },
    // The backend's last check before it lets this call run, noted so that no
    // later refusal under the id proves the call never ran. A call whose id
    // was refused, or whose latest begin() did not complete, must not run: the
    // backend refuses it instead, and hands out nothing the call could use
    // until this resolves.
    allowed(toolUseId, validate) {
      return serial(
        toolUseId,
        async () => {
          const op = operations.get(toolUseId);
          if (
            latches.get(toolUseId)?.refused ||
            calls.get(toolUseId)?.refused ||
            (op && (op.refused || !op.admitted))
          )
            throw new Error("Safety operation was refused or not admitted; the call does not run");
          const refusal = validate?.();
          if (refusal) throw new Error(refusal);
          const call = calls.get(toolUseId);
          if (call) call.allowed = true;
          else if (calls.size < 2000) calls.set(toolUseId, { tools: new Map(), allowed: true });
          else throw new Error("Safety allowance capacity exceeded; the call does not run");
          const latch = latchFor(toolUseId);
          if (latch) {
            latch.allowed = true;
          }
        },
        true,
      );
    },
    prepareDispatch(toolUseId) {
      const prepared = operations.get(toolUseId),
        generation = prepared?.generation;
      let admission = calls.get(toolUseId);
      if (!admission) {
        if (calls.size >= 2000)
          return Promise.reject(new Error("Safety allowance capacity exceeded"));
        calls.set(toolUseId, (admission = { tools: new Map(), allowed: false }));
      }
      const permit = admission;
      return serial(
        toolUseId,
        async () => {
          if (
            latches.get(toolUseId)?.refused ||
            permit.refused ||
            (prepared && (prepared.refused || !prepared.admitted))
          )
            throw new Error("Safety operation was refused or not admitted");
          let consumed = false,
            dispatched = false;
          return {
            commit(validate?: import("@schlessera/brain-ui-sdk/server").InputSafetyAdmissionCheck) {
              if (consumed) throw new Error("Dispatch ticket already consumed");
              consumed = true;
              const op = operations.get(toolUseId);
              const latch = latches.get(toolUseId);
              if (
                options.signal.aborted ||
                permit.refused ||
                latch?.refused ||
                latch?.resultSeen ||
                latch?.lostSeen ||
                calls.get(toolUseId) !== permit ||
                op !== prepared ||
                op?.generation !== generation ||
                (op && (op.refused || !op.admitted || op.done || op.resultStarted))
              )
                throw new Error("Dispatch ticket is no longer current");
              const refusal = validate?.();
              if (refusal) throw new Error(refusal);
              const call = calls.get(toolUseId);
              if (call) call.allowed = true;
              else if (calls.size < 2000) calls.set(toolUseId, { tools: new Map(), allowed: true });
              else throw new Error("Safety allowance capacity exceeded");
              const committedLatch = latchFor(toolUseId);
              if (committedLatch) {
                committedLatch.allowed = true;
              }
              dispatched = true;
            },
            async cancel() {
              if (dispatched) return;
              consumed = true;
              await collector.refused?.(toolUseId, true);
            },
          };
        },
        true,
      );
    },
    // A result the backend could not hand over (a refused or malformed report):
    // its chat keeps a permanent gap. Resolves once that gap is durable.
    lost(toolUseId, tool, cause) {
      tool = named(tool);
      observeName(toolUseId, tool);
      turnLost = true;
      const latch = latchFor(toolUseId, tool);
      if (latch) {
        latch.lostSeen = true;
        latch.contradicted = true;
      }
      const op = operations.get(toolUseId);
      if (op) op.uncertain = true;
      return recording(
        (async () => {
          // The report's own fields are unchecked: the stored cause names fields
          // only, never their values (#5085).
          const loss = new Error(
            `Safety result was not recorded: the backend's report was refused (${refusedReport(cause)})`,
          );
          try {
            await rejectReadResult(toolUseId, tool, loss);
          } catch (error) {
            if (error !== loss) throw error;
          }
        })(),
      );
    },
  };
  referenceRecorders.set(collector, {
    enable() {
      hostReferenceInput = true;
    },
    record(toolUseId, decide) {
      return serial(
        toolUseId,
        async () => {
          assertLive();
          const op = operations.get(toolUseId);
          if (
            !op ||
            !REFERENCE_READS.has(op.tool) ||
            op.hostInput !== "awaiting" ||
            !op.admitted ||
            op.done ||
            op.resultStarted ||
            op.refused
          )
            throw new Error("Reference input has no admitted read awaiting its record");
          // A call whose identity is already uncertain trusts nothing.
          const decided = op.uncertain
            ? null
            : decide(safetyProjection(db, options.turnId, options.sessionId()).evidenceRevision);
          const item = observed(toolUseId, "tool_file_input", op.id);
          if (decided) {
            item.provenance = decided.provenance;
            if (decided.admission) item.admission = decided.admission;
          }
          await writes.firstTaint(
            {
              ...base(),
              kind: "taint",
              payload: {
                source: "workspace_read",
                tool: op.tool,
                detail: null,
                occurrence: item,
              },
            },
            { beforeDelivery: true },
          );
          op.inputOccurrences.push(item.id);
          op.occurrences.push(item.id);
          const trusted = !!decided?.admission;
          op.hostInput = trusted ? "trusted" : "untrusted";
          return trusted;
        },
        false,
        (error) => Promise.reject(error),
      );
    },
  });
  return collector;
}
