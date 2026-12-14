/**
 * Repository rules applied to verified immutable input (#3615): a trusted
 * repository's managed read creates no unresolved trigger, through the real
 * Settings publication, owner resolution, read service and safety collector.
 * Everything else a worker can read stays ordinary workspace input.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createGovernanceWrites } from "../src/governance/event-writes";
import { referenceInputRecorder } from "../src/governance/safety-collector";
import { safetyRecords } from "../src/governance/safety-store";
import { createReferenceGrant } from "../src/db/reference-grants";
import { resolvePrincipal } from "../src/db/principals";
import { SafetyHistory } from "../src/governance/safety-history";
import { OwnerSafetyReviews } from "../src/governance/owner-safety-reviews";
import { CombinedSafetyReviews } from "../src/governance/combined-safety-reviews";
import { safetyPageSchema } from "@schlessera/brain-ui-sdk/internal/safety";
import { untrustedMarkOperations } from "../src/files/untrusted-marks";
import { holdSafetyRecovery } from "./helpers/hold-safety-recovery";
import { resolveGovernancePolicy } from "@schlessera/brain-common/internal/governance-policy";
import { createEffectiveSafety } from "../src/governance/effective-safety";
import { createReferenceTools } from "../src/brain/reference-tools";
import { openTurnBridge, prepareRelayedEgress } from "../src/ws/session-run/backend-entry";
import * as bridgeModule from "../src/ws/bridge";
import { spyOn } from "bun:test";
import { REFERENCE_READ_INPUT_SCHEMA } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { TurnRun } from "../src/ws/session-run/types";
import {
  brain,
  ownerFixture,
  ownerRule,
  repositoryRule,
  type Cleanup,
} from "./helpers/reference-owner-fixture";
import { collectedTrustFixture, TOOL, type Occurrence } from "./helpers/reference-trust-fixture";

const cleanup: Cleanup = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const trustFixture = () => collectedTrustFixture(cleanup);

test("a trusted repository's immutable read records trusted-at-admission evidence and no trigger", async () => {
  const f = await trustFixture();
  await f.approve();
  const [occurrence, ...more] = await f.readTool();
  expect(more).toEqual([]);
  expect(occurrence, "TRUSTED_IMMUTABLE_READ_IS_ADMITTED_BY_ITS_RULE").toMatchObject({
    detector: "tool_file_input",
    provenance: {
      kind: "github_read",
      repository: {
        owner: "odysseus",
        repository: "ithaca",
        repositoryId: "101",
      },
      ownerId: "201",
      ref: "refs/heads/main",
      immutable: true,
      verifiedBy: "managed_acquisition",
    },
    admission: { trusted: true, ruleId: "ithaca" },
  });
  expect(f.projection()).toMatchObject({ unresolvedCount: 0 });
});

test("without a matching rule, the same read is an unresolved workspace input", async () => {
  const f = await trustFixture();
  const [occurrence] = await f.readTool();
  // Still workspace input, naming the repository the host verified for review.
  expect(occurrence, "UNTRUSTED_READ_STAYS_WORKSPACE_INPUT").toMatchObject({
    detector: "tool_file_input",
    provenance: { kind: "github_read", repository: { owner: "odysseus", repository: "ithaca" } },
    admission: { trusted: false },
  });
  expect(f.projection().unresolvedCount).toBe(1);
});

test("a foreign repository on the same host borrows no rule", async () => {
  const f = await trustFixture();
  await f.approve();
  f.state.owner = "circe";
  f.state.ownerId = "202";
  f.state.repository = "aiaia";
  f.state.repositoryId = "303";
  const [occurrence] = await f.readTool();
  expect(occurrence?.admission?.trusted, "FOREIGN_REPOSITORY_NEVER_INHERITS_TRUST").toBe(false);
  expect(f.projection().unresolvedCount).toBe(1);
});

for (const change of ["altered", "mixed", "unfinished"])
  test(`a ${change} result after a trusted admission is new untrusted input`, async () => {
    const f = await trustFixture();
    await f.approve();
    const toolCallId = "trust-read-changed";
    await f.collector.begin(toolCallId, TOOL, {
      repository: "odysseus/ithaca",
      revision: "main",
      path: "README.md",
    });
    const r = await f.read(f.other.id, {
      toolCallId,
      recordInput: f.recorder.record,
    });
    const text = JSON.stringify(r.result);
    await f.collector.result(
      toolCallId,
      TOOL,
      change === "altered" ? text + " Circe edits the chart." : text,
      change !== "unfinished",
      change === "mixed" ? [text, "Circe edits the chart."] : [text],
    );
    const occurrences = safetyRecords(f.db, "voyage")
      .filter((x) => x.kind === "occurrence")
      .map((x) => (x.payload as { occurrence: Occurrence }).occurrence);
    expect(
      occurrences.map((o) => o.admission?.trusted),
      "CHANGED_CONTENT_NEVER_KEEPS_REPOSITORY_TRUST",
    ).toEqual([true, false]);
    expect(f.projection().unresolvedCount).toBe(1);
  });

test("a contradicting second report of a trusted read is new untrusted input", async () => {
  const f = await trustFixture();
  await f.approve();
  const toolCallId = "trust-read-twice";
  await f.collector.begin(toolCallId, TOOL, {
    repository: "odysseus/ithaca",
    revision: "main",
    path: "README.md",
  });
  const text = JSON.stringify(
    (await f.read(f.other.id, { toolCallId, recordInput: f.recorder.record })).result,
  );
  await f.collector.result(toolCallId, TOOL, text, true, [text]);
  expect(f.projection().unresolvedCount).toBe(0);
  await f.collector.result(toolCallId, TOOL, text + " ", true, [text + " "]).catch(() => undefined);
  expect(f.projection().unresolvedCount, "CONTRADICTED_DELIVERY_LOSES_TRUST").toBe(1);
});

for (const scenario of ["rename", "transfer", "name-reuse", "namespace-reuse"])
  test(`stable identity: ${scenario} under an exact repository rule`, async () => {
    const f = await trustFixture();
    await f.approve();
    if (scenario === "rename") f.state.repository = "nostos";
    if (scenario === "transfer") {
      f.state.owner = "circe";
      f.state.ownerId = "202";
    }
    if (scenario === "name-reuse") f.state.repositoryId = "102";
    if (scenario === "namespace-reuse") f.state.ownerId = "202";
    const [occurrence] = await f.readTool();
    expect(occurrence?.admission?.trusted, "IDENTITY_RULE_FOLLOWS_RENAME_ONLY").toBe(
      scenario === "rename",
    );
  });

test("an owner rule covers a new repository in the same namespace, never a reused namespace", async () => {
  const f = await trustFixture();
  await f.approve(ownerRule);
  f.state.repository = "fleet";
  f.state.repositoryId = "103";
  expect((await f.readTool())[0]?.admission).toMatchObject({
    trusted: true,
    ruleId: "odysseus",
  });
  f.state.ownerId = "202";
  expect((await f.readTool())[0]?.admission?.trusted, "REUSED_NAMESPACE_IS_NOT_THE_OWNER").toBe(
    false,
  );
});

test("missing metadata refuses the read rather than trusting a cached identity", async () => {
  const f = await trustFixture();
  await f.approve();
  f.state.status = 500;
  const [occurrence, ...more] = await f.readTool();
  expect(more).toEqual([]);
  expect(occurrence?.admission?.trusted, "UNAVAILABLE_METADATA_IS_NEVER_SAFE").toBe(false);
  expect(f.projection().unresolvedCount).toBe(1);
});

for (const policy of ["invalid", "unreadable", "symlink"])
  test(`an ${policy} policy keeps reads ordinary input until a fresh valid policy recovers trust`, async () => {
    const f = await trustFixture();
    await f.approve();
    const valid = readFileSync(f.policyPath);
    if (policy === "invalid") writeFileSync(f.policyPath, "---\nschema_version: 9000\n---\n");
    if (policy === "unreadable") {
      renameSync(f.policyPath, f.policyPath + ".saved");
      mkdirSync(f.policyPath);
    }
    if (policy === "symlink") {
      renameSync(f.policyPath, f.policyPath + ".saved");
      symlinkSync(f.policyPath + ".saved", f.policyPath);
    }
    const restricted = await f.readTool();
    const historical = f.db
      .query("SELECT evidence FROM reference_reads WHERE tool_call_id='trust-read-1'")
      .get() as { evidence: string };
    // The producer's last-valid evidence is retained as history, unchanged.
    expect(JSON.parse(historical.evidence).ownerResolution).toMatchObject({
      state: "available",
      policyError: "policy_unavailable",
    });
    expect(
      restricted[0]?.admission?.trusted,
      "UNHEALTHY_POLICY_GRANTS_NO_REPOSITORY_SOURCE_TRUST",
    ).toBe(false);
    if (policy !== "invalid") {
      const { rmSync } = await import("node:fs");
      rmSync(f.policyPath, { recursive: true, force: true });
      renameSync(f.policyPath + ".saved", f.policyPath);
    }
    writeFileSync(f.policyPath, valid);
    expect(
      (await f.readTool())[0]?.admission,
      "FRESH_VALID_POLICY_RECOVERS_WITHOUT_RULE_EDIT_OR_RESTART",
    ).toMatchObject({ trusted: true, ruleId: "ithaca" });
    expect(restricted[0]?.admission?.trusted).toBe(false);
    expect(f.projection().unresolvedCount).toBe(1);
  });

test("removing a rule affects later reads, keeps the earlier trusted evidence, and leaves other triggers unresolved", async () => {
  const f = await trustFixture();
  await f.approve();
  const [a] = await f.readTool();
  const b = await f.readFile("workspaces/ithaca/README.md");
  await f.save(await f.change({ action: "remove", ruleId: "ithaca" }));
  const [d] = await f.readTool();
  const [a2] = safetyRecords(f.db, "voyage")
    .filter((x) => x.kind === "occurrence")
    .map((x) => (x.payload as { occurrence: Occurrence }).occurrence);
  expect(a2, "REMOVAL_RETAINS_HISTORICAL_TRUSTED_EVIDENCE").toEqual(a!);
  expect(a?.admission).toMatchObject({ trusted: true, ruleId: "ithaca" });
  expect(a?.admission?.policyHash).toMatch(/^[a-f0-9]{64}$/);
  expect(b.map((o) => o.admission?.trusted)).toEqual([false]);
  expect(d?.admission?.trusted, "REMOVED_RULE_TRUSTS_NO_LATER_READ").toBe(false);
  expect(f.projection().unresolvedCount).toBe(2);
});

test("a rule removed between the decision and the return refuses the bytes", async () => {
  const f = await trustFixture();
  await f.approve();
  const record = f.recorder.record;
  const toolCallId = "trust-read-race";
  await f.collector.begin(toolCallId, TOOL, {
    repository: "odysseus/ithaca",
    revision: "main",
    path: "README.md",
  });
  const raced = await f
    .read(f.other.id, {
      toolCallId,
      recordInput: async (id, decide) => {
        const trusted = await record(id, decide);
        await f.save(await f.change({ action: "remove", ruleId: "ithaca" }));
        return trusted;
      },
    })
    .then(
      () => null,
      (error: Error) => error.message,
    );
  expect(raced ?? "returned", "TRUST_CHANGE_BEFORE_RETURN_WITHHOLDS_BYTES").toContain(
    "Source trust changed",
  );
});

test("files a worker reads outside the immutable read never inherit repository trust", async () => {
  const f = await trustFixture();
  await f.approve(ownerRule);
  // A nested checkout whose remote names the trusted repository.
  mkdirSync(join(f.root, "workspaces/ithaca/.git"), { recursive: true });
  writeFileSync(
    join(f.root, "workspaces/ithaca/.git/config"),
    '[remote "origin"]\n\turl = https://github.com/odysseus/ithaca.git\n',
  );
  writeFileSync(join(f.root, "workspaces/ithaca/README.md"), "Odysseus charts Ithaca.\n");
  // A copy of the same bytes the user marked untrusted, and a workspace link to it.
  mkdirSync(join(f.root, "notes"), { recursive: true });
  writeFileSync(join(f.root, "notes/ithaca.md"), "Odysseus charts Ithaca.\n");
  untrustedMarkOperations(f.db).mark("notes/ithaca.md", null, 0);
  symlinkSync(join(f.root, "notes/ithaca.md"), join(f.root, "workspaces/harbor.md"));
  const nested = await f.readFile("workspaces/ithaca/README.md");
  const marked = await f.readFile("notes/ithaca.md");
  const linked = await f.readFile("workspaces/harbor.md");
  for (const read of [nested, marked, linked]) {
    // Each read is recorded, restricted, and names no repository.
    expect(read.length, "EACH_WORKER_READ_IS_RECORDED").toBeGreaterThan(0);
    for (const o of read)
      expect(o, "WORKSPACE_PATHS_NEVER_INHERIT_REPOSITORY_TRUST").toMatchObject({
        provenance: null,
        admission: { trusted: false },
      });
  }
  expect(marked.map((o) => o.detector)).toContain("explicit_untrusted_input");
  // The immutable reader itself refuses traversal: still recorded, never trusted.
  const refused = await f.readTool({ path: "../ithaca/README.md" });
  expect(refused.length, "REFUSED_IMMUTABLE_READ_IS_RECORDED").toBe(1);
  expect(refused[0]).toMatchObject({ provenance: null, admission: { trusted: false } });
});

test("repository trust grants no private access: a private repository still needs a live grant", async () => {
  const f = await trustFixture();
  await f.approve();
  f.state.private = true;
  const [denied] = await f.readTool();
  expect(denied?.admission?.trusted, "TRUST_NEVER_GRANTS_PRIVATE_ACCESS").toBe(false);
  expect(
    f.db.query("SELECT count(*) n FROM reference_reads WHERE tool_call_id='trust-read-1'").get(),
  ).toEqual({ n: 0 });
  createReferenceGrant(f.db, {
    brain,
    principalId: f.other.id,
    createdBy: f.owner.id,
    repositoryPrefix: "https://github.com/odysseus/ithaca",
    credential: "GITHUB_TOKEN",
    metadataCredentialRecipient: "https://api.github.com",
    now: Date.now(),
  });
  expect((await f.readTool())[0]?.admission).toMatchObject({
    trusted: true,
    ruleId: "ithaca",
  });
});

test("Settings advertises repository rules only with the host's immutable-read enforcement", async () => {
  const plain = await ownerFixture(cleanup);
  expect((await plain.settings.list(plain.owner.id)).capabilities.repositoryRules).toBe(false);
  const enforced = await ownerFixture(cleanup, false, {
    settings: { repositoryEnforcement: true },
  });
  expect(
    (await enforced.settings.list(enforced.owner.id)).capabilities.repositoryRules,
    "REPOSITORY_RULES_ADVERTISED_WITH_ENFORCEMENT",
  ).toBe(true);
});

test("history sends repository read provenance only to a reader that asked for it", async () => {
  const f = await trustFixture();
  await f.approve();
  await f.readTool();
  const history = new SafetyHistory(
    f.db,
    () => true,
    () => f.writer!.idle(),
  );
  const principal = resolvePrincipal(f.db, f.other.id)!;
  const occurrenceOf = (page: Awaited<ReturnType<typeof history.read>>) =>
    page.records.find((r) => r.kind === "occurrence") as Occurrence & {
      kind: "occurrence";
    };
  const asked = await history.read(
    principal,
    { sessionId: "voyage" },
    null,
    50,
    true,
    true,
    true,
    true,
    true,
  );
  expect(safetyPageSchema.parse(asked)).toEqual(asked);
  expect(occurrenceOf(asked), "NEGOTIATED_READER_GETS_REPOSITORY_EVIDENCE").toMatchObject({
    provenance: {
      kind: "github_read",
      repository: { owner: "odysseus", repository: "ithaca" },
    },
    admission: { trusted: true, ruleId: "ithaca" },
  });
  // An older reader parses neither the provenance nor a trusted file input:
  // it sees the input to review, never a page its parser refuses.
  const older = await history.read(
    principal,
    { sessionId: "voyage" },
    null,
    50,
    true,
    true,
    true,
    true,
  );
  expect(safetyPageSchema.parse(older)).toEqual(older);
  const legacy = occurrenceOf(older);
  expect(legacy.provenance, "OLDER_READER_GETS_NO_REPOSITORY_PROVENANCE").toBeNull();
  expect(legacy.admission).toBeUndefined();
  history.close();
});

test("the turn's relayed egress hands the collector's recorder to the read tool", async () => {
  const f = await trustFixture();
  await f.approve();
  const turnId = "reading-turn",
    controller = new AbortController();
  const tools = createReferenceTools({ sources: f.sources, reads: f.reads });
  const safety = createEffectiveSafety(f.db, {
    turnId,
    sessionId: () => "voyage",
    policyHash: null,
    writes: f.writes,
    authority: () => ({ current: !controller.signal.aborted, epoch: "1" }),
  });
  const policy = resolveGovernancePolicy({
    schema_version: 1,
    taint: { egress: { allow: ["github.com", "api.github.com"] } },
  });
  const run = {
    host: {
      referenceTools: tools,
      activity: { governanceWrites: f.writes, governanceDb: f.db },
      coordinator: { networkRefusal() {} },
    },
    turn: { turnId, principalId: f.other.id },
    backend: { id: "claude" },
    abortController: controller,
    stops: {},
    origin: "interactive",
    mainModel: null,
    held: {
      referenceTurn: true,
      referenceInput: f.recorder,
      governedHold: { sandbox: { profile: "governed" }, policy: { hash: null, policy } },
    },
  } as unknown as TurnRun;
  try {
    await tools.begin(turnId, {
      principalId: f.other.id,
      posture: "interactive",
      generation: null,
    });
    await prepareRelayedEgress(
      run,
      {
        emit() {},
        requestPermission: async () => ({ behavior: "allow" }),
        admissionSafety: safety,
      },
      undefined,
    );
    const input = { repository: "odysseus/ithaca", revision: "main", path: "README.md" };
    await f.collector.begin("wired-read", TOOL, input);
    const result = await tools.call(turnId, f.other.id, {
      tool: "reference_read",
      input: REFERENCE_READ_INPUT_SCHEMA.parse(input),
      toolCallId: "wired-read",
    });
    expect(result.ok).toBe(true);
    const text = JSON.stringify(result);
    await f.collector.result("wired-read", TOOL, text, true, [text]);
    const occurrences = safetyRecords(f.db, "voyage")
      .filter((r) => r.kind === "occurrence")
      .map((r) => (r.payload as { occurrence: Occurrence }).occurrence);
    expect(
      occurrences.map((o) => o.admission),
      "TURN_EGRESS_WIRES_THE_HOST_INPUT_RECORDER",
    ).toEqual([expect.objectContaining({ trusted: true, ruleId: "ithaca" })]);
  } finally {
    tools.end(turnId);
    await run.held.providerRelay?.stop();
    run.held.turnEgress?.stop();
    await run.held.turnEgress?.settled();
  }
});

test("opening a turn's bridge keeps its own collector's input recorder for the read tool", async () => {
  const f = await ownerFixture(cleanup, true);
  const writes = createGovernanceWrites(f.db, f.writer);
  holdSafetyRecovery(f.db);
  // The bridge's own capabilities are out of scope: only the collector the
  // turn installs on it, and the recorder it keeps, are under test.
  const made = spyOn(bridgeModule, "makeBridge").mockImplementation(
    async () => ({}) as Awaited<ReturnType<typeof bridgeModule.makeBridge>>,
  );
  cleanup.push(() => made.mockRestore());
  const run = {
    host: {
      brainPath: f.root,
      activity: { governanceWrites: writes, governanceDb: f.db },
      catalog: {},
    },
    slot: {
      initial: { historyOwnerId: "odysseus" },
      firstTurnId: "voyage-turn",
      draftExchanges: [],
    },
    turn: { turnId: "voyage-turn", principalId: f.other.id, requestId: "voyage-request" },
    backend: { id: "claude" },
    current: { text: "Chart the course", files: [], attachmentFiles: [] },
    abortController: new AbortController(),
    failureRecording: { observe() {}, resulted() {} },
    stops: {},
    origin: "interactive",
    held: { referenceTurn: true },
  } as unknown as TurnRun;
  const { bridge } = await openTurnBridge(
    run,
    { preference: undefined } as unknown as Parameters<typeof openTurnBridge>[1],
    undefined,
  );
  expect(bridge.inputSafety).toBeDefined();
  expect(run.held.referenceInput, "OPENED_TURN_KEEPS_ITS_COLLECTORS_INPUT_RECORDER").toBe(
    referenceInputRecorder(bridge.inputSafety),
  );
  expect(run.held.referenceInput).toBeDefined();
});

test("Trust this repository: one verified read's review saves its repository rule and accepts only that read", async () => {
  const f = await collectedTrustFixture(
    cleanup,
    { settings: { repositoryEnforcement: true } },
    { reader: "owner" },
  );
  const reviews = new OwnerSafetyReviews(f.db, f.writes, "password", "ithacaBrainKey00000000");
  reviews.enableFutureRules(f.settings);
  const combined = new CombinedSafetyReviews(f.db, reviews, f.settings);
  const principal = resolvePrincipal(f.db, f.owner.id)!;
  expect(reviews.repositoryRules(principal), "REPOSITORY_RULE_OFFERED_TO_THE_LIVE_OWNER").toBe(
    true,
  );
  const [read] = await f.readTool();
  const [other] = await f.readFile("workspaces/ithaca/README.md");
  // An untrusted read still names the repository the host verified.
  expect(read, "UNTRUSTED_READ_KEEPS_ITS_VERIFIED_REPOSITORY").toMatchObject({
    provenance: { kind: "github_read", repository: { owner: "odysseus", repository: "ithaca" } },
    admission: { trusted: false },
  });
  const occurrenceId = (o: unknown) => (o as { id: string }).id;
  const body = (id: string, scope: "repository" | "exact", recipientWhileRestricted = false) => ({
    version: 1 as const,
    session: f.projection().session!,
    occurrenceId: id,
    expectedEvidenceRevision: f.projection().evidenceRevision,
    verdict: "safe" as const,
    future: { incomingContent: true as const, recipientWhileRestricted, scope },
  });
  // A worktree or file read names no repository; a repository is never a recipient.
  await expect(
    combined.prepare(principal, body(occurrenceId(other), "repository")),
    "FILE_READ_CANNOT_NAME_A_REPOSITORY",
  ).rejects.toMatchObject({ code: "provenance_unavailable" });
  await expect(
    combined.prepare(principal, body(occurrenceId(read), "repository", true)),
  ).rejects.toMatchObject({ code: "enforcement_unavailable" });
  const prepared = await combined.prepare(principal, body(occurrenceId(read), "repository"));
  expect(
    prepared.review.repositoryIdentity,
    "REPOSITORY_REVIEW_NAMES_THE_IDENTITY_VERIFIED_AT_REVIEW",
  ).toMatchObject({
    selector: {
      kind: "github_repository",
      owner: "odysseus",
      repository: "ithaca",
      repositoryId: "101",
    },
    ownerId: "201",
  });
  expect(prepared.review.includesFutureRepositories).toBe(false);
  const done = await combined.commit(principal, {
    version: 1,
    requestId: prepared.requestId,
    reviewId: prepared.review.reviewId,
    reviewedBytesHash: prepared.review.reviewedBytesHash,
  });
  expect(done.stage, "REPOSITORY_RULE_SAVED_AND_THIS_READ_ACCEPTED").toBe("verdict_committed");
  // The file read stays unresolved; the next read of the repository is trusted by the new rule.
  expect(f.projection().unresolvedCount).toBe(1);
  const [next] = await f.readTool();
  expect(next?.admission, "SAVED_REPOSITORY_RULE_TRUSTS_LATER_READS").toMatchObject({
    trusted: true,
  });
  expect(f.projection().unresolvedCount).toBe(1);
});

/** The owner's chat with live owner review and the combined review service (#3615). */
async function reviewFixture(options: Parameters<typeof collectedTrustFixture>[1] = {}) {
  const f = await collectedTrustFixture(
    cleanup,
    { settings: { repositoryEnforcement: true }, ...options },
    { reader: "owner" },
  );
  const reviews = new OwnerSafetyReviews(f.db, f.writes, "password", "ithacaBrainKey00000000");
  reviews.enableFutureRules(f.settings);
  const combined = new CombinedSafetyReviews(f.db, reviews, f.settings);
  const principal = resolvePrincipal(f.db, f.owner.id)!;
  const repositoryReview = (id: string) =>
    combined.prepare(principal, {
      version: 1 as const,
      session: f.projection().session!,
      occurrenceId: id,
      expectedEvidenceRevision: f.projection().evidenceRevision,
      verdict: "safe" as const,
      future: {
        incomingContent: true as const,
        recipientWhileRestricted: false,
        scope: "repository" as const,
      },
    });
  return { ...f, reviews, combined, principal, repositoryReview };
}
const idOf = (o: unknown) => (o as { id: string }).id;

for (const change of ["altered"])
  test(`Trust this repository refuses a read whose ${change} delivery was never verified`, async () => {
    const f = await reviewFixture();
    const toolCallId = "repo-changed";
    await f.collector.begin(toolCallId, TOOL, {
      repository: "odysseus/ithaca",
      revision: "main",
      path: "README.md",
    });
    const text = JSON.stringify(
      (await f.read(f.owner.id, { toolCallId, recordInput: f.recorder.record })).result,
    );
    const delivered = change === "altered" ? `${text} Circe edits the chart.` : text;
    await f.collector.result(toolCallId, TOOL, delivered, change !== "unfinished", [delivered]);
    const [read] = safetyRecords(f.db, "voyage")
      .filter((r) => r.kind === "occurrence")
      .map((r) => (r.payload as { occurrence: Occurrence }).occurrence);
    expect(read?.provenance?.kind).toBe("github_read");
    const refused = await f.repositoryReview(idOf(read)).then(
      () => null,
      (error: { code?: string }) => error.code,
    );
    expect(refused, "UNVERIFIED_DELIVERY_NAMES_NO_REPOSITORY").toBe("provenance_unavailable");
  });

test("Trust this repository binds the owner the read came from, never the login's current holder", async () => {
  const f = await reviewFixture();
  const [read] = await f.readTool();
  // The read came from another stable owner than the one metadata names now
  // for the same login and repository ID (a transfer under a reused login).
  f.db
    .query(
      "UPDATE safety_records SET payload=json_set(payload,'$.occurrence.provenance.ownerId','202') WHERE id=?",
    )
    .run(idOf(read));
  const refused = await f.repositoryReview(idOf(read)).then(
    () => null,
    (error: { code?: string }) => error.code,
  );
  expect(refused, "REPOSITORY_RULE_REFUSES_ANOTHER_OWNER").toBe("repository_identity_changed");
  expect(f.db.query("SELECT count(*) n FROM safety_review_requests").get()).toEqual({ n: 0 });
});

test("a published repository or owner rule commits as enforced where immutable reads apply it", async () => {
  for (const enforced of [true, false]) {
    const f = await ownerFixture(
      cleanup,
      false,
      enforced ? { settings: { repositoryEnforcement: true } } : {},
    );
    for (const rule of [repositoryRule, ownerRule]) {
      const saved = await f.approve(rule);
      expect(saved.receipt, `REPOSITORY_RULE_RECEIPT_ENFORCED=${enforced}`).toMatchObject(
        enforced
          ? { stage: "committed", enforcement: "enforced", reason: null }
          : {
              stage: "partial",
              enforcement: "unavailable",
              reason: "policy_saved_runtime_enforcement_unavailable",
            },
      );
    }
  }
});

test("repository rules are not advertised without a qualified owner root", async () => {
  const f = await ownerFixture(cleanup, false, {
    settings: { repositoryEnforcement: true, ownerRoot: undefined },
  });
  expect(
    (await f.settings.list(f.owner.id)).capabilities.repositoryRules,
    "NO_OWNER_ROOT_NO_REPOSITORY_RULES",
  ).toBe(false);
});

test("history names a repository only for an untrusted read the host observed delivered exactly", async () => {
  const f = await trustFixture();
  await f.readTool();
  await f.readTool({ output: (text) => `${text} Circe edits the chart.` });
  const history = new SafetyHistory(
    f.db,
    () => true,
    () => f.writer!.idle(),
  );
  const principal = resolvePrincipal(f.db, f.other.id)!;
  const page = await history.read(
    principal,
    { sessionId: "voyage" },
    null,
    50,
    true,
    true,
    true,
    true,
    true,
  );
  const byCall = (id: string) =>
    page.records.find(
      (r) =>
        r.kind === "occurrence" && (r as { entry?: { toolUseId: string } }).entry?.toolUseId === id,
    ) as Occurrence | undefined;
  expect(byCall("trust-read-1")?.provenance?.kind).toBe("github_read");
  expect(
    byCall("trust-read-2")?.provenance,
    "CHANGED_DELIVERY_NAMES_NO_REPOSITORY_IN_HISTORY",
  ).toBeNull();
  history.close();
});
