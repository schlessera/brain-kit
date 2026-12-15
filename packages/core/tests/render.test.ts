/**
 * HTML exercises the document shared by all render formats without Chrome.
 * Keep real bin coverage for stdin, piped output, flag parsing and refusals.
 * Serial input variations use the same CLI against an unchanged configuration.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

import { DOCUMENT_BLOCKS } from "@schlessera/brain-render-template";
import { DOCUMENT_KINDS, readSkeleton, resolveKind } from "@schlessera/brain-render-template/kinds";

import { countPdfPages } from "../src/cli/commands/render";
import { BRAIN_BIN, cleanup, keylessEnv, makeTempBrain, runCli } from "./cli-harness";
import { runCliInProcess } from "./cli-in-process-runner";
import { tempDirs } from "../../../tests/helpers/temp";

let root: string;
const tempDir = tempDirs();

const DOC = `---
title: Ithaca Day Plan
type: note
---

# Day one

Meet at **08:30**.

![a peak](https://upload.wikimedia.org/wikipedia/commons/thumb/x/peak.jpg/400px-peak.jpg)
`;

beforeAll(() => {
  root = makeTempBrain();
  mkdirSync(join(root, "notes"), { recursive: true });
  writeFileSync(join(root, "notes/trip.md"), DOC);
  writeFileSync(join(root, "notes/plain.md"), "# No frontmatter\n\nBody.\n");
});

afterAll(() => cleanup(root));

async function render(args: string[], run = runCliInProcess) {
  const result = await run(root, ["render", ...args]);
  expect(result.code, result.stderr).toBe(0);
  return result;
}

async function refused(args: string[], message: string, run = runCliInProcess) {
  const result = await run(root, ["render", ...args]);
  expect(result.code, args.join(" ")).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(message);
}

async function renderStdin(output: string, input: string) {
  const proc = Bun.spawn(["bun", BRAIN_BIN, "render", "-", "--format", "html", "--out", output], {
    cwd: root,
    env: keylessEnv(root),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  proc.stdin.write(input);
  await proc.stdin.end();
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  expect(code, stderr).toBe(0);
  const html = readFileSync(join(root, output), "utf8");
  const report = JSON.parse(stdout);
  expect(report).toMatchObject({
    input: "(stdin)",
    output,
    title: null,
    format: "html",
    pages: null,
    bytes: Buffer.byteLength(html),
    allowHosts: [],
    warnings: [],
  });
  return html;
}

describe.serial("brain render", () => {
  test("renders markdown to a self-contained HTML document", async () => {
    await render(["notes/trip.md", "--format", "html"]);
    const html = readFileSync(join(root, "notes/trip.html"), "utf8");
    expect(html).toStartWith("<!doctype html>");
    expect(html).toContain("<h1>Day one</h1>");
    expect(html).toContain("<strong>08:30</strong>");
    expect(html).not.toContain("<link");
    expect(html).not.toContain("<script");
  });

  test("strips frontmatter and takes the title from it", async () => {
    await render(["notes/trip.md", "--format", "html", "--out", "notes/t1.html"]);
    const html = readFileSync(join(root, "notes/t1.html"), "utf8");
    expect(html).toContain("<title>Ithaca Day Plan</title>");
    // The YAML block itself must not reach the page.
    expect(html).not.toContain("type: note");
    expect(html).not.toContain("---");
  });

  test("--title beats the frontmatter title", async () => {
    await render(
      ["notes/trip.md", "--format", "html", "--out", "notes/t2.html", "--title", "Override"],
      runCli,
    );
    expect(readFileSync(join(root, "notes/t2.html"), "utf8")).toContain("<title>Override</title>");
  });

  test("falls back to the file path when there is no frontmatter title", async () => {
    await render(["notes/plain.md", "--format", "html", "--out", "notes/t3.html"]);
    expect(readFileSync(join(root, "notes/t3.html"), "utf8")).toContain(
      "<title>notes/plain.md</title>",
    );
  });

  test("defaults the output path to the input with the format's extension", async () => {
    await render(["notes/plain.md", "--format", "html"]);
    expect(existsSync(join(root, "notes/plain.html"))).toBe(true);
  });

  test("emits a JSON envelope when stdout is not a TTY", async () => {
    const res = await render(
      ["notes/trip.md", "--format", "html", "--out", "notes/t4.html"],
      runCli,
    );
    const envelope = JSON.parse(res.stdout);
    expect(envelope).toMatchObject({
      input: "notes/trip.md",
      output: "notes/t4.html",
      format: "html",
      title: "Ithaca Day Plan",
      allowHosts: [],
    });
    const file = readFileSync(join(root, "notes/t4.html"));
    expect(file.byteLength).toBeGreaterThan(0);
    expect(envelope.bytes).toBe(file.byteLength);
    expect(envelope.pages).toBeNull();
    expect(envelope.warnings).toEqual([
      expect.stringContaining("remote image not embedded (a peak)"),
    ]);
  });

  describe("remote images", () => {
    test("repeated hosts preserve both images and report the hosts in argument order", async () => {
      const input = "notes/routes.md";
      writeFileSync(join(root, input), DOC + "\n![Ithaca](https://example.org/ithaca.jpg)\n");
      const res = await render(
        [
          input,
          "--format",
          "html",
          "--width",
          "768",
          "--allow-host",
          "upload.wikimedia.org",
          "--allow-host",
          "example.org",
          "--no-running-title",
          "--json",
        ],
        runCli,
      );
      expect(JSON.parse(res.stdout)).toMatchObject({
        allowHosts: ["upload.wikimedia.org", "example.org"],
        warnings: [],
      });
      const html = readFileSync(join(root, "notes/routes.html"), "utf8");
      expect(html).toContain("400px-peak.jpg");
      expect(html).toContain("https://example.org/ithaca.jpg");
      expect(html).toContain('@bottom-left { content: ""');
    });

    test("are placeholdered by default", async () => {
      await render(["notes/trip.md", "--format", "html", "--out", "notes/t5.html"]);
      const html = readFileSync(join(root, "notes/t5.html"), "utf8");
      expect(html).toContain("[a peak — not embedded]");
      expect(html).not.toContain("400px-peak.jpg");
    });

    test("survive when their host is allowed", async () => {
      await render([
        "notes/trip.md",
        "--format",
        "html",
        "--out",
        "notes/t6.html",
        "--allow-host",
        "upload.wikimedia.org",
      ]);
      const html = readFileSync(join(root, "notes/t6.html"), "utf8");
      expect(html).toContain("400px-peak.jpg");
      expect(html).not.toContain("not embedded");
    });
  });

  describe("--allow-host takes only a plain host (#2496)", () => {
    for (const format of ["html", "pdf"])
      test(`--allow-host '*' is a usage error naming the value, before any render (${format})`, async () => {
        const out = `notes/allow-star.${format}`;
        await refused(
          ["notes/trip.md", "--format", format, "--out", out, "--allow-host", "*", "--json"],
          '--allow-host "*" is not a plain host name or IP address',
          format === "pdf" ? runCli : runCliInProcess,
        );
        expect(existsSync(join(root, out))).toBe(false);
      });

    test("an entry that would inject a resolver rule is refused", async () => {
      const out = "notes/allow-comma.html";
      const invalid = "upload.wikimedia.org, MAP * 10.0.0.1";
      for (const hosts of [
        ["--allow-host", invalid],
        ["--allow-host", "upload.wikimedia.org", "--allow-host", invalid],
      ]) {
        await refused(
          ["notes/trip.md", "--format", "html", "--out", out, ...hosts, "--json"],
          `--allow-host "${invalid}" is not a plain host`,
        );
        expect(existsSync(join(root, out))).toBe(false);
      }
    });
  });

  describe("the temp directory is not scratch space (#310)", () => {
    test("an output under the system temp directory is refused", async () => {
      const out = join(tempDir("brain-render-"), "out.html");
      await refused(["notes/trip.md", "--format", "html", "--out", out], "not inside the brain");
      expect(existsSync(out)).toBe(false);
    });

    test("an input under the system temp directory is refused", async () => {
      const src = join(tempDir("brain-render-src-"), "from-temp.md");
      writeFileSync(src, "# From temp\n");
      await refused(
        [src, "--format", "html", "--out", "notes/from-temp.html"],
        "not inside the brain",
      );
      expect(existsSync(join(root, "notes/from-temp.html"))).toBe(false);
    });
  });

  describe("input handling", () => {
    test("reads stdin with --out", async () => {
      expect(await renderStdin("notes/stdin.html", "# From stdin\n")).toContain(
        "<h1>From stdin</h1>",
      );
    });

    // A markdown heading inside an .html file tells the two parsers apart: HTML
    // keeps it as text, markdown makes it a heading. Each test writes its own input.
    const RAW = '<div class="card">raw</div>\n\n# Ithaca\n';

    test("treats .html input as HTML, not markdown", async () => {
      writeFileSync(join(root, "notes/raw.html"), RAW);
      await render(["notes/raw.html", "--format", "html", "--out", "notes/t7.html"]);
      const html = readFileSync(join(root, "notes/t7.html"), "utf8");
      expect(html).toContain('<div class="card">raw</div>');
      expect(html).toContain("# Ithaca");
      expect(html).not.toContain("<h1>Ithaca</h1>");
    });

    test("uppercase .HTM keeps HTML semantics and replaces only the final extension", async () => {
      writeFileSync(join(root, "notes/raft.plan.HTM"), RAW);
      const res = await render(["notes/raft.plan.HTM", "--format", "html"]);
      expect(JSON.parse(res.stdout)).toMatchObject({
        input: "notes/raft.plan.HTM",
        output: "notes/raft.plan.html",
        title: "notes/raft.plan.HTM",
      });
      const html = readFileSync(join(root, "notes/raft.plan.html"), "utf8");
      expect(html).toContain("# Ithaca");
      expect(html).not.toContain("<h1>Ithaca</h1>");
    });

    test("--as overrides the extension", async () => {
      writeFileSync(join(root, "notes/raw-as.html"), RAW);
      await render(
        ["notes/raw-as.html", "--format", "html", "--out", "notes/t13.html", "--as", "markdown"],
        runCli,
      );
      // As markdown, the raw div is a block-level passthrough and the heading is parsed.
      const html = readFileSync(join(root, "notes/t13.html"), "utf8");
      expect(html).toContain('<div class="card">raw</div>');
      expect(html).toContain("<h1>Ithaca</h1>");
    });
  });

  describe("rejects", () => {
    test("an input path outside the brain", async () => {
      await refused(["../../etc/passwd", "--format", "html"], "not inside the brain");
    });

    test("an output path outside the brain", async () => {
      await refused(
        ["notes/trip.md", "--format", "html", "--out", "../escape.html"],
        "not inside the brain",
      );
    });

    test("an absolute path to somewhere sensitive is still refused", async () => {
      await refused(
        ["notes/trip.md", "--format", "html", "--out", "/etc/cron.d/x"],
        "not inside the brain",
      );
    });

    test("--out and --scratch together", async () => {
      await refused(
        ["notes/trip.md", "--format", "html", "--out", "notes/x.html", "--scratch"],
        "exclusive",
        runCli,
      );
    });

    test("a missing input file", async () => {
      await refused(["notes/nope.md", "--format", "html"], "No such file");
    });

    test("an unknown format", async () => {
      await refused(["notes/trip.md", "--format", "docx"], "--format must be pdf, png, or html");
    });

    test("an unknown --as value", async () => {
      await refused(
        ["notes/trip.md", "--format", "html", "--as", "rtf"],
        "--as must be markdown or html",
      );
    });

    test("a non-numeric --width", async () => {
      await refused(
        ["notes/trip.md", "--format", "html", "--width", "wide"],
        "--width must be a number",
      );
    });

    test("a non-finite width is rejected before writing", async () => {
      await refused(
        ["notes/trip.md", "--format", "html", "--width", "Infinity", "--out", "notes/wide.html"],
        '--width must be a number, got "Infinity"',
      );
      expect(existsSync(join(root, "notes/wide.html"))).toBe(false);
    });

    test("an output directory that does not exist", async () => {
      await refused(
        ["notes/trip.md", "--format", "html", "--out", "nope/out.html"],
        "Output directory does not exist",
      );
    });

    test("no arguments", async () => {
      await refused([], "Usage: brain render");
    });
  });

  describe("designed documents (#530)", () => {
    test("--kind list is data: a JSON list of kinds when stdout is not a TTY", async () => {
      const res = await render(["--kind", "list"], runCli);
      const { kinds } = JSON.parse(res.stdout);
      for (const kind of kinds) expect(kind).not.toHaveProperty("file");
      expect(kinds.map((k: { name: string }) => k.name)).toEqual(DOCUMENT_KINDS.map((k) => k.name));
      expect(kinds.find((k: { name: string }) => k.name === "how-to")).toMatchObject({
        aliases: expect.arrayContaining(["recipe"]),
        label: "How-to / recipe",
        use: expect.stringContaining("make or do"),
        blocks: expect.arrayContaining(["steps"]),
        accent: "amber",
        switches: [],
        opener: "hero--split",
        format: "html",
      });
    });

    test("--kind <kind> --scaffold prints the skeleton verbatim, as text, by name or alias", async () => {
      const res = await render(["--kind", "recipe", "--scaffold"], runCli);
      expect(res.stdout).toBe(readSkeleton(resolveKind("how-to")!));
      expect(res.stdout).toStartWith("<!doctype html>");
      const note = await render(["--kind", "note", "--scaffold"]);
      expect(note.stdout).toStartWith("# ");
      expect(note.stdout).toBe(readSkeleton(resolveKind("note")!));
    });

    test("--blocks prints the snippets, all or the named ones", async () => {
      const all = await render(["--blocks"], runCli);
      for (const block of DOCUMENT_BLOCKS) expect(all.stdout).toContain(`## ${block.name} (`);
      const two = await render(["--blocks", "callout", "stats"]);
      expect(two.stdout).toContain("## callout (block)");
      expect(two.stdout).toContain('class="doc-stats"');
      expect(two.stdout).not.toContain("## timeline");
      expect(two.stdout).not.toContain("Switches on <body>");
      expect(two.stdout.match(/^## \S+/gm)?.sort()).toEqual(["## callout", "## stats"]);
    });

    test("refuses what it cannot print", async () => {
      for (const [args, reason] of [
        [["--kind", "poster", "--scaffold"], 'Unknown kind "poster"'],
        [["--kind", "report"], "--kind report needs --scaffold"],
        [["--kind", "list", "--scaffold"], "--kind list takes no --scaffold"],
        [["--kind", "report", "--scaffold", "notes/trip.md"], "--kind takes no input path"],
        [["--blocks", "nope"], "Unknown block: nope"],
        [["--blocks", "stats", "nope", "absent"], "Unknown block: nope, absent"],
        [["--blocks", "--scaffold"], "--blocks takes no --scaffold"],
        [["--blocks", "--kind", "list"], "--blocks and --kind are exclusive"],
        [["--scaffold"], "Usage: brain render"],
        [["--scaffold", "notes/trip.md"], "--scaffold needs --kind"],
      ] as const) {
        await refused([...args], reason);
      }
    });

    test("a terminal gets the kinds table unless JSON is requested", async () => {
      const args = ["render", "--kind", "list"];
      const table = await runCliInProcess(root, args, {}, true);
      expect(table.code, table.stderr).toBe(0);
      expect(table.stdout).toStartWith("kind | also | use when | opener | accent");
      expect(table.stdout).toContain("brief | memo, letter");
      expect(table.stdout).toContain("graphite + doc--editorial");
      expect(table.stdout).toContain("brain render --kind <kind> --scaffold");
      const json = await runCliInProcess(root, [...args, "--json"], {}, true);
      expect(json.code, json.stderr).toBe(0);
      expect(JSON.parse(json.stdout).kinds).toContainEqual(
        expect.objectContaining({ name: "brief" }),
      );
    });

    test("a terminal reports the destination, permitted hosts and image warnings", async () => {
      const res = await runCliInProcess(
        root,
        [
          "render",
          "notes/trip.md",
          "--format",
          "html",
          "--out",
          "notes/terminal.html",
          "--allow-host",
          "example.org",
        ],
        {},
        true,
      );
      expect(res.code, res.stderr).toBe(0);
      expect(res.stdout).toContain("Rendered notes/trip.md → notes/terminal.html (html, ");
      expect(res.stdout).toContain("Images allowed from: example.org");
      expect(res.stdout).toContain("warning: 1 remote image not embedded (a peak)");
    });

    test("a filled skeleton renders, keeps its own title, and names what is left to fill in", async () => {
      writeFileSync(join(root, "notes/plan.html"), readSkeleton(resolveKind("itinerary")!));
      const res = await render(["notes/plan.html", "--format", "html"]);
      const envelope = JSON.parse(res.stdout);
      expect(envelope.title).toBe("Launch day: Ogygia to open water");
      expect(envelope.pages).toBeNull();
      expect(envelope.warnings).toHaveLength(2);
      expect(envelope.warnings[0]).toContain("placeholder image");
      expect(envelope.warnings[1]).toContain('"#" href');
      const html = readFileSync(join(root, "notes/plan.html"), "utf8");
      expect(html.match(/<body\b/g)).toHaveLength(1);
      expect(html).toContain('@bottom-left { content: "Launch day: Ogygia to open water"');
    });

    test("a clean document has no warnings", async () => {
      const res = await render([
        "notes/trip.md",
        "--format",
        "html",
        "--out",
        "notes/t8.html",
        "--allow-host",
        "upload.wikimedia.org",
      ]);
      expect(JSON.parse(res.stdout).warnings).toEqual([]);
    });

    test("the footer carries the document's title unless --no-running-title", async () => {
      await render(["notes/trip.md", "--format", "html", "--out", "notes/t9.html"]);
      expect(readFileSync(join(root, "notes/t9.html"), "utf8")).toContain(
        '@bottom-left { content: "Ithaca Day Plan"',
      );
      // An untitled note's title is its path, in the footer as in <title>.
      await render(["notes/plain.md", "--format", "html", "--out", "notes/t10.html"]);
      expect(readFileSync(join(root, "notes/t10.html"), "utf8")).toContain(
        '@bottom-left { content: "notes/plain.md"',
      );
      await render([
        "notes/trip.md",
        "--format",
        "html",
        "--out",
        "notes/t11.html",
        "--no-running-title",
      ]);
      expect(readFileSync(join(root, "notes/t11.html"), "utf8")).toContain(
        '@bottom-left { content: ""',
      );
    });

    test("the envelope's title keeps its meaning: the caller's, verbatim, or null for untitled stdin", async () => {
      writeFileSync(join(root, "notes/spaced.md"), "---\ntitle: '  T  '\n---\nx\n");
      const spaced = await render(["notes/spaced.md", "--format", "html"]);
      expect(JSON.parse(spaced.stdout).title).toBe("  T  ");
      const html = await renderStdin("notes/t12.html", "Ithaca → Ogygia\n");
      expect(html).toContain("Ithaca → Ogygia");
    });
  });

  test("countPdfPages counts page objects, not page-tree nodes", () => {
    const pdf = new TextEncoder().encode(
      "%PDF-1.4\n1 0 obj << /Type /Pages /Kids [2 0 R 3 0 R] /Count 2 >> endobj\n" +
        "2 0 obj << /Type /Page /Parent 1 0 R >> endobj\n3 0 obj <</Type/Page/Parent 1 0 R>> endobj\n" +
        "4 0 obj << /Type /Outlines /Count 5 >> endobj\n%%EOF",
    );
    expect(countPdfPages(pdf)).toBe(2);
    expect(
      countPdfPages(new TextEncoder().encode("%PDF-1.4\n<</Type/Pages/Count 0>>\n%%EOF")),
    ).toBe(0);
  });
});
