import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { readCatalogue } from "../../scripts/captures/catalogue.ts";
import { parseBrowserPin, sha256 } from "../../scripts/captures/provenance.ts";

const root = resolve(import.meta.dir, "../..");
// Pages overlays the current editorial assets on a separately selected product.
// Check the story and fixture bytes from the checkout that supplied the stills.
const editorial = process.env.WEBSITE_CONTENT_ROOT || root;
const folder = "website/src/assets/features";
const directory = resolve(root, folder);
const catalogue = await readCatalogue(editorial);
const pin = parseBrowserPin(
  await readFile(resolve(editorial, "scripts/visual.mjs"), "utf8"),
  await readFile(resolve(editorial, "scripts/diagram-export-producer.mjs"), "utf8"),
);
const fontHash = sha256(await readFile(resolve(editorial, "scripts/captures/font-lock.json")));
const stylesheet = sha256(await readFile(resolve(editorial, "scripts/captures/fonts.css")));
const manifest = Bun.file(resolve(directory, "manifest.json"));
const refresh = (id: string) => `bun run captures --id ${id} --out ${folder}`;
assert(
  await manifest.exists(),
  `Missing capture manifest. Run ${refresh(catalogue.recipes.map((r) => r.id).join(","))}`,
);
const { artifacts, selected_ids }: typeof import("../src/assets/features/manifest.json") =
  await manifest.json();
for (const id of [...selected_ids, ...artifacts.flatMap((a) => [a.id, a.recipe.id])])
  assert(
    catalogue.recipes.some((r) => r.id === id),
    `Unknown capture recipe ID ${id}. Restore the catalogue ID and refresh with bun run captures --id <id> --out ${folder}`,
  );

const readme = await readFile(resolve(root, "README.md"), "utf8");
const chat = readme.split("## Optional chat UI")[1]?.split("\n## ")[0] || "";
for (const recipe of catalogue.recipes) {
  const { id, output, source, theme } = recipe;
  const file = Bun.file(resolve(directory, output));
  const matches = artifacts.filter((a) => a.id === id);
  assert(
    (await file.exists()) && matches.length === 1,
    `Missing or duplicate capture output ${output} or receipt. Run ${refresh(id)}`,
  );
  const artifact = matches[0];
  const { provenance, readiness } = artifact;
  const stale = `Stale capture provenance for ${id}. Run ${refresh(id)} and review changed pixels.`;
  assert.deepEqual(artifact.recipe, recipe, stale);
  const files = await Promise.all(
    [source.module, ...source.fixture_modules].map(async (path) => ({
      path,
      sha256: sha256(await readFile(resolve(editorial, path))),
    })),
  );
  assert.deepEqual(provenance.source_files, files, stale);
  assert.match(provenance.source.commit, /^[a-f0-9]{40}$/, stale);
  assert.match(provenance.storybook_build_sha256, /^[a-f0-9]{64}$/, stale);
  assert.equal(provenance.browser_image.reference, pin.image, stale);
  assert.equal(provenance.playwright_version, pin.playwright, stale);
  assert.equal(provenance.fonts.lock_sha256, fontHash, stale);
  assert.equal(provenance.fonts.stylesheet_sha256, stylesheet, stale);
  const profile = catalogue.profiles[recipe.profile];
  const { width, height } = profile.crop.output;
  assert.deepEqual(artifact.viewport, profile.viewport, stale);
  assert.equal(artifact.theme, theme, stale);
  assert.equal(artifact.file, output, stale);
  assert.equal(readiness.story_render, "finished:success", stale);
  assert.deepEqual([readiness.width, readiness.height], [width, height], stale);
  const bytes = Buffer.from(await file.arrayBuffer());
  assert(bytes.length <= 96 * 1024, `Capture exceeds 96 KiB: ${output}`);
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [width, height], stale);
  const hash = sha256(bytes);
  assert.deepEqual(artifact.files, [{ file: output, bytes: bytes.length, sha256: hash }], stale);
  assert.equal(readiness.sha256, hash, stale);
  if (recipe.consumer.page === "README.md") {
    assert(
      chat.includes(
        `<img src="${folder}/${output}" width="${width}" height="${height}" alt="${recipe.alt}">`,
      ) && chat.includes(recipe.caption),
      `Restore the catalogue image, alt and caption for ${id} after the README availability notice`,
    );
  }
}
assert.deepEqual(
  (await readdir(directory)).filter((f) => f.endsWith(".png")).sort(),
  catalogue.recipes.map((r) => r.output).sort(),
  "Remove unreferenced feature captures",
);
console.log(
  `Verified ${artifacts.length} editorial captures against recipes, story and fixture inputs, environment, dimensions and PNG digests.`,
);
