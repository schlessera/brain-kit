import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { sha256 } from "./hash.ts";

const SHA256_HEX = /^[a-f0-9]{64}$/;

type Artifact = {
  id: string;
  files: Array<{ file: string; sha256: string }>;
  readiness: Record<string, unknown>;
  provenance?: { storybook_build_sha256?: unknown };
};

/** Only the app-generated principal nonce may differ in approval evidence. */
export function comparableApproval(value: unknown): unknown {
  const data = structuredClone(value) as {
    allow?: { decision?: { principalId?: string } };
    deny?: { decision?: { principalId?: string } };
  };
  const allow = data.allow?.decision?.principalId,
    deny = data.deny?.decision?.principalId;
  if (!allow || !deny || allow !== deny)
    throw new Error("approval-roundtrip: evidence lacks one correlated nonempty principal");
  data.allow!.decision!.principalId = "<fixture-principal>";
  data.deny!.decision!.principalId = "<fixture-principal>";
  return data;
}

export async function compareCaptures(
  first: string,
  second: string,
  options?: { expectedStorybookBuildSha256?: string },
): Promise<{
  recipes: number;
  exact_files: number;
  varying_fields: string[];
  storybook_build_sha256?: string;
}> {
  const manifests = await Promise.all(
    [first, second].map(
      async (directory) =>
        JSON.parse(await readFile(resolve(directory, "manifest.json"), "utf8")) as {
          artifacts: Artifact[];
        },
    ),
  );
  const ids = manifests[0].artifacts.map((entry) => entry.id).sort();
  if (
    !ids.length ||
    JSON.stringify(ids) !== JSON.stringify(manifests[1].artifacts.map((entry) => entry.id).sort())
  )
    throw new Error("Reproducibility runs contain different or empty recipe sets");
  const expectedBuildHash = options?.expectedStorybookBuildSha256;
  const verifyBuildProvenance =
    expectedBuildHash !== undefined ||
    manifests[0].artifacts.some((entry) => entry.provenance !== undefined) ||
    manifests[1].artifacts.some((entry) => entry.provenance !== undefined);
  let sharedBuildHash: string | undefined = expectedBuildHash;
  let exact = 0;
  for (const artifact of manifests[0].artifacts) {
    const other = manifests[1].artifacts.find((entry) => entry.id === artifact.id)!;
    if (verifyBuildProvenance) {
      const firstHash = artifact.provenance?.storybook_build_sha256;
      const secondHash = other.provenance?.storybook_build_sha256;
      if (
        typeof firstHash !== "string" ||
        !SHA256_HEX.test(firstHash) ||
        typeof secondHash !== "string" ||
        !SHA256_HEX.test(secondHash)
      ) {
        throw new Error(`${artifact.id}: provenance lacks a valid storybook_build_sha256`);
      }
      if (firstHash !== secondHash) {
        throw new Error(`${artifact.id}: storybook_build_sha256 differs between runs`);
      }
      if (sharedBuildHash !== undefined && firstHash !== sharedBuildHash) {
        throw new Error(
          `${artifact.id}: storybook_build_sha256 differs from the verified single build`,
        );
      }
      sharedBuildHash = firstHash;
    }
    if (
      !artifact.files.length ||
      JSON.stringify(artifact.files.map((entry) => entry.file).sort()) !==
        JSON.stringify(other.files.map((entry) => entry.file).sort())
    )
      throw new Error(`${artifact.id}: output set differs between runs`);
    for (const file of artifact.files) {
      const bytes = await Promise.all(
        [first, second].map((directory) => readFile(resolve(directory, file.file))),
      );
      if (
        sha256(bytes[0]) !== file.sha256 ||
        sha256(bytes[1]) !== other.files.find((entry) => entry.file === file.file)!.sha256
      )
        throw new Error(`${artifact.id}: recorded artifact checksum differs from actual bytes`);
      if (artifact.id === "approval-roundtrip" && file.file.endsWith(".json")) {
        if (
          JSON.stringify(comparableApproval(JSON.parse(bytes[0].toString()))) !==
          JSON.stringify(comparableApproval(JSON.parse(bytes[1].toString())))
        )
          throw new Error(`${artifact.id}: approval evidence changed beyond its principal nonce`);
      } else {
        if (!bytes[0].equals(bytes[1]))
          throw new Error(`${artifact.id}: ${file.file} differs between unchanged runs`);
        exact++;
      }
    }
    if (
      artifact.id === "rank-five-reorder" &&
      JSON.stringify(artifact.readiness.frame_sha256) !==
        JSON.stringify(other.readiness.frame_sha256)
    )
      throw new Error(`${artifact.id}: sampled gesture frames differ`);
  }
  return {
    recipes: ids.length,
    exact_files: exact,
    varying_fields: ids.includes("approval-roundtrip")
      ? ["approval evidence allow/deny decision.principalId, correlated within each run"]
      : [],
    ...(sharedBuildHash ? { storybook_build_sha256: sharedBuildHash } : {}),
  };
}
