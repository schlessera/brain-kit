import { expect, test } from "bun:test";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import { createTrustSettings } from "../src/brain/trust-settings";
import { CombinedSafetyReviews } from "../src/governance/combined-safety-reviews";
import { occurrence, type Occurrence } from "../src/governance/occurrence";
import { safetyCatalogCreated } from "../src/governance/safety-store";
import { safetyHistoryFixture } from "./helpers/safety-history-fixture";

// "Save rule" for one host (#5985): the rule is published and proved, then the
// per-host decision of #5979 commits, or the rule is saved alone.
async function fixture(checkpoint?: (stage: string) => void | Promise<void>) {
  const f = await safetyHistoryFixture(true, true);
  const options = {
    root: f.root,
    db: f.db,
    writer: f.writer,
    lock: createKeyedLock(),
    originEnforcement: true as const,
    authority: (id: string) =>
      id === f.principal.id && f.reviews!.authorized(f.principal) ? "owner-epoch" : null,
    observe: async (_id: string, write: () => void | Promise<void>) => {
      await write();
    },
    checkpoint,
  };
  const settings = createTrustSettings(options),
    combined = new CombinedSafetyReviews(f.db, f.reviews!, settings);
  const add = async (
    source: {
      host?: string;
      scheme?: "http" | "https";
      port?: number;
      verified?: boolean;
      exposure?: Occurrence["exposure"];
      turnId?: string;
      sessionId?: string;
      bindingId?: string;
    } = {},
  ) => {
    const o = occurrence(
      source.bindingId ?? f.bindingId,
      "proxy_input",
      crypto.randomUUID(),
      source.exposure ?? "finalized",
    );
    if (source.verified !== false)
      o.provenance = {
        kind: "web_origin",
        origin: {
          scheme: source.scheme ?? "https",
          host: source.host ?? "ithaca.invalid",
          port: source.port ?? 443,
        },
        verifiedBy: "host_transport",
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
  };
  const body = (ruleOccurrenceId: string, ids: string[], host = "ithaca.invalid") => {
    const state = f.writes.safety(null, "ithaca");
    return {
      version: 1 as const,
      session: state.session!,
      host,
      ruleOccurrenceId,
      occurrenceIds: ids,
      expectedEvidenceRevision: state.evidenceRevision,
      verdict: "safe" as const,
      future: { incomingContent: true as const, recipientWhileRestricted: false },
    };
  };
  const commitInput = (p: Awaited<ReturnType<typeof combined.hostPrepare>>) => ({
    version: 1 as const,
    requestId: p.requestId,
    reviewId: p.review.reviewId,
    reviewedBytesHash: p.review.reviewedBytesHash,
  });
  const decisions = () =>
    (f.db.query("SELECT COUNT(*) n FROM safety_decisions").get() as { n: number }).n;
  const restart = () => new CombinedSafetyReviews(f.db, f.reviews!, createTrustSettings(options));
  return { ...f, settings, options, combined, add, body, commitInput, decisions, restart };
}

test("Save rule publishes the rule, then accepts the host's named inputs as one decision", async () => {
  const f = await fixture();
  try {
    const a = await f.add(),
      b = await f.add({ scheme: "http", port: 80 }),
      later = await f.add();
    const p = await f.combined.hostPrepare(f.principal, f.body(a.id, [a.id, b.id]));
    expect(p.review.proposed).toContain("ithaca.invalid");
    expect(f.decisions(), "COMBINED_HOST_PREPARE_DECIDES_NOTHING").toBe(0);
    const saved = await f.combined.hostCommit(f.principal, f.commitInput(p));
    expect(saved.stage, "COMBINED_HOST_VERDICT_AFTER_PROVED_PUBLICATION").toBe("verdict_committed");
    expect(saved.rule.publication).toBe("proved");
    expect(saved.verdict).toMatchObject({
      host: "ithaca.invalid",
      occurrenceIds: [a.id, b.id],
      verdict: "committed",
    });
    expect(saved.currentProjection.unresolvedCount, "COMBINED_HOST_LOWERS_BY_N").toBe(1);
    const requests = f.db.query("SELECT DISTINCT request_id FROM safety_decisions").all() as {
      request_id: string;
    }[];
    expect(
      requests.map((r) => r.request_id),
      "COMBINED_HOST_ONE_DECISION",
    ).toEqual([saved.verdict!.requestId!]);
    expect(
      f.db.query("SELECT 1 FROM safety_decisions WHERE occurrence_id=?").get(later.id),
    ).toBeNull();
    const status = await f.restart().hostStatus(f.principal, {
      version: 1,
      session: p.session,
      host: "ithaca.invalid",
    });
    expect(status, "COMBINED_HOST_STATUS_READS_PUBLICATION_AND_VERDICT").toMatchObject({
      stage: "verdict_committed",
      rule: { publication: "proved", currentRule: "present" },
    });
  } finally {
    await f.close();
  }
});

test("a newer uncertain Save rule for a host is what its status reads, not an older committed one", async () => {
  let crash = false;
  const f = await fixture((stage) => {
    if (stage === "renamed" && crash) throw new Error("crash before proof");
  });
  try {
    const a = await f.add(),
      first = await f.combined.hostPrepare(f.principal, f.body(a.id, [a.id]));
    expect((await f.combined.hostCommit(f.principal, f.commitInput(first))).stage).toBe(
      "verdict_committed",
    );
    const b = await f.add({ scheme: "http", port: 80 }),
      second = await f.combined.hostPrepare(f.principal, f.body(b.id, [b.id]));
    crash = true;
    expect((await f.combined.hostCommit(f.principal, f.commitInput(second))).stage).toBe("unknown");
    const status = await f.restart().hostStatus(f.principal, {
      version: 1,
      session: second.session,
      host: "ithaca.invalid",
    });
    expect(status, "COMBINED_HOST_STATUS_NEWEST_PUBLICATION_OWNS_RECOVERY").toMatchObject({
      requestId: second.requestId,
      occurrenceIds: [b.id],
      stage: "unknown",
    });
  } finally {
    await f.close();
  }
});

test("a host with nothing to accept gets its rule saved and no verdict", async () => {
  const f = await fixture();
  try {
    // Delivery could not be confirmed: this input can never be accepted.
    const blocked = await f.add({ exposure: "interrupted_unknown" }),
      open = f.writes.safety(null, "ithaca").unresolvedCount;
    const p = await f.combined.hostPrepare(f.principal, f.body(blocked.id, []));
    const saved = await f.combined.hostCommit(f.principal, f.commitInput(p));
    expect(saved.stage, "COMBINED_HOST_RULE_ALONE").toBe("rule_saved");
    expect(saved.verdict).toBeNull();
    expect(saved.rule.publication).toBe("proved");
    expect((await f.settings.list(f.principal.id)).rules).toHaveLength(1);
    expect(f.decisions(), "COMBINED_HOST_RULE_ALONE_DECIDES_NOTHING").toBe(0);
    expect(f.writes.safety(null, "ithaca").unresolvedCount).toBe(open);
    expect(f.db.query("SELECT COUNT(*) n FROM safety_review_requests").get()).toEqual({ n: 0 });
  } finally {
    await f.close();
  }
});

test("the rule's selector comes from the host's record of the named rule source", async () => {
  const f = await fixture();
  try {
    const source = await f.add({ scheme: "http", port: 8080 });
    await expect(
      f.combined.hostPrepare(f.principal, {
        ...f.body(source.id, []),
        selector: { kind: "web_origin", scheme: "https", host: "troy.invalid", port: 443 },
      }),
      "COMBINED_HOST_NO_REQUEST_SELECTOR",
    ).rejects.toThrow();
    const p = await f.combined.hostPrepare(f.principal, f.body(source.id, []));
    await f.combined.hostCommit(f.principal, f.commitInput(p));
    expect((await f.settings.list(f.principal.id)).rules[0]!.selector).toEqual({
      kind: "web_origin",
      scheme: "http",
      host: "ithaca.invalid",
      port: 8080,
    });
  } finally {
    await f.close();
  }
});

test("Save rule can save the host on any port, and brackets a bare IPv6 transport host", async () => {
  const f = await fixture();
  try {
    const a = await f.add({ scheme: "http", port: 8080 });
    const scoped = f.body(a.id, [a.id]);
    const p = await f.combined.hostPrepare(f.principal, {
      ...scoped,
      future: { ...scoped.future, scope: "host" as const },
    });
    expect(p.review.coverage, "COMBINED_HOST_SCOPE_IN_WORDS").toContain(
      "ithaca.invalid on any port",
    );
    expect((await f.combined.hostCommit(f.principal, f.commitInput(p))).stage).toBe(
      "verdict_committed",
    );
    expect(
      (await f.settings.list(f.principal.id)).rules[0]!.selector,
      "COMBINED_HOST_SCOPE_SELECTOR_FROM_RECORD",
    ).toEqual({ kind: "host", host: "ithaca.invalid" });
    const v6 = await f.add({ host: "2001:db8::1" });
    const q = await f.combined.hostPrepare(f.principal, f.body(v6.id, [v6.id], "[2001:db8::1]"));
    await f.combined.hostCommit(f.principal, f.commitInput(q));
    expect(
      (await f.settings.list(f.principal.id)).rules.map((rule) => rule.selector),
      "COMBINED_HOST_IPV6_BRACKETED",
    ).toContainEqual({ kind: "web_origin", scheme: "https", host: "[2001:db8::1]", port: 443 });
  } finally {
    await f.close();
  }
});

const refusals: [string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<string[]>, string][] =
  [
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
        return [(await f.add({ turnId: "circe", bindingId, sessionId: "aeaea" })).id];
      },
      "unavailable",
    ],
    [
      "an input of another host",
      async (f) => [(await f.add({ host: "troy.invalid" })).id],
      "host_mismatch",
    ],
    [
      "an input not finalized",
      async (f) => [(await f.add({ exposure: "open" })).id],
      "not_finalized",
    ],
  ];
for (const [name, make, reason] of refusals)
  test(`Save rule refuses ${name} like the per-host review and publishes nothing`, async () => {
    const f = await fixture();
    try {
      const a = await f.add(),
        bad = await make(f);
      await expect(
        f.combined.hostPrepare(f.principal, f.body(a.id, [a.id, ...bad])),
        `COMBINED_HOST_REFUSES ${name}`,
      ).rejects.toThrow(reason);
      expect((await f.settings.list(f.principal.id)).rules).toEqual([]);
      expect(f.decisions()).toBe(0);
    } finally {
      await f.close();
    }
  });

test("a rule source of another host or without verified provenance is refused", async () => {
  const f = await fixture();
  try {
    const a = await f.add(),
      troy = await f.add({ host: "troy.invalid" }),
      unverified = await f.add({ verified: false });
    await expect(f.combined.hostPrepare(f.principal, f.body(troy.id, [a.id]))).rejects.toThrow(
      "host_mismatch",
    );
    await expect(f.combined.hostPrepare(f.principal, f.body(unverified.id, []))).rejects.toThrow(
      "provenance_unavailable",
    );
    expect((await f.settings.list(f.principal.id)).rules).toEqual([]);
  } finally {
    await f.close();
  }
});

test("a stale revision refuses before publication and records no verdict", async () => {
  const f = await fixture();
  try {
    const a = await f.add(),
      p = await f.combined.hostPrepare(f.principal, f.body(a.id, [a.id]));
    await f.add();
    const result = await f.combined.hostCommit(f.principal, f.commitInput(p));
    expect(result.stage, "COMBINED_HOST_STALE_REFUSED").toBe("refused");
    expect(result.rule.publication).toBe("not_published");
    expect(f.decisions()).toBe(0);
    expect((await f.settings.list(f.principal.id)).rules).toEqual([]);
  } finally {
    await f.close();
  }
});

test("an unknown publication records no verdict, on commit and on retry", async () => {
  let publications = 0;
  const f = await fixture((stage) => {
    if (stage === "renamed") {
      publications++;
      throw new Error("crash before proof");
    }
  });
  try {
    const a = await f.add(),
      b = await f.add(),
      p = await f.combined.hostPrepare(f.principal, f.body(a.id, [a.id, b.id]));
    for (let i = 0; i < 2; i++) {
      const result = await f.restart().hostCommit(f.principal, f.commitInput(p));
      expect(result.stage, "COMBINED_HOST_UNKNOWN_PUBLICATION").toBe("unknown");
      expect(result.verdict?.verdict).toBe("unresolved");
      expect(result.verdict?.requestId).toBeNull();
    }
    expect(publications).toBe(1);
    expect(f.decisions(), "COMBINED_HOST_UNKNOWN_DECIDES_NOTHING").toBe(0);
  } finally {
    await f.close();
  }
});

test("a bound per-host handle cannot commit through the per-host route before publication is proved", async () => {
  const f = await fixture();
  try {
    const a = await f.add(),
      b = await f.add(),
      body = f.body(a.id, [a.id, b.id]);
    await f.combined.hostPrepare(f.principal, body);
    const { requestId } = f.db.query("SELECT id requestId FROM safety_review_requests").get() as {
      requestId: string;
    };
    const { future: _future, ruleOccurrenceId: _source, ...host } = body;
    const early = await f.reviews!.hostReview(f.principal, host, requestId);
    expect(early.receipt.reason, "COMBINED_HOST_ORDERING_GUARD").toBe("publication_unproven");
    expect(f.decisions()).toBe(0);
  } finally {
    await f.close();
  }
});

test("a verdict outage after proved publication is partial and resumes without republishing", async () => {
  const f = await fixture();
  try {
    const a = await f.add(),
      b = await f.add(),
      p = await f.combined.hostPrepare(f.principal, f.body(a.id, [a.id, b.id]));
    const original = f.reviews!.hostReview.bind(f.reviews!);
    f.reviews!.hostReview = async () => {
      throw new Error("simulated verdict outage");
    };
    const partial = await f.combined.hostCommit(f.principal, f.commitInput(p));
    expect(partial.stage, "COMBINED_HOST_PARTIAL").toBe("partial");
    expect(f.decisions(), "COMBINED_HOST_PUBLICATION_ALONE_NEVER_ACCEPTS").toBe(0);
    f.reviews!.hostReview = original;
    const resumed = await f.restart().hostCommit(f.principal, f.commitInput(p));
    expect(resumed.stage).toBe("verdict_committed");
    expect(f.decisions()).toBe(2);
    const replay = await f.restart().hostCommit(f.principal, f.commitInput(p));
    expect(replay.verdict, "COMBINED_HOST_REPLAY_IS_STORED_RECEIPT").toEqual(resumed.verdict);
    expect(f.decisions(), "COMBINED_HOST_NOTHING_TWICE").toBe(2);
    expect(f.db.query("SELECT count(*) n FROM trust_settings_operations").get()).toEqual({ n: 1 });
  } finally {
    await f.close();
  }
});

test("a later request's decision never completes a partial save, and its status includes that decision", async () => {
  const f = await fixture();
  try {
    const a = await f.add(),
      p = await f.combined.hostPrepare(f.principal, f.body(a.id, [a.id])),
      { future: _future, ruleOccurrenceId: _rule, ...review } = f.body(a.id, [a.id]);
    const original = f.reviews!.hostReview.bind(f.reviews!);
    f.reviews!.hostReview = async () => {
      throw new Error("simulated verdict outage");
    };
    const partial = await f.combined.hostCommit(f.principal, f.commitInput(p));
    expect(partial.stage).toBe("partial");
    f.reviews!.hostReview = original;
    const target = { version: 1, session: p.session, host: "ithaca.invalid" };
    const later = await f.reviews!.hostReview(f.principal, review, null);
    const saved = await f.reviews!.hostReview(f.principal, review, later.receipt.requestId!);
    expect(saved.receipt.stage).toBe("verdict_committed");
    const { sequence } = f.db
      .query("SELECT sequence FROM safety_decisions WHERE occurrence_id=?")
      .get(a.id) as { sequence: string };
    expect(BigInt(sequence)).toBeGreaterThan(BigInt(partial.currentProjection.evidenceRevision));
    // The panel tells the two apart by this revision (#5119).
    const status = (await f.restart().hostStatus(f.principal, target))!;
    expect(status.stage, "ANOTHER_REQUEST_NEVER_COMPLETES_IT").toBe("partial");
    expect(
      BigInt(status.currentProjection.evidenceRevision) >= BigInt(sequence),
      "THE_STATUS_COVERS_THE_DECISION",
    ).toBe(true);
  } finally {
    await f.close();
  }
});

test("neither generic Settings nor the single-input operation consumes a per-host binding", async () => {
  const f = await fixture();
  try {
    const a = await f.add(),
      p = await f.combined.hostPrepare(f.principal, f.body(a.id, [a.id]));
    expect(
      await f.settings.commit(f.principal.id, f.commitInput(p)).then(
        () => "published",
        (error) => error.message,
      ),
    ).toBe("request_conflict");
    await expect(f.combined.commit(f.principal, f.commitInput(p))).rejects.toThrow(
      "request_conflict",
    );
    await expect(
      f.combined.hostCommit(f.principal, f.commitInput(p), undefined, "troy"),
    ).rejects.toThrow("request_conflict");
    expect((await f.settings.list(f.principal.id)).rules).toEqual([]);
    expect(f.decisions()).toBe(0);
  } finally {
    await f.close();
  }
});

const helloCapabilities = (socket: { hello: unknown }) =>
  (socket.hello as { capabilities?: Record<string, boolean> }).capabilities;
test("the hello offers per-host Save rule only with future rules and the per-host review", async () => {
  const f = await fixture();
  try {
    expect(helloCapabilities(await f.connect())).toMatchObject({
      sessionSafetyFutureRules: false,
      sessionSafetyHostFutureRules: false,
    });
    f.reviews!.enableFutureRules(f.settings);
    expect(
      helloCapabilities(await f.connect()),
      "COMBINED_HOST_CAPABILITY_ADVERTISED",
    ).toMatchObject({ sessionSafetyFutureRules: true, sessionSafetyHostFutureRules: true });
  } finally {
    await f.close();
  }
});
