/**
 * The closed schema of every archived record kind (docs/process/ci-evidence.md).
 * The archive is public and append-only, so a field that no schema names, or
 * text that no collector writes, never enters it. A fault names the place in
 * the schema and never the unexpected field or its value.
 */
import {
  validCapture,
  validEscape,
  validProblems,
  type CollisionCapture,
  type EscapeObservation,
} from "./ci-observations";
import { checkReservationArchive, InvalidEvidence } from "./ci-coordination";
import { mergeRedMainArchives } from "./ci-red-main";
import { validateWorkEvent } from "./ci-throughput";
import type { ArchiveKind } from "./ci-archive";
import { CATEGORIES } from "./red-main/red-main";

type Test = (value: unknown) => boolean;
/** `text` marks an acquisition message, the only text that can be reduced. */
type Node =
  | Test
  | { fields: Record<string, Node> }
  | { each: Node }
  | { or: Node }
  | { opt: Node }
  | "text";

const text =
  (pattern: RegExp): Test =>
  (v) =>
    typeof v === "string" && pattern.test(v);
const among =
  (...values: unknown[]): Test =>
  (v) =>
    values.includes(v);
const flag = among(true, false);
const count: Test = (v) => Number.isSafeInteger(v) && Number(v) >= 0;
const id: Test = (v) => Number.isSafeInteger(v) && Number(v) > 0;
/** A report lists every expected attempt, so their number is bounded. */
const attempts: Test = (v) => id(v) && Number(v) <= 1000;
const amount: Test = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const sha = text(/^[a-f0-9]{40}$/);
const word = text(/^[a-z_]{1,40}$/);
const repo = text(/^[\w.-]{1,100}\/[\w.-]{1,100}$/);
const dataRef = text(/^refs\/heads\/[\w./-]{1,100}$/);
const time: Test = (v) =>
  typeof v === "string" &&
  /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?(?:Z|[+-]\d\d:\d\d)?)?$/.test(v) &&
  Number.isFinite(Date.parse(v));
/** Workflow, job, step and label names, and refs, are public repository text. They stay one bounded line. */
const name = text(/^[^\p{Cc}\p{Cf}\u2028\u2029]{1,300}$/u);
const refName = text(/^[^\s\p{Cc}\p{Cf}]{1,255}$/u);

const or = (node: Node): Node => ({ or: node });
/** A field that some records lack. Every other field is present, and a report reads it without asking. */
const opt = (node: Node): Node => ({ opt: node });
const each = (node: Node): Node => ({ each: node });
const fields = (named: Record<string, Node>): Node => ({ fields: named });
const base = { version: count, repository: repo };
const checkout = fields({ sha, tree: sha, parents: each(sha) });
const category = among(...CATEGORIES);

const SCHEMAS: Partial<Record<ArchiveKind, Node>> = {
  run: fields({
    ...base,
    collectedAt: time,
    run: fields({
      id,
      attempt: id,
      workflow: name,
      path: text(/^\.github\/workflows\/[\w.-]{1,100}\.ya?ml$/),
      event: word,
      head: sha,
      branch: opt(or(refName)),
      headRepository: opt(or(repo)),
      createdAt: time,
      startedAt: or(time),
      status: word,
      conclusion: or(word),
      prs: each(id),
      attribution: among(
        "run payload",
        "exact merged squash SHA",
        "unresolved exact squash lookup",
        "exact PR head SHA",
        "unique PR repository/branch (historical head not independently verified)",
      ),
    }),
    noJobs: opt(among(true)),
    jobs: each(
      fields({
        id,
        name,
        category: name,
        conclusion: or(word),
        labels: each(name),
        execution: among("observed", "excluded", "retained", "unobserved"),
        createdAt: opt(or(time)),
        startedAt: or(time),
        completedAt: or(time),
        seconds: or(amount),
        steps: each(fields({ number: count, name, conclusion: or(word), seconds: or(amount) })),
        resource: or(
          fields({
            category: name,
            shard: opt(name),
            checkout,
            elapsedSeconds: amount,
            phases: each(fields({ name, elapsedSeconds: amount, success: flag })),
            machine: fields({
              logicalCpus: amount,
              totalBytes: amount,
              activeCpuSeconds: amount,
              sampledPeakUsedBytes: amount,
            }),
          }),
        ),
        resourceProblem: or("text"),
      }),
    ),
    problems: each("text"),
    selection: opt(
      fields({
        selections: fields(
          Object.fromEntries(
            [
              "verify",
              "pack",
              "unit",
              "browser",
              "layout",
              "captures",
              "runtime",
              "runtime_host",
              "endurance",
            ].map((c) => [c, opt(among("true", "false"))]),
          ),
        ),
        retained: each(among("browser", "layout")),
      }),
    ),
    selectionProblem: opt("text"),
    context: opt(
      fields({
        cadence: among("draft", "feedback", "confirmation", "integrated", "exhaustive"),
        global: flag,
        head: sha,
      }),
    ),
    candidate: opt(fields({ head: sha, base: sha, checkout })),
    evidenceProblem: opt("text"),
  }),
  pull: fields({
    ...base,
    number: id,
    collectedAt: time,
    createdAt: time,
    mergedAt: or(time),
    closedAt: or(time),
    head: sha,
    merge: or(sha),
    baseBranch: refName,
    changedFiles: count,
    additions: count,
    deletions: count,
    timeline: each(
      fields({
        event: among(
          "ready_for_review",
          "convert_to_draft",
          "converted_to_draft",
          "reopened",
          "closed",
          "merged",
        ),
        at: time,
      }),
    ),
    problems: each("text"),
    mergeObject: opt(checkout),
    mergedByApp: opt(flag),
  }),
  coordinator: fields({
    ...base,
    collectedAt: time,
    run: id,
    attempt: id,
    createdAt: time,
    conclusion: or(word),
    cancelled: or(each(id)),
    problem: or("text"),
  }),
  // Reports accept a manifest without its optional parts and treat each one as unknown.
  collection: fields({
    ...base,
    version: opt(count),
    id: opt(text(/^[\w-]{1,100}$/)),
    collectedAt: opt(time),
    status: opt(among("collecting", "partial", "completed")),
    since: or(time),
    until: time,
    requestedRun: opt(or(text(/^[1-9]\d{0,15}$/))),
    expected: each(fields({ run: id, attempts })),
    resourcesRequested: opt(flag),
    observationProblems: opt(validProblems),
    errors: each(fields({ run: count, attempt: count, error: "text" })),
    requestBudget: opt(
      fields({
        limit: count,
        reserve: count,
        requests: count,
        remaining: or(Number.isSafeInteger),
        stopped: or("text"),
      }),
    ),
    seed: opt(
      or(
        fields({
          run: or(id),
          artifact: or(id),
          snapshots: count,
          pulls: count,
          coordinator: opt(count),
          error: or("text"),
        }),
      ),
    ),
  }),
  enrichment: fields({
    ...base,
    collectedAt: time,
    expectedPRs: each(id),
    errors: each(fields({ pr: count, problem: "text" })),
  }),
  reservations: fields({
    ...base,
    collectedAt: time,
    sourceRef: dataRef,
    sourceHead: or(sha),
    leases: each(
      fields({
        id: text(/^[a-f0-9]{32}$/),
        pr: id,
        head: sha,
        base: sha,
        acquired: amount,
        expires: amount,
        cap: amount,
        endedAt: or(amount),
        ending: among("release", "revoke", "expiry-inferred"),
        sources: each(sha),
      }),
    ),
    error: opt("text"),
  }),
  "red-main": fields({
    ...base,
    collectedAt: time,
    sourceRef: dataRef,
    sourceHead: or(sha),
    since: time,
    incidents: each(
      fields({
        run: id,
        opened: count,
        firstBad: sha,
        firstBadHistory: each(fields({ sha, at: count })),
        failures: each(
          fields({
            test: or(text(/^[\w./@:-]{1,300}$/)),
            category,
            reasons: each(text(/^[a-z0-9-]{1,60}$/)),
            run: id,
            sha,
            escalated: or(among("repeated-suspected-flake", "probe-reproduced")),
            priorSuspectRun: or(id),
          }),
        ),
        incident: or(id),
        fixes: each(id),
        expedited: each(fields({ pr: id, squash: sha, at: count })),
        reported: each(sha),
        cleared: or(fields({ at: count, run: or(id) })),
        sources: each(sha),
      }),
    ),
    flakes: each(
      fields({
        test: text(/^[\w./@:-]{1,300}$/),
        category,
        run: id,
        sha,
        at: count,
        probe: among("pending", "passed", "failed", "unavailable"),
        issue: or(id),
        sources: each(sha),
      }),
    ),
    error: opt("text"),
    coordinatorScope: opt(
      fields({
        intervals: each(fields({ since: time, until: time })),
        status: among("completed", "partial"),
        error: or("text"),
      }),
    ),
  }),
  source: fields({
    ...base,
    artifact: id,
    run: id,
    createdAt: time,
    sha256: text(/^[a-f0-9]{64}$/),
    records: count,
    refused: count,
  }),
};

/** Failures the collectors raise in their own words. Anything they relay is reduced to one of these. */
const MESSAGES = [
  "Ambiguous timing evidence",
  "Backwards or unavailable clock",
  "Conflicting archive identity",
  "Conflicting flake history",
  "Conflicting red-main history",
  "Coordination ref unavailable",
  "Coordinator job unavailable",
  "Coordinator run search cap reached; collect a narrower window",
  "Empty or invalid normalized seed inventory",
  "GitHub evidence unavailable",
  "Incomplete coordinator run pagination",
  "Incomplete job pagination",
  "Incomplete or changing run inventory; recollect the fixed interval",
  "Incomplete run pagination",
  "Invalid PR identity inventory",
  "Invalid PR lifecycle identity",
  "Invalid PR timeline",
  "Invalid candidate timing receipt",
  "Invalid coordinator cancellation line",
  "Invalid coordinator run identity",
  "Invalid coordinator run inventory",
  "Invalid immutable squash identity",
  "Invalid job inventory",
  "Invalid merge event",
  "Invalid merge event identity",
  "Invalid red-main audit",
  "Invalid red-main fix claim",
  "Invalid red-main history window",
  "Invalid red-main incident",
  "Invalid red-main record",
  "Invalid red-main source",
  "Invalid red-main suspect",
  "Invalid red-main suspect overflow",
  "Invalid resource receipt",
  "Invalid run inventory",
  "Invalid seed PR identity",
  "Invalid seed artifact inventory",
  "Invalid seed attempt identity",
  "Invalid seed coordinator identity",
  "Invalid seed run inventory",
  "Invalid selected-proof timing metadata",
  "Invalid timing context",
  "Invalid timing snapshot",
  "Invalid workflow/time interval",
  "Job identity mismatch",
  "No retained ci-timings seed artifact on the default branch; collecting without a seed",
  "PR archive belongs to another repository",
  "Red-main history exceeds the collection bound; collect a narrower window",
  "Red-main history unavailable",
  "Record refused by its schema",
  "Red-main ref unavailable",
  "Reservation ref unavailable",
  "Resource receipt missing or ambiguous",
  "Run attempt identity mismatch",
  "Run search cap cannot be split further",
  "Seed archive unavailable",
  "Seed contains a non-file observation",
  "Seed records refused",
  "Seed repository/version mismatch",
  "Selected-proof timing metadata missing or ambiguous",
  "Timing evidence head mismatch",
  "Unbounded red-main record",
];
const messages = new Set(MESSAGES);
const UNRECOGNIZED = "unrecognized failure";
const N = String.raw`\d{1,20}`;
const API_PATH = [
  `actions/runs/${N}(?:/attempts/${N}(?:/jobs)?|/artifacts)?`,
  `actions/jobs/${N}/logs`,
  `actions/artifacts(?:/${N}/zip)?`,
  String.raw`actions/workflows/[\w-]{1,60}\.yml/runs`,
  `pulls(?:/${N})?`,
  `issues/${N}/timeline`,
  `issues/comments/${N}`,
  `git/commits/[a-f0-9]{40}`,
  `commits/[a-f0-9]{40}/pulls`,
].join("|");
const QUERY = String.raw`(?:\?(?:(?:per_page|page|created|state|sort|direction|status|event|branch|name)=[\w.%:+-]{0,200}&?)+)?`;
const PATH = `(?:${API_PATH})${QUERY}`;
const PREFIX =
  /^(?:(?:Timeline|Squash identity|PR index|Squash attribution|PR attribution) unavailable: |(?:ci|contract)\.yml discovery unavailable: )?/;
const STOP = new RegExp(
  `^(?:TimingBudgetStop: )?(?:(?:request limit|quota reserve) ${N} reached before ${PATH}|quota response headers unavailable(?: at ${PATH})?|quota unavailable; no collection requests issued|GitHub rate limit response at ${PATH}; no retry|request stopped)$`,
);
const EVIDENCE = new RegExp(`^Error: GitHub evidence unavailable \\((${PATH})\\): ?([\\s\\S]*)$`);
/** Endings the archive already holds stay as they are, so another copy of the record still matches. */
const ENDING = new RegExp(
  String.raw`^(?:|no response|unexpected end of JSON input|gh: HTTP \d{3}|gh: Server Error \(HTTP \d{3}\)|Get "https://api\.github\.com/repos/[\w.-]{1,100}/[\w.-]{1,100}/${PATH}": dial tcp [\d.]{7,15}:443: i/o timeout)$`,
);

/** Whether a message is one the collectors write, or a form the archive already holds. */
function knownMessage(value: string): boolean {
  const rest = value.slice(PREFIX.exec(value)![0].length);
  return (
    rest === UNRECOGNIZED ||
    rest === "Completed attempt has no available jobs" ||
    /^[A-Z][a-z]+Error: unreadable response$/.test(rest) ||
    (rest.startsWith("Error: ") && messages.has(rest.slice(7))) ||
    STOP.test(rest) ||
    ENDING.test(EVIDENCE.exec(rest)?.[2] ?? "\0")
  );
}

/** Keeps the stage, API path and HTTP status of a failure, and drops all text relayed from elsewhere. */
export function reduceMessage(value: string): string {
  if (knownMessage(value)) return value;
  const prefix = PREFIX.exec(value)![0],
    rest = value.slice(prefix.length);
  const evidence = EVIDENCE.exec(rest);
  if (evidence) {
    const status = /\bHTTP (\d{3})\b/.exec(evidence[2]!)?.[1];
    return `${prefix}Error: GitHub evidence unavailable (${evidence[1]}): ${status ? `gh: HTTP ${status}` : "no response"}`;
  }
  if (rest.startsWith("TimingBudgetStop: ")) return `${prefix}TimingBudgetStop: request stopped`;
  const type = /^(Syntax|Type|Range)Error: /.exec(rest)?.[1];
  if (type) return `${prefix}${type}Error: unreadable response`;
  const own = MESSAGES.find(
    (m) => rest.startsWith(`Error: ${m}: `) || rest.startsWith(`Error: ${m} (`),
  );
  return prefix + (own ? `Error: ${own}` : UNRECOGNIZED);
}

/** Walks a value beside its schema. Reduces messages, and reports the first fault. */
function walk(node: Node, value: unknown, at: string): { value: unknown; fault: string | null } {
  const bad = { value, fault: `${at} is not in its expected form` };
  if (node === "text")
    return typeof value === "string" ? { value: reduceMessage(value), fault: null } : bad;
  if (typeof node === "function") return node(value) ? { value, fault: null } : bad;
  if ("opt" in node) return walk(node.opt, value, at);
  if ("or" in node) return value === null ? { value, fault: null } : walk(node.or, value, at);
  let fault: string | null = null;
  const visit = (child: Node, part: unknown, where: string) => {
    const result = walk(child, part, where);
    fault ??= result.fault;
    return result.value;
  };
  if ("each" in node) {
    if (!Array.isArray(value)) return bad;
    return { value: value.map((part) => visit(node.each, part, `${at}[]`)), fault };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return bad;
  const out: [string, unknown][] = [];
  for (const [key, part] of Object.entries(value)) {
    if (Object.hasOwn(node.fields, key))
      out.push([key, part === undefined ? part : visit(node.fields[key]!, part, `${at}.${key}`)]);
    else {
      fault ??= `${at} has an unlisted field`;
      out.push([key, part]);
    }
  }
  for (const [key, child] of Object.entries(node.fields))
    if (
      (value as Record<string, unknown>)[key] === undefined &&
      !(typeof child === "object" && "opt" in child)
    )
      fault ??= `${at}.${key} is missing`;
  return { value: Object.fromEntries(out), fault };
}

/**
 * What a report requires between the fields of one record. A record that breaks
 * a rule is refused alone; contradictions between records stay with the joins.
 */
const RULES: Partial<Record<ArchiveKind, (row: any) => void>> = {
  run(row) {
    if (row.noJobs && row.jobs.length) throw new InvalidEvidence("invalid empty job inventory");
    if (new Set(row.jobs.map((job: { id: number }) => job.id)).size !== row.jobs.length)
      throw new InvalidEvidence("run has a repeated job");
  },
  reservations: checkReservationArchive,
  "red-main": (row) => void mergeRedMainArchives([row]),
};
function ruleFault(kind: ArchiveKind, row: unknown): string | null {
  try {
    RULES[kind]?.(row);
    return null;
  } catch (error) {
    if (error instanceof InvalidEvidence) return error.message;
    throw error;
  }
}

/**
 * The record as it may be stored, with relayed text reduced and every other
 * value unchanged, and why it does not fit its kind's closed schema, or null.
 * A fault never repeats a field name or value from the record.
 */
export function fitRecord<T>(kind: ArchiveKind, input: T): { row: T; fault: string | null } {
  const schema = SCHEMAS[kind];
  if (schema) {
    const { value, fault } = walk(schema, input, kind);
    return { row: value as T, fault: fault ?? ruleFault(kind, value) };
  }
  if (kind === "collision")
    return {
      row: input,
      fault: validCapture(input as CollisionCapture) ? null : "invalid collision capture",
    };
  if (kind === "escape")
    return {
      row: input,
      fault: validEscape(input as EscapeObservation) ? null : "invalid escape observation",
    };
  try {
    validateWorkEvent(input);
    return { row: input, fault: null };
  } catch (error) {
    return { row: input, fault: String(error instanceof Error ? error.message : error) };
  }
}

/** Why a record cannot be stored exactly as it is, or null. */
export function recordFault(kind: ArchiveKind, value: unknown): string | null {
  const { row, fault } = fitRecord(kind, value);
  if (fault || row === value) return fault;
  return JSON.stringify(row) === JSON.stringify(value)
    ? null
    : `${kind} has a message no collector writes`;
}

/** The text of one normalized collector file. A record outside its schema is never written. */
export function recordText(kind: ArchiveKind, value: unknown): string {
  const { row, fault } = fitRecord(kind, value);
  if (fault) throw new Error(`Record refused by its schema: ${fault}`);
  return JSON.stringify(row, null, 2) + "\n";
}

/** Reads one normalized file for a report, refusing a record outside its schema. */
export async function readRecord(kind: ArchiveKind, path: string): Promise<any> {
  const { row, fault } = fitRecord(kind, await Bun.file(path).json());
  if (fault) throw new Error(`Invalid ${kind} record: ${fault}`);
  return row;
}
