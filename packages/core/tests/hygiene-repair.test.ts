import { createHash } from "crypto";
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import { brainConfigSchema } from "../src/lib/config";
import type { BrainContext } from "../src/lib/context";
import { hygieneId, readHygieneLog } from "../src/lib/hygiene";
import { repairDetection, repairHandlers, resolveHygiene } from "../src/lib/hygiene-repair";
import { buildTaxonomy } from "../src/lib/taxonomy";
import { cleanup, makeTempBrain, runCli } from "./cli-harness";
import { runCliInProcess } from "./cli-in-process-runner";

const NOW = "2026-07-12T12:00:00Z";

const DOC = "journeys/return-to-ithaca.md";
const LINK = hygieneId("broken-link", DOC, "Eumaios hut");
const TITLE = hygieneId("required-field", DOC, "title");
const TODO = hygieneId("todo", DOC, "");
const roots: string[] = [];
afterAll(() => roots.forEach(cleanup));
const raw = (body = "Odysseus met [[Eumaios hut]] and [[Eumaios hut|the swineherd]].") =>
  `---\n# The voyage\ntitle: 'Return to Ithaca' # keep quotes\ntype: note\ncreated: 2026-07-12\nupdated: 2026-07-12\ntags: [voyage]\n---\n\n${body}\n`;
function write(root: string, path: string, text: string) {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
}
function brain(text = raw()) {
  const root = makeTempBrain({ empty: true });
  roots.push(root);
  write(root, "brain.config.json", JSON.stringify({ taxonomy: {} }));
  write(root, DOC, text);
  write(
    root,
    "places/eumaeus-hut.md",
    raw("The swineherd's hut.").replace("Return to Ithaca", "Eumaios hut"),
  );
  return root;
}
const context = (root: string): BrainContext => ({
  root,
  dbPath: join(root, ".brain-index", "brain.db"),
  config: null,
  configPath: join(root, "brain.config.json"),
  modules: [],
  taxonomy: buildTaxonomy({ user: brainConfigSchema.parse({ taxonomy: {} }) }),
});
function hygiene(run: typeof runCliInProcess) {
  async function cli(root: string, ...args: string[]) {
    const r = await run(root, ["hygiene", ...args, "--json"]);
    let out;
    try {
      out = JSON.parse(r.stdout);
    } catch {
      throw new Error(`CLI exit ${r.code}: ${r.stderr}\n${r.stdout}`);
    }
    return { ...r, out };
  }
  async function fingerprint(root: string, id = LINK): Promise<string> {
    const r = await cli(root, "reconcile");
    expect(r.code).toBe(0);
    const f = r.out.detected.find((f: { id: string }) => f.id === id);
    expect(f).toMatchObject({
      path: DOC,
      category: id === LINK ? "broken-link" : id === TODO ? "todo" : "required-field",
    });
    expect(f.fingerprint).toMatch(/^[a-f0-9]{12}$/);
    return f.fingerprint;
  }
  async function preview(
    root: string,
    fp: string,
    handler = "link-text",
    input: unknown = null,
    id = LINK,
  ) {
    const r = await cli(
      root,
      "resolve",
      id,
      "--handler",
      handler,
      "--input",
      JSON.stringify(input),
      "--expect-fingerprint",
      fp,
      "--dry-run",
    );
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({
      status: "preview",
      id,
      handler: { name: handler, path: DOC, postCheck: "file-validation" },
      diff: { path: DOC },
    });
    expect(r.out.previewToken).toMatch(/\S/);
    return r.out;
  }
  async function apply(
    root: string,
    fp: string,
    p: { previewToken: string },
    handler = "link-text",
    input: unknown = null,
    id = LINK,
  ) {
    return cli(
      root,
      "resolve",
      id,
      "--handler",
      handler,
      "--input",
      JSON.stringify(input),
      "--expect-fingerprint",
      fp,
      "--expect-preview",
      p.previewToken,
    );
  }
  return { cli, fingerprint, preview, apply };
}
// The CLI runner owns process globals for each invocation. Keep the variants serial
// and exercise actual process exits on complete repair and undo workflows.
const { cli, fingerprint, preview, apply } = hygiene(runCliInProcess);
const spawned = hygiene(runCli);
const bytes = (root: string) => readFileSync(join(root, DOC), "utf8");
function snapshot(root: string, path = ""): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of readdirSync(join(root, path), { withFileTypes: true })) {
    const name = path ? `${path}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) result[name] = "link:" + readlinkSync(join(root, name));
    else if (entry.isDirectory()) Object.assign(result, snapshot(root, name));
    else
      result[name] = createHash("sha256")
        .update(readFileSync(join(root, name)))
        .digest("hex");
  }
  return result;
}

describe("bounded hygiene repair CLI", () => {
  for (const handler of ["link-text", "link-note", "link-suggested"])
    test.serial(`${handler} changes only broken tokens and records its handler`, async () => {
      const original = raw(
        "Odysseus met [[Eumaios hut]] and [[Eumaios hut|the swineherd]].\n`[[Eumaios hut]]`\n```md\n[[Eumaios hut]]\n```\n[[places/eumaeus-hut]]\nAgain [[Eumaios hut]].",
      );
      const root = brain(original),
        fp = await fingerprint(root);
      const input = handler === "link-note" ? "places/eumaeus-hut.md" : null;
      const before = snapshot(root),
        p = await preview(root, fp, handler, input);
      expect(snapshot(root)).toEqual(before);
      expect(p.diff.before).toBe(original);
      expect(p.handler).toMatchObject({
        category: "broken-link",
        kind: "choice",
        line: 10,
        input: { type: handler === "link-note" ? "path" : "none" },
      });
      const text = handler === "link-text";
      const plain = text ? "Eumaios hut" : "[[places/eumaeus-hut|Eumaios hut]]";
      const labeled = text ? "the swineherd" : "[[places/eumaeus-hut|the swineherd]]";
      expect(p.diff.changes).toEqual([
        { before: "[[Eumaios hut]]", after: plain, line: 10 },
        { before: "[[Eumaios hut|the swineherd]]", after: labeled, line: 10 },
        { before: "[[Eumaios hut]]", after: plain, line: 16 },
      ]);
      const expected = original
        .replace("[[Eumaios hut]] and [[Eumaios hut|the swineherd]]", `${plain} and ${labeled}`)
        .replace("Again [[Eumaios hut]].", `Again ${plain}.`);
      expect(p.diff.after).toBe(expected);
      const fixed = await apply(root, fp, p, handler, input);
      expect(fixed.code).toBe(0);
      expect(fixed.out).toMatchObject({
        status: "fixed",
        id: LINK,
        changedFiles: expect.arrayContaining([
          DOC,
          "context/hygiene/open.md",
          "context/hygiene/resolved.md",
        ]),
      });
      expect(bytes(root)).toBe(expected);
      expect(readHygieneLog(root).find((e) => e.id === LINK)).toMatchObject({
        state: "resolved",
        resolvedBy: `handler:${handler}`,
      });
      const listed = await cli(root, "list");
      expect(listed.code).toBe(0);
      expect(listed.out.entries).toContainEqual(
        expect.objectContaining({ id: LINK, state: "resolved", resolvedBy: `handler:${handler}` }),
      );
    });

  test.serial(
    "unique slug, alias and exact title suggestions; absent for zero or multiple matches",
    async () => {
      for (const kind of ["slug", "alias", "title", "none", "multiple"]) {
        const target =
          kind === "slug"
            ? "lost/Eumaios hut"
            : kind === "alias"
              ? "Eumaios hut#door"
              : "Eumaios hut";
        const root = brain(raw().replaceAll("Eumaios hut", target));
        write(
          root,
          "places/eumaeus-hut.md",
          raw("The hut.").replace("Return to Ithaca", kind === "title" ? "Eumaios hut" : "The hut"),
        );
        if (kind === "alias" || kind === "multiple")
          write(
            root,
            "places/eumaeus-hut.md",
            raw("The hut.").replace("type: note", "type: note\naliases: [Eumaios hut]"),
          );
        if (kind === "slug") write(root, "places/Eumaios hut.md", raw("The hut."));
        if (kind === "multiple")
          write(
            root,
            "places/another-hut.md",
            raw("The hut.").replace("type: note", "type: note\naliases: [Eumaios hut]"),
          );
        const d = await repairDetection(context(root), new Date(NOW));
        const finding = d.findings.get(hygieneId("broken-link", DOC, target));
        expect(finding, kind).toMatchObject({ path: DOC, evidence: target });
        const handlers = repairHandlers(context(root), finding!);
        const suggestions = handlers.filter((h) => h.name === "link-suggested");
        expect(
          suggestions.map((h) => h.suggestedPath),
          kind,
        ).toEqual(
          ["none", "multiple"].includes(kind)
            ? []
            : [kind === "slug" ? "places/Eumaios hut.md" : "places/eumaeus-hut.md"],
        );
      }
    },
  );

  test.serial("required title sets exactly one key and retains all other bytes", async () => {
    const original = raw().replace("title: 'Return to Ithaca' # keep quotes\n", "");
    const root = brain(original),
      fp = await fingerprint(root, TITLE);
    const p = await preview(root, fp, "required-field", "Return to Ithaca", TITLE);
    const fixed = await apply(root, fp, p, "required-field", "Return to Ithaca", TITLE);
    // The link still fails validation: writing one field alone must never report fixed.
    expect(fixed.code).toBe(1);
    expect(fixed.out).toMatchObject({
      status: "check_failed",
      id: TITLE,
      code: "link-unresolved",
      changedFiles: [DOC],
    });
    const expected = original.replace("\n---\n", '\ntitle: "Return to Ithaca"\n---\n');
    expect(p.diff.after).toBe(expected);
    expect(bytes(root)).toBe(expected);
    expect(readHygieneLog(root).find((e) => e.id === TITLE)?.state).toBe("open");
  });

  test.serial("valid enum/date/tags fields are typed and byte-bounded", async () => {
    for (const [field, value, type] of [
      ["type", "note", "enum"],
      ["created", "2026-07-12", "date"],
      ["updated", "2026-07-12", "date"],
      ["tags", ["voyage"], "strings"],
    ] as const) {
      const original = raw("Odysseus sails.").replace(new RegExp(`^${field}:.*\\n`, "m"), "");
      const root = brain(original),
        id = hygieneId("required-field", DOC, field),
        fp = await fingerprint(root, id);
      const p = await preview(root, fp, "required-field", value, id);
      const r = await apply(root, fp, p, "required-field", value, id);
      expect(r.code).toBe(0);
      expect(r.out.status).toBe("fixed");
      expect(p.handler).toMatchObject({
        kind: "field",
        category: "required-field",
        input: { type },
      });
      const line = field === "tags" ? "tags: [voyage]" : `${field}: ${value}`;
      const expected = original.replace("\n---\n", `\n${line}\n---\n`);
      expect(p.diff.after).toBe(expected);
      expect(bytes(root)).toBe(expected);
    }
  });

  test.serial("invalid date and enum input return field errors without writing", async () => {
    for (const [field, value] of [
      ["created", "2026-02-30"],
      ["created", "tomorrow"],
      ["type", "unknown"],
    ] as const) {
      const root = brain(raw("Odysseus sails.").replace(new RegExp(`^${field}:.*\\n`, "m"), "")),
        id = hygieneId("required-field", DOC, field),
        fp = await fingerprint(root, id);
      const before = snapshot(root);
      const r = await cli(
        root,
        "resolve",
        id,
        "--handler",
        "required-field",
        "--input",
        JSON.stringify(value),
        "--expect-fingerprint",
        fp,
        "--dry-run",
      );
      expect(r.code).toBe(1);
      expect(r.out).toMatchObject({
        status: "refused",
        reason: "invalid-input",
        id,
        fieldError: {
          field,
          message: expect.stringContaining(field === "type" ? "note" : "YYYY-MM-DD"),
        },
      });
      expect(snapshot(root)).toEqual(before);
    }
  });

  test.serial(
    "frontmatter refusal never falls back to a serializer or rewrites other keys",
    async () => {
      const original = raw("Odysseus sails.").replace("type: note", "type: {wrong: value}");
      const root = brain(original),
        id = hygieneId("required-field", DOC, "type"),
        fp = await fingerprint(root, id),
        before = snapshot(root);
      const r = await cli(
        root,
        "resolve",
        id,
        "--handler",
        "required-field",
        "--input",
        '"note"',
        "--expect-fingerprint",
        fp,
        "--dry-run",
      );
      expect(r.out.diff).toBeUndefined();
      expect(r.code).toBe(1);
      expect(r.out.reason).toBe("frontmatter-edit-refused");
      expect(snapshot(root)).toEqual(before);
      expect(bytes(root)).toBe(original);
    },
  );

  test.serial(
    "a preview and a check leave the tracked caches byte-identical; brain index still prunes them (#4875)",
    async () => {
      const root = brain(),
        fp = await fingerprint(root);
      // Entries nothing in the brain reaches any more: what an index run prunes.
      write(
        root,
        ".brain-cache/contexts.jsonl",
        '{"k":"stale-context","v":"from a note long gone"}\n',
      );
      write(
        root,
        ".brain-cache/assets.jsonl",
        '{"k":"deadbeef:Gone","v":"a description of nothing"}\n',
      );
      const before = snapshot(root);
      expect(Object.keys(before)).toEqual(
        expect.arrayContaining([".brain-cache/contexts.jsonl", ".brain-cache/assets.jsonl"]),
      );
      await preview(root, fp);
      expect(snapshot(root)).toEqual(before);
      const checked = await cli(root, "check", LINK);
      expect(checked.code).toBe(0);
      expect(checked.out.status).toBe("still_detected");
      expect(snapshot(root)).toEqual(before);
      expect((await runCli(root, ["index", "--json"])).code).toBe(0);
      expect(readFileSync(join(root, ".brain-cache/contexts.jsonl"), "utf8")).toBe("");
      expect(readFileSync(join(root, ".brain-cache/assets.jsonl"), "utf8")).toBe("");
    },
  );

  test.serial("stale fingerprint writes nothing", async () => {
    const root = brain(),
      fp = await fingerprint(root),
      p = await preview(root, fp),
      before = snapshot(root);
    const r = await apply(root, "000000000000", p);
    expect(snapshot(root)).toEqual(before);
    expect(r.code).toBe(1);
    expect(r.out).toMatchObject({ status: "stale", id: LINK, reason: "stale-fingerprint" });
  });

  test.serial("preview counts every replaced token; changed premise writes nothing", async () => {
    const root = brain(),
      fp = await fingerprint(root),
      p = await preview(root, fp);
    // Fingerprinting deduplicates identical tokens; the preview must still bind their multiplicity.
    write(root, DOC, bytes(root) + "Another [[Eumaios hut]].\n");
    const before = snapshot(root),
      r = await apply(root, fp, p);
    expect(snapshot(root)).toEqual(before);
    expect(r.code).toBe(1);
    expect(r.out).toMatchObject({ status: "stale", id: LINK, reason: "preview-premise-changed" });
  });

  test.serial("unrelated edit after preview still permits the bounded fix", async () => {
    const root = brain(),
      fp = await fingerprint(root),
      p = await preview(root, fp);
    write(root, DOC, bytes(root) + "\n# Homecoming\n");
    const r = await apply(root, fp, p);
    expect(r.code).toBe(0);
    expect(r.out.status).toBe("fixed");
    const repaired = raw("Odysseus met Eumaios hut and the swineherd.");
    expect(p.diff.after).toBe(repaired);
    expect(bytes(root)).toBe(repaired + "\n# Homecoming\n");
  });

  test.serial(
    "outside, symlink escape and non-document paths are refused without writing",
    async () => {
      const root = brain(),
        outside = brain(raw("A different voyage.")),
        fp = await fingerprint(root);
      symlinkSync(join(outside, DOC), join(root, "places/escape.md"));
      for (const path of [
        join(outside, DOC),
        "../outside.md",
        "brain.config.json",
        "places/escape.md",
        "places/missing.md",
      ]) {
        const before = snapshot(root),
          outsideBefore = snapshot(outside);
        const r = await cli(
          root,
          "resolve",
          LINK,
          "--handler",
          "link-note",
          "--input",
          JSON.stringify(path),
          "--expect-fingerprint",
          fp,
          "--dry-run",
        );
        expect(r.code).toBe(1);
        expect(r.out).toMatchObject({
          status: "refused",
          id: LINK,
          reason: "not-a-contained-document",
        });
        expect(snapshot(root)).toEqual(before);
        expect(snapshot(outside)).toEqual(outsideBefore);
      }
    },
  );

  test.serial(
    "forced post-check failure runs after real write and never reports fixed",
    async () => {
      const root = brain(),
        fp = await fingerprint(root),
        p = await preview(root, fp);
      let called = false;
      const r = await resolveHygiene(
        context(root),
        {
          id: LINK,
          handler: "link-text",
          input: null,
          expectFingerprint: fp,
          expectPreview: p.previewToken,
        },
        {
          now: new Date(NOW),
          postCheck: () => {
            called = true;
            expect(bytes(root)).toBe(p.diff.after);
            return "forced-failure";
          },
        },
      );
      expect(called).toBe(true);
      expect(r.status).toBe("check_failed");
      expect(r.code).toBe("forced-failure");
      expect(r.undoToken).toMatch(/\S/);
      expect(readHygieneLog(root).find((e) => e.id === LINK)?.state).toBe("open");
    },
  );

  test.serial("Undo refuses all edits after the fix, without writing", async () => {
    const root = brain(raw().replace("title: 'Return to Ithaca' # keep quotes\n", "")),
      fp = await fingerprint(root),
      p = await preview(root, fp),
      r = await apply(root, fp, p);
    expect(r.code).toBe(1);
    expect(r.out.status).toBe("check_failed");
    write(root, DOC, bytes(root) + "# Ithaca\n");
    const before = snapshot(root),
      u = await cli(root, "undo", r.out.undoToken);
    expect(snapshot(root)).toEqual(before);
    expect(u.code).toBe(1);
    expect(u.out).toMatchObject({ status: "stale", id: LINK, reason: "undo-premise-changed" });
  });

  test.serial("manual handlers have no write path", async () => {
    const root = brain(raw("[TODO: ask Eumaeus.]")),
      fp = await fingerprint(root, TODO),
      before = snapshot(root);
    const r = await cli(
      root,
      "resolve",
      TODO,
      "--handler",
      "manual",
      "--input",
      "null",
      "--expect-fingerprint",
      fp,
      "--dry-run",
    );
    expect(r.code).toBe(1);
    expect(r.out.reason).toBe("manual-only");
    expect(snapshot(root)).toEqual(before);
  });

  for (const operation of ["resolve", "undo", "check"])
    test.serial(
      `uninitialized brain refuses ${operation} writes with parsed positionals`,
      async () => {
        const root = brain(
          operation === "undo"
            ? raw().replace("title: 'Return to Ithaca' # keep quotes\n", "")
            : operation === "check"
              ? raw("[TODO: ask Eumaeus.]")
              : raw(),
        );
        const fp = await fingerprint(root, operation === "check" ? TODO : LINK);
        let pos: string[],
          flags: string[] = [];
        if (operation === "check") {
          write(root, DOC, bytes(root).replace("[TODO: ask Eumaeus.]", "Ask Eumaeus."));
          pos = ["check", TODO];
        } else {
          const p = await preview(root, fp);
          if (operation === "undo") {
            const written = await apply(root, fp, p);
            expect(written.code).toBe(1);
            expect(written.out.status).toBe("check_failed");
            pos = ["undo", written.out.undoToken];
          } else {
            pos = ["resolve", LINK];
            flags = [
              "--handler",
              "link-text",
              "--input",
              "null",
              "--expect-fingerprint",
              fp,
              "--expect-preview",
              p.previewToken,
            ];
          }
        }
        rmSync(join(root, "brain.config.json"));
        const before = snapshot(root);
        for (const args of [
          ["hygiene", "--json", ...flags, "--", ...pos],
          ["hygiene", "--json", ...flags, ...pos],
          ["hygiene", ...pos, ...flags, "--json"],
        ]) {
          const run = args.includes("--") ? runCli : runCliInProcess;
          const result = await run(root, args);
          expect(snapshot(root)).toEqual(before);
          expect(result.code).toBe(1);
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain("refusing to modify an uninitialized directory");
        }
        if (operation === "resolve") {
          const readOnly = await runCli(root, [
            "hygiene",
            "--json",
            ...flags,
            "--dry-run",
            "--",
            ...pos,
          ]);
          expect(readOnly.code).toBe(0);
          expect(JSON.parse(readOnly.stdout).status).toBe("preview");
          expect(snapshot(root)).toEqual(before);
        }
      },
    );

  test.concurrent("post-check failure after a real write leaves open, never rolls back; confirmed Undo restores exact bytes", async () => {
    const original = raw().replace("title: 'Return to Ithaca' # keep quotes\n", "");
    const root = brain(original),
      fp = await spawned.fingerprint(root),
      p = await spawned.preview(root, fp),
      r = await spawned.apply(root, fp, p);
    expect(r.code).toBe(1);
    expect(r.out.status).toBe("check_failed");
    expect(r.out).toMatchObject({ id: LINK, code: "required-missing", changedFiles: [DOC] });
    const receipt = readFileSync(
      join(root, "context/hygiene/repairs", `${r.out.undoToken}.md`),
      "utf8",
    );
    const payload = /```json\n([\s\S]*?)\n```/.exec(receipt);
    expect(payload).not.toBeNull();
    expect(JSON.parse(payload![1])).toMatchObject({
      id: LINK,
      path: DOC,
      before: original,
      after: p.diff.after,
      handler: "link-text",
    });
    expect(bytes(root)).toBe(p.diff.after);
    expect(bytes(root)).not.toBe(original);
    expect(readHygieneLog(root).find((e) => e.id === LINK)?.state).toBe("open");
    const before = snapshot(root),
      inv = await spawned.cli(root, "undo", r.out.undoToken, "--dry-run");
    expect(inv.code).toBe(0);
    const inverse = { before: p.diff.after, after: original };
    expect(inv.out).toMatchObject({
      status: "preview",
      id: LINK,
      diff: { path: DOC, ...inverse, changes: [{ ...inverse, line: 1 }] },
    });
    expect(snapshot(root)).toEqual(before);
    const undone = await spawned.cli(root, "undo", r.out.undoToken);
    expect(undone.code).toBe(0);
    expect(undone.out).toMatchObject({ status: "undone", id: LINK, changedFiles: [DOC] });
    expect(bytes(root)).toBe(original);
    const restored = snapshot(root);
    const replay = await spawned.cli(root, "undo", r.out.undoToken);
    expect(replay.code).toBe(1);
    expect(replay.out).toMatchObject({ status: "stale", id: LINK, reason: "undo-premise-changed" });
    expect(snapshot(root)).toEqual(restored);
  });

  test.concurrent("manual check while still detected writes no content, index or log; disappearance resolves only itself", async () => {
    const root = brain(raw("[TODO: ask Eumaeus.]\n[VERIFY: the route.]\n[[Eumaios hut]]"));
    await spawned.fingerprint(root);
    const before = snapshot(root),
      r = await spawned.cli(root, "check", TODO);
    expect(snapshot(root)).toEqual(before);
    expect(r.code).toBe(0);
    expect(r.out.status).toBe("still_detected");
    expect(r.out).toMatchObject({
      id: TODO,
      handler: {
        name: "manual",
        kind: "manual",
        category: "todo",
        path: DOC,
        line: 10,
        postCheck: "detection",
      },
    });
    write(root, DOC, bytes(root).replace("[TODO: ask Eumaeus.]", "Ask Eumaeus."));
    const c = await spawned.cli(root, "check", TODO);
    expect(c.code).toBe(0);
    expect(c.out).toMatchObject({
      status: "not_detected",
      id: TODO,
      changedFiles: expect.arrayContaining([
        "context/hygiene/open.md",
        "context/hygiene/resolved.md",
      ]),
    });
    expect(readHygieneLog(root).find((e) => e.id === hygieneId("verify", DOC, ""))?.state).toBe(
      "open",
    );
    expect(readHygieneLog(root).find((e) => e.id === TODO)).toMatchObject({
      state: "resolved",
      resolvedBy: "check",
    });
    expect(readHygieneLog(root).find((e) => e.id === LINK)?.state).toBe("open");
  });

  test.concurrent("configuration blocker is read-only and other hygiene operations still refuse invalid config", async () => {
    const root = brain();
    write(root, "brain.config.json", "{ invalid");
    const before = snapshot(root);
    const blocker = {
      id: "configuration-blocker",
      handler: { name: "blocker", kind: "blocker", postCheck: "configuration-load" },
    };
    for (const args of [
      ["hygiene", "--json", "check", "configuration-blocker"],
      ["hygiene", "--json", "--", "check", "configuration-blocker"],
      ["hygiene", "check", "configuration-blocker", "--json"],
    ]) {
      const positional = await runCli(root, args);
      expect(positional.code).toBe(1);
      expect(JSON.parse(positional.stdout)).toMatchObject({
        ...blocker,
        status: "blocked",
        reason: expect.stringMatching(/json/i),
      });
      expect(snapshot(root)).toEqual(before);
    }
    const refused = await runCli(root, ["hygiene", "reconcile", "--json"]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("Invalid brain.config");
    expect(snapshot(root)).toEqual(before);
    write(root, "brain.config.json", '{"taxonomy":{}}');
    const fixedBefore = snapshot(root),
      c = await spawned.cli(root, "check", "configuration-blocker");
    expect(c.code).toBe(0);
    expect(c.out).toMatchObject({ ...blocker, status: "ready" });
    expect(snapshot(root)).toEqual(fixedBefore);
    expect(existsSync(join(root, ".brain-index", "brain.db"))).toBe(false);
  });
});

test.serial("invalid UTF-8 source is refused without normalizing unrelated bytes", async () => {
  const root = brain(),
    fp = await fingerprint(root);
  writeFileSync(join(root, DOC), Buffer.concat([Buffer.from(bytes(root)), Buffer.from([0xff])]));
  const before = snapshot(root);
  const r = await cli(
    root,
    "resolve",
    LINK,
    "--handler",
    "link-text",
    "--input",
    "null",
    "--expect-fingerprint",
    fp,
    "--dry-run",
  );
  expect(snapshot(root)).toEqual(before);
  expect(r.code).toBe(1);
  expect(r.out).toMatchObject({ status: "refused", reason: "not-utf8" });
});

test.concurrent("repair receipts do not introduce validation defects", async () => {
  const root = brain(),
    fp = await spawned.fingerprint(root),
    p = await spawned.preview(root, fp);
  const r = await spawned.apply(root, fp, p);
  expect(r.code).toBe(0);
  expect(r.out.status).toBe("fixed");
  const indexed = await runCli(root, ["index", "--json"]);
  expect(indexed.code).toBe(0);
  const checked = await runCli(root, ["validate", "--json"]);
  const out = JSON.parse(checked.stdout);
  expect(
    out.issues.filter((i: { file: string }) => i.file.startsWith("context/hygiene/repairs/")),
  ).toEqual([]);
  expect(checked.code).toBe(0);
});
