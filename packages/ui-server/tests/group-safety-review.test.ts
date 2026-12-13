import { expect, test } from "bun:test";
import type { SafetyPage } from "@schlessera/brain-ui-sdk/protocol";
import { SAFETY_HOST_REVIEW_MAX_INPUTS } from "@schlessera/brain-ui-sdk/protocol";
import { occurrence, type Occurrence } from "../src/governance/occurrence";
import type { TaintSource } from "../src/governance/session-taint";
import { safetyHistoryFixture } from "./helpers/safety-history-fixture";

// One (source, detector, turn) group's named inputs accepted as one decision,
// or nothing (#6023). The host derives the group from its own records.
type Fixture = Awaited<ReturnType<typeof safetyHistoryFixture>>;
const origin = (f: Fixture) => new URL(f.url.replace("ws:", "http:")).origin;
function post(f: Fixture, suffix: string, body: unknown) {
  return fetch(`${origin(f)}/api/sessions/ithaca/safety/reviews${suffix}`, {
    method: "POST",
    headers: { cookie: f.cookie, "content-type": "application/json", origin: origin(f) },
    body: JSON.stringify(body),
  });
}
type Input = {
  source?: TaintSource;
  detector?: Occurrence["detector"];
  exposure?: Occurrence["exposure"];
  turnId?: string;
  bindingId?: string;
};
async function input(f: Fixture, given: Input = {}) {
  const o = occurrence(
    given.bindingId ?? f.bindingId,
    given.detector ?? "tool_file_input",
    crypto.randomUUID(),
    given.exposure ?? "finalized",
  );
  await f.writes.record({
    kind: "taint",
    turnId: given.turnId ?? "voyage",
    sessionId: "ithaca",
    actor: "interactive",
    model: null,
    profile: "governed",
    payload: {
      source: given.source ?? "workspace_read",
      tool: "Read",
      detail: null,
      occurrence: o,
    },
  });
  return o;
}
/** A second turn of the same chat and generation. */
async function laterTurn(f: Fixture) {
  const bindingId = crypto.randomUUID();
  await f.writes.safetyBegin({
    turnId: "voyage-home",
    bindingId,
    sessionId: "ithaca",
    principalId: f.principal.id,
    backendId: "claude",
    at: 0,
  });
  await f.writes.safetyReady("voyage-home", "claude", 1);
  return { turnId: "voyage-home", bindingId };
}
function bodyFor(f: Fixture, ids: string[]) {
  const state = f.writes.safety(null, "ithaca");
  return {
    version: 1 as const,
    session: state.session!,
    group: "source_turn" as const,
    occurrenceIds: ids,
    expectedEvidenceRevision: state.evidenceRevision,
    verdict: "safe" as const,
  };
}
async function prepared(f: Fixture, ids: string[]) {
  const body = bodyFor(f, ids),
    response = await post(f, "/group/prepare", body);
  expect(response.status, "GROUP_REVIEW_PREPARE_IS_ELIGIBLE").toBe(200);
  return { body, handle: (await response.json()).receipt.requestId as string };
}
const decisions = (f: Fixture) =>
  (f.db.query("SELECT COUNT(*) n FROM safety_decisions").get() as { n: number }).n;
const unresolved = (f: Fixture) => f.writes.safety(null, "ithaca").unresolvedCount;

test("one group's named inputs commit as one decision and leave an unnamed input unresolved", async () => {
  const f = await safetyHistoryFixture(true, true);
  try {
    const a = await input(f),
      b = await input(f),
      c = await input(f),
      later = await input(f),
      other = await input(f, { source: "chat_attachment", detector: "attachment_input" });
    expect(unresolved(f)).toBe(5);
    const { body, handle } = await prepared(f, [a.id, b.id, c.id]);
    expect(decisions(f), "GROUP_REVIEW_PREPARE_RECORDS_NOTHING").toBe(0);
    const committed = await post(f, `/group/${handle}/commit`, body);
    expect(committed.status, "GROUP_REVIEW_COMMITS").toBe(200);
    const result = await committed.json();
    expect(result.receipt).toMatchObject({
      requestId: handle,
      group: "source_turn",
      occurrenceIds: [a.id, b.id, c.id],
      stage: "verdict_committed",
      verdict: "committed",
    });
    expect(result.currentProjection.unresolvedCount, "GROUP_REVIEW_LOWERS_UNRESOLVED_BY_N").toBe(2);
    const page = (await (await f.get()).json()) as SafetyPage;
    const covered = page.records.filter((r) => r.kind === "safe_decision");
    expect(covered.map((r) => r.occurrenceId).sort()).toEqual([a.id, b.id, c.id].sort());
    expect(
      new Set(covered.map((r) => (r.kind === "safe_decision" ? r.requestId : null))),
      "GROUP_REVIEW_EVERY_INPUT_POINTS_AT_ONE_DECISION",
    ).toEqual(new Set([handle]));
    const open = f.db
      .query("SELECT 1 FROM safety_decisions WHERE occurrence_id IN (?,?)")
      .all(later.id, other.id);
    expect(open, "GROUP_REVIEW_UNNAMED_INPUT_STAYS_UNRESOLVED").toEqual([]);
  } finally {
    await f.close();
  }
});

const refusals: [string, (f: Fixture) => Promise<string>, string][] = [
  [
    "an input of another turn",
    async (f) => (await input(f, await laterTurn(f))).id,
    "group_mismatch",
  ],
  [
    "an input of another source",
    async (f) => (await input(f, { source: "mcp_document" })).id,
    "group_mismatch",
  ],
  [
    "an input another detector recorded",
    async (f) => (await input(f, { detector: "external_mcp_input" })).id,
    "group_mismatch",
  ],
  ["an input still open", async (f) => (await input(f, { exposure: "open" })).id, "not_finalized"],
];
for (const [name, make, reason] of refusals)
  test(`${name} refuses the whole request and records nothing`, async () => {
    const f = await safetyHistoryFixture(true, true);
    try {
      const a = await input(f),
        b = await input(f),
        bad = await make(f),
        open = unresolved(f);
      const response = await post(f, "/group/prepare", bodyFor(f, [a.id, b.id, bad]));
      expect(response.status, `GROUP_REVIEW_REFUSES ${name}`).toBe(409);
      expect((await response.json()).receipt.reason).toBe(reason);
      expect(decisions(f), "GROUP_REVIEW_REFUSAL_RECORDS_NOTHING").toBe(0);
      expect(unresolved(f)).toBe(open);
    } finally {
      await f.close();
    }
  });

test("an input decided between prepare and commit refuses the whole commit", async () => {
  const f = await safetyHistoryFixture(true, true);
  try {
    const a = await input(f),
      b = await input(f),
      c = await input(f);
    const group = await prepared(f, [a.id, b.id, c.id]);
    const single = {
      version: 1 as const,
      session: group.body.session,
      occurrenceId: b.id,
      expectedEvidenceRevision: f.writes.safety(null, "ithaca").evidenceRevision,
      verdict: "safe" as const,
    };
    const individual = await (await post(f, "/prepare", single)).json();
    expect((await post(f, `/${individual.receipt.requestId}/commit`, single)).status).toBe(200);
    const response = await post(f, `/group/${group.handle}/commit`, group.body);
    expect(response.status, "GROUP_REVIEW_ALL_OR_NOTHING").toBe(409);
    expect((await response.json()).receipt).toMatchObject({
      reason: "already_resolved",
      verdict: "unresolved",
      projection: null,
    });
    expect(decisions(f), "GROUP_REVIEW_PARTIAL_NEVER_RECORDED").toBe(1);
    expect(unresolved(f)).toBe(2);
  } finally {
    await f.close();
  }
});

test("the offer lists the group kind under the same ceiling, which is enforced", async () => {
  const f = await safetyHistoryFixture(true, true);
  try {
    const socket = await f.connect();
    expect(socket.hello, "GROUP_REVIEW_OFFER_ADVERTISED").toMatchObject({
      safetyHostReview: {
        version: 1,
        maxInputs: SAFETY_HOST_REVIEW_MAX_INPUTS,
        groupKinds: ["source_turn"],
      },
    });
    const a = await input(f);
    const ids = [a.id, ...Array.from({ length: SAFETY_HOST_REVIEW_MAX_INPUTS }, (_, i) => `x${i}`)];
    const response = await post(f, "/group/prepare", bodyFor(f, ids));
    expect(response.status, "GROUP_REVIEW_OVER_MAXIMUM_REFUSED").toBe(400);
    // The request names no group key: the host derives it.
    const named = await post(f, "/group/prepare", { ...bodyFor(f, [a.id]), turnId: "voyage" });
    expect(named.status, "GROUP_REVIEW_TAKES_NO_GROUP_KEY").toBe(400);
    expect(f.db.query("SELECT COUNT(*) n FROM safety_review_requests").get()).toEqual({ n: 0 });
    expect(decisions(f)).toBe(0);
  } finally {
    await f.close();
  }
});

test("a replayed commit returns its stored receipt and a changed body is a conflict", async () => {
  const f = await safetyHistoryFixture(true, true);
  try {
    const a = await input(f),
      b = await input(f),
      c = await input(f),
      p = await prepared(f, [a.id, b.id]);
    const first = await (await post(f, `/group/${p.handle}/commit`, p.body)).json();
    expect(first.receipt.verdict).toBe("committed");
    const replay = await post(f, `/group/${p.handle}/commit`, p.body);
    expect(replay.status).toBe(200);
    expect((await replay.json()).receipt, "GROUP_REVIEW_REPLAY_IS_THE_STORED_RECEIPT").toEqual(
      first.receipt,
    );
    const changed = await post(f, `/group/${p.handle}/commit`, {
      ...p.body,
      occurrenceIds: [a.id, b.id, c.id],
    });
    expect(changed.status, "GROUP_REVIEW_CHANGED_BODY_CONFLICTS").toBe(409);
    expect((await changed.json()).code).toBe("request_conflict");
    expect(decisions(f), "GROUP_REVIEW_NO_SECOND_DECISION").toBe(2);
  } finally {
    await f.close();
  }
});

test("a group handle and a host handle never commit through each other", async () => {
  const f = await safetyHistoryFixture(true, true);
  try {
    const a = await input(f),
      group = await prepared(f, [a.id]);
    const host = {
      version: 1 as const,
      session: group.body.session,
      host: "ithaca.invalid",
      occurrenceIds: [a.id],
      expectedEvidenceRevision: group.body.expectedEvidenceRevision,
      verdict: "safe" as const,
    };
    expect((await post(f, `/host/${group.handle}/commit`, host)).status).toBe(409);
    const single = {
      version: 1 as const,
      session: group.body.session,
      occurrenceId: a.id,
      expectedEvidenceRevision: group.body.expectedEvidenceRevision,
      verdict: "safe" as const,
    };
    const individual = (await (await post(f, "/prepare", single)).json()).receipt.requestId;
    expect((await post(f, `/group/${individual}/commit`, group.body)).status).toBe(409);
    expect((await post(f, `/${group.handle}/commit`, single)).status).toBe(409);
    expect(decisions(f)).toBe(0);
  } finally {
    await f.close();
  }
});

for (const mode of ["none", "proxy", "tailscale"] as const)
  test(`${mode} principals are offered no group and cannot prepare one`, async () => {
    const f = await safetyHistoryFixture(true, true, mode);
    try {
      const a = await input(f);
      expect(f.reviews!.hostReviewOffer(f.principal)).toBeNull();
      const response = await fetch(
        `${origin(f)}/api/sessions/ithaca/safety/reviews/group/prepare`,
        {
          method: "POST",
          headers: {
            cookie: f.cookie,
            "content-type": "application/json",
            origin: origin(f),
            "x-user": "Odysseus",
            "x-forwarded-for": "100.64.0.1",
          },
          body: JSON.stringify(bodyFor(f, [a.id])),
        },
      );
      expect(response.status, "GROUP_REVIEW_AMBIENT_MODES_NEVER_MUTATE").toBe(403);
      expect(decisions(f)).toBe(0);
    } finally {
      await f.close();
    }
  });
