import assert from "node:assert/strict";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const source = resolve(import.meta.dir, "../public/assets/shares");
const directory = await mkdtemp(resolve(tmpdir(), "odyssey-share-proof-"));
const index = await Bun.file(resolve(source, "index.json")).json();
const receipt = await Bun.file(resolve(source, "provenance.json")).json();
assert(
  Object.keys(index.exports).length > 1 && Object.keys(receipt.assets).length > 1,
  "Share proof needs distinct, non-empty artifacts",
);
async function check(value: object, expected?: string, fresh = false) {
  await Bun.write(resolve(directory, "index.json"), JSON.stringify(value));
  const child = Bun.spawn(
    ["bun", resolve(import.meta.dir, "check-shares.ts"), directory, ...(fresh ? ["--fresh"] : [])],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (!expected) assert.equal(code, 0, stderr);
  else {
    assert.notEqual(code, 0, `Share guard accepted ${expected}`);
    assert(stderr.includes(expected), `Guard failed for a different reason: ${stderr}`);
  }
}
try {
  await Bun.write(resolve(directory, "provenance.json"), JSON.stringify(receipt));
  for (const asset of Object.keys(receipt.assets))
    await symlink(resolve(source, asset), resolve(directory, asset));
  await check(index);
  const historical = { ...index, recipeHash: "0".repeat(64) };
  await check(historical, "Snapshot recipe hashes disagree");
  const save = (data: object) =>
    Bun.write(resolve(directory, "provenance.json"), JSON.stringify(data));
  await save({
    ...receipt,
    recipeHash: historical.recipeHash,
    catalogueSha256: createHash("sha256").update(JSON.stringify(historical)).digest("hex"),
  });
  await check(historical);
  await check(historical, "Demo exports are stale", true);
  const missingBinary = structuredClone(index);
  const paths = Object.keys(missingBinary.files);
  assert(paths.length > 1, "The mapping mutation needs two distinct binary paths");
  delete missingBinary.files[paths[0]];
  const noDigest = structuredClone(receipt);
  delete noDigest.catalogueSha256;
  await save(noDigest);
  await check(missingBinary, "Snapshot catalogue differs from recorded inputs");
  const damaged = structuredClone(receipt);
  damaged.assets[Object.keys(damaged.assets)[0]].sha256 = "0".repeat(64);
  await save(damaged);
  await check(index, "Changed share target");
  await save(receipt);
  const wrong = structuredClone(index);
  const keys = Object.keys(index.exports).filter((key) => index.exports[key].png);
  wrong.exports[keys[0]].png = index.exports[keys[1]].png;
  await check(wrong, "Share target belongs to another document");
  const partial = structuredClone(index);
  delete partial.exports[keys[0]];
  await check(partial, "Unindexed share receipt");
  console.log(
    "Share guard proof passed: intact snapshots accepted; stale fresh builds, corruption and missing or unrelated mappings refused for the expected reasons.",
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
