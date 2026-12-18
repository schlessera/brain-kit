import { createTestUiDb as createUiDb } from "./helpers/seed-ui-db.js";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createReferenceGrant, revokeReferenceGrant } from "../src/db/reference-grants";
import { createTrustSettings } from "../src/brain/trust-settings";
import {
  createReferenceOwnerContinuity,
  resolveReferenceOwners,
} from "../src/brain/reference-owner-resolution";
import { heldWriter } from "./helpers/held-writer";
import {
  brain,
  nativeExpected,
  ownerFixture,
  ownerRule,
  repositoryRule,
  type Cleanup,
} from "./helpers/reference-owner-fixture";

const cleanup: Cleanup = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const captureReferenceOwnerRoot = async (path: string, expected = nativeExpected) => {
  const c = await createReferenceOwnerContinuity(path, expected);
  cleanup.push(() => c.close());
  return c.root;
};
const fixture = (worker = false) => ownerFixture(cleanup, worker);

for (const worker of [false, true])
  test(`protected publication binds an actual fresh managed read; writer=${worker}`, async () => {
    const f = await fixture(worker);
    await f.approve();
    const r = await f.read();
    expect(r.evidence.ownerResolution, "READ_BINDS_PUBLISHED_APPROVED_OWNER").toMatchObject({
      version: 1,
      state: "available",
      operationId: r.evidence.identityObservation.operationId,
      bindings: [
        {
          ruleId: "ithaca",
          selector: repositoryRule.selector,
          approvedOwnerId: "201",
          sameOwnerRenameRevalidated: false,
        },
      ],
    });
    expect(r.evidence.ownerResolution.bindings[0]!.publicationProofHash).toMatch(/^[a-f0-9]{64}$/);
    expect(r.evidence.trusted).toBe(false);
    expect(JSON.stringify(r.result)).not.toContain("ownerResolution");
  });

for (const scenario of ["rename", "transfer", "name-reuse", "namespace-reuse"])
  test(`fresh metadata handles ${scenario} under the approved owner`, async () => {
    const f = await fixture();
    await f.approve();
    const original = await f.read();
    if (scenario === "rename") f.state.repository = "nostos";
    if (scenario === "transfer") {
      f.state.owner = "circe";
      f.state.ownerId = "202";
    }
    if (scenario === "name-reuse") f.state.repositoryId = "102";
    if (scenario === "namespace-reuse") f.state.ownerId = "202";
    const r = await f.read();
    expect(r.evidence.ownerResolution.state, "APPROVED_OWNER_FENCES_TRANSFER_AND_REUSE").toBe(
      scenario === "rename" ? "available" : "unavailable",
    );
    expect(r.evidence.ownerResolution.bindings).toHaveLength(scenario === "rename" ? 1 : 0);
    if (scenario === "rename")
      expect(r.evidence.ownerResolution.bindings[0]!.sameOwnerRenameRevalidated).toBe(true);
    expect(JSON.parse(original.row.evidence).ownerResolution.bindings[0].selector).toEqual(
      repositoryRule.selector,
    );
  });

test("owner approval includes future repositories only in the same current namespace and stable owner", async () => {
  const f = await fixture();
  await f.approve(ownerRule);
  f.state.repository = "fleet";
  f.state.repositoryId = "103";
  expect((await f.read()).evidence.ownerResolution.bindings[0]!.ruleId).toBe("odysseus");
  f.state.ownerId = "202";
  expect((await f.read()).evidence.ownerResolution.bindings).toEqual([]);
});

test("equal bytes and prepared metadata cannot create approved-owner evidence", async () => {
  const f = await fixture(),
    draft = await f.change({ action: "create", rule: repositoryRule });
  writeFileSync(f.policyPath, draft.review.proposed);
  await f.settings.snapshot();
  expect(
    (await f.read()).evidence.ownerResolution.bindings,
    "PREPARED_IDENTITY_IS_NOT_OWNER_APPROVAL",
  ).toEqual([]);
});

for (const failure of [
  "missing",
  "malformed",
  "wrong-brain",
  "changed-identity",
  "future-revision",
  "legacy-root",
  "wrong-device",
  "wrong-inode",
])
  test(`a ${failure} publication proof stays unavailable`, async () => {
    const f = await fixture();
    await f.approve();
    const row = f.db.query("SELECT proof FROM trust_settings_github_boundaries").get() as {
      proof: string;
    };
    const proof = JSON.parse(row.proof);
    if (failure === "missing") f.db.exec("DELETE FROM trust_settings_github_boundaries");
    else {
      if (failure === "legacy-root") delete proof.policyRoot;
      if (failure === "wrong-device")
        proof.policyRoot.fsid = "22222222-2222-4222-8222-222222222222";
      if (failure === "wrong-inode") proof.policyRoot.uuid = "22".repeat(16);
      if (failure === "wrong-brain") proof.brain = "a".repeat(64);
      if (failure === "changed-identity") proof.githubIdentity.ownerId = "202";
      if (failure === "future-revision") {
        proof.expectedTrustRevision = "99";
        proof.publishedTrustRevision = "100";
      }
      f.db
        .query("UPDATE trust_settings_github_boundaries SET proof=?")
        .run(failure === "malformed" ? "{}" : JSON.stringify(proof));
    }
    expect(
      (await f.read()).evidence.ownerResolution.bindings,
      "UNPROVED_OWNER_BOUNDARY_NEVER_QUALIFIES",
    ).toEqual([]);
  });

test("receipt pruning and a fresh settings reader preserve durable approval; removal affects only later reads", async () => {
  const f = await fixture(true);
  await f.approve();
  const earlier = await f.read();
  f.db.exec("DELETE FROM trust_settings_operations");
  const restarted = createTrustSettings(f.settingsOptions);
  await restarted.snapshot();
  expect((await f.read()).evidence.ownerResolution.bindings).toHaveLength(1);
  await f.save(await f.change({ action: "remove", ruleId: "ithaca" }));
  expect((await f.read()).evidence.ownerResolution.bindings).toEqual([]);
  const historical = f.db
    .query("SELECT evidence FROM reference_reads WHERE tool_call_id='read-1'")
    .get() as { evidence: string };
  expect(JSON.parse(historical.evidence).ownerResolution).toEqual(earlier.evidence.ownerResolution);
});

test("a policy removal while the blob reader waits cannot retain owner qualification", async () => {
  const f = await fixture(true);
  await f.approve();
  f.state.afterBlob = async () => {
    await f.save(await f.change({ action: "remove", ruleId: "ithaca" }));
  };
  const r = await f.read();
  expect(r.result.ok).toBe(true);
  expect(r.evidence.ownerResolution.bindings, "OWNER_RESOLUTION_RECHECKS_AFTER_READ_WAITS").toEqual(
    [],
  );
});

test("failed fresh metadata withholds new reads rather than borrowing approved cached identity", async () => {
  const f = await fixture();
  await f.approve();
  await f.read();
  f.state.status = 500;
  await expect(f.read()).rejects.toBeInstanceOf(Error);
  expect(f.db.query("SELECT count(*) n FROM reference_reads").get()).toEqual({ n: 1 });
});

test("independent owner and repository publications retain both bounded bindings after other policy edits", async () => {
  const f = await fixture();
  await f.approve();
  const first = await f.read();
  await f.approve(ownerRule);
  const r = await f.read();
  expect(r.evidence.ownerResolution.bindings.map((b) => b.ruleId).sort()).toEqual([
    "ithaca",
    "odysseus",
  ]);
  expect(r.evidence.ownerResolution.policyHash).not.toBe(first.evidence.ownerResolution.policyHash);
  expect(
    r.evidence.ownerResolution.bindings.find((b) => b.ruleId === "ithaca")!.publicationProofHash,
  ).toBe(first.evidence.ownerResolution.bindings[0]!.publicationProofHash);
});

for (const change of ["invalid", "symlink", "selector", "projection"])
  test(`a ${change} policy boundary follows the Settings live interpretation`, async () => {
    const f = await fixture();
    await f.approve();
    const previous = readFileSync(f.policyPath, "utf8");
    if (change === "invalid") writeFileSync(f.policyPath, "---\nschema_version: 9000\n---\n");
    if (change === "selector") {
      writeFileSync(f.policyPath, previous.replace('"repositoryId":"101"', '"repositoryId":"102"'));
      await f.settings.snapshot();
    }
    if (change === "projection")
      f.db.query("UPDATE trust_settings_projection SET rules='[]'").run();
    if (change === "symlink") {
      renameSync(f.policyPath, f.policyPath + ".saved");
      const { symlinkSync } = await import("node:fs");
      symlinkSync(f.policyPath + ".saved", f.policyPath);
    }
    const resolution = (await f.read()).evidence.ownerResolution;
    expect(resolution.state, "POLICY_BOUNDARY_USES_SETTINGS_LIVE_INTERPRETATION").toBe(
      change === "invalid" || change === "symlink" ? "available" : "unavailable",
    );
    if (change === "invalid" || change === "symlink")
      expect(resolution.policyError).toBe("policy_unavailable");
  });

test("replacing the configured policy root cannot borrow the previous directory's approval", async () => {
  const f = await fixture();
  await f.approve();
  const r = await f.read(),
    bound = f.ownerRoot;
  expect(
    resolveReferenceOwners(f.db, bound, r.evidence.identityObservation, f.settings.ownerPolicy())
      .bindings,
    "LIVE_ORIGINAL_ROOT_HAS_APPROVED_BINDING",
  ).toHaveLength(1);
  const policy = readFileSync(f.policyPath),
    backup = f.root + "-old";
  renameSync(f.root, backup);
  try {
    mkdirSync(join(f.root, "context/policies"), { recursive: true });
    writeFileSync(f.policyPath, policy);
    expect(
      resolveReferenceOwners(f.db, bound, r.evidence.identityObservation, f.settings.ownerPolicy())
        .bindings,
      "OWNER_APPROVAL_IS_BOUND_TO_HOST_BRAIN_ROOT",
    ).toEqual([]);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
    renameSync(backup, f.root);
  }
});

test("a queued writer resolves current approval rather than a pre-wait snapshot", async () => {
  const f = await fixture(true);
  await f.approve();
  const control = await heldWriter(f.writer!, join(f.root, "ui.db"));
  let observed = false;
  f.state.afterBlob = async () => {
    await control.hold();
    observed = true;
  };
  const posted = control.posted("referenceReadPrepare"),
    pending = f.read();
  try {
    await posted;
    expect(observed).toBe(true);
    // Simulate the already committed projection/boundary side of a concurrent
    // protected removal while this writer waits. The policy changes too.
    const current = readFileSync(f.policyPath, "utf8");
    const removed = current.replace(/"trusted_sources":\s*\[[^\n]*\]/u, '"trusted_sources":[]');
    writeFileSync(f.policyPath, removed);
    control.elsewhere((db) => {
      db.exec("DELETE FROM trust_settings_github_boundaries");
    });
    control.release();
    expect(
      (await pending).evidence.ownerResolution.bindings,
      "OWNER_APPROVAL_RECHECKS_IN_ACQUIRED_WRITER",
    ).toEqual([]);
  } finally {
    await control.close();
    await pending.catch(() => {});
  }
});

test("a reviewed label edit retains approval and approval does not depend on a retained owner login", async () => {
  const f = await fixture();
  await f.approve();
  await f.save(
    await f.change({ action: "edit", rule: { ...repositoryRule, label: "The home harbor" } }),
  );
  f.db.query("DELETE FROM principals WHERE id=?").run(f.owner.id);
  expect((await f.read()).evidence.ownerResolution.bindings).toHaveLength(1);
});

test("a reopened database reconstructs qualification from retained boundary evidence", async () => {
  const f = await fixture();
  await f.approve();
  const observed = await f.read();
  f.db.exec("DELETE FROM trust_settings_operations");
  const reopened = createUiDb(join(f.root, "ui.db"));
  try {
    const resolved = resolveReferenceOwners(
      reopened,
      f.ownerRoot,
      observed.evidence.identityObservation,
      f.settings.ownerPolicy(),
    );
    expect(resolved, "OWNER_RESOLUTION_SURVIVES_DATABASE_REOPEN").toEqual(
      observed.evidence.ownerResolution,
    );
    const history = reopened.query("SELECT evidence FROM reference_reads").get() as {
      evidence: string;
    };
    expect(JSON.parse(history.evidence).ownerResolution).toEqual(resolved);
  } finally {
    reopened.close();
  }
});

test("approved ownership grants no private access and cannot outlive private-grant revocation", async () => {
  const f = await fixture(true);
  await f.approve();
  await f.read();
  f.state.private = true;
  const denied = await f.read().then(
    () => null,
    (error) => error,
  );
  expect(denied, "OWNER_APPROVAL_NEVER_GRANTS_PRIVATE_CREDENTIAL_ACCESS").toBeInstanceOf(Error);
  const grant = createReferenceGrant(f.db, {
    brain,
    principalId: f.other.id,
    createdBy: f.owner.id,
    repositoryPrefix: "https://github.com/odysseus/ithaca",
    credential: "GITHUB_TOKEN",
    metadataCredentialRecipient: "https://api.github.com",
    now: Date.now(),
  });
  expect((await f.read()).evidence.ownerResolution.bindings).toHaveLength(1);
  f.state.afterBlob = async () => {
    revokeReferenceGrant(f.db, { brain, principalId: f.other.id, id: grant.id, now: Date.now() });
  };
  const revoked = await f.read().then(
    () => null,
    (error) => error,
  );
  expect(revoked, "OWNER_APPROVAL_CANNOT_OVERRIDE_LIVE_PRIVATE_REVOCATION").toBeInstanceOf(Error);
  expect(f.db.query("SELECT count(*) n FROM reference_reads").get()).toEqual({ n: 2 });
});

test("restart cannot apply retained approval to a replacement policy root with identical bytes", async () => {
  const f = await fixture();
  await f.approve();
  const observed = await f.read();
  const policy = readFileSync(f.policyPath),
    backup = f.root + "-before-restart";
  renameSync(f.root, backup);
  try {
    mkdirSync(join(f.root, "context/policies"), { recursive: true });
    writeFileSync(f.policyPath, policy);
    // Retain the authoritative UI database, but construct both readers anew as
    // startup does. Equal path/policy bytes must not resurrect old approval.
    f.nativeState.uuid = "22".repeat(16);
    const reopened = createUiDb(join(backup, "ui.db"));
    try {
      expect(
        resolveReferenceOwners(
          reopened,
          await captureReferenceOwnerRoot(f.root, {
            ...nativeExpected,
            brainUuid: "22".repeat(16),
          }),
          observed.evidence.identityObservation,
          f.settings.ownerPolicy(),
        ).bindings,
        "RESTART_REJECTS_APPROVAL_FROM_REPLACED_PUBLISHED_ROOT",
      ).toEqual([]);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
    renameSync(backup, f.root);
  }
});

test("deleted root replacement cannot inherit approval even when the filesystem reuses its identity", async () => {
  const f = await fixture();
  await f.approve();
  const observed = await f.read(),
    policy = readFileSync(f.policyPath);
  const retained = mkdtempSync(join(tmpdir(), "odysseus-retained-owner-db-"));
  try {
    writeFileSync(join(retained, "ui.db"), f.db.serialize());
    writeFileSync(join(retained, "ui.db.journal.db"), f.db.serialize("journal"));
    f.continuity.close(); // Simulate shutdown: no descriptor pins the deleted root.
    rmSync(f.root, { recursive: true });
    mkdirSync(join(f.root, "context/policies"), { recursive: true });
    writeFileSync(f.policyPath, policy);
    const reopened = createUiDb(join(retained, "ui.db"));
    try {
      f.nativeState.uuid = "22".repeat(16);
      const replacement = await captureReferenceOwnerRoot(f.root, {
        ...nativeExpected,
        brainUuid: f.nativeState.uuid,
      });
      // The previous weak path/device/inode proof is gone. Native root identity
      // remains different even when a Btrfs replacement reuses root inode 256.
      expect(
        resolveReferenceOwners(
          reopened,
          replacement,
          observed.evidence.identityObservation,
          f.settings.ownerPolicy(),
        ).bindings,
        "DELETED_ROOT_REUSE_REQUIRES_NEW_REVIEWED_APPROVAL",
      ).toEqual([]);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(retained, { recursive: true, force: true });
  }
});

test("ordinary host restart retains approval for the same qualified native brain", async () => {
  const f = await fixture();
  await f.approve();
  const observed = await f.read();
  f.continuity.close();
  const next = await createReferenceOwnerContinuity(f.root, nativeExpected);
  const restartedSettings = createTrustSettings({ ...f.settingsOptions, ownerRoot: next.root });
  try {
    expect(
      resolveReferenceOwners(
        f.db,
        next.root,
        observed.evidence.identityObservation,
        restartedSettings.ownerPolicy(),
      ).bindings,
      "ORDINARY_NATIVE_RESTART_PRESERVES_APPROVED_OWNER",
    ).toHaveLength(1);
  } finally {
    next.close();
  }
});

test("an unqualified host withholds retained owner approval", async () => {
  const f = await fixture();
  await f.approve();
  const observed = await f.read();
  const next = await createReferenceOwnerContinuity(f.root);
  try {
    expect(
      resolveReferenceOwners(
        f.db,
        next.root,
        observed.evidence.identityObservation,
        f.settings.ownerPolicy(),
      ).bindings,
      "UNQUALIFIED_NATIVE_HOST_WITHHOLDS_OWNER_APPROVAL",
    ).toEqual([]);
  } finally {
    next.close();
  }
});

test("owner qualification retains the Settings last-valid rules with an honest error and clears it on recovery", async () => {
  const f = await fixture();
  await f.approve();
  const policy = readFileSync(f.policyPath);
  writeFileSync(f.policyPath, "---\nschema_version: 9000\n---\n");
  const restricted = await f.read();
  expect(
    restricted.evidence.ownerResolution,
    "OWNER_QUALIFICATION_SHARES_LIVE_LAST_VALID_POLICY",
  ).toMatchObject({ state: "available", policyError: "policy_unavailable" });
  expect(restricted.evidence.trusted).toBe(false);
  writeFileSync(f.policyPath, policy);
  expect((await f.read()).evidence.ownerResolution).toMatchObject({
    state: "available",
    policyError: null,
  });
});

test("an unrelated policy edit binds owner evidence to the live verified hash without a second projection cache", async () => {
  const f = await fixture();
  await f.approve();
  const first = await f.read();
  writeFileSync(
    f.policyPath,
    readFileSync(f.policyPath, "utf8") + "\nThe fleet reviews the harbor.\n",
  );
  const live = f.settings.live.read(),
    current = await f.read();
  expect(
    current.evidence.ownerResolution.policyHash,
    "OWNER_EVIDENCE_USES_VERIFIED_LIVE_POLICY_HASH",
  ).toBe(live.policyHash);
  expect(current.evidence.ownerResolution.policyHash).not.toBe(
    first.evidence.ownerResolution.policyHash,
  );
  expect(current.evidence.ownerResolution.state).toBe("available");
});

test("the queued owner writer fences a changed live generation even when projection and boundary remain unchanged", async () => {
  const f = await fixture(true);
  await f.approve();
  const control = await heldWriter(f.writer!, join(f.root, "ui.db"));
  f.state.afterBlob = async () => {
    await control.hold();
  };
  const posted = control.posted("referenceReadPrepare"),
    pending = f.read();
  try {
    await posted;
    writeFileSync(
      f.policyPath,
      readFileSync(f.policyPath, "utf8") + "\nThe fleet reviews the harbor.\n",
    );
    control.release();
    expect(
      (await pending).evidence.ownerResolution.state,
      "OWNER_WRITER_FENCES_LIVE_GENERATION_AFTER_QUEUE",
    ).toBe("unavailable");
    f.state.afterBlob = async () => {};
    expect(
      (await f.read()).evidence.ownerResolution.state,
      "NEXT_READ_RECOVERS_WITH_FRESH_SETTINGS_LIVE_SNAPSHOT",
    ).toBe("available");
  } finally {
    await control.close();
    await pending.catch(() => {});
  }
});
