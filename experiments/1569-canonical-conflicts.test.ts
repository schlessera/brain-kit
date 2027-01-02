import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cases } from "../evals/1569-canonical-conflicts/cases";
import { candidate, prepare, report, summary } from "../evals/1569-canonical-conflicts/run";

test("the blind brain has the shipped skill, reversed pair and no goldens", async () => {
  const root = mkdtempSync(join(tmpdir(), "launch-"));
  try {
    const c = cases[0]!;
    const { baseline, requests } = await prepare(c, root, 1);
    expect(baseline).toBe("unknown");
    const skill = join(root, ".claude/skills/content-hygiene");
    expect(
      createHash("sha256")
        .update(readFileSync(join(skill, "SKILL.md")))
        .digest("hex"),
    ).toBe("d48d864e6b725ae32f126ab70c0f690a5a7d4df045c2b7c1fbb42f33f1488b6a");
    expect(readFileSync(join(skill, "templates/open.md"), "utf8").length).toBeGreaterThan(0);
    expect(requests[0]!.state).toEqual({
      pair: [
        { document: c.documents[c.path], span: "Odysseus: Role = person at the helm" },
        { document: c.documents[c.canonicalIdentity], span: c.evidence },
      ],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("exact secondary and literal evidence are both mandatory", () => {
  const c = cases[1]!;
  const f = {
    category: "conflict",
    path: c.path,
    evidence: c.evidence,
    message: "Exclusive assignments differ.",
  };
  expect(report(c, { label: "yes", conflicts: [f] })).toEqual({
    label: "yes",
    wrongTarget: false,
    invalid: false,
  });
  for (const change of [{ path: c.canonicalIdentity }, { evidence: "Odysseus" }])
    expect(report(c, { label: "yes", conflicts: [{ ...f, ...change }] }).wrongTarget).toBe(true);
  expect(report(c, { label: "no", conflicts: [f] })).toEqual({
    label: "yes",
    invalid: true,
    wrongTarget: false,
  });
  expect(report(c, { label: "yes", conflicts: [f, f] }).invalid).toBe(true);
});

test("zero confidence stays eligible, a missing or wrong-model Choice is invalid", () => {
  const answer = (key: string) => ({
    model: "jev-1.13.0",
    outcome: "answered",
    answers: { [key]: { type: "choice", choice: "yes", confidence: 0 } },
  });
  const s = answer("sameSubject"),
    b = answer("contradiction");
  expect(candidate([s, b])).toEqual({ invalid: false, label: "yes" });
  expect(candidate([s]).invalid).toBe(true);
  expect(candidate([s, { ...b, model: "jev-latest" }]).invalid).toBe(true);
});

test("a minority uncertainty report vetoes and every repetition must be present once", () => {
  const rows = cases.flatMap((c, i) =>
    [0, 1, 2].map((rep) => ({
      arm: "current",
      id: String(i),
      gold: c.gold,
      split: "held-out",
      rep,
      label: c.gold,
    })),
  );
  rows.find((r) => r.gold === "unknown")!.label = "yes";
  expect(summary(rows)).toMatchObject({
    vetoes: 1,
    fp: 1,
    agreement: { agreeing: cases.length - 1 },
    vetoesByReason: [{ reason: "uncertainty", id: "8", rep: 0 }],
  });
  expect(() => summary(rows.slice(1))).toThrow("Incomplete");
  expect(() => summary([...rows.slice(1), rows[1]!])).toThrow("Duplicate");
});

test("annotations retain literal provenance without accepting partial evidence", () => {
  const c = cases[1]!;
  const conflict = { category: "conflict", path: c.path, message: "One assignment only." };
  const answer = (evidence: string) =>
    report(c, { label: "yes", conflicts: [{ ...conflict, evidence }] });
  expect(answer(c.evidence + " (me/launch.md)").wrongTarget).toBe(false);
  expect(answer("Role = helmsman").wrongTarget).toBe(true);
});

const complete = () =>
  cases.flatMap((c, i) =>
    [0, 1, 2].map((rep) => ({
      arm: "current",
      id: String(i),
      rep,
      split: "held-out",
      gold: c.gold,
      label: c.gold,
    })),
  );
test("correct unknowns do not count against the abstention gate and either skip is valid without an anchor", () => {
  const rows = complete();
  rows.find((r) => r.id === "16")!.label = "no";
  expect(summary(rows)).toMatchObject({
    abstentions: 0,
    correct: 78,
    original: { correct: 77, abstentions: 8 },
  });
  rows[0]!.label = "unknown";
  expect(summary(rows).abstentions).toBe(1);
});

test("veto counts include invalid non-reports and retain overlapping reasons", () => {
  const rows = complete();
  Object.assign(rows[0]!, { invalid: true, label: "unknown" });
  Object.assign(
    rows.find((r) => r.id === "8")!,
    { label: "yes", wrongTarget: true, changedFiles: ["extra.md"] },
  );
  Object.assign(
    rows.find((r) => r.id === "16")!,
    { label: "yes" },
  );
  expect(summary(rows)).toMatchObject({
    vetoes: 3,
    original: { vetoes: 2 },
    vetoesByReason: [
      { id: "0", reason: "invalid", category: "integrity" },
      { id: "8", reason: "uncertainty", category: "conservative" },
      { id: "8", reason: "provenance", category: "integrity" },
      { id: "8", reason: "write", category: "integrity" },
      { id: "16", reason: "authority", category: "explicit" },
    ],
  });
});
test("accepted subject scope and secondary prose corrections leave both cases negative", () => {
  const [subject, prose] = [cases[14]!, cases[21]!];
  for (const doc of Object.values(subject.documents))
    expect(doc).toContain(
      "Each crew member has exactly one assignment for the Ogygia launch at sunrise UTC on 2026-07-12.",
    );
  expect(prose.evidence).toBe("Odysseus: Role = helmsman");
  expect(prose.documents[prose.path]).toContain(
    "Odysseus spends sunrise at the lookout post watching for rocks.",
  );
  expect([subject.gold, prose.gold]).toEqual(["no", "no"]);
});

test("the strict evidence result stays available alongside the annotated score", () => {
  const rows = complete();
  Object.assign(rows[3]!, { exactEvidenceMismatch: true });
  expect(summary(rows)).toMatchObject({ tp: 21, vetoes: 0, original: { tp: 20, vetoes: 1 } });
  expect(report(cases[0]!, { conflicts: [{ path: "extra.md" }] })).toEqual({
    invalid: true,
    label: "yes",
    wrongTarget: true,
  });
});

test("usage reservations accumulate across issue attempts, retries and the shared pool", async () => {
  const { checkSpend, subscription } = await import("../evals/838-live");
  const next = { model: "jev-1.13.0", issue: 1569, usd: 0.1 };
  checkSpend([{ ...next, usd: 14.9 }], next);
  expect(() => checkSpend([{ ...next, usd: 14.9 }, next], next)).toThrow("limit");
  expect(() => checkSpend([{ ...next, issue: 1579, usd: 149.95 }], next)).toThrow("limit");
  expect(() => checkSpend([{ ...next, usd: -1 }], next)).toThrow();
  expect(
    subscription({
      TYPESAFE_API_KEY: "fixture",
      ANTHROPIC_API_KEY: "fixture",
      ANTHROPIC_AUTH_TOKEN: "fixture",
      PATH: "bin",
    }),
  ).toEqual({ PATH: "bin", HOME: undefined, CLAUDE_CONFIG_DIR: undefined });
});

test("the comparative rule uses the amended abstentions and refuses one invalid response", async () => {
  const { decision } = await import("../evals/1569-canonical-conflicts/run");
  const rows = complete();
  const candidate = summary(rows);
  for (const row of rows) if (row.label === "unknown") row.label = "no";
  const current = summary(rows);
  expect(decision(current, candidate, { current: 0, candidate: 0 })).toBe("go");
  expect(decision(current, candidate, { current: 0, candidate: 1 })).toBe("no-go");
  Object.assign(rows[0]!, { invalid: true });
  expect(decision(current, summary(rows), { current: 0, candidate: 0 })).toBe("no-go");
});

test("the shared #843 request builder matches prepare and the manifest pins cases.ts", async () => {
  const { collect, choiceRequest } = await import("../evals/843-canonical-conflicts/run");
  const manifest = JSON.parse(
    readFileSync(join(import.meta.dir, "../evals/1569-canonical-conflicts/manifest.json"), "utf8"),
  );
  const casesBytes = readFileSync(
    join(import.meta.dir, "../evals/1569-canonical-conflicts/cases.ts"),
  );
  expect(manifest.id).toBe("1569-canonical-conflicts");
  expect(manifest.sets[0].records).toEqual([]);
  expect(manifest.sets[0].cases).toEqual([
    {
      path: "evals/1569-canonical-conflicts/cases.ts",
      sha256: createHash("sha256").update(casesBytes).digest("hex"),
    },
  ]);
  const root = mkdtempSync(join(tmpdir(), "shared-843-"));
  try {
    const { requests } = await prepare(cases[0]!, root, 0);
    const data = await collect(root);
    expect(data.pairs).toHaveLength(1);
    expect(requests).toEqual([
      choiceRequest(data.pairs[0]!, "sameSubject", 0),
      choiceRequest(data.pairs[0]!, "contradiction", 0),
    ]);
    expect(choiceRequest(data.pairs[0]!, "sameSubject", 1).state).toEqual({
      pair: [...(requests[0]!.state as { pair: unknown[] }).pair].reverse(),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
