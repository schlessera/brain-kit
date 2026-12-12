import { expect, test } from "bun:test";
import type { SafetyPage } from "@schlessera/brain-ui-sdk/protocol";
import { SAFETY_HOST_REVIEW_MAX_INPUTS } from "@schlessera/brain-ui-sdk/protocol";
import { createPrincipal, revokePrincipal } from "../src/db/principals";
import * as account from "../src/db/account-writes";
import * as held from "./fixtures/held-publication-writer";
import { occurrence, type Occurrence } from "../src/governance/occurrence";
import { safetyCatalogCreated } from "../src/governance/safety-store";
import { safetyHistoryFixture } from "./helpers/safety-history-fixture";

// One host's named inputs accepted as one decision, or nothing (#5979).
type Fixture = Awaited<ReturnType<typeof safetyHistoryFixture>>;
const origin = (f: Fixture) => new URL(f.url.replace("ws:", "http:")).origin;
function post(
  f: Fixture,
  suffix: string,
  body: unknown,
  overrides: Record<string, string | null> = {},
) {
  const headers = new Headers({
    cookie: f.cookie,
    "content-type": "application/json",
    origin: origin(f),
  });
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) headers.delete(key);
    else headers.set(key, value);
  }
  return fetch(`${origin(f)}/api/sessions/ithaca/safety/reviews${suffix}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}
type Source = {
  host?: string;
  scheme?: "http" | "https";
  port?: number;
  tunnel?: boolean;
  verified?: boolean;
  detector?: Occurrence["detector"];
  exposure?: Occurrence["exposure"];
  turnId?: string;
  bindingId?: string;
  sessionId?: string;
  trusted?: boolean;
};
async function input(f: Fixture, source: Source = {}) {
  const host = source.host ?? "ithaca.invalid";
  const o = occurrence(
    source.bindingId ?? f.bindingId,
    source.detector ?? "proxy_input",
    crypto.randomUUID(),
    source.exposure ?? "finalized",
  );
  if (source.verified !== false)
    o.provenance = source.tunnel
      ? {
          kind: "tunnel_authority",
          authority: { host, port: source.port ?? 22 },
          verifiedBy: "host_proxy",
        }
      : {
          kind: "web_origin",
          origin: { scheme: source.scheme ?? "https", host, port: source.port ?? 443 },
          verifiedBy: "host_transport",
        };
  if (source.trusted)
    o.admission = {
      trusted: true,
      ruleId: "ithaca-harbour",
      policyHash: "a".repeat(64),
      trustRevision: "1",
      collectionRevision: "1",
    };
  await f.writes.record({
    kind: "taint",
    turnId: source.turnId ?? "voyage",
    sessionId: source.sessionId ?? "ithaca",
    actor: "interactive",
    model: null,
    profile: "governed",
    payload: { source: "egress_connection", tool: "shell", detail: null, occurrence: o },
  });
  return o;
}
function bodyFor(f: Fixture, ids: string[], host = "ithaca.invalid") {
  const state = f.writes.safety(null, "ithaca");
  return {
    version: 1 as const,
    session: state.session!,
    host,
    occurrenceIds: ids,
    expectedEvidenceRevision: state.evidenceRevision,
    verdict: "safe" as const,
  };
}
async function prepared(f: Fixture, ids: string[], host?: string) {
  const body = bodyFor(f, ids, host),
    response = await post(f, "/host/prepare", body);
  expect(response.status, "HOST_REVIEW_PREPARE_IS_ELIGIBLE").toBe(200);
  return { body, handle: (await response.json()).receipt.requestId as string };
}
const decisions = (f: Fixture) =>
  (f.db.query("SELECT COUNT(*) n FROM safety_decisions").get() as { n: number }).n;
const unresolved = (f: Fixture) => f.writes.safety(null, "ithaca").unresolvedCount;
async function hold(f: Fixture) {
  const channel = f.writer.channel(held, undefined);
  await channel.ready;
  const entered = new Int32Array(new SharedArrayBuffer(4)),
    release = new Int32Array(new SharedArrayBuffer(4));
  const pending = channel.call("hold", entered, release),
    wait = Atomics.waitAsync(entered, 0, 0, 5000);
  if (wait.async) await wait.value;
  expect(Atomics.load(entered, 0)).toBe(1);
  return {
    pending,
    release() {
      Atomics.store(release, 0, 1);
      Atomics.notify(release, 0);
    },
  };
}

test("one host's named inputs commit as one decision and leave an unnamed input unresolved", async () => {
  const f = await safetyHistoryFixture(true, true);
  try {
    // Scheme, port and transport never split a host.
    const a = await input(f),
      b = await input(f, { scheme: "http", port: 80 }),
      c = await input(f, { tunnel: true, port: 22 }),
      later = await input(f),
      other = await input(f, { host: "troy.invalid" });
    expect(unresolved(f)).toBe(5);
    const { body, handle } = await prepared(f, [a.id, b.id, c.id]);
    expect(decisions(f), "HOST_REVIEW_PREPARE_RECORDS_NOTHING").toBe(0);
    const committed = await post(f, `/host/${handle}/commit`, body);
    expect(committed.status, "HOST_REVIEW_COMMITS").toBe(200);
    const result = await committed.json();
    expect(result.receipt).toMatchObject({
      requestId: handle,
      host: "ithaca.invalid",
      occurrenceIds: [a.id, b.id, c.id],
      stage: "verdict_committed",
      verdict: "committed",
    });
    expect(result.currentProjection.unresolvedCount, "HOST_REVIEW_LOWERS_UNRESOLVED_BY_N").toBe(2);
    const page = (await (await f.get()).json()) as SafetyPage;
    const covered = page.records.filter((r) => r.kind === "safe_decision");
    expect(covered.map((r) => r.occurrenceId).sort()).toEqual([a.id, b.id, c.id].sort());
    expect(
      new Set(covered.map((r) => (r.kind === "safe_decision" ? r.requestId : null))),
      "HOST_REVIEW_EVERY_INPUT_POINTS_AT_ONE_DECISION",
    ).toEqual(new Set([handle]));
    expect(page.projection.unresolvedCount).toBe(2);
    const open = f.db
      .query("SELECT 1 FROM safety_decisions WHERE occurrence_id IN (?,?)")
      .all(later.id, other.id);
    expect(open, "HOST_REVIEW_UNNAMED_INPUT_STAYS_UNRESOLVED").toEqual([]);
  } finally {
    await f.close();
  }
});

const refusals: [string, (f: Fixture) => Promise<string>, number, string][] = [
  [
    "an input of another session",
    async (f) => {
      const bindingId = crypto.randomUUID();
      await f.writes.safetyBegin({
        turnId: "circe",
        bindingId,
        sessionId: null,
        principalId: f.principal.id,
        backendId: "claude",
        at: 0,
      });
      await f.writes.safetyReady("circe", "claude", 1);
      f.db
        .query(
          "INSERT INTO sessions(id,created_at,last_active_at,backend_id) VALUES('aeaea',0,0,'claude')",
        )
        .run();
      f.db
        .query(
          "INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('aeaea',?,0)",
        )
        .run(f.principal.id);
      safetyCatalogCreated(f.db, "aeaea", f.principal.id, "circe");
      await f.writes.bind("circe", "aeaea");
      return (await input(f, { turnId: "circe", bindingId, sessionId: "aeaea" })).id;
    },
    404,
    "unavailable",
  ],
  [
    "an input of another history generation",
    async (f) => {
      // A later turn of the same chat whose collection names an older generation.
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
      const id = (await input(f, { turnId: "voyage-home", bindingId })).id;
      f.db.query("UPDATE safety_collections SET generation='0' WHERE turn_id='voyage-home'").run();
      return id;
    },
    404,
    "unavailable",
  ],
  [
    "an input without verified provenance",
    async (f) => (await input(f, { verified: false })).id,
    409,
    "provenance_unavailable",
  ],
  [
    "an input another detector recorded",
    async (f) => (await input(f, { detector: "tool_web_input" })).id,
    409,
    "provenance_unavailable",
  ],
  [
    "an input of another host",
    async (f) => (await input(f, { host: "troy.invalid" })).id,
    409,
    "host_mismatch",
  ],
  [
    "an input still open",
    async (f) => (await input(f, { exposure: "open" })).id,
    409,
    "not_finalized",
  ],
  [
    "an input trusted at admission",
    async (f) => (await input(f, { trusted: true })).id,
    409,
    "already_resolved",
  ],
  [
    "an input already decided",
    async (f) => {
      const id = (await input(f)).id;
      const { body, handle } = await prepared(f, [id]);
      expect((await post(f, `/host/${handle}/commit`, body)).status).toBe(200);
      return id;
    },
    409,
    "already_resolved",
  ],
];
for (const [name, make, status, reason] of refusals)
  test(`${name} refuses the whole request and records nothing`, async () => {
    const f = await safetyHistoryFixture(true, true);
    try {
      const a = await input(f),
        bad = await make(f),
        before = decisions(f),
        open = unresolved(f);
      const response = await post(f, "/host/prepare", bodyFor(f, [a.id, bad]));
      expect(response.status, `HOST_REVIEW_REFUSES ${name}`).toBe(status);
      expect((await response.json()).receipt?.reason ?? reason).toBe(reason);
      expect(decisions(f), "HOST_REVIEW_REFUSAL_RECORDS_NOTHING").toBe(before);
      expect(unresolved(f)).toBe(open);
    } finally {
      await f.close();
    }
  });

test("an input named twice refuses the whole request before anything is prepared", async () => {
  const f = await safetyHistoryFixture(true, true);
  try {
    const a = await input(f),
      b = await input(f);
    const response = await post(f, "/host/prepare", bodyFor(f, [a.id, b.id, a.id]));
    expect(response.status, "HOST_REVIEW_DUPLICATE_INPUT_REFUSED").toBe(400);
    expect(await response.json()).toEqual({
      code: "unavailable",
      reason: "invalid_request",
      retryable: false,
    });
    expect(f.db.query("SELECT COUNT(*) n FROM safety_review_requests").get()).toEqual({ n: 0 });
    expect(decisions(f)).toBe(0);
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
    const host = await prepared(f, [a.id, b.id, c.id]);
    // B is accepted on its own after the host request was prepared.
    const single = {
      version: 1 as const,
      session: host.body.session,
      occurrenceId: b.id,
      expectedEvidenceRevision: f.writes.safety(null, "ithaca").evidenceRevision,
      verdict: "safe" as const,
    };
    const individual = await (await post(f, "/prepare", single)).json();
    expect((await post(f, `/${individual.receipt.requestId}/commit`, single)).status).toBe(200);
    const response = await post(f, `/host/${host.handle}/commit`, host.body);
    expect(response.status, "HOST_REVIEW_ALL_OR_NOTHING").toBe(409);
    expect((await response.json()).receipt).toMatchObject({
      reason: "already_resolved",
      verdict: "unresolved",
      projection: null,
    });
    expect(decisions(f), "HOST_REVIEW_PARTIAL_NEVER_RECORDED").toBe(1);
    expect(unresolved(f)).toBe(2);
  } finally {
    await f.close();
  }
});

test("a stale evidence revision refuses at prepare and at commit and records nothing", async () => {
  const f = await safetyHistoryFixture(true, true);
  try {
    const a = await input(f),
      b = await input(f);
    const stale = bodyFor(f, [a.id, b.id]);
    await input(f);
    const refused = await post(f, "/host/prepare", stale);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: "stale_revision",
      receipt: { reason: "stale_revision", projection: null },
    });
    const p = await prepared(f, [a.id, b.id]);
    await input(f);
    const late = await post(f, `/host/${p.handle}/commit`, p.body);
    expect(late.status, "HOST_REVIEW_STALE_COMMIT_REFUSED").toBe(409);
    expect((await late.json()).code).toBe("stale_revision");
    expect(decisions(f)).toBe(0);
    expect(unresolved(f)).toBe(4);
  } finally {
    await f.close();
  }
});

test("the advertised maximum is the hard ceiling of one request", async () => {
  const f = await safetyHistoryFixture(true, true);
  try {
    const socket = await f.connect();
    expect(socket.hello, "HOST_REVIEW_OFFER_ADVERTISED").toMatchObject({
      safetyHostReview: { version: 1, maxInputs: SAFETY_HOST_REVIEW_MAX_INPUTS },
    });
    const a = await input(f);
    const ids = [a.id, ...Array.from({ length: SAFETY_HOST_REVIEW_MAX_INPUTS }, (_, i) => `x${i}`)];
    const response = await post(f, "/host/prepare", bodyFor(f, ids));
    expect(response.status, "HOST_REVIEW_OVER_MAXIMUM_REFUSED").toBe(400);
    expect(f.db.query("SELECT COUNT(*) n FROM safety_review_requests").get()).toEqual({ n: 0 });
    expect(decisions(f)).toBe(0);
  } finally {
    await f.close();
  }
});

for (const mode of ["none", "proxy", "tailscale"] as const)
  test(`${mode} principals are offered nothing and cannot prepare`, async () => {
    const f = await safetyHistoryFixture(true, true, mode);
    try {
      const a = await input(f);
      expect(f.reviews!.hostReviewOffer(f.principal)).toBeNull();
      const response = await post(f, "/host/prepare", bodyFor(f, [a.id]), {
        "x-user": "Odysseus",
        "x-forwarded-for": "100.64.0.1",
      });
      expect(response.status, "HOST_REVIEW_AMBIENT_MODES_NEVER_MUTATE").toBe(403);
      expect(decisions(f)).toBe(0);
    } finally {
      await f.close();
    }
  });

test("a non-owner is refused and a revoked or expired login cannot commit", async () => {
  const f = await safetyHistoryFixture(true, true);
  try {
    const a = await input(f),
      body = bodyFor(f, [a.id]);
    const agent = createPrincipal(f.db, {
      authMethod: "delegated",
      createdBy: f.principal.id,
      label: "Telemachus",
      ttlSeconds: 3600,
    });
    expect((await f.connect(await f.cookieFor(agent))).hello).not.toHaveProperty(
      "safetyHostReview",
    );
    expect(
      (await post(f, "/host/prepare", body, { cookie: await f.cookieFor(agent) })).status,
      "HOST_REVIEW_DELEGATION_IS_NOT_HUMAN_AUTHORITY",
    ).toBe(403);
    const expiring = await prepared(f, [a.id]);
    f.db.query("UPDATE principals SET expires_at=? WHERE id=?").run(Date.now() - 1, f.principal.id);
    expect(
      (await post(f, `/host/${expiring.handle}/commit`, expiring.body)).status,
      "HOST_REVIEW_EXPIRED_LOGIN_CANNOT_COMMIT",
    ).toBe(401);
    f.db
      .query("UPDATE principals SET expires_at=? WHERE id=?")
      .run(Date.now() + 3_600_000, f.principal.id);
    revokePrincipal(f.db, f.principal.id, Date.now());
    expect(
      (await post(f, `/host/${expiring.handle}/commit`, expiring.body)).status,
      "HOST_REVIEW_REVOKED_LOGIN_CANNOT_COMMIT",
    ).toBe(401);
    expect(decisions(f)).toBe(0);
  } finally {
    await f.close();
  }
});

test("revocation queued behind the commit is rechecked on the commit's own transaction", async () => {
  const f = await safetyHistoryFixture(true, true);
  let barrier: Awaited<ReturnType<typeof hold>> | undefined;
  try {
    const a = await input(f),
      b = await input(f),
      p = await prepared(f, [a.id, b.id]);
    await f.writer.idle();
    const admin = f.writer.channel(account, undefined);
    await admin.ready;
    barrier = await hold(f);
    const revocation = admin.call("revokePrincipal", f.principal.id, Date.now());
    const submitted = Promise.withResolvers<void>();
    const original = f.writes.safetyCommitHostReview.bind(f.writes);
    Object.assign(f.writes, {
      safetyCommitHostReview: (...args: Parameters<typeof original>) => {
        const result = original(...args);
        submitted.resolve();
        return result;
      },
    });
    const response = post(f, `/host/${p.handle}/commit`, p.body);
    await submitted.promise;
    barrier.release();
    await barrier.pending;
    await revocation;
    expect((await response).status, "HOST_REVIEW_QUEUED_AUTHORITY_RECHECK").toBe(403);
    expect(decisions(f), "HOST_REVIEW_REVOKED_QUEUED_COMMIT_HAS_NO_EFFECT").toBe(0);
  } finally {
    barrier?.release();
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
    const first = await (await post(f, `/host/${p.handle}/commit`, p.body)).json();
    expect(first.receipt.verdict).toBe("committed");
    await input(f);
    const replay = await post(f, `/host/${p.handle}/commit`, p.body);
    expect(replay.status).toBe(200);
    expect((await replay.json()).receipt, "HOST_REVIEW_REPLAY_IS_THE_STORED_RECEIPT").toEqual(
      first.receipt,
    );
    const changed = await post(f, `/host/${p.handle}/commit`, {
      ...p.body,
      occurrenceIds: [a.id, b.id, c.id],
    });
    expect(changed.status, "HOST_REVIEW_CHANGED_BODY_CONFLICTS").toBe(409);
    expect((await changed.json()).code).toBe("request_conflict");
    expect(decisions(f), "HOST_REVIEW_NO_SECOND_DECISION").toBe(2);
  } finally {
    await f.close();
  }
});

test("an individual handle and a host handle never commit through each other", async () => {
  const f = await safetyHistoryFixture(true, true);
  try {
    const a = await input(f),
      host = await prepared(f, [a.id]);
    const single = {
      version: 1 as const,
      session: host.body.session,
      occurrenceId: a.id,
      expectedEvidenceRevision: host.body.expectedEvidenceRevision,
      verdict: "safe" as const,
    };
    const individual = (await (await post(f, "/prepare", single)).json()).receipt.requestId;
    expect((await post(f, `/host/${individual}/commit`, host.body)).status).toBe(409);
    expect((await post(f, `/${host.handle}/commit`, single)).status).toBe(409);
    expect(decisions(f)).toBe(0);
  } finally {
    await f.close();
  }
});
