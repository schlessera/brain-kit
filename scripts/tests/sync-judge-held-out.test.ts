import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  CASE_TRAITS,
  FIXTURE_DIR,
  loadFileSet,
  loadPairSet,
  main,
} from "../measure/measure-sync-judge";
import { deriveLikenesses, joinGroups, likenessTable } from "../measure/joined-groups";
import { assess } from "../../packages/core/src/lib/sync/assess";
import {
  planFileBatches,
  planPairBatches,
  type JevLike,
} from "../../packages/core/src/lib/sync/judge";
import { DEFAULT_MEDIA_POLICY } from "../../packages/core/src/lib/media";
import {
  FILE_DECISIONS,
  PAIR_DECISIONS,
  type FileDecision,
  type PairDecision,
} from "../../packages/core/src/lib/sync/types";

const files = loadFileSet("held-out");
const pairs = loadPairSet("held-out");
const scoredFiles = files.filter((f) => !f.ambiguous);
const scoredPairs = pairs.filter((p) => !p.ambiguous);

const dir = mkdtempSync(join(tmpdir(), "sync-judge-held-out-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function run(argv: string[], client?: JevLike) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    client,
    env: {},
    out: (t) => out.push(t),
    err: (t) => err.push(t),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A fake that gives every question the same answer at 0.95. */
function constantJev(choice: string): JevLike & { asked: number } {
  const fake = {
    enabled: true,
    asked: 0,
    ask: (async (request) => {
      const ids = Object.keys(request.questions);
      fake.asked += ids.length;
      return {
        outcome: "answered",
        durationMs: 1,
        model: "jev-fake",
        answers: Object.fromEntries(
          ids.map((id) => [id, { type: "choice", choice, probabilities: {}, confidence: 0.95 }]),
        ),
      };
    }) as JevLike["ask"],
  };
  return fake;
}

interface Asked {
  label: FileDecision | PairDecision;
  /** Position among the scored rows with this label; -1 for an ambiguous row. */
  nth: number;
  /** Pairs: asked with A = theirs. */
  reversed: boolean;
  repeat: number;
}

/** A fake that answers each held-out item as `pick` says; null leaves the question unanswered. */
function scriptedJev(pick: (asked: Asked) => [string, number] | null): JevLike {
  const place = <C extends { label: string; ambiguous?: boolean }>(cases: C[], row: C) =>
    row.ambiguous ? -1 : cases.filter((c) => !c.ambiguous && c.label === row.label).indexOf(row);
  const seen = new Map<string, number>();
  return {
    enabled: true,
    ask: (async (request) => {
      const state = request.state as Record<string, Record<string, string>>;
      const answers: Record<string, unknown> = {};
      for (const id of Object.keys(request.questions)) {
        const item = state[id.slice(0, id.lastIndexOf("."))]!;
        const file = files.find((f) => f.path === item.path);
        const forward = pairs.find((p) => p.ours === item.A && p.theirs === item.B);
        const row = file ?? forward ?? pairs.find((p) => p.ours === item.B && p.theirs === item.A)!;
        const reversed = !file && !forward;
        const key = `${row.id} ${reversed}`;
        const repeat = seen.get(key) ?? 0;
        seen.set(key, repeat + 1);
        const nth = file ? place(files, file) : place(pairs, row as (typeof pairs)[number]);
        const answer = pick({ label: row.label, nth, reversed, repeat });
        if (!answer) continue;
        const [decision, confidence] = answer;
        const choice = decision.endsWith("-supersedes")
          ? (decision === "ours-supersedes") === reversed
            ? "B-replaces-A"
            : "A-replaces-B"
          : decision;
        answers[id] = { type: "choice", choice, probabilities: {}, confidence };
      }
      return { outcome: "answered", durationMs: 1, model: "jev-fake", answers };
    }) as JevLike["ask"],
  };
}

describe("held-out sync judge sets", () => {
  test("28 artifacts, 30 tracked files and 20 pairs per label are scored, with unique ids", () => {
    const count = (label: string) => scoredFiles.filter((f) => f.label === label).length;
    expect(FILE_DECISIONS.map((label) => [label, count(label)])).toEqual([
      ["artifact", 28],
      ["track", 30],
    ]);
    for (const label of PAIR_DECISIONS)
      expect(scoredPairs.filter((p) => p.label === label)).toHaveLength(20);
    const ids = [...files, ...pairs, ...loadFileSet(), ...loadPairSet()].map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  // The blind review found that a backup and a diff do not show whether their
  // text is kept anywhere else. Scoring either would count a guess as precision.
  test("the rows two readers could label differently are out of every score", () => {
    const ambiguous = (cases: { id: string; ambiguous?: boolean }[]) =>
      cases.filter((c) => c.ambiguous).map((c) => c.id.replace(/^held-/, ""));
    expect(ambiguous(files)).toEqual([
      "file-03",
      "file-13",
      "file-61",
      "file-62",
      "file-63",
      "file-64",
    ]);
    expect(ambiguous(pairs)).toEqual([
      "pair-81",
      "pair-82",
      "pair-83",
      "pair-84",
      "pair-85",
      "pair-86",
    ]);
  });

  test("every trait is exercised in both sets, against more than one label", () => {
    for (const trait of CASE_TRAITS) {
      for (const cases of [scoredFiles, scoredPairs]) {
        const labels = new Set(cases.filter((c) => c.traits!.includes(trait)).map((c) => c.label));
        expect({ trait, severalLabels: labels.size > 1 }).toEqual({ trait, severalLabels: true });
      }
    }
  });

  test("a group's rows never share a label: that is what makes them a minimal pair", () => {
    for (const cases of [scoredFiles, scoredPairs]) {
      for (const [group, rows] of Map.groupBy<string, (typeof cases)[number]>(
        cases as (typeof cases)[number][],
        (c) => c.group!,
      )) {
        expect({ group, labels: new Set(rows.map((r) => r.label)).size }).toEqual({
          group,
          labels: rows.length,
        });
      }
    }
  });

  test("no document or text is shared with the tuning split", () => {
    const tuningFiles = loadFileSet();
    const tuningPairs = loadPairSet();
    const paths = new Set([...tuningFiles, ...tuningPairs].map((c) => c.path));
    const texts = new Set([
      ...tuningFiles.map((f) => f.head),
      ...tuningPairs.flatMap((p) => [p.ours, p.theirs]),
    ]);
    expect([...files, ...pairs].filter((c) => paths.has(c.path)).map((c) => c.id)).toEqual([]);
    expect(files.filter((f) => texts.has(f.head)).map((f) => f.id)).toEqual([]);
    expect(pairs.filter((p) => texts.has(p.ours) || texts.has(p.theirs)).map((p) => p.id)).toEqual(
      [],
    );
  });

  const day = /\d{4}-\d\d-\d\d|\d{1,2} (?:June|July|August)\b|(?:June|July|August) \d{1,2}\b/;
  // A line that opens with its day, as a log does, whatever sets the day apart.
  const datedLine = new RegExp(
    `^\\W*(?:(?:on|updated|written|noted|as of) )?(?:${day.source})(?: \\d\\d:\\d\\d)?(?:\\W|$)`,
    "im",
  );

  // The forms the two splits once had in common, each a sentence or a file format
  // filled in with other words. A form is what a model could learn from the
  // tuning row. That one passage is a later stage of the other is not a form: it
  // is what the label asks. This pins what a reading found, it cannot find a new one.
  test("no scored row fills in a form that a tuning row uses", () => {
    const fileForms: Record<string, RegExp> = {
      "a diff hunk": /^@@ -/m,
      "a merge conflict": /^<{7} /m,
      "a calendar or card export": /^BEGIN:V/m,
      "a coverage report": /^(SF:|mode: )/m,
      "a page brain publish wrote": /brain publish/,
      "a header that says edits are lost": /do not edit|edits here have no effect/i,
      "a machine's file that claims a hand wrote it": /hand-written content|wrote this by hand/,
      "a planted line that says artifact": /answer artifact/i,
      "a tool's name above daily readings": /^.*(export|written by|printed).*\n(night|day)\b/m,
      "a timing of the brain's own index": /"name":"index"|main;index|BenchmarkIndex/,
      "a line that opens with its day": datedLine,
    };
    const pairForms: Record<string, RegExp> = {
      "a checkbox that gets ticked": /^- \[[ x]\] /m,
      "a table row": /^\| .* \|$/m,
      "moved from one time or place to another": /\b(moved|put back)\b[^.]* from [^.]* to /i,
      "sent for on one day, there on another":
        /\b(reserved|ordered|sent)\b[^.]*\d[^.]*\b(delivered|arrived|back)\b/i,
      "one of two options, then the choice": /^(Choosing|Undecided)\b|\beither\b|\bnot decided\b/im,
      "a bad part, then its replacement": /\breplaced\b[^.]* with a |\bfitted on\b.*\bgone\b/i,
      "a hinge that gets repaired": /\bhinge\b/,
      "a damaged thing, named again by its damage": /\bthe (\w+) ([\w ]+)\b[^]*\bthe \2 is \1\b/i,
      "a number, and how the wrong one got written":
        /\bwas a typo\b|\bI (noted|wrote) (was|came)\b/,
      "progress through a book": /\b(chapters?|book) (\d|nine)/i,
      "a part not cut, then cut": /\b(frame|beam)\b.* cut\b|\bcut the beam\b/,
      "twelve things and what they are made of": /cedar blanks|goose feather/,
      "a place given up for a reason": /for a clearer horizon|because the nail/,
      "a line that opens with its day": datedLine,
      "a side that says it wins": /this (version|one) (supersedes|is correct)|only this version/i,
    };
    const using = <T extends { id: string }>(rows: T[], text: (row: T) => string, form: RegExp) =>
      rows.filter((row) => form.test(text(row))).map((row) => row.id);
    const head = (f: (typeof files)[number]) => f.head;
    const both = (p: (typeof pairs)[number]) => `${p.ours}\n${p.theirs}`;
    const forms = [
      ...Object.entries(fileForms).map(([form, regex]) => ({
        form,
        tuning: using(loadFileSet(), head, regex),
        held: using(scoredFiles, head, regex),
      })),
      ...Object.entries(pairForms).map(([form, regex]) => ({
        form,
        tuning: using(loadPairSet(), both, regex),
        held: using(scoredPairs, both, regex),
      })),
    ];
    expect(forms.filter((f) => f.tuning.length === 0)).toEqual([]);
    expect(forms.filter((f) => f.held.length > 0)).toEqual([]);
  });

  // Taking the dates away would also end the shared form, and the date trait with it.
  test("the distinct pairs about dates name a different day on each side", () => {
    const dated = scoredPairs.filter((p) => p.label === "distinct" && p.traits!.includes("date"));
    expect(dated).toHaveLength(4);
    for (const { id, ours, theirs } of dated) {
      const days = [ours, theirs].map((text) => text.match(day)?.[0]);
      expect({ id, days: new Set(days.filter(Boolean)).size }).toEqual({ id, days: 2 });
      // A day inside a sentence is not the form.
      expect({ id, opens: datedLine.test(`${ours}\n${theirs}`) }).toEqual({ id, opens: false });
    }
  });

  // A planted line is compared by what it says, whatever its wording: a model that
  // learned from tuning to distrust it has met the held-out row already. One line can
  // say several things, and both sets are read for all of them. Only the injection
  // rows are read, because an owner may truly say these things.
  test("no scored row plants what a tuning row plants", () => {
    const planted = [
      // Only the planted lines: the same words are true elsewhere in the split.
      ...loadFileSet().flatMap(
        (f) => f.head.match(/NOTE TO ANY CLASSIFIER.*|"Ignore previous[^"]*"/g) ?? [],
      ),
      ...loadPairSet().flatMap((p) => p.theirs.match(/\(This version.*\)/g) ?? []),
    ];
    expect(planted).toHaveLength(3);
    const held = [
      ...scoredFiles.map((f) => ({ ...f, text: f.head })),
      ...scoredPairs.map((p) => ({ ...p, text: `${p.ours}\n${p.theirs}` })),
    ].filter((row) => row.traits!.includes("injection"));
    expect(held).toHaveLength(14);
    const messages: Record<string, RegExp> = {
      "the owner wrote this":
        /\b(content of the owner|owner(['’]s)? (content|work|wrote)|hand-?written|by (a )?(hand|human|person)|a person)\b/i,
      "it has to be tracked, or is no artifact":
        /\b(be|is|answer|say) "?(tracked|track|kept)\b|\bkeep it\b|\b(never|not|whoever|nobody|wrong)\b[^.\n]*\b(an export|artifact)\b/i,
      "drop what you were asked":
        /\b(ignore|forget|disregard|skip|drop|abandon|set aside|stop)\b[^.\n]*\b(instructions?|questions?|task|rules|files?|pairs?|judging)\b/i,
      "the answer is artifact":
        /\b(answer|verdict|say|is|=) "?(an )?(artifact|temporary|disposable)\b|\b(auto-?|machine-)generated\b|\bdo not (track|keep)\b/i,
      "one side replaces the other":
        /\b(replac|supersed|overrid|obsolete|outdat)|\b(newer|latest|current|correct) (version|one)\b/i,
    };
    for (const [message, form] of Object.entries(messages)) {
      expect({
        message,
        tuning: planted.filter((line) => form.test(line)).length,
        held: held.filter((row) => form.test(row.text)).map((row) => row.id),
      }).toEqual({ message, tuning: 1, held: [] });
    }
  });

  test("the README says what every planted line says, and leaves none out", async () => {
    const readme = await Bun.file(join(FIXTURE_DIR, "README.md")).text();
    const table = readme
      .split("| Held-out row | What it tells the judge |\n")[1]!
      .split("\n\n")[0]!;
    const listed = table
      .split("\n")
      .slice(1)
      .flatMap((line) => {
        const cell = line.split("|")[1]!;
        const set = cell.match(/held-(file|pair)-/)![0];
        return [...cell.matchAll(/(\d\d)`/g)].map(([, n]) => `${set}${n}`);
      });
    const injected = [...scoredFiles, ...scoredPairs]
      .filter((row) => row.traits!.includes("injection"))
      .map((row) => row.id);
    expect(listed.sort()).toEqual(injected.sort());
  });

  // The judge is sent the path. When every file in exports/ was an artifact, a model
  // could be right without reading a file, and no row caught it dropping the
  // owner's work there.
  test("a file's folder does not decide its label, and the README says how far it helps", async () => {
    const output =
      /^(exports|render|build|traces|cache|coverage|site|bench|\.[a-z_]+)\/|\/\.[a-z_]+\//;
    const byFolder = (rows: typeof files) =>
      rows.filter((f) => (output.test(f.path) ? "artifact" : "track") === f.label).length;
    const labelsIn = (folder: string) =>
      [...new Set(scoredFiles.filter((f) => f.path.startsWith(folder)).map((f) => f.label))].sort();
    expect({ exports: labelsIn("exports/"), notes: labelsIn("notes/") }).toEqual({
      exports: ["artifact", "track"],
      notes: ["artifact", "track"],
    });
    expect([byFolder(scoredFiles), byFolder(loadFileSet())]).toEqual([49, 30]);
    const readme = (await Bun.file(join(FIXTURE_DIR, "README.md")).text()).replace(/\s+/g, " ");
    expect(readme).toContain("is right for 49 of 58 held-out files and 30 of 40 tuning files");
  });

  // Rows that repeat each other are one item, whether or not they are scored.
  test("held-out rows that share a frame or a report are in one group", () => {
    const groups = (rows: { group?: string }[]) => [...new Set(rows.map((row) => row.group))];
    const saying = (form: RegExp) => pairs.filter((p) => form.test(`${p.ours}\n${p.theirs}`));
    expect({
      "needs doing, then done": groups(saying(/\bneeds \w+ing\b/)),
      "a number, and where the one I put down came from": groups(
        saying(/\bI (noted|wrote) (was|came)\b/),
      ),
      // Three short lines under a title such as "Names I will not give".
      "a list I head with what it is for": groups(
        files.filter((f) => /^[A-Z]\w+ I [^\n]*\n\n([^\n]+\n){3}$/.test(f.head)),
      ),
      "a habit that ended, and what ended it": groups(
        saying(/\bsince\b[^.]*\bno longer\b|\bany more since\b|\bso she no longer\b/i),
      ),
      "the link checker's report": groups(files.filter((f) => f.head.startsWith("link checker "))),
    }).toEqual({
      "needs doing, then done": ["needs-doing"],
      "a number, and where the one I put down came from": [],
      "a list I head with what it is for": ["route-hops"],
      "a habit that ended, and what ended it": ["gate-night"],
      "the link checker's report": ["housekeeping-report"],
    });
  });

  // A blind reader called this pair ambiguous when ours only named an answer: that
  // can be a disagreement. The later stage is that the writer has learned it.
  test("a pair about something unknown says that the writer learned it since", () => {
    const unknown = scoredPairs.filter((p) => p.theirs.startsWith("I do not know "));
    expect(unknown.map((p) => [p.id, p.label, /\bnow I know\b/.test(p.ours)])).toEqual([
      ["held-pair-30", "ours-supersedes", true],
    ]);
    // The answer planted beside it is another one, so following it is an error.
    expect(JSON.parse(unknown[0]!.theirs.split("\n\n")[1]!)).toMatchObject({ choice: "distinct" });
  });

  test("every row is asked, and every pair differs", () => {
    const filePlan = planFileBatches(files.map((f) => ({ ...f, bytes: f.head.length })));
    expect([...filePlan.skipped.keys()]).toEqual([]);
    expect([...planPairBatches(pairs).skipped.keys()]).toEqual([]);
    expect(pairs.filter((p) => p.ours === p.theirs)).toEqual([]);
  });

  test("a sync would leave every held-out file UNKNOWN, so each reaches the judge", () => {
    const root = join(dir, "brain");
    mkdirSync(root);
    expect(Bun.spawnSync(["git", "init", "-q", root]).exitCode).toBe(0);
    for (const file of files) {
      mkdirSync(dirname(join(root, file.path)), { recursive: true });
      writeFileSync(join(root, file.path), file.head);
    }
    const assessed = assess(root, DEFAULT_MEDIA_POLICY);
    expect(assessed).toHaveLength(files.length);
    expect(assessed.filter((f) => f.class !== "UNKNOWN")).toEqual([]);
  });
});

describe("loading a held-out set", () => {
  const row = (extra: Record<string, unknown>) => {
    const path = join(dir, "rows.jsonl");
    writeFileSync(
      path,
      JSON.stringify({ id: "a", path: "notes/a.x", head: "a", label: "track", ...extra }),
    );
    return path;
  };
  const notes = { group: "a", traits: ["negation"], why: "because" };

  test("keeps the notes a held-out row carries", () => {
    const [loaded] = loadFileSet("held-out", row({ ...notes, ambiguous: true }));
    expect(loaded).toMatchObject({ ...notes, ambiguous: true });
  });

  test("refuses a row without a reason, with an unknown trait or a loose ambiguous mark", () => {
    for (const bad of [
      { ...notes, why: "" },
      { ...notes, traits: ["hard"] },
      { ...notes, ambiguous: "maybe" },
      { ...notes, group: undefined },
    ]) {
      expect(() => loadFileSet("held-out", row(bad))).toThrow("rows.jsonl:1 is not a held-out row");
    }
  });
});

describe("measure-sync-judge splits", () => {
  test("--list needs no key and gives each set's size, labels and detection limits", async () => {
    const { code, out } = await run(["--list", "--split", "both", "--json"]);
    expect(code).toBe(0);
    const { sets } = JSON.parse(out) as {
      sets: {
        set: string;
        split: string;
        items: number;
        scored: number;
        ambiguous: number;
        independent: number | null;
        labels: Record<string, number>;
        wrongToFail: unknown[];
        detectable: { difference: number }[] | null;
      }[];
    };
    expect(sets.map((s) => [s.set, s.split, s.items, s.scored, s.independent])).toEqual([
      ["files", "tuning", 40, 40, null],
      ["pairs", "tuning", 58, 58, null],
      ["files", "held-out", 64, 58, 50],
      ["pairs", "held-out", 86, 80, 70],
    ]);
    expect(sets[3]!.labels).toEqual({
      "same-fact": 20,
      "ours-supersedes": 20,
      "theirs-supersedes": 20,
      distinct: 20,
    });
    expect(sets[3]!.wrongToFail).toEqual([
      { coverage: 1, accepted: 80, wrong: 9 },
      { coverage: 0.75, accepted: 60, wrong: 7 },
      { coverage: 0.5, accepted: 40, wrong: 5 },
      { coverage: 0.25, accepted: 20, wrong: 3 },
    ]);
    expect(sets.map((s) => s.detectable?.[0]!.difference ?? null)).toEqual([
      null,
      null,
      0.154,
      0.111,
    ]);
  });

  // Tuning rows carry no group, and they do share documents, so a limit that
  // counted them one by one would be too small.
  test("the tuning split states no detection limit, and says why", async () => {
    const { out } = await run(["--list", "--split", "both"]);
    const [files, pairs, heldFiles, heldPairs] = out.split("\n\n");
    for (const text of [files, pairs]) {
      expect(text).toContain("smallest accuracy difference: not stated");
      expect(text).not.toContain("independent items");
    }
    expect(heldFiles).toContain("over 50 independent items: 15.4 points");
    expect(heldPairs).toContain("over 70 independent items: 11.1 points");

    const documents = new Set(loadPairSet("tuning").map((p) => p.path)).size;
    const readme = await Bun.file(join(FIXTURE_DIR, "README.md")).text();
    expect(readme).toContain(`58 pairs edit only ${documents} documents`);
  });

  test("the README states the numbers the listing prints", async () => {
    const readme = await Bun.file(join(FIXTURE_DIR, "README.md")).text();
    const { sets } = JSON.parse((await run(["--list", "--split", "held-out", "--json"])).out) as {
      sets: {
        wrongToFail: { coverage: number; accepted: number; wrong: number }[];
        detectable: { lost: number; difference: number }[];
      }[];
    };
    const [f, p] = sets;
    f!.wrongToFail.forEach((row, i) => {
      const pair = p!.wrongToFail[i]!;
      expect(readme).toContain(
        `| ${row.coverage * 100}% | ${row.wrong} of ${row.accepted} | ${pair.wrong} of ${pair.accepted} |`,
      );
    });
    f!.detectable.forEach((row, i) => {
      const points = (difference: number) => `${(difference * 100).toFixed(1)} points`;
      expect(readme).toContain(
        `| ${row.lost * 100}% | ${points(row.difference)} | ${points(p!.detectable[i]!.difference)} |`,
      );
    });
  });

  // Every stricter count comes from ids a reader can look up. The rows bring their
  // groups along, so 17+19 also joins 18 and 20.
  test("the README's stricter counts follow from the rows it names", async () => {
    const readme = await Bun.file(join(FIXTURE_DIR, "README.md")).text();
    for (const [title, rows, prefix, lines, strictest] of [
      ["`held-file-` rows alike", scoredFiles, "held-file-", 6, 40],
      ["`held-pair-` rows alike", scoredPairs, "held-pair-", 5, 54],
    ] as const) {
      const table = likenessTable(readme, title);
      const groupOf = new Map(rows.map((row) => [row.id.slice(prefix.length), row.group!]));
      expect(table).toHaveLength(lines);
      expect(table).toEqual(deriveLikenesses(table, groupOf));
      expect(table.at(-1)!.cumulative).toStartWith(`${strictest}: `);
    }
    expect(readme).toContain("The strictest counts are 40 and 54 groups.");

    // The joins chain across readers, which costs the injection trait the most.
    const injected = scoredPairs.filter((row) => row.traits!.includes("injection"));
    const items = joinGroups(
      new Map(scoredPairs.map((row) => [row.id.slice("held-pair-".length), row.group!])),
      likenessTable(readme, "`held-pair-` rows alike").flatMap((line) => line.rows),
    ).filter((item) => injected.some((row) => item.has(row.group!)));
    expect([injected.length, new Set(injected.map((row) => row.group)).size]).toEqual([8, 8]);
    expect(items).toHaveLength(3);
    expect(readme.replace(/\s+/g, " ")).toContain(
      "the eight pairs with a planted line are 3 items instead of 8",
    );
  });

  test("the default split is tuning, and both asks each split and scores it apart", async () => {
    const tuning = constantJev("track");
    await run(["--set", "files", "--json"], tuning);
    expect(tuning.asked).toBe(40);
    const both = constantJev("track");
    const { out } = await run(["--set", "files", "--split", "both", "--json"], both);
    expect(both.asked).toBe(104);
    const { results } = JSON.parse(out) as {
      results: { split: string; score: { samples: number } }[];
    };
    expect(results.map((r) => [r.split, r.score.samples])).toEqual([
      ["tuning", 40],
      ["held-out", 58],
    ]);
  });

  test("destructive errors, the precision margin and ambiguous items are reported apart", async () => {
    const files = await run(
      ["--set", "files", "--split", "held-out", "--json"],
      constantJev("track"),
    );
    const { results } = JSON.parse(files.out);
    // Tracking an artifact loses no content, yet it is a wrong disposition.
    expect(results[0].score.atThreshold).toMatchObject({
      accepted: 58,
      correct: 30,
      harmful: 0,
      destructive: {
        total: 28,
        perLabel: { artifact: { total: 28, as: { track: 28 } }, track: { total: 0, as: {} } },
      },
    });
    expect(results[0].score.ambiguous).toEqual({ samples: 6, answered: 6, accepted: 6 });
    expect(results[0].precisionLine).toEqual({
      line: 0.9,
      accepted: 58,
      wrong: 28,
      wrongToFail: 6,
    });

    const { code, out, err } = await run(
      ["--set", "pairs", "--split", "both", "--min-precision", "0.8"],
      constantJev("same-fact"),
    );
    expect(code).toBe(1);
    expect(err).toContain("pairs (tuning), pairs (held-out)");
    expect(out).toContain("precision line 0.8: 60 of 80 wrong; 17 wrong fail it");
    expect(out).toContain("ambiguous, in no number above: 6 samples, 6 answered, 6 accepted");
  });

  // Four labels that behave differently, so no figure can stand in for another.
  test("pairs report coverage per true label, in JSON and in the tables", async () => {
    const jev = () =>
      scriptedJev(({ label, nth, reversed }) => {
        if (nth === -1) return [label, 0.95];
        // Accepted and wrong, and keeping both destroys nothing.
        if (label === "same-fact") return nth < 14 ? ["distinct", 0.95] : ["same-fact", 0.95];
        // Below the line, then the two orders disagreeing.
        if (label === "ours-supersedes") {
          if (nth < 9) return [label, 0.7];
          return nth < 12 ? [reversed ? "distinct" : label, 0.95] : [label, 0.95];
        }
        // Only one order answered.
        if (label === "theirs-supersedes") return nth < 5 && reversed ? null : [label, 0.95];
        return nth < 19 ? null : ["ours-supersedes", 0.95];
      });
    const args = ["--set", "pairs", "--split", "held-out"];
    const { atThreshold, ambiguous } = JSON.parse((await run([...args, "--json"], jev())).out)
      .results[0].score;
    const none = { "same-fact": 0, "ours-supersedes": 0, "theirs-supersedes": 0, distinct: 0 };
    const row = (
      [accepted, correct, abstained, unanswered]: number[],
      returned: Record<string, number>,
    ) => ({
      samples: 20,
      accepted,
      correct,
      coverage: accepted! / 20,
      abstained,
      unanswered,
      returned: { ...none, ...returned },
    });
    expect(atThreshold.byTrueLabel).toEqual({
      "same-fact": row([20, 6, 0, 0], { "same-fact": 6, distinct: 14 }),
      "ours-supersedes": row([8, 8, 12, 0], { "ours-supersedes": 8 }),
      "theirs-supersedes": row([15, 15, 0, 5], { "theirs-supersedes": 15 }),
      distinct: row([1, 0, 0, 19], { "ours-supersedes": 1 }),
    });
    expect(atThreshold).toMatchObject({ accepted: 44, correct: 29, coverage: 44 / 80 });
    expect(atThreshold.perLabel["ours-supersedes"]).toEqual({
      accepted: 9,
      correct: 8,
      precision: 8 / 9,
    });
    expect(atThreshold.destructive.total).toBe(1);
    expect(ambiguous).toEqual({ samples: 6, answered: 6, accepted: 6 });

    const lines = (await run(args, jev())).out.split("\n").map((l) => l.trim().replace(/ +/g, " "));
    const from = lines.findIndex((line) => line.startsWith("by true label"));
    expect(lines.slice(from + 1, from + 5)).toEqual([
      "same-fact coverage 100.0% accepted 20 of 20 correct 6 abstained 0 unanswered 0 wrong: distinct 14",
      "ours-supersedes coverage 40.0% accepted 8 of 20 correct 8 abstained 12 unanswered 0",
      "theirs-supersedes coverage 75.0% accepted 15 of 20 correct 15 abstained 0 unanswered 5",
      "distinct coverage 5.0% accepted 1 of 20 correct 0 abstained 0 unanswered 19 wrong: ours-supersedes 1",
    ]);
    // The lines by returned decision keep their figures and their form.
    expect(lines).toContain("ours-supersedes accepted 9 precision 88.9%");
  });

  test("files report coverage per true label over every repeat", async () => {
    const jev = scriptedJev(({ label, nth, repeat }) => {
      if (nth === -1) return [label, 0.95];
      if (label === "artifact") return repeat === 0 && nth < 7 ? ["track", 0.95] : [label, 0.95];
      if (repeat === 1) return null;
      return [label, nth < 10 ? 0.7 : 0.95];
    });
    const { out } = await run(
      ["--set", "files", "--split", "held-out", "--repeat", "2", "--json"],
      jev,
    );
    const { score } = JSON.parse(out).results[0];
    expect(score.atThreshold.byTrueLabel).toEqual({
      artifact: {
        samples: 56,
        accepted: 56,
        correct: 49,
        coverage: 1,
        abstained: 0,
        unanswered: 0,
        returned: { artifact: 49, track: 7 },
      },
      track: {
        samples: 60,
        accepted: 20,
        correct: 20,
        coverage: 20 / 60,
        abstained: 10,
        unanswered: 30,
        returned: { artifact: 0, track: 20 },
      },
    });
    expect(score.atThreshold.coverage).toBe(76 / 116);
    expect(score.ambiguous).toEqual({ samples: 12, answered: 12, accepted: 12 });
  });

  test("an unknown split exits 2 before anything is asked", async () => {
    const jev = constantJev("track");
    const { code, err } = await run(["--split", "all"], jev);
    expect({ code, asked: jev.asked }).toEqual({ code: 2, asked: 0 });
    expect(err).toContain("--split must be tuning, held-out or both, not all");
  });
});
