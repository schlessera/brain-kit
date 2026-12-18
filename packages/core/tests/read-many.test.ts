/**
 * The bounded multi-read operation (#3642) behind `brain_read_many` and
 * `brain read-many`: caps, item kinds, paging, versions, duplicates,
 * containment, input refusal, work limits and cancellation. The contract is
 * docs/decisions/bounded-multi-read.md; the surfaces have their own tests
 * (mcp-contract, cli-read-many, the pi brain-read-many tests).
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { unified } from "unified";

import { readDocument } from "../src/lib/ops/read";
import {
  READ_MANY_MAX_FILE_BYTES,
  READ_MANY_MAX_REQUESTS,
  readMany,
  ReadManyRequestError,
  type ReadManyIo,
  type ReadManyRequest,
  type ReadManyResult,
} from "../src/lib/ops/read-many";
import { cleanup, makeTempBrain } from "./cli-harness";

const DATE = "2026-07-12";
let root: string;
let outside: string;

const note = (title: string, body: string, extra = "") =>
  `---\ntype: note\ntitle: "${title}"\nupdated: ${DATE}\n${extra}---\n\n${body}`;
const DOCS: Record<string, string> = {
  "notes/crew-ledger.md": note(
    "Crew ledger",
    "## Count\n\nSix hundred men left Troy in twelve ships.\n\n## Losses\n\nRecorded in the frontmatter.\n",
    "crew:\n" + Array.from({ length: 600 }, (_, i) => `  - "Oarsman ${i + 1}"`).join("\n") + "\n",
  ),
  "journal/passage-log.md": note(
    "Passage log",
    "# Passage log\n\n" +
      Array.from(
        { length: 240 },
        (_, i) => `## Day ${i + 1}\n\nThe raft holds on day ${i + 1}.\n`,
      ).join("\n"),
  ),
  "studies/raw-bearings.md": note(
    "Raw bearings",
    Array.from({ length: 1200 }, (_, i) => `Pleiades ${i % 90} deg, the Bear on the left;`).join(
      " ",
    ) + "\n",
  ),
  "notes/names.md": note(
    "Names",
    "## Names\n\n" +
      Array.from(
        { length: 60 },
        (_, i) => `${i}. Ὀδυσσεύς 奥德修斯 \u{1F6F6}\u{1F6F6} "polytropos" \\ path\\to\\raft\tcol`,
      ).join("\n") +
      '\n\n## Epithets\n\n"much-enduring"\n',
  ),
  "notes/raft.md": note(
    "Raft",
    "## Build\n\nTimber from Calypso's grove.\n\n### Day 1\n\nCut.\n\n### Day 2\n\nJoined.\n\n## Launch\n\nSeventeen days to Scheria.\n",
  ),
  ...Object.fromEntries(
    Array.from({ length: 20 }, (_, i) => [
      `notes/stop-${i}.md`,
      note(`Stop ${i}`, `## Stop ${i}\n\n${"The crew rows past the headland. ".repeat(42)}\n`),
    ]),
  ),
};

const read = (input: unknown, opts?: Parameters<typeof readMany>[2]) => readMany(root, input, opts);
const kinds = (r: ReadManyResult) =>
  r.items.map((i) => (i.kind === "error" ? `error:${i.code}` : i.kind));
const len = (v: unknown) => JSON.stringify(v).length;
const hash = (text: string | Buffer) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const lineCount = (text: string) => text.split("\n").length - Number(text.endsWith("\n"));
const logHeadings = ["Passage log", ...Array.from({ length: 240 }, (_, i) => `Day ${i + 1}`)];

beforeAll(() => {
  root = makeTempBrain();
  for (const [path, text] of Object.entries(DOCS)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  outside = `${root}-outside.md`;
  writeFileSync(outside, "Polyphemus keeps this cave closed.\n");
  symlinkSync(outside, join(root, "notes/escape-link.md"));
  symlinkSync(join(root, "notes/raft.md"), join(root, "notes/raft-alias.md"));
});

afterAll(() => {
  cleanup(root);
  rmSync(outside, { force: true });
});

const SCENARIOS: Record<string, ReadManyRequest[]> = {
  small: [{ path: "me/identity.md" }, { path: "notes/raft.md" }],
  frontmatter: [{ path: "notes/crew-ledger.md" }],
  headings: [{ path: "journal/passage-log.md" }],
  hugeLine: [{ path: "studies/raw-bearings.md" }],
  mixed: [{ path: "notes/names.md" }],
  sections: [
    { path: "notes/raft.md", section: "build" },
    { path: "journal/passage-log.md", section: "Day 17" },
  ],
  refused: [
    { path: "missing.md" },
    { path: "../x.md" },
    { path: "/etc/hosts" },
    { path: "notes/escape-link.md" },
    { path: "notes" },
    { path: "me/identity.md", section: "No such" },
  ],
  duplicates: [
    { path: "notes/raft.md" },
    { path: "./notes/raft.md" },
    { path: "notes/raft-alias.md" },
    { path: "notes/raft.md", section: "BUILD" },
    { path: "notes/raft.md", section: "build" },
  ],
  overflow: Array.from({ length: 20 }, (_, i) => ({ path: `notes/stop-${i}.md` })),
};

describe("caps", () => {
  test("every scenario keeps the whole result and each item within the caps, at the default and the smallest caps", async () => {
    for (const [id, requests] of Object.entries(SCENARIOS)) {
      for (const caps of [
        {},
        { max_total_chars: 2_000, max_item_chars: 512 },
        { max_total_chars: 40_000, max_item_chars: 40_000 },
      ]) {
        const input = { requests, ...caps };
        if (id === "overflow" && caps.max_total_chars === 2_000) {
          // Twenty stubs cannot fit. This is the only refused combination.
          const resolve = () => {
            throw new Error("resolved a path before refusing the budget");
          };
          const rejected = read(input, { resolve });
          await expect(rejected).rejects.toBeInstanceOf(ReadManyRequestError);
          await expect(rejected).rejects.toThrow("max_total_chars is too small");
          continue;
        }
        const result = await read(input);
        expect(result).toMatchObject({
          max_total_chars: caps.max_total_chars ?? 24_000,
          max_item_chars: caps.max_item_chars ?? 8_000,
        });
        expect(len(result), `TOTAL_CAP ${id}`).toBeLessThanOrEqual(result.max_total_chars);
        for (const item of result.items)
          expect(len(item), `ITEM_CAP ${id}`).toBeLessThanOrEqual(result.max_item_chars);
        expect(
          result.items.map(({ index, path, section }) => [index, path, section]),
          `ORDER ${id}`,
        ).toEqual(requests.map(({ path, section }, i) => [i, path, section]));
      }
    }
  });

  test("the default caps are 24,000 total and 8,000 per item; a smaller total lowers the item default", async () => {
    const r = await read({ requests: [{ path: "me/identity.md" }] });
    expect([r.max_total_chars, r.max_item_chars]).toEqual([24_000, 8_000]);
    const small = await read({ requests: [{ path: "me/identity.md" }], max_total_chars: 5_000 });
    expect([small.max_total_chars, small.max_item_chars]).toEqual([5_000, 5_000]);
  });

  test("twenty notes overflow the default total: order holds, later ones shrink to outlines, the last to a stub", async () => {
    const r = await read({ requests: SCENARIOS.overflow });
    expect(len(r)).toBeLessThanOrEqual(24_000);
    const k = kinds(r);
    const firstOutline = k.indexOf("outline");
    const firstStub = k.indexOf("error:budget_exhausted");
    expect(firstOutline).toBeGreaterThan(0);
    expect(firstStub).toBeGreaterThan(firstOutline);
    expect(k).toEqual(
      SCENARIOS.overflow.map((_, i) =>
        i < firstOutline ? "full" : i < firstStub ? "outline" : "error:budget_exhausted",
      ),
    );
    expect(r.truncated).toBe(true);
  });

  test("at a tight total, items larger than their reserved stub become stubs and the cap still holds", async () => {
    // Refusals carry a longer message than the budget_exhausted stub each item reserves.
    const requests = Array.from({ length: READ_MANY_MAX_REQUESTS }, (_, i) => ({
      path: `../ithaca/${"suitor-".repeat(8)}${i}.md`,
    }));
    // Find the first accepted character budget, including the envelope and commas.
    let low = 2_000;
    let total = 10_000;
    while (low < total) {
      const mid = Math.floor((low + total) / 2);
      try {
        await read({ requests, max_total_chars: mid, max_item_chars: 512 });
        total = mid;
      } catch (e) {
        expect(e).toBeInstanceOf(ReadManyRequestError);
        low = mid + 1;
      }
    }
    await expect(
      read({ requests, max_total_chars: total - 1, max_item_chars: 512 }),
    ).rejects.toThrow("max_total_chars is too small");
    const smallest = await read({ requests, max_total_chars: total, max_item_chars: 512 });
    expect(len(smallest), "TIGHT_TOTAL_CAP").toBeLessThanOrEqual(total);
    expect(kinds(smallest)).toEqual(requests.map(() => "error:budget_exhausted"));
    // Admission reserves "false" for truncated. The actual "true" saves one character.
    expect(len(smallest)).toBeGreaterThanOrEqual(total - 1);
    const mixed = await read({ requests, max_total_chars: total + 200, max_item_chars: 512 });
    expect(len(mixed), "TIGHT_TOTAL_CAP").toBeLessThanOrEqual(total + 200);
    expect(kinds(mixed)[0]).toBe("error:refused");
    expect(kinds(mixed).at(-1)).toBe("error:budget_exhausted");
  });

  test("a request whose stub cannot fit max_item_chars refuses the whole call", async () => {
    await expect(
      read({ requests: [{ path: "\u0001".repeat(200) }], max_item_chars: 512 }),
    ).rejects.toBeInstanceOf(ReadManyRequestError);
  });
});

describe("item kinds", () => {
  test("whole files that fit and plain pages skip Markdown parsing", async () => {
    const parse = spyOn(Object.getPrototypeOf(unified()), "parse");
    try {
      const path = "notes/raft.md";
      const r = await read({ requests: [{ path }, { path, offset: 1, column: 1 }] });
      expect(r.items[0]).toMatchObject({ kind: "full", content: DOCS[path] });
      expect(r.items[1]).toMatchObject({ kind: "partial", text: DOCS[path]!.slice(1) });
      expect(parse).not.toHaveBeenCalled();
      expect(kinds(await read({ requests: SCENARIOS.headings }))).toEqual(["outline"]);
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });

  test("sections share one Markdown parse per snapshot, including through a link", async () => {
    const path = "notes/raft.md";
    const parse = spyOn(Object.getPrototypeOf(unified()), "parse");
    try {
      const r = await read({
        requests: [
          { path, section: "Build" },
          { path: "notes/raft-alias.md", section: "Day 1" },
          { path, section: "Day 3" },
        ],
      });
      expect(kinds(r)).toEqual(["full", "full", "error:section_not_found"]);
      expect(r.items[1]).toMatchObject({ content: "### Day 1\n\nCut.\n\n" });
      expect(parse).toHaveBeenCalledTimes(1);

      writeFileSync(join(root, path), DOCS[path]!.replace("Day 1", "Day 3"));
      const next = await read({ requests: [{ path, section: "Day 3" }] });
      expect(next.items[0]).toMatchObject({ kind: "full", content: "### Day 3\n\nCut.\n\n" });
      expect(parse).toHaveBeenCalledTimes(2);
    } finally {
      parse.mockRestore();
      writeFileSync(join(root, path), DOCS[path]!);
    }
  });

  test("full items are byte for byte what brain_read returns, sections included", async () => {
    const requests = [...SCENARIOS.small, ...SCENARIOS.sections, ...SCENARIOS.mixed];
    const r = await read({ requests, max_total_chars: 40_000, max_item_chars: 40_000 });
    for (const [i, req] of requests.entries()) {
      const item = r.items[i]!;
      expect(item.kind, req.path).toBe("full");
      expect(item, `SAME_AS_BRAIN_READ ${req.path}`).toMatchObject({
        content: readDocument(root, { path: req.path, section: req.section }),
      });
      expect(Object.keys(item)).not.toContain("bytes");
    }
    expect(r.truncated).toBe(false);
  });

  test("discriminators at the default caps", async () => {
    const expected: Record<string, string[]> = {
      small: ["full", "full"],
      frontmatter: ["outline"],
      headings: ["outline"],
      hugeLine: ["partial"],
      mixed: ["full"],
      sections: ["full", "full"],
      refused: [
        "error:not_found",
        "error:refused",
        "error:refused",
        "error:refused",
        "error:not_a_file",
        "error:section_not_found",
      ],
      duplicates: ["full", "duplicate", "duplicate", "full", "duplicate"],
    };
    for (const [id, want] of Object.entries(expected))
      expect(kinds(await read({ requests: SCENARIOS[id] })), id).toEqual(want);
  });

  test("a large frontmatter is counted, not returned, when it does not fit; the headings still are", async () => {
    const [item] = (await read({ requests: SCENARIOS.frontmatter })).items;
    if (item!.kind !== "outline") throw new Error(`expected an outline, got ${item!.kind}`);
    expect(item.frontmatter).toBeUndefined();
    const ledger = DOCS["notes/crew-ledger.md"]!;
    expect(item.frontmatter_chars).toBe(ledger.indexOf("\n## Count"));
    expect(item.frontmatter_chars).toBeGreaterThan(8_000);
    expect(item.headings.map((h) => h.text)).toEqual(["Count", "Losses"]);
    expect(item.next).toEqual({ offset: 1 });
  });

  test("an outline over many headings lists a prefix and counts the rest", async () => {
    const [item] = (await read({ requests: SCENARIOS.headings })).items;
    if (item!.kind !== "outline") throw new Error("expected an outline");
    const log = DOCS["journal/passage-log.md"]!;
    const start = log.indexOf("# Passage log");
    expect(item.frontmatter).toBe(log.slice(0, start - 1));
    expect(item.headings.map((h) => h.text)).toEqual(logHeadings.slice(0, item.headings.length));
    expect(item.headings[0]).toEqual({
      level: 1,
      text: "Passage log",
      est_tokens: Math.ceil((log.length - start) / 4),
    });
    expect(item.headings.length + (item.omitted_headings ?? 0)).toBe(241);
    expect(item.omitted_headings).toBeGreaterThan(0);
  });

  test("a section with subheadings outlines them; one without pages", async () => {
    const r = await read({
      requests: [
        { path: "notes/raft.md", section: "Build" },
        { path: "notes/raft.md", section: "Launch" },
      ],
      max_total_chars: 2_000,
      max_item_chars: 512,
    });
    // Both fit whole at 512: shrink with long sections instead.
    expect(kinds(r)).toEqual(["full", "full"]);
    const day = await read({
      requests: [{ path: "journal/passage-log.md", section: "Passage log" }],
      max_total_chars: 2_000,
      max_item_chars: 600,
    });
    const outline = day.items[0]!;
    if (outline.kind !== "outline") throw new Error("expected a section outline");
    expect(outline.frontmatter).toBeUndefined();
    expect(outline.frontmatter_chars).toBeUndefined();
    expect(outline.headings.slice(0, 2).map((h) => h.text)).toEqual(["Passage log", "Day 1"]);
    expect(day.truncated).toBe(true);
    const line = await read({
      requests: [{ path: "notes/stop-1.md", section: "Stop 1" }],
      max_total_chars: 2_000,
      max_item_chars: 600,
    });
    expect(line.items[0]!.kind).toBe("partial");
  });

  test("an unknown section names as many headings as fit", async () => {
    const r = await read({
      requests: [{ path: "journal/passage-log.md", section: "Day 999" }],
      max_total_chars: 2_000,
      max_item_chars: 600,
    });
    const item = r.items[0]!;
    if (item.kind !== "error") throw new Error("expected an error");
    expect(item.code).toBe("section_not_found");
    expect(item.headings!.length).toBeGreaterThan(0);
    expect(item.headings!.length).toBeLessThan(241);
    expect(item.headings).toEqual(logHeadings.slice(0, item.headings!.length));
    expect(item.message).toContain(`${item.headings!.length} of the document's 241 headings`);
    expect(item.sha256).toBe(hash(DOCS["journal/passage-log.md"]!));
    expect(len(item)).toBeLessThanOrEqual(600);
  });

  test("a unique leading label reads its section; an ambiguous one lists the candidates (#5706)", async () => {
    const path = "notes/lettered.md";
    const text = note(
      "Lettered",
      "## A. Ithaca\n\nhome\n\n## B. Ogygia\n\nisland\n\n## J. Raft\n\ntimber\n\n## Jobs\n\nchores\n\n## J. Journal\n\nlog\n",
    );
    writeFileSync(join(root, path), text);
    try {
      const r = await read({
        requests: [
          { path, section: "B" },
          { path, section: "J" },
          { path, section: "Jo" },
        ],
      });
      expect(r.items[0]).toEqual({
        index: 0,
        path,
        section: "B",
        kind: "full",
        sha256: hash(text),
        content: "## B. Ogygia\n\nisland\n\n",
      });
      expect(r.items[1]).toEqual({
        index: 1,
        path,
        section: "J",
        kind: "error",
        code: "section_not_found",
        message: "Several sections match; headings lists them.",
        sha256: hash(text),
        headings: ["J. Raft", "J. Journal"],
      });
      const unknown = r.items[2]!;
      if (unknown.kind !== "error") throw new Error("expected an error");
      expect(unknown.message).toBe("No section matches; headings lists the document's headings.");
      expect(unknown.headings).toEqual(["A. Ithaca", "B. Ogygia", "J. Raft", "Jobs", "J. Journal"]);
    } finally {
      rmSync(join(root, path));
    }
  });

  test("an ambiguous label names as many of its candidates as fit (#5706)", async () => {
    const r = await read({
      requests: [{ path: "journal/passage-log.md", section: "Day" }],
      max_total_chars: 2_000,
      max_item_chars: 600,
    });
    const item = r.items[0]!;
    if (item.kind !== "error") throw new Error("expected an error");
    expect(item.code).toBe("section_not_found");
    expect(item.headings!.length).toBeGreaterThan(0);
    expect(item.headings!.length).toBeLessThan(240);
    expect(item.headings).toEqual(logHeadings.slice(1, item.headings!.length + 1));
    expect(item.message).toBe(
      `Several sections match; headings lists ${item.headings!.length} of the 240 that match.`,
    );
    expect(len(item)).toBeLessThanOrEqual(600);
  });

  test("an unavailable member does not discard the successful reads around it", async () => {
    const r = await read({
      requests: [{ path: "me/identity.md" }, { path: "../escape.md" }, { path: "notes/raft.md" }],
    });
    expect(kinds(r)).toEqual(["full", "error:refused", "full"]);
  });

  test("two calls over the same files answer byte for byte the same", async () => {
    const input = {
      requests: [...SCENARIOS.overflow.slice(0, 6), ...SCENARIOS.refused, ...SCENARIOS.duplicates],
    };
    expect(JSON.stringify(await read(input))).toBe(JSON.stringify(await read(input)));
  });
});

describe("paging", () => {
  async function pages(
    req: ReadManyRequest,
    caps = { max_total_chars: 2_100, max_item_chars: 2_000 },
  ) {
    const doc = DOCS[req.path]!;
    const scope = req.section === undefined ? doc : readDocument(root, req);
    const measurements = {
      sha256: hash(doc),
      bytes: Buffer.byteLength(scope),
      chars: scope.length,
      est_tokens: Math.ceil(scope.length / 4),
      lines: lineCount(scope),
    };
    let next: ReadManyRequest = { ...req, offset: req.offset ?? 1 };
    let text = "";
    for (let calls = 1; ; calls++) {
      const r = await read({ requests: [next], ...caps });
      expect(len(r)).toBeLessThanOrEqual(caps.max_total_chars);
      const item = r.items[0]!;
      if (item.kind !== "partial")
        throw new Error(`expected a page, got ${JSON.stringify(item).slice(0, 200)}`);
      expect(calls, `CONTINUATION_ADVANCES ${req.path}`).toBeLessThan(400);
      expect(len(item)).toBeLessThanOrEqual(caps.max_item_chars);
      expect(item).toMatchObject({
        ...measurements,
        offset: next.offset,
        returned_lines: lineCount(item.text),
      });
      expect(item.column).toBe(next.column);
      expect(item.text.length).toBeGreaterThan(0);
      expect(r.truncated).toBe(item.next !== undefined);
      text += item.text;
      if (!item.next) return { text, calls };
      next = {
        ...req,
        offset: item.next.offset,
        ...(item.next.column !== undefined ? { column: item.next.column } : {}),
        expected_sha256: item.sha256,
      };
    }
  }

  test("joining every page reproduces a huge line, mixed scripts and a long log exactly", async () => {
    for (const path of ["studies/raw-bearings.md", "notes/names.md", "journal/passage-log.md"]) {
      const { text, calls } = await pages({ path });
      expect(text, `CONTINUATION_EXACT ${path}`).toBe(readFileSync(join(root, path), "utf8"));
      expect(calls).toBeGreaterThan(1);
    }
  });

  test("pages of a section reproduce the section, and the smallest caps still advance", async () => {
    const want = readDocument(root, { path: "notes/names.md", section: "Names" });
    expect((await pages({ path: "notes/names.md", section: "Names" })).text).toBe(want);
    expect(
      (
        await pages(
          { path: "notes/names.md", section: "Names" },
          { max_total_chars: 2_000, max_item_chars: 512 },
        )
      ).text,
    ).toBe(want);
  });

  test("a page never splits a surrogate pair, and a column that would is refused", async () => {
    const path = "notes/names.md";
    const doc = readFileSync(join(root, path), "utf8");
    let req: ReadManyRequest = { path, offset: 1 };
    for (;;) {
      const item = (await read({ requests: [req], max_total_chars: 2_000, max_item_chars: 512 }))
        .items[0]!;
      if (item.kind !== "partial") throw new Error(item.kind);
      const last = item.text.charCodeAt(item.text.length - 1);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
      if (!item.next) break;
      req = {
        path,
        offset: item.next.offset,
        ...(item.next.column !== undefined ? { column: item.next.column } : {}),
      };
    }
    const lineNo = doc.split("\n").findIndex((l) => l.includes("\u{1F6F6}")) + 1;
    const column = doc.split("\n")[lineNo - 1]!.indexOf("\u{1F6F6}") + 1;
    const bad = (await read({ requests: [{ path, offset: lineNo, column }] })).items[0]!;
    expect(bad).toMatchObject({ kind: "error", code: "bad_offset" });
  });

  test("an offset past the end, or a column past its line, is bad_offset", async () => {
    const r = await read({
      requests: [
        { path: "notes/raft.md", offset: 9_999 },
        { path: "notes/raft.md", offset: 1, column: 9_999 },
      ],
    });
    expect(kinds(r)).toEqual(["error:bad_offset", "error:bad_offset"]);
  });
});

describe("versions and duplicates", () => {
  test("a follow-up with expected_sha256 reports source_changed instead of a newer file", async () => {
    const path = "notes/raft.md";
    const first = (await read({ requests: [{ path }] })).items[0]!;
    if (first.kind !== "full") throw new Error("expected full");
    const original = readFileSync(join(root, path), "utf8");
    const changed = original + `\n## ${DATE} Landing\n\nScheria.\n`;
    writeFileSync(join(root, path), changed);
    try {
      const stale = (
        await read({ requests: [{ path, section: "Launch", expected_sha256: first.sha256 }] })
      ).items[0]!;
      expect(stale, "SOURCE_CHANGED").toMatchObject({ kind: "error", code: "source_changed" });
      expect(stale).toMatchObject({ sha256: hash(changed) });
      const same = (await read({ requests: [{ path, section: "Launch" }] })).items[0]!;
      expect(same.kind).toBe("full");
    } finally {
      writeFileSync(join(root, path), original);
    }
    const again = (
      await read({ requests: [{ path, section: "Launch", expected_sha256: first.sha256 }] })
    ).items[0]!;
    expect(again.kind).toBe("full");
  });

  test("sha256 is the SHA-256 of the file's bytes, shared by every item of one file", async () => {
    const r = await read({
      requests: [{ path: "notes/raft.md" }, { path: "notes/raft.md", section: "Launch" }],
    });
    const digest = hash(readFileSync(join(root, "notes/raft.md")));
    expect(r.items.map((i) => ("sha256" in i ? i.sha256 : null))).toEqual([digest, digest]);
  });

  test("duplicates point at the first equal request, through spelling, case and links, and each file is read once", async () => {
    const work = { filesRead: 0, bytesRead: 0 };
    const r = await read({ requests: SCENARIOS.duplicates }, { work });
    expect(r.items[1], "DUPLICATE_FOLDED").toMatchObject({ kind: "duplicate", of: 0 });
    expect(r.items[2]).toMatchObject({ kind: "duplicate", of: 0 });
    expect(r.items[4]).toMatchObject({ kind: "duplicate", of: 3 });
    expect(work.filesRead, "ONE_READ_PER_FILE").toBe(1);
    expect(work.bytesRead).toBe(Buffer.byteLength(DOCS["notes/raft.md"]!));
    expect(r.truncated).toBe(false);

    const path = "notes/raft.md";
    const page = { path, offset: 1 };
    const version = hash(DOCS[path]!);
    const distinct = await read({
      requests: [
        page,
        { ...page, column: 0 },
        { ...page, column: 1 },
        { ...page, offset: 2 },
        { ...page, expected_sha256: version },
        { ...page, expected_sha256: "0".repeat(64) },
      ],
    });
    expect(kinds(distinct)).toEqual([
      "partial",
      "duplicate",
      "partial",
      "partial",
      "partial",
      "error:source_changed",
    ]);
    expect(distinct.items[1]).toMatchObject({ of: 0 });
  });
});

describe("authority", () => {
  test("traversal, absolute paths and links out of the root are refused; no item carries a host path", async () => {
    const r = await read({ requests: SCENARIOS.refused });
    expect(kinds(r).slice(1, 4), "CONTAINMENT").toEqual([
      "error:refused",
      "error:refused",
      "error:refused",
    ]);
    const text = JSON.stringify(r);
    expect(text).not.toContain(root);
    expect(text).not.toContain("Polyphemus");
    const unknown = r.items.at(-1)!;
    if (unknown.kind !== "error") throw new Error("expected an unknown section error");
    expect(unknown.headings).toEqual([
      "Current Identity",
      "How to Work With Odysseus",
      "Reaching Odysseus",
    ]);
  });

  test("an injected resolver is the only one used", async () => {
    const seen: string[] = [];
    const r = await read(
      { requests: [{ path: "me/identity.md" }, { path: "notes/raft.md" }] },
      { resolve: (p) => (seen.push(p), p === "notes/raft.md" ? null : join(root, p)) },
    );
    expect(seen).toEqual(["me/identity.md", "notes/raft.md"]);
    expect(kinds(r)).toEqual(["full", "error:refused"]);
  });
});

describe("input and work limits", () => {
  test("invalid calls are refused whole, never clamped, and read nothing", async () => {
    const one = { path: "me/identity.md" };
    let reads = 0;
    const io: ReadManyIo = {
      stat: async (p) => {
        reads++;
        return (await import("fs/promises")).stat(p);
      },
      readFile: async (p) => {
        reads++;
        return (await import("fs/promises")).readFile(p);
      },
    };
    for (const input of [
      undefined,
      {},
      { requests: [] },
      { requests: Array.from({ length: READ_MANY_MAX_REQUESTS + 1 }, () => one) },
      { requests: [one], max_total_chars: 40_001 },
      { requests: [one], max_total_chars: 1_999 },
      { requests: [one], max_total_chars: 2_000.5 },
      { requests: [one], max_item_chars: 511 },
      { requests: [one], max_total_chars: 2_000, max_item_chars: 2_001 },
      { requests: [{ path: "me/identity.md", column: 3 }] },
      { requests: [{ path: "me/identity.md", offset: 0 }] },
      { requests: [{ path: "me/identity.md", expected_sha256: "abc" }] },
      { requests: [{ path: "x".repeat(1_025) }] },
      { requests: [{ path: "" }] },
      { requests: [{ path: "me/identity.md", section: "s".repeat(513) }] },
      { requests: [{ path: "me/identity.md", extra: true }] },
      { requests: [one], unknown: 1 },
    ])
      await expect(read(input, { io }), JSON.stringify(input)?.slice(0, 80)).rejects.toBeInstanceOf(
        ReadManyRequestError,
      );
    expect(reads).toBe(0);
  });

  const fakeIo = (
    sizes: Record<string, number>,
    grow: Record<string, number> = {},
  ): ReadManyIo & { reads: string[] } => {
    const reads: string[] = [];
    return {
      reads,
      stat: async (p) => ({ isFile: () => true, size: sizes[p.split("/").pop()!] ?? 10 }),
      readFile: async (p) => {
        const name = p.split("/").pop()!;
        reads.push(name);
        return Buffer.alloc(grow[name] ?? sizes[name] ?? 10, "a");
      },
    };
  };
  const resolve = (p: string) => `/odysseus/${p}`;

  test("a file over 4 MiB is too_large, also when it grows between stat and read", async () => {
    const io = fakeIo(
      { "big.md": READ_MANY_MAX_FILE_BYTES + 1, "grows.md": 100 },
      { "grows.md": READ_MANY_MAX_FILE_BYTES + 1 },
    );
    const r = await read(
      { requests: [{ path: "big.md" }, { path: "grows.md" }, { path: "small.md" }] },
      { io, resolve },
    );
    expect(kinds(r), "FILE_LIMIT").toEqual(["error:too_large", "error:too_large", "full"]);
    expect(io.reads).toEqual(["grows.md", "small.md"]);
    const edge = await read(
      { requests: [{ path: "exact.md", offset: 1 }] },
      { io: fakeIo({ "exact.md": 4 * 1024 * 1024 }), resolve },
    );
    expect(edge.items[0]).toMatchObject({ kind: "partial", bytes: 4 * 1024 * 1024 });
  });

  test("a call stops reading at 16 MiB of distinct files; later files are work_limit items", async () => {
    // Request pages directly. The same buffers pass through stat, read and hashing
    // without parsing 16 MiB of filler as Markdown to look for outline headings.
    const each = 4 * 1024 * 1024 - 1;
    const paths = Array.from({ length: 6 }, (_, i) => `part-${i}.md`);
    const sizes = Object.fromEntries(paths.map((path) => [path, each]));
    const io = fakeIo({ ...sizes, "last.md": 4, "over.md": 1 });
    const work = { filesRead: 0, bytesRead: 0 };
    const requests = paths.map((path) => ({ path, offset: 1 }));
    requests.push({ path: "last.md", offset: 1 }, { path: "over.md", offset: 1 });
    const r = await read({ requests, max_item_chars: 512 }, { io, resolve, work });
    expect(io.reads, "CALL_LIMIT").toEqual([...paths.slice(0, 4), "last.md"]);
    expect(work).toEqual({ filesRead: 5, bytesRead: 16 * 1024 * 1024 });
    expect(kinds(r)).toEqual([
      "partial",
      "partial",
      "partial",
      "partial",
      "error:work_limit",
      "error:work_limit",
      "partial",
      "error:work_limit",
    ]);
  });

  test("cancellation stops between files and returns nothing partial", async () => {
    const controller = new AbortController();
    const work = { filesRead: 0, bytesRead: 0 };
    const io: ReadManyIo = {
      stat: (p) => import("fs/promises").then((fs) => fs.stat(p)),
      readFile: async (p) => {
        const data = await (await import("fs/promises")).readFile(p);
        controller.abort(new Error("Odysseus cancelled the read"));
        return data;
      },
    };
    await expect(
      read({ requests: SCENARIOS.overflow }, { signal: controller.signal, work, io }),
    ).rejects.toThrow("Odysseus cancelled the read");
    expect(work.filesRead, "CANCELLED_BETWEEN_FILES").toBe(1);
    const already = new AbortController();
    already.abort(new Error("before"));
    await expect(read({ requests: SCENARIOS.small }, { signal: already.signal })).rejects.toThrow(
      "before",
    );
  });
});

describe("warnings", () => {
  test("tool warnings ride once in the envelope and count against the total", async () => {
    const warnings = ["index is stale (1 file(s) newer than index); run `brain index`"];
    const r = await read({ requests: SCENARIOS.overflow }, { warnings });
    expect(r.warnings).toEqual(warnings);
    expect(len(r)).toBeLessThanOrEqual(r.max_total_chars);
  });
});
