import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { exportRecipeHash, repository } from "./export-recipe.ts";
import { demoDocuments, documentByPath, resolveWikilink } from "../src/demo/corpus.ts";
import { knowledgeResponse } from "../src/demo/knowledge.ts";
// The Odysseus fixtures are the shared example corpus (docs/decisions/example-corpus.md),
// read from source on purpose: they are test and demo data, not package API (#1382).
import { knownIssues, library } from "../../packages/ui-kit/fixtures/library/index.ts";
import { splitFrontmatter } from "@schlessera/brain-ui-react";
import { exportKey } from "../src/demo/export-key.ts";

// The whole library is browsable, graphed and searchable, not only staged.
// Checked before export freshness, which a content change also trips.
const markdown = demoDocuments.filter((record) => record.kind === "markdown");
assert(
  library.length >= 400 &&
    library.every((record) => documentByPath[record.path] && !documentByPath[record.path].featured),
  "Library records are missing from the demo",
);
const meta = await knowledgeResponse(new URL("https://demo.invalid/api/graph/meta"))!.json();
assert.equal(meta.nodeCount, markdown.length, "Graph omits demo records");
const reach = await knowledgeResponse(
  new URL("https://demo.invalid/api/graph/maintenance"),
)!.json();
// The demo's maintenance view reports the library's declared mess, and only that.
const declared = new Set(knownIssues.unresolved.map(([from, to]) => `${from} -> ${to}`));
assert.deepEqual(
  reach.brokenLinks
    .map(
      (link: { sourcePath: string; target: string }) =>
        `${link.sourcePath} -> ${resolveWikilink(link.target) ?? link.target}`,
    )
    .sort(),
  [...declared].sort(),
  "Maintenance broken links differ from the declared ones",
);
assert.deepEqual(
  reach.orphans.map((node: { path: string }) => node.path).sort(),
  [...knownIssues.orphans].sort(),
  "Maintenance orphans differ from the declared ones",
);
for (const record of library) {
  const results = (
    await knowledgeResponse(
      new URL(
        `https://demo.invalid/api/brain/search?limit=500&q=${encodeURIComponent(record.title)}`,
      ),
    )!.json()
  ).results;
  assert(
    results.some((result: { path: string }) => result.path === record.path),
    `Search cannot find ${record.path} by its title`,
  );
}
const args = process.argv.slice(2);
const fresh = args.includes("--fresh") || args.includes("--release");
const path = args.find((arg) => !arg.startsWith("--"));
const output = path ? resolve(path) : resolve(repository, "website/public/assets/shares");
const index = await Bun.file(resolve(output, "index.json")).json();
const provenance = await Bun.file(resolve(output, "provenance.json")).json();
assert.equal(index.schemaVersion, 1, "Unknown export catalogue");
assert.match(index.recipeHash, /^[a-f0-9]{64}$/, "Missing demo export recipe");
assert.equal(provenance.recipeHash, index.recipeHash, "Snapshot recipe hashes disagree");
assert.equal(provenance.kind, "production-renderer-exports");
assert.match(provenance.sourceSha, /^[a-f0-9]{40}$/);
assert.match(provenance.brainKit.sourceSha, /^[a-f0-9]{40}$/);
if (fresh) {
  assert.equal(
    index.recipeHash,
    await exportRecipeHash(),
    "Demo exports are stale. Run bun run website:shares after versioning and lockfile refresh.",
  );
  assert.equal(
    provenance.brainKit.version,
    (await Bun.file(resolve(repository, "packages/core/package.json")).json()).version,
    "Exports belong to a different package version",
  );
}
if (args.includes("--release")) {
  const { resolveBrowserPin } = await import("../../scripts/captures/provenance.ts");
  const pin = await resolveBrowserPin(repository);
  assert.equal(
    provenance.image,
    pin.image,
    "Refresh release exports with the pinned offline image",
  );
  assert.equal(
    provenance.brainKit.mode,
    "workspace",
    "Release exports must use the candidate workspace",
  );
  assert.equal(provenance.brainKit.sourceSha, provenance.sourceSha);
}
// The recorded catalogue, including single-format diagram requests, is the
// coverage boundary for historical snapshots. Check both directions.
const assets = Object.keys(provenance.assets).sort();
assert(assets.length > 0, "Empty share snapshot");
for (const [key, formats] of Object.entries(index.exports) as [string, Record<string, string>][]) {
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(formats).sort(), ["pdf", "png"]);
  assert(formats.png || formats.pdf, "Empty share request");
  for (const [format, asset] of Object.entries(formats)) {
    if (asset === "") continue;
    const receipt = provenance.assets[asset];
    assert(receipt, `Share target missing its receipt: ${asset}`);
    assert.equal(receipt.key, key, `Share target belongs to another document: ${asset}`);
    assert.equal(receipt.format, format, `Share target has the wrong format: ${asset}`);
    assert.equal(asset, `${key}.${format}`, "Invalid share filename");
  }
}
for (const asset of assets) {
  const receipt = provenance.assets[asset];
  assert.equal(
    index.exports[receipt.key]?.[receipt.format],
    asset,
    `Unindexed share receipt: ${asset}`,
  );
  const bytes = Buffer.from(await Bun.file(resolve(output, asset)).arrayBuffer());
  assert.equal(bytes.byteLength, receipt.bytes, `Truncated share target: ${asset}`);
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    receipt.sha256,
    `Changed share target: ${asset}`,
  );
  assert(
    receipt.format === "png"
      ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : bytes.subarray(0, 5).toString() === "%PDF-",
    `Invalid export bytes: ${asset}`,
  );
}
assert.deepEqual(
  (await readdir(output)).filter((name) => /\.(png|pdf)$/.test(name)).sort(),
  assets,
  "Snapshot inventory differs from receipts",
);
assert(Object.keys(index.files).length > 0, "Missing binary viewer fixtures");
for (const [file, value] of Object.entries(index.files) as [
  string,
  { asset: string; mime: string; size: number },
][]) {
  const receipt = provenance.assets[value.asset];
  assert(receipt && file.endsWith(`.${receipt.format}`), `Missing binary export: ${file}`);
  assert.equal(value.size, receipt.bytes, `Wrong binary size: ${file}`);
  assert.equal(
    value.mime,
    receipt.format === "pdf" ? "application/pdf" : "image/png",
    `Wrong binary MIME: ${file}`,
  );
}
// The original 0.43.1 snapshot predates catalogue receipts. Pin just that
// index, including its binary viewer paths, until the first release refresh.
// Dropping a receipt must never turn another catalogue into a legacy one.
const originalIndex = "7eb7164fe731c94ba7a18b7130824ece39488e5bbf99f530b5798d9f45cbc076";
assert.equal(
  !fresh && provenance.catalogueSha256 === undefined ? originalIndex : provenance.catalogueSha256,
  createHash("sha256").update(JSON.stringify(index)).digest("hex"),
  "Snapshot catalogue differs from recorded inputs",
);
for (const record of demoDocuments) {
  for (const link of record.links)
    assert(
      documentByPath[link] || declared.has(`${record.path} -> ${link}`),
      `Unresolved fictional link: ${record.path} -> ${link}`,
    );
  if (record.kind === "text") continue;
  const { fields, body } = splitFrontmatter(record.content);
  if (record.kind === "markdown")
    assert(
      fields.some((field) => field.key === "type") &&
        fields.some((field) => field.key === "updated"),
      `Missing file metadata: ${record.path}`,
    );
  if (record.kind === "markdown")
    for (const [, raw] of body.matchAll(/\[\[([^[\]\n]+?)\]\]/g)) {
      const to = resolveWikilink(raw);
      assert(
        (to && documentByPath[to]) || declared.has(`${record.path} -> ${to ?? raw}`),
        `Unresolved wiki-link: ${record.path} -> [[${raw}]]`,
      );
    }
  // Only release and publication builds require this generation of featured records.
  if (!fresh || !record.featured) continue;
  const key = await exportKey({
    content: record.kind === "markdown" ? body : record.content,
    contentType: record.kind,
    format: "png",
    title: record.path.split("/").at(-1),
  });
  assert(
    index.exports[key]?.png && index.exports[key]?.pdf,
    `File lacks complete exports: ${record.path}`,
  );
}
console.log(
  `Verified ${demoDocuments.length} linked records (${library.length} library), graph and search coverage, frontmatter, ${fresh ? "current recipe" : "recorded snapshot"} and ${Object.keys(provenance.assets).length} PNG/PDF artifact signatures and digests.`,
);
