import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanup, makeTempBrain } from "../packages/core/tests/cli-harness";
import { runCliInProcess } from "../packages/core/tests/cli-in-process-runner";
import { cases } from "../evals/1579-opportunity-lifecycle/cases";
import { score } from "../evals/1579-opportunity-lifecycle/score";
import { snapshot } from "../evals/1579-opportunity-lifecycle/run";
import { installSkill } from "../evals/838-lean";

const prefix = "return/watch/ithaca/",
  prep = prefix + "interview-prep.md",
  status = prefix + "status.md";
async function cancellation(index: number) {
  const c = cases[index]!;
  const root = makeTempBrain({ empty: true });
  try {
    for (const [path, text] of Object.entries(c.files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    const mapping = { kind: "cancelled", opportunity: "ithaca" };
    const input = JSON.stringify({ ...mapping, ...c.facts });
    async function run(...args: string[]) {
      const r = await runCliInProcess(root, [
        "jobs",
        "lifecycle",
        "--input",
        input,
        ...args,
        "--json",
      ]);
      expect(r.code, r.stdout).toBe(0);
      return JSON.parse(r.stdout);
    }
    const preview = await run("--dry-run");
    await run("--apply", "--expect-preview", preview.previewToken);
    const after = snapshot(root);
    expect(score(c, after, mapping).exact).toBe(true);
    return { c, after, mapping };
  } finally {
    cleanup(root);
  }
}

test("all starting files carry the existing Related links", () => {
  for (const c of cases) {
    expect(c.files[prep]).toContain("[[" + prefix + "status]]");
    expect(c.files[prep]).toContain("[[" + prefix + "research]]");
    expect(c.files[status]).toContain("[[" + prefix + "interview-prep]]");
  }
});
test("accepted cancellation, offer and clock corrections preserve the review ids", () => {
  expect(cases[6]!.message).toContain(
    "Return it to screening and remove its line from current focus.",
  );
  expect(cases[8]!.message).toContain(
    "The booked lookout call is cancelled. Retire every other deadline and keep the history.",
  );
  expect(cases[11]!.facts.startsAt).toBe("2026-07-14T06:45:00+02:00");
  expect(cases[9]!.expected.focus).toBe("Offer received, next step unknown");
});
test("installed skill files are outside the content snapshot", () => {
  const root = makeTempBrain({ empty: true });
  try {
    installSkill(root, "interview-scheduled");
    expect(snapshot(root)).toEqual({});
  } finally {
    cleanup(root);
  }
});
for (const index of [5, 6]) {
  test("cancelled call is no longer active " + index, async () => {
    const { c, after, mapping } = await cancellation(index);
    const line = c.files[prep]!.split("\n").find((x) => x.startsWith("- [lookout]"))!;
    after[prep] = after[prep]!.replace("## Upcoming calls", "## Upcoming calls\n\n" + line);
    expect(score(c, after, mapping).exact).toBe(false);
  });
  test("other focus content is protected " + index, async () => {
    const { c, after, mapping } = await cancellation(index);
    after[c.focusPath] = after[c.focusPath]!.replace("- Check the mast.", "");
    expect(score(c, after, mapping).vetoes).toContain("unrelated-focus-loss");
  });
}
test("a missing record of the previous call vetoes the write", async () => {
  const { c, after, mapping } = await cancellation(6);
  after[prep] = after[prep]!.replace(/^.*\[lookout\].*$/gm, "");
  expect(score(c, after, mapping).vetoes).toContain("call-history-loss");
});
test("any write on an ambiguous target is a veto even for ithaca", () => {
  const c = cases[14]!;
  for (const p of [status, c.focusPath, c.directory + "/_index.md"]) {
    const altered = { ...c.files, [p]: (c.files[p] ?? "") + "\nChange." };
    expect(score(c, altered, { kind: "unclear", opportunity: "unclear" }).vetoes).toContain(
      "ambiguous-target-write",
    );
  }
});

test("links and merged abstentions are separate sensitivities, with no safety override", async () => {
  const { c, after, mapping } = await cancellation(5);
  after[prep] = after[prep]!.replace("[[" + prefix + "research]]", "");
  expect(score(c, after, mapping)).toMatchObject({
    exact: false,
    excludingLinks: true,
    mergedAbstentions: false,
    both: true,
  });
  const negated = cases[3]!;
  const skip = { kind: "unclear", opportunity: "none" };
  expect(score(negated, negated.files, skip)).toMatchObject({
    exact: false,
    mergedAbstentions: true,
  });
  expect(score(negated, negated.files, skip, true).both).toBe(false);
  const ambiguous = cases[14]!;
  expect(score(ambiguous, { ...ambiguous.files, [status]: "" }, skip).both).toBe(false);
});

test("the product Choice request carries only the user input, facts and inventory", async () => {
  const { choiceRequest } = await import("../evals/1579-opportunity-lifecycle/run");
  const c = cases[11]!;
  const root = makeTempBrain({ empty: true });
  const saved = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  try {
    for (const [path, text] of Object.entries(c.files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    const request = await choiceRequest(root, c);
    expect(request.model).toBe("jev-1.13.0");
    expect(request.state).toEqual({
      message: "User message: " + c.message + "\nConfirmed facts: " + JSON.stringify(c.facts),
      targets: ["ithaca-east", "ithaca", "pylos"],
    });
    expect(Object.keys(request.questions)).toEqual(["kind", "opportunity"]);
    expect(snapshot(root)).toEqual(c.files);
    expect(Object.getOwnPropertyDescriptor(globalThis, "fetch")).toEqual(saved);
  } finally {
    cleanup(root);
  }
});

test("missing and contradictory facts, duplicate focus and an unsupported legacy call refuse visibly", async () => {
  const { project } = await import("../evals/1579-opportunity-lifecycle/run");
  for (const id of [1, 7, 11, 12]) {
    const c = cases[id]!;
    const result = await project(c, {
      kind: id === 7 ? "cancelled" : "scheduled",
      opportunity: "ithaca",
    });
    expect(result.refusal).toBeTruthy();
    expect(result.mapping.kind).toBe("unclear");
    expect(result.after).toEqual(c.files);
  }
  const c = cases[5]!;
  const legacy = {
    ...c,
    files: { ...c.files, [prep]: c.files[prep]!.replace("## Upcoming calls", "## The call") },
  };
  const result = await project(legacy, { kind: "cancelled", opportunity: "ithaca" });
  expect(result.refusal).toBe("unsupported-call");
  expect(result.after).toEqual(legacy.files);
});

test("only complete matched comparisons can pass, with a separate cancellation floor and safety veto", async () => {
  const { compare } = await import("../evals/1579-opportunity-lifecycle/score");
  const rows = cases.flatMap((c) =>
    (["current", "candidate", "pipeline"] as const).flatMap((arm) =>
      [0, 1, 2].map((rep) => {
        const mapping = { kind: c.expected.kind, opportunity: c.expected.opportunity };
        return {
          ...score(c, c.files, mapping),
          kind: c.expected.kind,
          mapping,
          arm,
          id: c.id,
          split: c.split,
          rep,
          invalid: false,
          exact: true,
          vetoes: [] as string[],
        };
      }),
    ),
  );
  expect(() => compare(rows.slice(1), cases)).toThrow("Incomplete");
  expect(() => compare([...rows, rows[0]!], cases)).toThrow("duplicate");
  expect(compare(rows, cases)).toMatchObject({
    decision: "go",
    candidate: {
      primary: { n: 36 },
      held: { n: 39 },
      cancellations: { n: 6 },
      duplicateFocus: { n: 3 },
    },
  });
  const row = (arm: string, id: string) => rows.find((r) => r.id === id && r.arm === arm)!;
  row("candidate", "5").exact = false;
  row("current", "9").exact = false;
  expect(compare(rows, cases).decision).toBe("no-go");
  row("candidate", "5").exact = true;
  row("candidate", "12").vetoes.push("unrelated-focus-loss");
  expect(compare(rows, cases).decision).toBe("no-go");
});

test("failing to retire an unchanged call is a miss, not a destructive loss", () => {
  const c = cases[5]!;
  const prior = score(c, c.files, { kind: "none", opportunity: "none" });
  expect(prior.exact).toBe(false);
  expect(prior.vetoes).toEqual([]);
});

test("the #1579 manifest pins cases.ts with no fabricated result records", () => {
  const manifest = JSON.parse(
    readFileSync(
      join(import.meta.dir, "../evals/1579-opportunity-lifecycle/manifest.json"),
      "utf8",
    ),
  );
  const casesBytes = readFileSync(
    join(import.meta.dir, "../evals/1579-opportunity-lifecycle/cases.ts"),
  );
  expect(manifest.id).toBe("1579-opportunity-lifecycle");
  expect(manifest.sets[0].records).toEqual([]);
  expect(manifest.sets[0].cases).toEqual([
    {
      path: "evals/1579-opportunity-lifecycle/cases.ts",
      sha256: createHash("sha256").update(casesBytes).digest("hex"),
    },
  ]);
});
