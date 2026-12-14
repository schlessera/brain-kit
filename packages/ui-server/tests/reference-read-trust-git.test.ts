/**
 * Repository trust over a real Git acquisition (#3615): the installed Git
 * fetches each repository from a loopback `git http-backend` through the
 * production transport and bounded GitHub wire, the production blob reader
 * reads the sealed commit, and the trust decision sees exactly those bytes.
 * No transport or blob-reader stand-in; this runs offline in its own network
 * namespace.
 */
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../../core/tests/git-fixture";
import { offlineNetworkChild } from "./helpers/offline-network-child";
import type { Cleanup } from "./helpers/reference-owner-fixture";
import { collectedTrustFixture } from "./helpers/reference-trust-fixture";

const cleanup: Cleanup = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const OFFLINE = "BRAIN_TEST_REFERENCE_TRUST_GIT_PARENT_NET";
const NAME = "a real Git acquisition's immutable read is trusted only by its own repository's rule";

/** One bare repository at `<projectRoot>/<owner>/<repository>.git`, with its commit. */
function repository(projectRoot: string, owner: string, name: string, chart: string) {
  const work = join(projectRoot, "work", owner, name),
    bare = join(projectRoot, owner, `${name}.git`);
  mkdirSync(work, { recursive: true });
  mkdirSync(join(projectRoot, owner), { recursive: true });
  git(work, "init", "-q", "-b", "main");
  writeFileSync(join(work, "README.md"), chart);
  git(work, "add", ".");
  git(
    work,
    "-c",
    "user.name=Odysseus",
    "-c",
    "user.email=odysseus@ithaca.example",
    "commit",
    "-q",
    "-m",
    "Chart the voyage",
  );
  git(projectRoot, "clone", "-q", "--bare", work, bare);
  git(bare, "config", "http.uploadpack", "true");
  return git(work, "rev-parse", "HEAD");
}

test(
  NAME,
  async () => {
    if (
      await offlineNetworkChild({
        file: import.meta.path,
        name: NAME,
        envName: OFFLINE,
        label: "REFERENCE_TRUST_GIT",
      })
    )
      return;
    const projectRoot = mkdtempSync(join(tmpdir(), "odysseus-trust-git-"));
    cleanup.push(() => rmSync(projectRoot, { recursive: true, force: true }));
    const ithacaChart = "Odysseus charts Ithaca on 2026-07-12.\n",
      aiaiaChart = "Circe charts Aiaia on 2026-07-12.\n";
    const ithaca = repository(projectRoot, "odysseus", "ithaca", ithacaChart),
      aiaia = repository(projectRoot, "circe", "aiaia", aiaiaChart);
    const f = await collectedTrustFixture(cleanup, { gitProjectRoot: projectRoot });
    await f.approve();
    const evidence = (toolCallId: string) =>
      JSON.parse(
        (
          f.db
            .query("SELECT evidence FROM reference_reads WHERE tool_call_id=?")
            .get(toolCallId) as {
            evidence: string;
          }
        ).evidence,
      ) as { digest: string };
    const range = (text: string) =>
      createHash("sha256").update(Buffer.from(text).subarray(9, 22)).digest("hex");

    // The rule's own repository: the bytes Git returned are the bytes trusted.
    const [trusted, ...more] = await f.readTool();
    expect(more).toEqual([]);
    expect(trusted, "REAL_GIT_READ_IS_TRUSTED_BY_ITS_RULE").toMatchObject({
      detector: "tool_file_input",
      provenance: {
        kind: "github_read",
        repository: { owner: "odysseus", repository: "ithaca", repositoryId: "101" },
        ref: "refs/heads/main",
        commit: ithaca,
        contentHash: range(ithacaChart),
        immutable: true,
      },
      admission: { trusted: true, ruleId: "ithaca" },
    });
    expect(evidence("trust-read-1").digest, "REAL_GIT_BLOB_BYTES_ARE_THE_TRUSTED_BYTES").toBe(
      range(ithacaChart),
    );
    expect(f.projection().unresolvedCount).toBe(0);

    // Changed content: a delivered result other than those bytes.
    const altered = await f.readTool({ output: (text) => `${text} Circe edits the chart.` });
    expect(
      altered.map((o) => o.admission?.trusted),
      "REAL_GIT_CHANGED_DELIVERY_LOSES_TRUST",
    ).toEqual([true, false]);

    // Another repository on the same host, really acquired and read.
    Object.assign(f.state, {
      owner: "circe",
      ownerId: "202",
      repository: "aiaia",
      repositoryId: "303",
    });
    const [foreign] = await f.readTool();
    expect(evidence("trust-read-3").digest, "REAL_GIT_FOREIGN_READ_RETURNED_ITS_OWN_BYTES").toBe(
      range(aiaiaChart),
    );
    expect(aiaia).not.toBe(ithaca);
    expect(foreign?.admission?.trusted, "REAL_GIT_FOREIGN_REPOSITORY_STAYS_RESTRICTED").toBe(false);
    expect(f.projection().unresolvedCount).toBe(2);
  },
  90000,
);
