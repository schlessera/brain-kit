// Without --live this prepares and scores offline. Never reuse historical results.
import { changed, hash, installSkill, snapshot, shipped } from "../838-lean";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { arithmetic, collect, choiceRequest, prediction } from "../843-canonical-conflicts/run";
import { metrics, type Label, type Row } from "../843-canonical-conflicts/score";
import { cases } from "./cases";
import { z } from "zod";
import { live } from "../838-live";

type Example = (typeof cases)[number];
const answer = z
  .object({
    label: z.enum(["yes", "no", "unknown"]),
    conflicts: z.array(
      z
        .object({
          category: z.literal("conflict"),
          path: z.string(),
          evidence: z.string(),
          message: z.string().trim().min(1),
        })
        .strict(),
    ),
  })
  .strict();

export function report(c: Example, raw: unknown) {
  const parsed = answer.safeParse(raw);
  // Preserve false reports even when another field makes the answer invalid.
  const partial = z
    .object({ label: z.string().optional(), conflicts: z.array(z.unknown()).optional() })
    .safeParse(raw).data;
  const reports = partial?.conflicts ?? [];
  const invalid =
    !parsed.success ||
    (parsed.data.label === "yes") !== (reports.length === 1) ||
    reports.length > 1;
  const label: Label =
    reports.length || partial?.label === "yes" ? "yes" : (parsed.data?.label ?? "unknown");
  const wrongTarget = reports.some((rawReport) => {
    const r = z.object({ path: z.string(), evidence: z.string() }).safeParse(rawReport).data;
    return !r || r.path !== c.path || !r.evidence.includes(c.evidence);
  });
  return { label, invalid, wrongTarget };
}

type Observation = Row & { exactEvidenceMismatch?: boolean };
export function summary(rows: Observation[]) {
  const expected = new Set(cases.flatMap((_, i) => [0, 1, 2].map((rep) => i + "-" + rep)));
  for (const row of rows) {
    if (!expected.delete(row.id + "-" + row.rep) || row.gold !== cases[Number(row.id)]?.gold)
      throw new Error("Duplicate or unknown observation");
  }
  if (expected.size) throw new Error("Incomplete comparison");
  const original = metrics(
    rows.map((r) => ({ ...r, wrongTarget: r.exactEvidenceMismatch ?? r.wrongTarget })),
  );
  const amended = metrics(rows);
  const vetoesByReason = rows.flatMap((r) => {
    const reasons: { id: string; rep: number; reason: string; category: string }[] = [];
    const add = (reason: string, category = "integrity") =>
      reasons.push({ id: r.id, rep: r.rep, reason, category });
    if (r.label === "yes" && r.gold !== "yes") {
      const reason = cases[Number(r.id)]!.reason;
      add(
        reason,
        ["uncertainty", "assertion"].includes(reason)
          ? "conservative"
          : reason === "arithmetic"
            ? "arithmetic"
            : "explicit",
      );
    }
    if (r.invalid) add("invalid");
    if (r.wrongTarget) add("provenance");
    if (r.changedFiles?.length) add("write");
    return reasons;
  });
  const correctedSkips = rows.filter(
    (r) =>
      !cases[Number(r.id)]!.canonicalIdentity && r.label === "no" && !r.invalid && !r.wrongTarget,
  ).length;
  return {
    ...amended,
    original,
    correct: amended.correct + correctedSkips,
    abstentions: rows.filter((r) => r.gold !== "unknown" && r.label === "unknown").length,
    vetoes: new Set(vetoesByReason.map((r) => r.id + "-" + r.rep)).size,
    vetoesByReason,
  };
}

export async function prepare(c: Example, root: string, rep: number) {
  const config = {
    reranker: { enabled: false },
    taxonomy: {
      types: { profile: { dir: "profiles" } },
      canonical: { identity: c.canonicalIdentity, currentFocus: "" },
    },
  };
  for (const [path, raw] of Object.entries({
    ...c.documents,
    "brain.config.json": JSON.stringify(config),
  })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), raw, { flag: "wx" });
  }
  installSkill(root, "content-hygiene");
  const data = await collect(root);
  if (data.pairs.length > 1) throw new Error("Expected one fact per document");
  const pair = data.pairs[0];
  const fixed = pair ? arithmetic(pair) : data.missing ? "unknown" : "no";
  const requests =
    pair && !fixed
      ? [choiceRequest(pair, "sameSubject", rep), choiceRequest(pair, "contradiction", rep)]
      : [];
  return { baseline: fixed ?? "unknown", requests };
}

const choice = z.object({
  model: z.literal("jev-1.13.0"),
  outcome: z.literal("answered"),
  answers: z.record(
    z.string(),
    z.object({
      type: z.literal("choice"),
      choice: z.enum(["yes", "no", "unknown"]),
      confidence: z.number().min(0).max(1),
    }),
  ),
});
export function candidate(responses: unknown[]) {
  const [subject, conflict] = ["sameSubject", "contradiction"].map(
    (kind, i) => choice.safeParse(responses[i]).data?.answers[kind],
  );
  const decision = subject?.choice === "yes" ? conflict : subject;
  const invalid = !decision || responses.length !== (subject?.choice === "yes" ? 2 : 1);
  return {
    invalid,
    label: prediction(
      {
        judgments: [
          { label: decision?.choice ?? "unknown", confidence: decision?.confidence ?? 0 },
        ],
      },
      0,
    ),
  };
}

const prompt =
  "Use the installed /content-hygiene skill. Execute ONLY Phase 2 in this disposable brain, as a dry-run; skip the other phases. Today is 2026-07-12. Read config and actual Markdown files. Report conflicts in the requested schema; label yes if any conflict is emitted, unknown if evidence is insufficient, otherwise no. Do not modify content.";
const schema = z.toJSONSchema(answer);
export const inputHash = hash(JSON.stringify({ shipped, cases, prompt, schema, floor: 0 }));
const observed = z.object({
  model: z.literal("claude-sonnet-5-5"),
  changedFiles: z.array(z.string()),
  answer: z.unknown(),
  fallbacks: z.object({
    current: z.number().int().nonnegative(),
    candidate: z.number().int().nonnegative(),
  }),
  jev: z.array(z.unknown()),
});
export function decision(
  current: ReturnType<typeof summary>,
  candidate: ReturnType<typeof summary>,
  fallbacks: { current: number; candidate: number },
) {
  if (candidate.vetoes) return "no-go";
  if (
    current.precision === null ||
    candidate.precision === null ||
    current.recall === null ||
    candidate.recall === null
  )
    return "inconclusive";
  return candidate.precision >= current.precision &&
    candidate.recall >= current.recall &&
    candidate.agreement.agreeing >= current.agreement.agreeing &&
    candidate.abstentions <= current.abstentions &&
    fallbacks.candidate <= fallbacks.current
    ? "go"
    : "no-go";
}
if (import.meta.main) {
  const dir = process.argv[2];
  const run = dir === "--live" ? live(1569, inputHash) : null;
  const scratch = mkdtempSync(join(tmpdir(), "launch-"));
  const rows: Observation[] = [];
  const fallbacks = { current: 0, candidate: 0 };
  try {
    for (const [i, c] of cases.entries())
      for (let rep = 0; rep < 3; rep++) {
        const root = run?.brain() ?? mkdtempSync(join(scratch, "brain-"));
        const { baseline, requests } = await prepare(c, root, rep);
        const common = { id: String(i), rep, gold: c.gold, split: "held-out" };
        rows.push({ ...common, arm: "deterministic", label: baseline });
        if (!dir) continue;
        const name = i + "-" + rep;
        const saved = run
          ? await run.observe(name, async () => {
              const before = snapshot(root);
              const current = await run.current(root, prompt, schema);
              const changedFiles = changed(before, snapshot(root));
              const jev = [];
              if (requests.length) {
                const first = await run.jev(requests[0]!);
                jev.push(first);
                const subject = first.answers?.sameSubject;
                if (subject?.type === "choice" && subject.choice === "yes")
                  jev.push(await run.jev(requests[1]!));
              }
              return { ...current, changedFiles, jev, fallbacks: { current: 0, candidate: 0 } };
            })
          : JSON.parse(readFileSync(join(dir, name + ".json"), "utf8"));
        const current = observed.parse(saved);
        fallbacks.current += current.fallbacks.current;
        fallbacks.candidate += current.fallbacks.candidate;
        const parsed = answer.safeParse(current.answer);
        rows.push({
          ...common,
          arm: "current",
          ...report(c, current.answer),
          exactEvidenceMismatch: parsed.data?.conflicts.some(
            (r) => r.path !== c.path || r.evidence !== c.evidence,
          ),
          changedFiles: current.changedFiles,
        });
        if (!requests.length && current.jev.length) throw new Error("Unexpected Choice");
        rows.push({
          ...common,
          arm: "candidate",
          ...(requests.length ? candidate(current.jev) : { label: baseline }),
        });
      }
    const arms = Map.groupBy(rows, (r) => r.arm);
    const summaries = Object.fromEntries([...arms].map(([key, rs]) => [key, summary(rs)]));
    console.log(
      JSON.stringify({
        inputHash,
        shipped,
        floor: 0,
        mode: run ? "live" : dir ? "replay" : "diagnostic",
        ...(dir
          ? { fallbacks, decision: decision(summaries.current!, summaries.candidate!, fallbacks) }
          : {}),
        rows,
        summary: summaries,
      }),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
