import { expect, test } from "bun:test";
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
    expect(readFileSync(join(root, ".claude/skills/content-hygiene/SKILL.md"), "utf8")).toEqual(
      readFileSync(
        join(import.meta.dir, "../packages/core/skills/content-hygiene/SKILL.md"),
        "utf8",
      ),
    );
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
