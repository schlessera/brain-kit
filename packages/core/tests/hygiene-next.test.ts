import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { brainConfigSchema } from "../src/lib/config";
import type { BrainContext } from "../src/lib/context";
import {
  canonicalFindings,
  hygieneId,
  readHygieneLog,
  reconcile,
  type HygieneCandidate,
} from "../src/lib/hygiene";
import { reviewUrgency, selectHygieneNext } from "../src/lib/hygiene-next";
import { repairDetection, repairHandlers } from "../src/lib/hygiene-repair";
import { buildTaxonomy } from "../src/lib/taxonomy";
import { cleanup, makeTempBrain, runCli } from "./cli-harness";
import { runCliInProcess } from "./cli-in-process-runner";
import { hygieneCliClock } from "./hygiene-clock";

const NOW = new Date("2026-07-12T12:00:00Z");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) cleanup(root);
});
function root() {
  const r = makeTempBrain({ empty: true });
  roots.push(r);
  return r;
}
function candidate(
  evidence: string,
  severity: "error" | "warning" | "info" = "warning",
  urgency?: string,
): HygieneCandidate {
  return {
    category: severity === "info" ? "todo" : "broken-link",
    path: "journeys/return-to-ithaca.md",
    evidence,
    message: "Odysseus reviews the route",
    source: { source: "audit", name: "broken-link", severity },
    urgency,
  };
}
const id = (c: HygieneCandidate) => hygieneId(c.category, c.path, c.evidence);
function next(r: string, candidates: HygieneCandidate[], now = NOW) {
  reconcile(r, candidates, new Map(), { now });
  return selectHygieneNext(r, canonicalFindings(candidates), readHygieneLog(r), now);
}
function dispose(r: string, candidates: HygieneCandidate[], c: HygieneCandidate, until?: string) {
  const fingerprint = canonicalFindings(candidates).get(id(c))!.fingerprint;
  reconcile(r, candidates, new Map(), {
    now: NOW,
    dispositions: [
      until
        ? { kind: "snoozed", id: id(c), expectFingerprint: fingerprint, until }
        : { kind: "dismissed", id: id(c), expectFingerprint: fingerprint },
    ],
  });
}

describe("hygiene next priority and eligibility", () => {
  test("validation error, warning, due snooze and future snooze walk the backlog; markers stay informational", () => {
    const r = root();
    const error: HygieneCandidate = {
      ...candidate("title", "error"),
      category: "required-field",
      source: { source: "validation", name: "required-missing", severity: "error" },
    };
    const warning = candidate("Eumaeus hut");
    const due = candidate("Circe palace", "warning", "due");
    const future = candidate("Aeolus island", "warning", "immediate");
    const info = candidate("TODO", "info");
    const candidates = [future, info, due, warning, error];
    next(r, candidates);
    dispose(r, candidates, due, "2026-07-12T11:00:00Z");
    dispose(r, candidates, future, "2026-07-13T08:00:00Z");
    const first = next(r, candidates);
    expect(first.finding?.id).toBe(id(error));
    expect(first.finding?.priorityReason.tieBreak).toBe("severity");
    expect(first.finding?.sources).toEqual([
      { source: "validation", name: "required-missing", severity: "error" },
    ]);
    expect(first.counts).toEqual({
      eligibleRemaining: 3,
      fixed: 0,
      dismissed: 0,
      snoozed: 1,
      nextSnoozeDueAt: "2026-07-13T08:00:00Z",
      informationalNotShown: 1,
      kept: 0,
    });
    dispose(r, candidates, error);
    expect(next(r, candidates).finding?.id).toBe(id(due));
    dispose(r, candidates, due);
    const last = next(r, candidates);
    expect(last.finding?.id).toBe(id(warning));
    expect(last.finding?.priorityReason.tieBreak).toBe("only-finding");
    dispose(r, candidates, warning);
    expect(next(r, candidates)).toEqual({
      finding: null,
      counts: {
        eligibleRemaining: 0,
        fixed: 0,
        dismissed: 3,
        snoozed: 1,
        nextSnoozeDueAt: "2026-07-13T08:00:00Z",
        informationalNotShown: 1,
        kept: 0,
      },
      media: {
        awaitingReview: 0,
        setAside: 0,
        kept: 0,
        links: { state: "unknown", observed: 0, limit: 5000, tooLarge: false, symlinks: 0 },
      },
    });
    expect(next(r, candidates, new Date("2026-07-13T08:00:01Z")).finding?.id).toBe(id(future));
    expect(
      next(
        r,
        candidates.filter((c) => c !== future),
      ).counts.fixed,
    ).toBe(1);
  });

  test("media findings never preempt a more severe eligible finding, and informational media is still presented (#2782)", () => {
    const r = root();
    const media = (path: string, severity: "info" | "warning"): HygieneCandidate => ({
      category: "media",
      path,
      evidence: path,
      message: "Media awaits a decision before it is committed",
      source: { source: "hygiene", name: severity === "info" ? "media" : "large", severity },
    });
    const error: HygieneCandidate = {
      ...candidate("title", "error"),
      category: "required-field",
      source: { source: "validation", name: "required-missing", severity: "error" },
    };
    const map = media("inbox/ithaca-map.png", "info"),
      storm = media("inbox/storm-off-scheria.mp4", "warning");
    // Media first in enumeration, so only ranking can put it later.
    const all = [map, storm, candidate("Eumaeus hut"), error];
    const first = next(r, all);
    const findings = canonicalFindings(all);
    const entries = readHygieneLog(r);
    const deferred = new Map([[id(storm), findings.get(id(storm))!.fingerprint]]);
    const pending = selectHygieneNext(r, findings, entries, NOW, undefined, { deferred });
    expect(pending.counts).toMatchObject({ eligibleRemaining: 3, informationalNotShown: 0 });
    expect(pending.media).toMatchObject({ awaitingReview: 2, setAside: 0 });
    // Refreshing one specific item ignores a deferral for the current pass.
    expect(selectHygieneNext(r, findings, entries, NOW, id(storm), { deferred }).finding?.id).toBe(
      id(storm),
    );
    const walked: string[] = [];
    for (let i = 0; i < all.length; i++) {
      const result = i === 0 ? first : next(r, all);
      expect(result.counts.eligibleRemaining).toBe(all.length - i);
      const selected = result.finding!;
      walked.push(`${selected.category}:${selected.severity}`);
      dispose(
        r,
        all,
        all.find((c) => id(c) === selected.id)!,
      );
    }
    expect(selectHygieneNext(r, findings, readHygieneLog(r), NOW).media).toMatchObject({
      awaitingReview: 0,
      setAside: 2,
    });
    expect(walked[0], "a validation error comes before any media").toBe("required-field:error");
    expect(
      walked.slice(1, 3).sort(),
      "a LARGE warning ranks with other warnings, never above the error",
    ).toEqual(["broken-link:warning", "media:warning"]);
    expect(walked[3], "informational media is reviewed last, but reviewed").toBe("media:info");
  });

  test("equal rank chooses age before identity and counts newer peers", () => {
    const r = root();
    const candidates = [candidate("Eumaeus hut"), candidate("Circe palace")].sort((a, b) =>
      id(a) < id(b) ? -1 : 1,
    );
    const older = candidates[1];
    next(r, [older], new Date("2026-07-01T12:00:00Z"));
    // A newer peer of unknown severity must not inflate the warning count.
    const result = next(r, [...candidates, { ...candidate("Aeolus island"), source: undefined }]);
    expect(result.finding?.id).toBe(id(older));
    expect(result.finding?.firstSeen).toBe("2026-07-01");
    expect(result.finding?.priorityReason).toEqual({
      severity: "warning",
      urgency: "unknown",
      ageDays: 11,
      newerWithSameRank: 1,
      tieBreak: "age",
    });
  });

  test("equal rank and equal age chooses lower canonical ID regardless of enumeration", () => {
    const r = root();
    const candidates = [candidate("Eumaeus hut"), candidate("Circe palace")].sort((a, b) =>
      id(a) < id(b) ? 1 : -1,
    );
    const result = next(r, candidates);
    expect(result.finding?.id).toBe(id(candidates[1]));
    expect(result.finding?.priorityReason.tieBreak).toBe("identity");
    expect(next(r, [...candidates].reverse()).finding).toEqual(result.finding);
    // Canonicalization sorts the log. Exercise the comparator with the
    // higher ID first, independently of the order written to disk.
    const entries = readHygieneLog(r).sort((a, b) => (a.id < b.id ? 1 : -1));
    expect(selectHygieneNext(r, canonicalFindings(candidates), entries, NOW).finding).toEqual(
      result.finding,
    );
    expect(result.finding?.priorityReason.newerWithSameRank).toBe(0);
  });

  test("missing urgency is the literal unknown; known urgency precedes age within severity", () => {
    const r = root();
    const unknown = candidate("Eumaeus hut");
    const earlier = new Date("2026-07-01T12:00:00Z");
    expect(next(r, [unknown], earlier).finding?.priorityReason.urgency).toBe("unknown");
    const due = candidate("Circe palace", "warning", "due");
    const result = next(r, [unknown, due]);
    expect(result.finding?.id).toBe(id(due));
    expect(result.finding?.priorityReason.tieBreak).toBe("urgency");
    // Deferral only holds while the underlying evidence is unchanged.
    const findings = canonicalFindings([unknown, due]);
    const entries = readHygieneLog(r);
    const deferred = new Map([[id(due), result.finding!.fingerprint]]);
    expect(selectHygieneNext(r, findings, entries, NOW, undefined, { deferred }).finding?.id).toBe(
      id(unknown),
    );
    const changed = canonicalFindings([unknown, { ...due, urgency: "immediate" }]);
    expect(selectHygieneNext(r, changed, entries, NOW, undefined, { deferred }).finding?.id).toBe(
      id(due),
    );
    expect(result.finding?.priorityReason).toMatchObject({ ageDays: 0, newerWithSameRank: 0 });
    expect(reviewUrgency("overdue\nimmediate")).toBe("immediate");
    expect(reviewUrgency("upcoming\ndue")).toBe("due");
    expect(reviewUrgency("unknown\nupcoming")).toBe("upcoming");
    expect(reviewUrgency("constructor")).toBe("unknown");
    expect(reviewUrgency("arbitrary")).toBe("unknown");
    expect(reviewUrgency("upcoming\noverdue")).toBe("overdue");
  });

  test("future snooze is excluded until its exact instant; unchanged dismissal and resolved finding stay excluded", () => {
    const r = root();
    const future = candidate("Eumaeus hut");
    const dismissed = candidate("Circe palace");
    const resolved = candidate("Aeolus island");
    const candidates = [future, dismissed, resolved];
    next(r, candidates);
    dispose(r, candidates, future, "2026-07-12T12:01:00Z");
    dispose(r, candidates, dismissed);
    const remaining = [future, dismissed];
    expect(next(r, remaining).finding).toBeNull();
    const before = next(r, remaining, new Date("2026-07-12T12:00:59.999Z"));
    expect(before.finding).toBeNull();
    expect(before.counts).toMatchObject({
      eligibleRemaining: 0,
      dismissed: 1,
      fixed: 1,
      snoozed: 1,
      nextSnoozeDueAt: "2026-07-12T12:01:00Z",
    });
    const due = next(r, remaining, new Date("2026-07-12T12:01:00Z"));
    expect(due.finding?.id).toBe(id(future));
    expect(due.counts).toMatchObject({
      eligibleRemaining: 1,
      dismissed: 1,
      fixed: 1,
      snoozed: 0,
      nextSnoozeDueAt: null,
    });
  });

  test("changed evidence returns a snoozed finding with its invalidation reason", () => {
    const r = root();
    const c = candidate("Eumaeus hut");
    next(r, [c]);
    dispose(r, [c], c, "2026-07-13T08:00:00Z");
    const changed = { ...c, urgency: "due" };
    const result = next(r, [changed], new Date("2026-07-13T07:00:00Z"));
    expect(result.finding?.id).toBe(id(c));
    expect(result.finding?.invalidation).toEqual({
      changed: ["urgency"],
      disposition: "snoozed",
      on: "2026-07-13",
      dispositionOn: "2026-07-12",
      previousId: null,
    });
    expect(result.finding?.firstSeen).toBe("2026-07-12");
  });

  test("presentation gives a contained file line, bounded excerpt and field; unavailable evidence stays null", () => {
    const r = root();
    mkdirSync(join(r, "journeys"));
    writeFileSync(
      join(r, "journeys/return-to-ithaca.md"),
      "# Return to Ithaca\n" +
        "Odysseus crosses the sea. ".repeat(6) +
        "[[Eumaeus hut]] before sunset. ⛵🌊 " +
        "Odysseus continues the journey. ".repeat(5) +
        "\n",
    );
    const c = candidate("Eumaeus hut");
    const finding = next(r, [c]).finding!;
    expect(finding.line).toBe(2);
    expect(finding.excerpt).toContain("[[Eumaeus hut]] before sunset. ⛵🌊");
    expect([...finding.excerpt!]).toHaveLength(60);
    expect(finding.handler).toBe("manual");
    expect(finding.title).toBe("A link points to a note that does not exist");
    const field = { ...candidate("title", "error"), category: "required-field" };
    expect(next(r, [field]).finding).toMatchObject({ field: "title", line: null, excerpt: null });
    writeFileSync(join(r, c.path), "subtitle: Ithaca\r\ntitle: Return to Ithaca\r\n");
    expect(next(r, [field]).finding).toMatchObject({
      field: "title",
      line: 2,
      excerpt: "title: Return to Ithaca",
    });
    // An extra candidate must not cause an arbitrary filesystem read.
    const outside = root();
    writeFileSync(
      join(outside, "outside.md"),
      "Odysseus visits [[Eumaeus hut]] beyond this fixture root.",
    );
    symlinkSync(join(outside, "outside.md"), join(r, "escape.md"));
    expect(next(r, [{ ...c, path: "escape.md" }]).finding).toMatchObject({
      line: null,
      excerpt: null,
    });
  });
});

// Raw-byte receipts include the disposable DB: config blockers must return
// before the indexing/reconciliation path, not merely before its final write.
function snapshot(r: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, prefix: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "node_modules") continue;
      const path = join(dir, e.name),
        name = prefix + e.name;
      if (e.isDirectory()) walk(path, name + "/");
      else out[name] = readFileSync(path).toString("base64");
    }
  };
  walk(r, "");
  return out;
}

describe("hygiene next real CLI", () => {
  const doc = (body: string) =>
    `---\ntitle: Return to Ithaca\ntype: note\ncreated: 2026-07-12\nupdated: 2026-07-12\ntags: [voyage]\n---\n${body}\n`;
  function write(r: string, path: string, text: string) {
    mkdirSync(join(r, path, ".."), { recursive: true });
    writeFileSync(join(r, path), text);
  }
  function context(r: string): BrainContext {
    return {
      root: r,
      dbPath: join(r, ".brain-index", "brain.db"),
      config: null,
      configPath: join(r, "brain.config.json"),
      modules: [],
      taxonomy: buildTaxonomy({
        user: brainConfigSchema.parse(
          JSON.parse(readFileSync(join(r, "brain.config.json"), "utf8")),
        ),
      }),
    };
  }

  // Keep the backlog stable between commands, even when a note crosses
  // its staleness threshold during the test.
  function atCorpusTime(r: string) {
    const run = hygieneCliClock(root());
    return (args: string[]) => run(r, ["hygiene", ...args, "--json"], NOW.toISOString());
  }

  test("targeted dry-run reads fresh canonical evidence without writing any Markdown and requires dry-run", async () => {
    const r = root();
    const run = atCorpusTime(r);
    write(r, "brain.config.json", "{}");
    write(r, "journeys/return-to-ithaca.md", doc("Odysseus sees [[Eumaeus hut|the hut]]."));
    const initial = await run(["next"]);
    expect(initial.code).toBe(0);
    const old = JSON.parse(initial.stdout).finding;
    write(r, "journeys/return-to-ithaca.md", doc("Odysseus sees [[Eumaeus hut|his hut]]."));
    const before = snapshot(r);
    const fresh = await run(["next", "--finding", old.id, "--dry-run"]);
    expect(fresh.code).toBe(0);
    const { finding, counts } = JSON.parse(fresh.stdout);
    expect(finding.id).toBe(old.id);
    expect(finding.fingerprint).not.toBe(old.fingerprint);
    expect(finding.excerpt).toContain("his hut");
    expect(finding.handlers.map((h: { name: string }) => h.name)).toContain("link-text");
    const markdown = (files: Record<string, string>) =>
      Object.fromEntries(Object.entries(files).filter(([path]) => path.endsWith(".md")));
    expect(markdown(snapshot(r))).toEqual(markdown(before));
    const absent = await run(["next", "--finding", "not-detected", "--dry-run"]);
    expect(absent.code).toBe(0);
    expect(counts.eligibleRemaining).toBeGreaterThan(0);
    expect(JSON.parse(absent.stdout)).toMatchObject({ finding: null, counts });
    expect(markdown(snapshot(r))).toEqual(markdown(before));
    const refused = await run(["next", "--finding", old.id]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("--finding needs an ID and --dry-run");
    expect(refused.stdout).toBe("");
    expect(markdown(snapshot(r))).toEqual(markdown(before));
  });

  test.each([
    ["forward", "2026-07-11T23:59:59.500Z", "2026-07-12T00:00:00.500Z"],
    ["backward", "2026-07-12T00:00:00.500Z", "2026-07-11T23:59:59.500Z"],
  ])(
    "C4 can discover every available broken-link handler through hygiene next (%s across UTC midnight)",
    async (_direction, firstHostInstant, secondHostInstant) => {
      // Host clocks straddle midnight, but discovery and both library reads
      // share the corpus instant. Parent Date and scheduling remain untouched.
      const runAt = hygieneCliClock(root());
      const r = root();
      write(r, "brain.config.json", "{}");
      write(r, "journeys/return-to-ithaca.md", doc("Odysseus visits [[Eumaios hut]]."));
      write(
        r,
        "places/eumaeus-hut.md",
        doc("The swineherd's hut.").replace("title: Return to Ithaca", "title: Eumaios hut"),
      );
      const reconciled = await runAt(
        r,
        ["hygiene", "reconcile", "--json"],
        NOW.toISOString(),
        firstHostInstant,
      );
      expect(reconciled.code, reconciled.stderr).toBe(0);
      const { findings } = await repairDetection(context(r), NOW);
      const finding = findings.get(
        hygieneId("broken-link", "journeys/return-to-ithaca.md", "Eumaios hut"),
      )!;
      const expected = repairHandlers(context(r), finding);
      expect(expected.map((h) => h.name)).toEqual(["link-suggested", "link-note", "link-text"]);
      const before = snapshot(r);
      const result = await runAt(
        r,
        ["hygiene", "next", "--json"],
        NOW.toISOString(),
        secondHostInstant,
      );
      expect(result.code, result.stderr).toBe(0);
      const out = JSON.parse(result.stdout);
      expect(out.finding).toMatchObject({
        firstSeen: "2026-07-12",
        line: 8,
        excerpt: "Odysseus visits [[Eumaios hut]].",
        priorityReason: {
          severity: "warning",
          urgency: "unknown",
          ageDays: 0,
        },
      });
      expect(out.finding.handlers).toEqual(expected);
      expect(out.finding.handlers[0]).toMatchObject({
        name: "link-suggested",
        input: { type: "none" },
        suggestedPath: "places/eumaeus-hut.md",
        line: 8,
      });
      const { handlers: _handlers, ...selection } = out.finding;
      const selected = selectHygieneNext(r, findings, readHygieneLog(r), NOW);
      expect(selection).toEqual(selected.finding);
      expect(out.counts).toEqual(selected.counts);
      expect(selection.handler).toBe("manual");
      // Index and last-run refresh are existing next behavior. Content, finding
      // dispositions and repair receipts must not be written by discovery.
      const durable = (files: Record<string, string>) =>
        Object.fromEntries(
          Object.entries(files).filter(
            ([path]) => !path.startsWith(".brain-index/") && path !== "context/hygiene/last-run.md",
          ),
        );
      expect(durable(snapshot(r))).toEqual(durable(before));
      expect(readFileSync(join(r, "context/hygiene/open.md"), "utf8")).toContain(
        "**First seen**: 2026-07-12 · **Last seen**: 2026-07-12",
      );
    },
  );

  for (const match of ["absent", "ambiguous"])
    test(`${match} suggestion keeps both explicit broken-link choices`, async () => {
      const r = root();
      write(r, "brain.config.json", "{}");
      write(r, "journeys/return-to-ithaca.md", doc("Odysseus visits [[Eumaios hut]]."));
      if (match === "ambiguous") {
        for (const path of ["places/eumaeus-hut.md", "places/another-hut.md"]) {
          write(
            r,
            path,
            doc("The swineherd's hut.").replace("title: Return to Ithaca", "title: Eumaios hut"),
          );
        }
      }
      const result = await runCliInProcess(r, ["hygiene", "next", "--json"]);
      expect(result.code).toBe(0);
      const finding = JSON.parse(result.stdout).finding;
      expect(finding.category).toBe("broken-link");
      expect(finding.handlers).toHaveLength(2);
      expect(finding.handlers).toMatchObject([
        {
          name: "link-note",
          kind: "choice",
          input: { type: "path" },
          line: 8,
          postCheck: "file-validation",
        },
        {
          name: "link-text",
          kind: "choice",
          input: { type: "none" },
          line: 8,
          postCheck: "file-validation",
        },
      ]);
      expect(finding.handlers).toEqual(repairHandlers(context(r), finding));
    });

  for (const [field, schema] of [
    ["title", { type: "string", example: "Return to Ithaca" }],
    ["type", { type: "enum", values: ["identity", "context", "note", "index", "voyage"] }],
    ["created", { type: "date", example: "2026-07-12" }],
    ["updated", { type: "date", example: "2026-07-12" }],
    ["tags", { type: "strings", example: '["voyage"]' }],
  ] as const)
    test(`required ${field} discovery returns the exact typed schema`, async () => {
      const r = root();
      write(
        r,
        "brain.config.json",
        JSON.stringify({ taxonomy: { types: { voyage: { dir: "voyages" } } } }),
      );
      write(
        r,
        "notes/return-to-ithaca.md",
        doc("Odysseus plans the return.").replace(new RegExp(`^${field}:.*\\n`, "m"), ""),
      );
      const result = await runCliInProcess(r, ["hygiene", "next", "--json"]);
      expect(result.code).toBe(0);
      const finding = JSON.parse(result.stdout).finding;
      expect(finding).toMatchObject({ category: "required-field", field });
      expect(finding.handlers).toEqual(repairHandlers(context(r), finding));
      expect(finding.handlers).toHaveLength(1);
      expect(finding.handlers[0]).toMatchObject({
        name: "required-field",
        kind: "field",
        path: "notes/return-to-ithaca.md",
        effect: `Set only ${field}`,
        postCheck: "file-validation",
      });
      expect(finding.handlers[0].input).toEqual(schema);
    });

  test("manual discovery returns file, line and explanation without a repair", async () => {
    const r = root();
    write(r, "brain.config.json", "{}");
    write(r, "notes/return-to-ithaca.md", doc("Odysseus reviews the route."));
    write(
      r,
      "extra.json",
      JSON.stringify([
        {
          category: "route-check",
          path: "notes/return-to-ithaca.md",
          evidence: "route",
          message: "Review the route",
          severity: "warning",
        },
      ]),
    );
    const result = await runCliInProcess(r, [
      "hygiene",
      "next",
      "--extra",
      join(r, "extra.json"),
      "--json",
    ]);
    expect(result.code).toBe(0);
    const finding = JSON.parse(result.stdout).finding;
    expect(finding.handlers).toEqual([
      {
        name: "manual",
        category: "route-check",
        kind: "manual",
        input: { type: "none" },
        effect: "Open file and edit manually; then check again",
        postCheck: "detection",
        path: "notes/return-to-ithaca.md",
        line: 1,
        explanation:
          "This category requires a manual edit. Checking again does not apply a repair.",
      },
    ]);
  });

  test("invalid config returns a structured blocker and preserves existing hygiene and database bytes", async () => {
    const r = root();
    writeFileSync(join(r, "brain.config.json"), JSON.stringify({ schemaa: 1 }));
    mkdirSync(join(r, ".brain-index"), { recursive: true });
    writeFileSync(join(r, ".brain-index", "brain.db"), "disposable fixture database");
    mkdirSync(join(r, "context/hygiene"), { recursive: true });
    writeFileSync(join(r, "context/hygiene/open.md"), "existing log bytes\n");
    const before = snapshot(r);
    const result = await runCli(r, ["hygiene", "next", "--json"]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout || "null")).toEqual({
      blocker: {
        kind: "configuration",
        message: expect.stringContaining("schemaa"),
        path: join(r, "brain.config.json"),
        line: null,
        column: null,
      },
    });
    expect(snapshot(r)).toEqual(before);
    for (const sub of ["reconcile", "dismiss", "snooze", "list"]) {
      const refused = await runCliInProcess(r, ["hygiene", sub, "--json"]);
      expect(refused.code).toBe(1);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).toContain("schemaa");
      expect(snapshot(r)).toEqual(before);
    }
  });

  test("invalid config on an empty log never creates context/hygiene", async () => {
    const r = root();
    writeFileSync(join(r, "brain.config.json"), "{");
    const result = await runCli(r, ["hygiene", "next", "--json"]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({
      blocker: {
        kind: "configuration",
        path: join(r, "brain.config.json"),
        message: expect.stringMatching(/JSON/i),
        line: null,
        column: null,
      },
    });
    expect(existsSync(join(r, "context/hygiene"))).toBe(false);
    expect(existsSync(join(r, ".brain-index", "brain.db"))).toBe(false);
  });

  test("configuration syntax blocker preserves the loader's actual config position", async () => {
    const r = root();
    writeFileSync(join(r, "brain.config.ts"), "export default { taxonomy: ] };\n");
    const result = await runCli(r, ["hygiene", "next", "--json"]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({
      blocker: {
        kind: "configuration",
        message: "Unexpected ]",
        path: join(r, "brain.config.ts"),
        line: 1,
        column: 28,
      },
    });
    expect(existsSync(join(r, ".brain-index", "brain.db"))).toBe(false);
    expect(existsSync(join(r, "context/hygiene"))).toBe(false);
  });

  test("valid empty backlog succeeds with no finding and explicit end-state counts", async () => {
    const r = root();
    writeFileSync(join(r, "brain.config.json"), "{}");
    const result = await runCli(r, ["hygiene", "next", "--json"]);
    expect(result.code).toBe(0);
    const legacy = {
      finding: null,
      counts: {
        eligibleRemaining: 0,
        fixed: 0,
        dismissed: 0,
        snoozed: 0,
        nextSnoozeDueAt: null,
        informationalNotShown: 0,
      },
    };
    // G4 (#2780, rev 6.1): the complete envelope, byte for byte.
    expect(result.stdout.trim()).toBe(
      JSON.stringify(
        {
          ...legacy,
          counts: { ...legacy.counts, kept: 0 },
          media: {
            awaitingReview: 0,
            setAside: 0,
            kept: 0,
            links: { state: "unknown", observed: 0, limit: 5000, tooLarge: false, symlinks: 0 },
          },
        },
        null,
        2,
      ),
    );
    // G2: deleting exactly the always-emitted keys leaves the old envelope, in its old key order.
    const parsed = JSON.parse(result.stdout);
    delete parsed.counts.kept;
    delete parsed.media;
    expect(parsed).toEqual(legacy);
    expect(Object.keys(parsed.counts)).toEqual(Object.keys(legacy.counts));
  });

  test("real validation join selects a missing title, retains two broken-link sources, then advances after dismiss", async () => {
    const r = root();
    const run = atCorpusTime(r);
    writeFileSync(join(r, "brain.config.json"), "{}");
    mkdirSync(join(r, "notes"));
    const doc =
      "---\ntype: note\ncreated: 2026-07-12\nupdated: 2026-07-12\ntags: []\n---\nOdysseus plans the return.\n";
    writeFileSync(join(r, "notes/return-to-ithaca.md"), doc);
    writeFileSync(
      join(r, "notes/route.md"),
      doc
        .replace("type: note", "type: note\ntitle: Return route")
        .replace("Odysseus plans the return.", "Odysseus visits [[Eumaeus hut]]."),
    );
    const result = await run(["next"]);
    expect(result.code).toBe(0);
    const { finding: first, counts: before } = JSON.parse(result.stdout);
    expect(first).toMatchObject({
      id: hygieneId("required-field", "notes/return-to-ithaca.md", "title"),
      field: "title",
      priorityReason: { severity: "error", urgency: "unknown" },
    });
    // A targeted refresh must find a lower-ranked item even while the title error is open.
    const linkId = hygieneId("broken-link", "notes/route.md", "Eumaeus hut");
    const refresh = await run(["next", "--finding", linkId, "--dry-run"]);
    expect(refresh.code, refresh.stderr).toBe(0);
    expect(JSON.parse(refresh.stdout)).toMatchObject({ finding: { id: linkId }, counts: before });
    const dismiss = await run(["dismiss", first.id, "--expect-fingerprint", first.fingerprint]);
    expect(dismiss.code).toBe(0);
    const secondResult = await run(["next"]);
    expect(secondResult.code).toBe(0);
    const { finding: second, counts: after } = JSON.parse(secondResult.stdout);
    expect(second.id).toBe(linkId);
    expect(second.sources).toEqual([
      { source: "audit", name: "broken-link", severity: "warning" },
      { source: "validation", name: "link-unresolved", severity: "warning" },
    ]);
    expect(after.dismissed).toBe(1);
    expect(after.eligibleRemaining).toBe(before.eligibleRemaining - 1);
    expect(second.line).toBe(8);
    expect(second.excerpt).toContain("[[Eumaeus hut]]");
  });

  test("unavailable module check returns a blocker rather than an empty backlog", async () => {
    const r = root();
    mkdirSync(join(r, "modules/navigation"), { recursive: true });
    writeFileSync(
      join(r, "modules/navigation/module.ts"),
      `
      import { defineModule } from "@schlessera/brain";
      export default defineModule({ name: "navigation", setup: () => ({
        hygieneChecks: [() => { throw new Error("fixture check unavailable"); }],
      }) });
    `,
    );
    writeFileSync(
      join(r, "brain.config.json"),
      JSON.stringify({ modules: { "./modules/navigation": {} } }),
    );
    const result = await runCli(r, ["hygiene", "next", "--json"]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({
      blocker: { kind: "checks", failedChecks: ["navigation"] },
    });
  });

  test("no configuration refuses the next indexing path", async () => {
    const r = root();
    async function check(run: typeof runCli, args: string[]) {
      const result = await run(r, args);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("No brain.config");
      expect(result.stdout).toBe("");
      expect(existsSync(join(r, "context/hygiene"))).toBe(false);
      expect(existsSync(join(r, ".brain-index", "brain.db"))).toBe(false);
    }
    await check(runCli, ["hygiene", "next", "--json"]);
    await check(runCliInProcess, ["hygiene", "--json", "next"]);
    await check(runCliInProcess, ["hygiene", "--json", "--", "next"]);
  });
});
