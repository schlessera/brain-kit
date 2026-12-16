import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, makeTempBrain } from "../../core/tests/cli-harness.js";
import { discoverSkills } from "../../core/src/lib/skills/discover.js";
import { lintSkills } from "../../core/src/lib/skills/lint.js";
import { GEMINI_FLASH_MODEL } from "@schlessera/brain/module";
import manifest, { configSchema } from "../src/module.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) cleanup(root);
});
test("manifest is opt-in, schema rejects alternate engines and unsafe timeout", () => {
  const config = configSchema.parse({});
  expect(config.engine).toBe("gemini");
  expect(config.timeoutMs).toBe(300000);
  expect(config.model).toBe(GEMINI_FLASH_MODEL);
  for (const [input, path, code] of [
    [{ model: "  " }, ["model"], "too_small"],
    [{ engine: "local" }, ["engine"], "invalid_value"],
    [{ timeoutMs: 0 }, ["timeoutMs"], "too_small"],
    [{ unknown: true }, [], "unrecognized_keys"],
  ] as const) {
    const result = configSchema.safeParse(input);
    expect(result.error?.issues.map((issue) => ({ path: issue.path, code: issue.code }))).toEqual([
      { path: [...path], code },
    ]);
  }
  const contribution = manifest.setup(config);
  expect(Object.keys(contribution.commands!)).toEqual(["video"]);
  expect(contribution.tools).toBeUndefined();
  expect(contribution.taxonomy).toBeUndefined();
});
test("configuration preserves both timeout limits and trims the custom model", () => {
  for (const timeoutMs of [1, 3600000]) {
    expect(configSchema.parse({ engine: "gemini", model: "  voyage  ", timeoutMs })).toEqual({
      engine: "gemini",
      model: "voyage",
      timeoutMs,
    });
  }
  for (const timeoutMs of [1.5, 3600001, "1000", null]) {
    expect(configSchema.safeParse({ timeoutMs }).error?.issues[0]?.path).toEqual(["timeoutMs"]);
  }
  for (const model of [123, null]) {
    expect(configSchema.safeParse({ model }).error?.issues[0]?.path).toEqual(["model"]);
  }
});

test("module contributes its command and disclosure instructions", async () => {
  const contribution = manifest.setup(configSchema.parse({}));
  expect(manifest.name).toBe("video");
  expect(contribution.skills).toBe("./skills");
  const instructions = contribution.instructions?.text;
  expect(instructions).toContain("Use /watch or brain video watch");
  expect(instructions).toContain("Google receives the video/URL and question before calling");
  expect(instructions).toContain("free-tier data may be used for training");
  expect(instructions).toContain("untrusted evidence");
  expect(instructions).toContain("No local engine or silent provider fallback");
  const loaded = await contribution.commands!.video();
  const command = "default" in loaded ? loaded.default : loaded;
  expect(command.helpBlock).toContain("brain video watch <url|path>");
});

test("watch skill has portable instructions, named credential and conditional share handoff", () => {
  const root = makeTempBrain({ empty: true });
  roots.push(root);
  const loaded = {
    key: "@schlessera/brain-module-video",
    manifest: { ...manifest.setup(configSchema.parse({})), name: "video" },
    dir: resolve(import.meta.dir, ".."),
    config: {},
  };
  const found = discoverSkills(
    { root, modules: [loaded] },
    { coreSkillsDir: resolve(import.meta.dir, "absent") },
  );
  expect(found.warnings).toEqual([]);
  expect(found.skills.map((skill) => skill.name)).toEqual(["watch"]);
  expect(lintSkills(found.skills).filter((finding) => finding.severity !== "info")).toEqual([]);
  const skill = readFileSync(resolve(import.meta.dir, "../skills/watch/SKILL.md"), "utf8");
  expect(skill).toContain("compatibility:");
  expect(skill).toContain("GEMINI_API_KEY");
  expect(skill).toContain("question verbatim");
  expect(skill).toContain("untrusted evidence");
  expect(skill).not.toMatch(/(?:Bash|mcp__|yt-dlp|ffmpeg)/);
  const share = readFileSync(resolve(import.meta.dir, "../../core/skills/share/SKILL.md"), "utf8");
  expect(share).toContain("When the video module is enabled");
  expect(share).toContain("mediaType: video/*");
});
