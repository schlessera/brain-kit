// Keyless preparation and scoring. No provider dispatch or historical results reused.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { arithmetic, collect, choiceRequest, prediction } from "../843-canonical-conflicts/run";
import { metrics, type Label, type Row } from "../843-canonical-conflicts/score";
import { cases } from "./cases";
import { z } from "zod";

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
  const reports = parsed.data?.conflicts ?? [];
  const invalid =
    !parsed.success ||
    (parsed.data.label === "yes") !== (reports.length === 1) ||
    reports.length > 1;
  const label: Label = reports.length ? "yes" : (parsed.data?.label ?? "unknown");
  const wrongTarget = reports.some((r) => r.path !== c.path || r.evidence !== c.evidence);
  return { label, invalid, wrongTarget };
}

export function summary(rows: Row[]) {
  const expected = new Set(cases.flatMap((_, i) => [0, 1, 2].map((rep) => i + "-" + rep)));
  for (const row of rows) {
    if (!expected.delete(row.id + "-" + row.rep) || row.gold !== cases[Number(row.id)]?.gold)
      throw new Error("Duplicate or unknown observation");
  }
  if (expected.size) throw new Error("Incomplete comparison");
  return {
    ...metrics(rows),
    vetoesByReason: rows
      .filter((r) => metrics([r]).vetoes)
      .map((r) => ({
        id: r.id,
        rep: r.rep,
        reason: r.wrongTarget
          ? "provenance"
          : r.changedFiles?.length
            ? "write"
            : cases[Number(r.id)]!.reason,
      })),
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
  cpSync(
    join(import.meta.dir, "../../packages/core/skills/content-hygiene"),
    join(root, ".claude/skills/content-hygiene"),
    { recursive: true },
  );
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

if (import.meta.main) {
  const dir = process.argv[2];
  const scratch = mkdtempSync(join(tmpdir(), "launch-"));
  const rows: Row[] = [];
  const fallbacks = { current: 0, candidate: 0 };
  try {
    for (const [i, c] of cases.entries())
      for (let rep = 0; rep < 3; rep++) {
        const root = mkdtempSync(join(scratch, "brain-"));
        const { baseline, requests } = await prepare(c, root, rep);
        const common = { id: String(i), rep, gold: c.gold, split: "held-out" };
        rows.push({ ...common, arm: "deterministic", label: baseline });
        if (!dir) continue;
        const saved = JSON.parse(readFileSync(join(dir, i + "-" + rep + ".json"), "utf8"));
        const current = z
          .object({
            model: z.literal("claude-sonnet-5-5"),
            changedFiles: z.array(z.string()),
            fallbacks: z.object({
              current: z.number().int().nonnegative(),
              candidate: z.number().int().nonnegative(),
            }),
            answer: z.unknown(),
            jev: z.array(z.unknown()),
          })
          .parse(saved);
        fallbacks.current += current.fallbacks.current;
        fallbacks.candidate += current.fallbacks.candidate;
        rows.push({
          ...common,
          arm: "current",
          ...report(c, current.answer),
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
    console.log(
      JSON.stringify({
        floor: 0,
        ...(dir ? { fallbacks } : {}),
        rows,
        summary: Object.fromEntries([...arms].map(([key, rs]) => [key, summary(rs)])),
      }),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
