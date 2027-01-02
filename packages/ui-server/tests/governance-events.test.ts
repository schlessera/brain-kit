import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { createUiDb } from "../src/db/client.js";
import { createActivityStore } from "../src/activity/store.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import {
  bindTurnEvents,
  governanceEventRow,
  GOVERNANCE_EVENT_SCHEMAS,
  GOVERNANCE_PAYLOAD_MAX_BYTES,
  GovernanceEventError,
  queryGovernanceEvents,
  recordGovernanceEvent,
  UNBOUND_GOVERNANCE_RETENTION_MS,
  type GovernanceEventInput,
  type GovernanceEventKind,
  type GovernanceEventPayload,
} from "../src/governance/events.js";
import { createGoogleAvailabilityRecord } from "../src/google/availability-record.js";
import { GOOGLE_UNAVAILABLE_REASONS } from "../src/google/credential.js";
import { GOOGLE_HOME_REASONS } from "../src/google/home.js";
import { until } from "../../../tests/helpers/until";
import { httpSpecification } from "./helpers/http-spec";
import { handleTurnTemp } from "@schlessera/brain-ui-sdk/server";

/** Every kind the schema table declares, in declaration order. */
const EVENT_KINDS = Object.keys(GOVERNANCE_EVENT_SCHEMAS) as GovernanceEventKind[];
const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
/**
 * The most changes the availability record keeps queued, the one it cannot record included, as
 * `docs/integration-contract/http.md` documents it. Written out here, never read from the record's
 * constant, so a changed limit fails these tests (#5612 item 83).
 */
const QUEUE_LIMIT = 32;

test("google_call omission diagnostics retain bounded codes and reasons without mail fields", () => {
  const cause = { code: "transport_incompatible", reason: "unexpected_shape" };
  const payload = {
    tool: "brain_google_gmail_search",
    operation: "gmail.search",
    view: "structured",
    outcome: "returned",
    code: null,
    reason: null,
  } as const;
  const spec = GOVERNANCE_EVENT_SCHEMAS.google_call.payload;
  const row = governanceEventRow({
    kind: "google_call",
    payload: { ...payload, omitted: { count: 25, causes: Array(25).fill(cause) } },
    actor: "interactive",
    sessionId: "sess-ithaca",
    turnId: "turn-ithaca",
    model: null,
    profile: null,
    at: Date.parse("2026-07-12T09:00:00Z"),
  });
  expect(JSON.parse(row.payload).omitted).toEqual({ count: 25, causes: Array(25).fill(cause) });
  for (const omitted of [
    { count: 26, causes: Array(26).fill(cause) },
    { count: 0, causes: [] },
    { count: 2, causes: [cause] },
    { count: 1, causes: [{ ...cause, id: "abc1" }] },
    { count: 1, causes: [{ ...cause, message: "Penelope waits" }] },
    { count: 1, causes: [{ code: "x".repeat(65), reason: null }] },
    { count: 1, causes: [{ ...cause, reason: "x".repeat(65) }] },
  ])
    expect(spec.safeParse({ ...payload, omitted }).success).toBe(false);
});

/** One valid v1 payload per kind, in the Odysseus world. */
const SAMPLE_PAYLOADS: { [K in GovernanceEventKind]: GovernanceEventPayload<K> } = {
  compute_abandon: { jobId: "ithaca", principalId: "odysseus", reason: "The ship has left" },
  safety_admission_expired: {
    toolUseId: "ithaca-card",
    evidenceRevision: "1",
    trustRevision: "0",
    authorityEpoch: "0",
    reason: "safety_changed",
  },
  taint_exposure: { occurrenceId: "ithaca-exposure", state: "interrupted_unknown" },
  google_reversible_action: {
    callId: "call-ithaca",
    tool: "gmail_modify",
    operation: "gmail.modify",
    effect: "reversible",
    target: "abcdef123",
    tainted: false,
    decision: "approved",
    admission: null,
    inverseId: "inverse-ithaca",
  },
  google_call: {
    tool: "brain_google_gmail_search",
    operation: "gmail.search",
    view: "structured",
    outcome: "returned",
    code: null,
    reason: null,
  },
  google_mark_unreadable: {
    read: "activity_turn",
    sessionId: "sess-ithaca",
    errorClass: "SQLiteError:SQLITE_ERROR",
    message: "no such table: google_chat_markers",
  },
  google_availability: { state: "unavailable", reason: "home_moved", previous: null },
  chat_cleanup_failed: {
    lifecycleId: "ogygia",
    store: "drafts",
    errorClass: "SQLiteError:SQLITE_FULL",
    message: "database or disk is full",
  },
  egress_connection: {
    host: "ithaca.invalid",
    port: 443,
    method: "CONNECT",
    bytes: 100,
    accounting: "opaque_bytes",
    durationMs: 5,
    outcome: "completed",
  },
  network_grant: {
    grantId: "ng_ithaca",
    scope: "origin",
    origin: "https://ithaca.invalid:443",
    transport: "http",
    scheme: "https",
    host: "ithaca.invalid",
    port: 443,
    grantedClasses: ["web_fetch"],
    historyGeneration: "1",
    toolUseId: "ithaca-card",
    principalId: "principal-ithaca",
  },
  network_grant_revoked: { grantId: "ng_ithaca", principalId: "principal-ithaca" },
  policy_change: {
    requestId: "policy-ithaca",
    baseHash: null,
    proposedHash: "a".repeat(64),
    sections: ["profiles.interactive"],
    outcome: "updated",
  },
  state_room_warning: {
    usedBytes: 51 * 1024 * 1024,
    allowanceBytes: 64 * 1024 * 1024,
    observedAt: Date.UTC(2026, 6, 12),
  },
  scratch_overage: {
    bytes: 1_200_000_000,
    pinnedFiles: 3,
    pinnedBytes: 1_200_000_000,
    overageBytes: 126_258_176,
  },
  promotion: {
    source: "/tmp/brain-worker/ithaca-route.pdf",
    destination: ".brain/scratch/turns/turn-ithaca/ithaca-route.pdf",
    bytes: 48_213,
    originalLink: "/tmp/brain-worker/ithaca-route.pdf",
    rewrittenLink: ".brain/scratch/turns/turn-ithaca/ithaca-route.pdf",
  },
  promotion_refused: {
    source: "/tmp/brain-worker/cyclops-cave",
    originalLink: "/tmp/brain-worker/cyclops-cave",
    reason: "not_regular_file",
    bytes: null,
    limitBytes: null,
  },
  turn_temp_purge: {
    truncated: false,
    all: false,
    force: false,
    paths: ["brain-worker-scratch/frames"],
    removedEntries: 41,
    freedBytes: 96_468_992,
    skippedLinked: ["/tmp/brain-worker-scratch/ithaca-route.pdf"],
    skippedOther: 0,
    usedBytes: 12_288_000,
    limitBytes: 268_435_456,
  },
  policy_block: {
    tool: "Bash",
    input: "git push --force origin main",
    inputTruncated: false,
    rule: {
      list: "commands.deny",
      index: 0,
      pattern: "^git push (-f|--force)",
      reason: "No force pushes.",
    },
    policyHash: "sha256:0f1e",
  },
  policy_confirm: {
    tool: "Bash",
    input: "git push origin main",
    inputTruncated: false,
    rule: { list: "commands.confirm", index: 0, pattern: "^git push" },
    decision: "declined",
    policyHash: null,
  },
  read_only_refusal: {
    path: "context/policies/governance.md",
    protection: "tier_a",
    code: "EROFS",
    tool: "Write",
    alternative: "Propose the change through the policy approval tool.",
  },
  provider_mask_refusal: {
    tool: "mcp__brain-ui__brain_read_base",
    path: "me/identity.md",
    rule: { list: "providers", index: 0, pattern: "me/**" },
    policyHash: "sha256:0f1e",
  },
  quarantine: {
    path: "bunfig.toml",
    tier: "A",
    entry: "file",
    bytes: 120,
    trigger: "turn_end",
    objectId: "q-0001",
  },
  quarantine_reconciliation: {
    trigger: "boot_recovery",
    reconciledTurnIds: ["turn-aeolus"],
    quarantined: 1,
    masked: [],
  },
  budget_warning: { scope: "day", unit: "usd", limit: 25, observed: 25.4, source: "policy" },
  budget_block: {
    scope: "turn",
    unit: "tokens",
    limit: 400_000,
    observed: 401_200,
    source: "default",
    stage: "mid_turn",
  },
  scope_cap: {
    cap: "tool_calls",
    limit: 300,
    observed: 301,
    overshoot: 1,
    frozen: false,
    outcome: "continued",
    source: "default",
  },
  egress_denial: {
    host: "sirens.example",
    port: 443,
    method: null,
    reason: "not_allowlisted",
    bytes: null,
  },
  strict_fallback: { path: ".claude/settings.json", reason: "symlink" },
  revert_conflict: {
    conflicts: [{ path: "notes/penelope-loom.md", state: "changed" }],
    restored: 3,
  },
  outward_action: {
    tool: "Bash",
    input: "gh issue comment 12 --body 'Home soon'",
    inputTruncated: false,
    action: "gh_write",
    target: "github.com",
    historyRewrite: false,
    tainted: false,
    decision: "approved",
    rule: null,
  },
  steering_change: {
    path: "AGENTS.md",
    sequence: 1,
    beforeHash: null,
    afterHash: null,
    taintSourceEventId: null,
    overlappingTurnIds: [],
  },
  taint: { source: "web_fetch", tool: "WebFetch", detail: "https://sirens.example/song" },
  provider_unavailable: {
    provider: "openai",
    capability: "embeddings",
    command: 'brain search "Ithaca harbor"',
    degradedTo: "keyword_search",
  },
  resource_limit: {
    limits: [{ limit: "pids", source: "cgroup", value: 512, events: 3 }],
    fatal: false,
  },
  roadblock: {
    category: "fs_denied",
    family: "write",
    signature: "Write .brain/x EROFS",
    failures: [{ toolCallId: "call-1", signature: "Write .brain/x EROFS", category: "fs_denied" }],
    resolution: { toolCallId: "call-2", signature: "Write .brain/scratch/x" },
    remedy: "guidance",
    waste: { tokens: 1200, costUsd: null, ms: 4100 },
    eventIds: [],
  },
};

function db(): Database {
  return createUiDb(":memory:");
}

function session(d: Database, id: string): void {
  d.query(
    "INSERT INTO sessions (id, title, created_at, last_active_at) VALUES (?, 'Voyage', ?, ?)",
  ).run(id, NOW, NOW);
}

function event<K extends GovernanceEventKind>(
  kind: K,
  over: Partial<GovernanceEventInput<K>> = {},
): GovernanceEventInput<K> {
  return {
    kind,
    payload: SAMPLE_PAYLOADS[kind],
    sessionId: "sess-ithaca",
    turnId: "turn-ithaca",
    actor: "interactive",
    model: "claude-opus-5",
    profile: "governed",
    at: NOW,
    ...over,
  };
}

function count(d: Database): number {
  return (d.query("SELECT COUNT(*) AS n FROM governance_events").get() as { n: number }).n;
}

describe("governance event writer", () => {
  test("a real turn-temp purge persists its matching validated governance receipt", () => {
    const parent = join(import.meta.dir, "../../../tmp");
    mkdirSync(parent, { recursive: true });
    const root = mkdtempSync(join(parent, "purge-governance-"));
    const d = db();
    try {
      session(d, "sess-ithaca");
      writeFileSync(join(root, "report.md"), "Odysseus returns.");
      writeFileSync(join(root, "draft.md"), "The voyage draft.");
      handleTurnTemp(
        { action: "purge", all: true },
        {
          root: () => root,
          allowanceBytes: 256 * 1024 * 1024,
          scratch: "/tmp/brain-worker-scratch",
          exclude: [],
          keep: [],
          linkedText: () => "[Report](/tmp/report.md)",
        },
        (e) => {
          const { kind, ...payload } = e;
          recordGovernanceEvent(d, event(kind, { payload }));
        },
      );
      expect(readFileSync(join(root, "report.md"), "utf8")).toBe("Odysseus returns.");
      expect(existsSync(join(root, "draft.md"))).toBe(false);
      const records = queryGovernanceEvents(d, { limit: 10 });
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        kind: "turn_temp_purge",
        schemaVersion: 1,
        payload: {
          truncated: false,
          all: true,
          removedEntries: 1,
          skippedLinked: ["/tmp/report.md"],
          skippedOther: 0,
        },
      });
    } finally {
      d.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("every kind accepts its documented sample and stores kind, version and attribution", () => {
    const d = db();
    session(d, "sess-ithaca");
    for (const kind of EVENT_KINDS) {
      if (kind === "taint_exposure") {
        const occurrence = d
          .query("SELECT id FROM safety_records WHERE kind='occurrence' LIMIT 1")
          .get() as { id: string };
        expect(
          recordGovernanceEvent(
            d,
            event(kind, { payload: { occurrenceId: occurrence.id, state: "interrupted_unknown" } }),
          ).recorded,
        ).toBe(true);
      } else expect(recordGovernanceEvent(d, event(kind)).recorded).toBe(true);
    }
    const events = queryGovernanceEvents(d, { limit: 100 });
    expect(events.map((e) => e.kind)).toEqual(EVENT_KINDS);
    for (const e of events) {
      // policy_confirm is at version 2 since it gained `host_stopped` (#4565).
      expect(e).toMatchObject({
        sessionId: "sess-ithaca",
        turnId: "turn-ithaca",
        at: NOW,
        actor: "interactive",
        model: "claude-opus-5",
        profile: "governed",
        schemaVersion: e.kind === "policy_confirm" ? 2 : 1,
      });
      if (e.kind === "taint_exposure") expect(e.payload.state).toBe("interrupted_unknown");
      else expect(e.payload).toEqual(SAMPLE_PAYLOADS[e.kind as GovernanceEventKind]);
    }
  });

  test("an unknown kind throws and stores nothing", () => {
    const d = db();
    for (const kind of ["cyclops", "", "__proto__", "toString"]) {
      expect(() => recordGovernanceEvent(d, { ...event("taint"), kind } as never)).toThrow(
        GovernanceEventError,
      );
    }
    expect(() => recordGovernanceEvent(d, { ...event("taint"), kind: undefined } as never)).toThrow(
      "Unknown governance event kind",
    );
    expect(count(d)).toBe(0);
  });

  test("a payload that does not match its kind's schema throws and stores nothing", () => {
    const d = db();
    const bad: Array<[GovernanceEventKind, unknown]> = [
      // Another kind's payload.
      ["promotion", SAMPLE_PAYLOADS.taint],
      // A wrong type, a missing field, an unknown key, an out-of-set value.
      ["promotion", { ...SAMPLE_PAYLOADS.promotion, bytes: "48213" }],
      ["budget_block", { ...SAMPLE_PAYLOADS.budget_warning }],
      ["scope_cap", { ...SAMPLE_PAYLOADS.scope_cap, note: "extra" }],
      [
        "policy_block",
        {
          ...SAMPLE_PAYLOADS.policy_block,
          rule: { ...SAMPLE_PAYLOADS.policy_block.rule, list: "commands.confirm" },
        },
      ],
      ["budget_warning", { ...SAMPLE_PAYLOADS.budget_warning, observed: Number.NaN }],
      ["roadblock", { ...SAMPLE_PAYLOADS.roadblock, failures: [] }],
      ["taint", null],
      ["taint", "web_fetch"],
    ];
    for (const [kind, payload] of bad) {
      expect(() => recordGovernanceEvent(d, { ...event(kind), payload } as never)).toThrow(
        `Invalid ${kind} payload`,
      );
    }
    expect(count(d)).toBe(0);
  });

  test("bad attribution and oversized payloads throw", () => {
    const d = db();
    expect(() => recordGovernanceEvent(d, event("taint", { actor: "odysseus" as never }))).toThrow(
      "attribution",
    );
    expect(() =>
      recordGovernanceEvent(d, event("taint", { profile: "lockdown" as never })),
    ).toThrow("attribution");
    expect(() => recordGovernanceEvent(d, { ...event("taint"), extra: 1 } as never)).toThrow(
      "attribution",
    );
    const conflicts = Array.from({ length: 1000 }, (_, i) => ({
      path: `notes/${"wine-dark-sea-".repeat(6)}${i}.md`,
      state: "changed" as const,
    }));
    expect(Buffer.byteLength(JSON.stringify({ conflicts, restored: 0 }))).toBeGreaterThan(
      GOVERNANCE_PAYLOAD_MAX_BYTES,
    );
    expect(() =>
      recordGovernanceEvent(d, event("revert_conflict", { payload: { conflicts, restored: 0 } })),
    ).toThrow("exceeds");
    expect(count(d)).toBe(0);
  });

  test("recorded tool inputs have credentials redacted before storage", () => {
    const d = db();
    const input =
      "curl -H 'Authorization: Bearer aeolus-bag-of-winds' -X POST https://ithaca.example/api";
    recordGovernanceEvent(
      d,
      event("outward_action", { payload: { ...SAMPLE_PAYLOADS.outward_action, input } }),
    );
    const stored = (d.query("SELECT payload FROM governance_events").get() as { payload: string })
      .payload;
    expect(stored).not.toContain("aeolus-bag-of-winds");
    expect(JSON.parse(stored).input).toBe(
      "curl -H 'Authorization: [redacted] -X POST https://ithaca.example/api",
    );
  });

  test("a dedupe key records one row per kind and key", () => {
    const d = db();
    session(d, "sess-ithaca");
    const first = recordGovernanceEvent(
      d,
      event("budget_warning", { dedupeKey: "sess-ithaca:day:usd" }),
    );
    // A retry under the key is the same event whatever its stamp or payload: only a
    // `google_availability` row compares them (#5612 items 72 and 83).
    const retry = (over: Partial<GovernanceEventInput<"budget_warning">>) => {
      try {
        return recordGovernanceEvent(
          d,
          event("budget_warning", { dedupeKey: "sess-ithaca:day:usd", ...over }),
        );
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    expect(
      [
        retry({ at: NOW + 1 }),
        retry({ payload: { ...SAMPLE_PAYLOADS.budget_warning, observed: 26 } }),
      ],
      "DEDUPE_KEY_CONTENT_RULE_ONLY_FOR_AVAILABILITY",
    ).toEqual([
      { id: first.id, recorded: false },
      { id: first.id, recorded: false },
    ]);
    // The same key under another kind is a different event.
    expect(
      recordGovernanceEvent(d, event("budget_block", { dedupeKey: "sess-ithaca:day:usd" }))
        .recorded,
    ).toBe(true);
    expect(count(d)).toBe(2);
  });
});

describe("governance event retention", () => {
  test("events survive the Activity span-detail prune", () => {
    const d = db();
    const store = createActivityStore(d, { writer: "governance-test" });
    session(d, "sess-ithaca");
    store.startSpan({
      spanId: "root",
      runId: "turn-ithaca",
      name: "invoke_agent",
      kind: "turn",
      origin: "session",
      sessionId: "sess-ithaca",
      startedAt: NOW - DAY,
    });
    store.endSpan("root", { outcome: "success" });
    store.rollupRun("turn-ithaca");
    recordGovernanceEvent(d, event("promotion"));
    recordGovernanceEvent(d, event("policy_block"));

    const pruned = store.prune({
      digestFloorAt: NOW + 1,
      detailRetentionMs: 0,
      hardCeilingMs: 0,
      now: NOW + 1,
    });
    expect(pruned.runsPruned).toBe(1);
    expect(store.snapshotRun("turn-ithaca")).toBeNull();
    expect(
      queryGovernanceEvents(d, { sessionId: "sess-ithaca", limit: 10 }).map((e) => e.kind),
    ).toEqual(["promotion", "policy_block"]);
  });

  test("deleting a session deletes its events and only its events", () => {
    const d = db();
    session(d, "sess-ithaca");
    session(d, "sess-troy");
    recordGovernanceEvent(d, event("promotion"));
    recordGovernanceEvent(d, event("taint"));
    recordGovernanceEvent(d, event("taint", { sessionId: "sess-troy", turnId: "turn-troy" }));
    d.query("DELETE FROM sessions WHERE id = 'sess-ithaca'").run();
    expect(queryGovernanceEvents(d, { limit: 10 }).map((e) => e.sessionId)).toEqual(["sess-troy"]);
  });

  test("an event recorded before its session's row exists binds to it on session_info", () => {
    const d = db();
    recordGovernanceEvent(d, event("strict_fallback", { sessionId: null, turnId: "turn-new" }));
    // A session id named before the catalog row exists is not attached yet.
    recordGovernanceEvent(d, event("taint", { sessionId: "sess-new", turnId: "turn-new" }));
    recordGovernanceEvent(d, event("taint", { sessionId: null, turnId: "turn-other" }));
    expect(
      queryGovernanceEvents(d, { turnId: "turn-new", limit: 10 }).map((e) => e.sessionId),
    ).toEqual([null, null]);
    expect(bindTurnEvents(d, "turn-new", "sess-new")).toBe(0);

    const catalog = createSessionCatalog(() => d);
    catalog.persistSessionStub("sess-new", "Plot a course home", null, "claude");
    catalog.bindGovernanceEvents!("turn-new", "sess-new");
    expect(
      queryGovernanceEvents(d, { sessionId: "sess-new", limit: 10 }).map((e) => e.kind),
    ).toEqual(["strict_fallback", "taint"]);
    expect(queryGovernanceEvents(d, { turnId: "turn-other", limit: 10 })[0]!.sessionId).toBeNull();

    d.query("DELETE FROM sessions WHERE id = 'sess-new'").run();
    expect(queryGovernanceEvents(d, { limit: 10 }).map((e) => e.turnId)).toEqual(["turn-other"]);
  });

  test("session-less events expire after the unbound retention; bound events never do", () => {
    const d = db();
    session(d, "sess-ithaca");
    const old = NOW - UNBOUND_GOVERNANCE_RETENTION_MS - 1;
    recordGovernanceEvent(
      d,
      event("budget_block", { sessionId: null, turnId: "turn-refused", at: old }),
    );
    recordGovernanceEvent(d, event("budget_block", { at: old }));
    recordGovernanceEvent(
      d,
      event("budget_block", { sessionId: null, turnId: "turn-recent", at: NOW - DAY }),
    );
    recordGovernanceEvent(d, event("taint", { at: NOW }));
    expect(
      queryGovernanceEvents(d, { limit: 10 }).map((e) => e.turnId),
      "UNBOUND_RETENTION_PRUNES_SESSIONLESS_ROWS_ONLY",
    ).toEqual(["turn-ithaca", "turn-recent", "turn-ithaca"]);
  });
});

describe("governance event queries", () => {
  test("filters by session, turn and kind, and pages by id", () => {
    const d = db();
    session(d, "sess-ithaca");
    session(d, "sess-troy");
    recordGovernanceEvent(d, event("taint"));
    recordGovernanceEvent(d, event("policy_block"));
    recordGovernanceEvent(d, event("policy_block", { turnId: "turn-ithaca-2" }));
    recordGovernanceEvent(
      d,
      event("policy_block", { sessionId: "sess-troy", turnId: "turn-troy" }),
    );
    const kinds = (q: Parameters<typeof queryGovernanceEvents>[1]) =>
      queryGovernanceEvents(d, q).map((e) => `${e.sessionId}/${e.turnId}/${e.kind}`);
    expect(kinds({ sessionId: "sess-ithaca", limit: 10 })).toEqual([
      "sess-ithaca/turn-ithaca/taint",
      "sess-ithaca/turn-ithaca/policy_block",
      "sess-ithaca/turn-ithaca-2/policy_block",
    ]);
    expect(kinds({ turnId: "turn-ithaca", limit: 10 })).toEqual([
      "sess-ithaca/turn-ithaca/taint",
      "sess-ithaca/turn-ithaca/policy_block",
    ]);
    expect(kinds({ kinds: ["policy_block"], limit: 10 })).toHaveLength(3);
    expect(
      kinds({
        sessionId: "sess-ithaca",
        kinds: ["policy_block", "taint"],
        turnId: "turn-ithaca-2",
        limit: 10,
      }),
    ).toEqual(["sess-ithaca/turn-ithaca-2/policy_block"]);
    const first = queryGovernanceEvents(d, { limit: 2 });
    expect(
      queryGovernanceEvents(d, { after: first.at(-1)!.id, limit: 2 }).map((e) => e.turnId),
    ).toEqual(["turn-ithaca-2", "turn-troy"]);
  });
});

test("the kinds and their fields are exactly the ones docs/http-api.md specifies", () => {
  const start = httpSpecification.indexOf("### Governance event kinds");
  expect(start).toBeGreaterThan(-1);
  const section = httpSpecification.slice(start);
  const rows = [...section.matchAll(/^\| `([a-z_]+)` \| (\d+) \| ([^|]+) \|/gm)];
  expect(rows.map((r) => r[1])).toEqual(EVENT_KINDS);
  for (const [, kind, version, fields] of rows) {
    const spec = GOVERNANCE_EVENT_SCHEMAS[kind as GovernanceEventKind];
    expect({ kind, version: Number(version) }).toEqual({ kind: kind!, version: spec.version });
    const documented = [...fields!.matchAll(/`([A-Za-z]+)`/g)].map((m) => m[1]).sort();
    expect({ kind, fields: documented }).toEqual({
      kind: kind!,
      fields: Object.keys(spec.payload.shape).sort(),
    });
  }
});

test("migration 038 applies over a populated catalog and cascades from it", () => {
  const dir = join(import.meta.dir, "../migrations");
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const d = new Database(":memory:");
  d.exec("PRAGMA foreign_keys = ON");
  for (const file of files.filter((f) => f < "038")) d.exec(readFileSync(join(dir, file), "utf8"));
  session(d, "sess-ithaca");
  // A `*.journal.sql` migration changes only the attached journal file
  // (#2789), which this UI-database replay does not open.
  const rest = files.filter((f) => f >= "038" && !f.endsWith(".journal.sql"));
  expect(rest[0]).toBe("038_governance_events.sql");
  for (const file of rest) d.exec(readFileSync(join(dir, file), "utf8"));
  recordGovernanceEvent(d, event("taint"));
  expect(() =>
    d
      .query(
        "INSERT INTO governance_events (at, kind, schema_version, actor, payload) VALUES (1, 'taint', 1, 'odysseus', '{}')",
      )
      .run(),
  ).toThrow();
  expect(() =>
    d
      .query(
        "INSERT INTO governance_events (at, kind, schema_version, actor, payload) VALUES (1, 'taint', 1, 'user', '[]')",
      )
      .run(),
  ).toThrow();
  d.query("DELETE FROM sessions WHERE id = 'sess-ithaca'").run();
  expect(count(d)).toBe(0);
});

test("google governance requires irreversible metadata and coherent reversible admission", () => {
  const outward = GOVERNANCE_EVENT_SCHEMAS.outward_action.payload;
  const card = { ...SAMPLE_PAYLOADS.outward_action, action: "google_write" };
  expect(outward.safeParse(card).success).toBe(false);
  expect(
    outward.safeParse({
      ...card,
      google: { callId: "call", operation: "gmail.draft.send", effect: "irreversible" },
    }).success,
  ).toBe(true);
  expect(
    outward.safeParse({
      ...card,
      google: {
        callId: "call",
        operation: "gmail.draft.send",
        effect: "irreversible",
        body: "mail",
      },
    }).success,
  ).toBe(false);
  const reversible = GOVERNANCE_EVENT_SCHEMAS.google_reversible_action.payload;
  for (const invalid of [
    { ...SAMPLE_PAYLOADS.google_reversible_action, inverseId: null },
    { ...SAMPLE_PAYLOADS.google_reversible_action, decision: "refused" },
    { ...SAMPLE_PAYLOADS.google_reversible_action, decision: "allowed" },
    { ...SAMPLE_PAYLOADS.google_reversible_action, admission: "policy" },
    { ...SAMPLE_PAYLOADS.google_reversible_action, snapshot: "mail" },
  ])
    expect(reversible.safeParse(invalid).success).toBe(false);
  expect(
    reversible.safeParse({
      ...SAMPLE_PAYLOADS.google_reversible_action,
      decision: "allowed",
      admission: "session_allowance",
    }).success,
  ).toBe(true);
});

describe("google availability record (#5612 item 60)", () => {
  type Change = Parameters<ReturnType<typeof createGoogleAvailabilityRecord>["observe"]>[0];
  const available: Change = { state: "available", reason: null };
  const unavailable = (reason: string): Change => ({ state: "unavailable", reason });
  /** A host's record over `d`, committing as the host's writer does once it commits, its clock at `NOW` unless a case moves it. */
  function host(
    d: Database,
    warnings: string[],
    record = (input: GovernanceEventInput) => Promise.resolve(recordGovernanceEvent(d, input)),
    retryMs = 60_000,
    now = () => NOW,
  ) {
    return createGoogleAvailabilityRecord({
      db: d,
      record,
      report: (body) => warnings.push(body),
      now,
      retryMs,
    });
  }
  /** A home check refusal this brain recorded before the record started: the baseline it compares with. */
  const recordedBefore = (
    d: Database,
    payload: GovernanceEventPayload<"google_availability">,
    at = NOW - DAY,
    dedupeKey?: string,
  ) =>
    recordGovernanceEvent(d, {
      kind: "google_availability",
      actor: "server",
      sessionId: null,
      turnId: null,
      model: null,
      profile: null,
      at,
      payload,
      ...(dedupeKey ? { dedupeKey } : {}),
    });
  /** A read connection whose reads fail while `failing` is set, as a database the record cannot read. */
  const flakyReads = (d: Database) => {
    const reads = { failing: true, attempts: 0 };
    const connection = {
      query: (sql: string) => {
        reads.attempts++;
        if (reads.failing)
          throw Object.assign(new Error("the database is locked"), { name: "SQLiteError" });
        return d.query(sql);
      },
    } as unknown as Database;
    return { reads, connection };
  };
  const UNKNOWN_BASELINE_WARN =
    "The last Google availability change this brain recorded could not be read (SQLiteError)";
  const KNOWN_BASELINE_WARN =
    "Google availability changes are compared with the last one this brain recorded again";
  /** Lets the record's settled writes run their continuations. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  /** Waits, at most a watchdog's bound, for `condition`; the labelled assertion after it says what was missed. */
  const eventually = (condition: () => boolean, what: string) =>
    until(condition, what).catch(() => {});
  const refused = () => Promise.reject(new GovernanceEventError("the writer is closed"));
  /**
   * The record's retry timers, held instead of armed: every wait of at least `fromMs` is the record's
   * (the tests' own waits are shorter). `fire` runs the ones held, as their waits passing would;
   * `restore` gives the clock back.
   */
  function heldRetryTimers(fromMs: number) {
    const waits: number[] = [];
    const held = new Map<object, () => void>();
    const setTimer = globalThis.setTimeout,
      clearTimer = globalThis.clearTimeout;
    const set = spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      ms?: number,
    ) => {
      if ((ms ?? 0) < fromMs) return setTimer(run, ms);
      waits.push(ms!);
      const handle = { unref: () => handle };
      held.set(handle, run);
      return handle;
    }) as unknown as typeof setTimeout);
    const clear = spyOn(globalThis, "clearTimeout").mockImplementation(((handle: unknown) => {
      if (typeof handle === "object" && handle !== null && held.delete(handle)) return;
      clearTimer(handle as Parameters<typeof clearTimeout>[0]);
    }) as unknown as typeof clearTimeout);
    return {
      waits,
      armed: () => held.size,
      fire() {
        const due = [...held.values()];
        held.clear();
        for (const run of due) run();
      },
      restore() {
        set.mockRestore();
        clear.mockRestore();
      },
    };
  }
  const REFUSED_WRITE_WARN =
    "could not be kept as a governance event (GovernanceEventError); the host log above still records it";
  const changes = (d: Database) =>
    queryGovernanceEvents(d, { kinds: ["google_availability"], limit: 100 }).map((e) => ({
      actor: e.actor,
      sessionId: e.sessionId,
      turnId: e.turnId,
      payload: e.payload,
    }));
  const server = (payload: Record<string, unknown>) => ({
    actor: "server" as const,
    sessionId: null,
    turnId: null,
    payload,
  });

  test("one event per change into, between or out of a home check refusal, judged across a restart against the last one recorded", async () => {
    const d = db(),
      warnings: string[] = [];
    let record = host(d, warnings);
    /** The host stops once its queued writes settled, and starts again over the same database. */
    const restart = async () => {
      await settle();
      record.close();
      record = host(d, warnings);
    };
    // None is a home check refusal: no home configured is not one either. Nothing to keep.
    record.observe(unavailable("home_unset"));
    record.observe(available);
    record.observe(unavailable("token_missing"));
    record.observe(unavailable("home_moved"));
    record.observe(unavailable("home_moved"));
    record.observe(unavailable("home_barrier_lapsed"));
    // A restart that finds the home as it was records nothing; one that finds it fixed records the end.
    await restart();
    record.observe(unavailable("home_barrier_lapsed"));
    await restart();
    record.observe(available);
    record.observe(unavailable("token_missing"));
    await restart();
    record.observe(available);
    await settle();
    record.close();
    expect(changes(d), "GOOGLE_AVAILABILITY_ONE_EVENT_PER_HOME_CHANGE").toEqual([
      server({ state: "unavailable", reason: "home_moved", previous: null }),
      server({ state: "unavailable", reason: "home_barrier_lapsed", previous: "home_moved" }),
      server({ state: "available", reason: null, previous: "home_barrier_lapsed" }),
    ]);
    expect(warnings, "GOOGLE_AVAILABILITY_NO_WARNING_CONTROL").toEqual([]);
  });

  test("a restart while a refused change is still queued compares with the last change that committed, never with the refused one (#5612 item 75)", async () => {
    const d = db(),
      warnings: string[] = [];
    let refuse = false;
    let record = host(d, warnings, (input) =>
      refuse ? refused() : Promise.resolve(recordGovernanceEvent(d, input)),
    );
    record.observe(unavailable("home_mode"));
    await settle();
    // The home is repaired, and the writer refuses that end; the host stops with it queued.
    refuse = true;
    record.observe(available);
    await settle();
    record.close();
    // The next start finds the home still repaired: the end the last start lost is recorded now.
    refuse = false;
    record = host(d, warnings);
    record.observe(available);
    await eventually(() => changes(d).length >= 2, "the refused end kept after the restart");
    record.close();
    expect(
      changes(d),
      "GOOGLE_AVAILABILITY_RESTART_AFTER_A_REFUSAL_JUDGED_AGAINST_THE_COMMITTED",
    ).toEqual([
      server({ state: "unavailable", reason: "home_mode", previous: null }),
      server({ state: "available", reason: null, previous: "home_mode" }),
    ]);
  });

  test("a google_availability key another change holds is refused as a conflict, and the same change under it is the lost acknowledgement its retry is (#5612 item 72)", () => {
    const d = db();
    const begin = { state: "unavailable", reason: "home_moved", previous: null } as const;
    const first = recordedBefore(d, begin, NOW, "ithaca-availability");
    expect(
      recordedBefore(d, begin, NOW, "ithaca-availability"),
      "GOOGLE_AVAILABILITY_LOST_ACKNOWLEDGEMENT_IS_THE_SAME_EVENT",
    ).toEqual({ id: first.id, recorded: false });
    for (const [what, write] of [
      [
        "another change",
        () =>
          recordedBefore(
            d,
            { state: "available", reason: null, previous: "home_moved" },
            NOW,
            "ithaca-availability",
          ),
      ],
      ["another stamp", () => recordedBefore(d, begin, NOW + 1, "ithaca-availability")],
    ] as const)
      expect(
        (() => {
          try {
            write();
            return "recorded";
          } catch (error) {
            return error instanceof GovernanceEventError ? error.message : String(error);
          }
        })(),
        `GOOGLE_AVAILABILITY_KEY_CONFLICT_REFUSED: ${what}`,
      ).toBe("Conflicting availability retry");
    expect(changes(d), "GOOGLE_AVAILABILITY_CONFLICT_KEEPS_ONE_ROW").toEqual([server(begin)]);
  });

  test("a retry whose key an expired availability row holds is judged against that row before the prune can delete it (#5612 items 72 and 73)", () => {
    const d = db();
    const old = NOW - UNBOUND_GOVERNANCE_RETENTION_MS - DAY;
    const begin = { state: "unavailable", reason: "home_moved", previous: null } as const;
    // Two expired availability rows, the key on the older one: only the newer is the kept baseline.
    recordedBefore(d, begin, old, "ithaca-expired");
    recordedBefore(d, { state: "available", reason: null, previous: "home_moved" }, old + 1);
    const answer = (() => {
      try {
        recordedBefore(d, begin, NOW, "ithaca-expired");
        return "recorded";
      } catch (error) {
        return error instanceof GovernanceEventError ? error.message : String(error);
      }
    })();
    // Read before the prune: a conflict the record retries under a fresh key, never a missing row.
    expect(answer, "GOOGLE_AVAILABILITY_EXPIRED_KEY_CONFLICT_JUDGED").toBe(
      "Conflicting availability retry",
    );
    expect(
      recordedBefore(d, begin, NOW, "ithaca-fresh").recorded,
      "GOOGLE_AVAILABILITY_FRESH_KEY_AFTER_EXPIRED_CONFLICT",
    ).toBe(true);
  });

  test("a change whose key another change already holds is kept at the head and retried under a fresh key, never taken as recorded (#5612 item 72)", async () => {
    const d = db(),
      warnings: string[] = [];
    recordedBefore(d, { state: "unavailable", reason: "home_owner", previous: null });
    // The writer files the record's first key under one an earlier change holds: a key two changes share.
    let shared: string | undefined;
    const keys: string[] = [];
    const record = host(
      d,
      warnings,
      (input) => {
        keys.push(input.dedupeKey!);
        shared ??= input.dedupeKey;
        return Promise.resolve(
          recordGovernanceEvent(
            d,
            input.dedupeKey === shared ? { ...input, dedupeKey: "ithaca-shared" } : input,
          ),
        );
      },
      5,
    );
    recordedBefore(
      d,
      { state: "unavailable", reason: "home_mode", previous: "home_owner" },
      NOW - DAY + 1,
      "ithaca-shared",
    );
    record.observe(available);
    await eventually(() => changes(d).length >= 3, "the end kept under a fresh key");
    record.close();
    expect(changes(d), "GOOGLE_AVAILABILITY_CONFLICTING_KEY_CHANGE_KEPT").toEqual([
      server({ state: "unavailable", reason: "home_owner", previous: null }),
      server({ state: "unavailable", reason: "home_mode", previous: "home_owner" }),
      server({ state: "available", reason: null, previous: "home_mode" }),
    ]);
    expect(
      { attempts: keys.length, fresh: new Set(keys).size },
      "GOOGLE_AVAILABILITY_CONFLICT_RETRIED_UNDER_A_FRESH_KEY",
    ).toEqual({ attempts: 2, fresh: 2 });
    expect(warnings, "GOOGLE_AVAILABILITY_CONFLICT_WARNS_ONCE").toEqual([
      expect.stringContaining(`Google availability (available) ${REFUSED_WRITE_WARN}`),
    ]);
  });

  test("a conflict on the head keeps every change queued behind it in the order seen (#5612 item 83)", async () => {
    const d = db(),
      warnings: string[] = [];
    let record: ReturnType<typeof host> | undefined;
    try {
      recordedBefore(d, { state: "unavailable", reason: "home_owner", previous: null });
      recordedBefore(
        d,
        { state: "unavailable", reason: "home_mode", previous: "home_owner" },
        NOW - DAY + 1,
        "ithaca-shared",
      );
      // The writer files the record's first key under the one the last change holds: the head conflicts.
      let shared: string | undefined;
      record = host(
        d,
        warnings,
        (input) => {
          shared ??= input.dedupeKey;
          return Promise.resolve(
            recordGovernanceEvent(
              d,
              input.dedupeKey === shared ? { ...input, dedupeKey: "ithaca-shared" } : input,
            ),
          );
        },
        5,
      );
      // Two more changes queue behind the head before its conflict settles.
      record.observe(available);
      record.observe(unavailable("home_owner"));
      record.observe(unavailable("token_missing"));
      await eventually(() => changes(d).length >= 5, "the three changes kept");
      record.close();
      expect(changes(d), "GOOGLE_AVAILABILITY_CONFLICT_KEEPS_THE_QUEUE_IN_ORDER").toEqual([
        server({ state: "unavailable", reason: "home_owner", previous: null }),
        server({ state: "unavailable", reason: "home_mode", previous: "home_owner" }),
        server({ state: "available", reason: null, previous: "home_mode" }),
        server({ state: "unavailable", reason: "home_owner", previous: null }),
        server({ state: "unavailable", reason: "token_missing", previous: "home_owner" }),
      ]);
    } finally {
      record?.close();
      d.close();
    }
  });

  test("a change the writer refuses stays queued with one WARN, and is kept before the next change, in order (#5612 item 67)", async () => {
    const d = db(),
      warnings: string[] = [];
    let refuse = true;
    const record = host(d, warnings, (input) =>
      refuse ? refused() : Promise.resolve(recordGovernanceEvent(d, input)),
    );
    record.observe(unavailable("home_mode"));
    await settle();
    expect(warnings, "GOOGLE_AVAILABILITY_REFUSED_WRITE_WARNS").toEqual([
      expect.stringContaining(`Google availability (home_mode) ${REFUSED_WRITE_WARN}`),
    ]);
    // The next change retries the refused one first; each event keeps the change it left.
    refuse = false;
    record.observe(unavailable("token_missing"));
    await eventually(() => changes(d).length >= 2, "both changes kept");
    expect(changes(d), "GOOGLE_AVAILABILITY_REFUSED_CHANGE_KEPT_IN_ORDER").toEqual([
      server({ state: "unavailable", reason: "home_mode", previous: null }),
      server({ state: "unavailable", reason: "token_missing", previous: "home_mode" }),
    ]);
    expect(warnings, "GOOGLE_AVAILABILITY_ONE_WARN_PER_REFUSED_CHANGE").toHaveLength(1);
    record.close();
  });

  test("a refused change is retried on the record's own timer without a further change, stamped when it was seen (#5612 item 67)", async () => {
    const d = db(),
      warnings: string[] = [];
    let refusals = 2,
      clock = NOW;
    // The clock moves between attempts: each retry runs later than the change was seen.
    const record = host(
      d,
      warnings,
      (input) => {
        clock += 1000;
        return refusals-- > 0 ? refused() : Promise.resolve(recordGovernanceEvent(d, input));
      },
      5,
      () => clock,
    );
    record.observe(unavailable("home_owner"));
    await eventually(() => changes(d).length >= 1, "the retried change kept");
    expect(changes(d), "GOOGLE_AVAILABILITY_RETRIED_WITHOUT_A_FURTHER_CHANGE").toEqual([
      server({ state: "unavailable", reason: "home_owner", previous: null }),
    ]);
    expect(
      queryGovernanceEvents(d, { kinds: ["google_availability"], limit: 1 })[0]!.at,
      "GOOGLE_AVAILABILITY_STAMPED_WHEN_SEEN",
    ).toBe(NOW);
    expect(warnings, "GOOGLE_AVAILABILITY_ONE_WARN_FOR_TWO_REFUSALS").toEqual([
      expect.stringContaining(`Google availability (home_owner) ${REFUSED_WRITE_WARN}`),
    ]);
    record.close();
  });

  test("a change the writer keeps refusing is tried again after a wait that doubles at each refusal, up to five minutes (#5612 item 83)", async () => {
    const d = db(),
      warnings: string[] = [];
    const MINUTE = 60_000;
    let timers: ReturnType<typeof heldRetryTimers> | undefined;
    let record: ReturnType<typeof host> | undefined;
    try {
      timers = heldRetryTimers(MINUTE);
      let attempts = 0;
      record = host(
        d,
        warnings,
        () => {
          attempts++;
          return refused();
        },
        MINUTE,
      );
      record.observe(unavailable("home_mode"));
      await settle();
      // Each wait passes at once on the held clock, and the writer refuses again.
      for (let i = 0; i < 5; i++) {
        timers.fire();
        await settle();
      }
      record.close();
      expect(
        { attempts, waits: timers.waits },
        "GOOGLE_AVAILABILITY_RETRY_WAIT_DOUBLES_UP_TO_FIVE_MINUTES",
      ).toEqual({ attempts: 6, waits: [1, 2, 4, 5, 5, 5].map((minutes) => minutes * MINUTE) });
    } finally {
      // The record first, so its held timer is cleared through the spy; then the clock and the database.
      record?.close();
      timers?.restore();
      d.close();
    }
  });

  test("the record runs one write at a time, head first, and a refused head holds every later change behind it (#5612 item 67)", async () => {
    const d = db(),
      warnings: string[] = [];
    const writes: { payload: Record<string, unknown>; settle: (commit: boolean) => void }[] = [];
    let running = 0,
      most = 0;
    const record = host(
      d,
      warnings,
      (input) =>
        new Promise((resolve, reject) => {
          most = Math.max(most, ++running);
          writes.push({
            payload: input.payload,
            settle: (commit) => {
              running--;
              if (commit) resolve(recordGovernanceEvent(d, input));
              else reject(new GovernanceEventError("the writer is busy"));
            },
          });
        }),
    );
    record.observe(unavailable("home_mode"));
    record.observe(available);
    record.observe(unavailable("home_owner"));
    expect(writes.length, "GOOGLE_AVAILABILITY_ONE_WRITE_AT_A_TIME").toBe(1);
    writes[0]!.settle(false);
    await settle();
    expect(writes.length, "GOOGLE_AVAILABILITY_REFUSED_HEAD_HOLDS_THE_QUEUE").toBe(1);
    // An observation that changes nothing still retries the head.
    record.observe(unavailable("home_owner"));
    for (let i = 1; i <= 3; i++) {
      expect(writes.length, `GOOGLE_AVAILABILITY_NEXT_WRITE_STARTS_AFTER_THE_LAST: ${i}`).toBe(
        i + 1,
      );
      writes[i]!.settle(true);
      await settle();
    }
    expect(
      { most, payloads: writes.map((write) => write.payload) },
      "GOOGLE_AVAILABILITY_WRITES_IN_ORDER",
    ).toEqual({
      most: 1,
      payloads: [
        { state: "unavailable", reason: "home_mode", previous: null },
        { state: "unavailable", reason: "home_mode", previous: null },
        { state: "available", reason: null, previous: "home_mode" },
        { state: "unavailable", reason: "home_owner", previous: null },
      ],
    });
    expect(
      changes(d).map((change) => change.payload),
      "GOOGLE_AVAILABILITY_QUEUE_COMMITTED",
    ).toEqual(writes.slice(1).map((write) => write.payload));
    record.close();
  });

  test("a retried change whose first write committed is kept once (#5612 item 67)", async () => {
    const d = db(),
      warnings: string[] = [];
    let attempts = 0,
      clock = NOW;
    const record = host(
      d,
      warnings,
      (input) => {
        // Each attempt runs later than the last: a retry is the same event only with the same stamp.
        clock += 1000;
        const stored = recordGovernanceEvent(d, input);
        // The first write commits, and its answer is lost.
        return ++attempts === 1
          ? Promise.reject(new GovernanceEventError("the answer was lost"))
          : Promise.resolve(stored);
      },
      5,
      () => clock,
    );
    record.observe(unavailable("home_moved"));
    await eventually(() => attempts >= 2, "the retry");
    // Long past the next retry's wait: the retry that answered the same event ended the tries.
    await Bun.sleep(50);
    expect(
      {
        attempts,
        changes: changes(d),
        at: queryGovernanceEvents(d, { kinds: ["google_availability"], limit: 10 }).map(
          (e) => e.at,
        ),
      },
      "GOOGLE_AVAILABILITY_RETRY_NEVER_DUPLICATES",
    ).toEqual({
      attempts: 2,
      changes: [server({ state: "unavailable", reason: "home_moved", previous: null })],
      at: [NOW],
    });
    record.close();
  });

  test("a closed record drops what is queued with a WARN naming it, disarms its retry, and never writes again (#5612 item 80)", async () => {
    const d = db(),
      warnings: string[] = [];
    // The record's retry timers, told apart by their wait: each one armed and neither fired nor cleared yet.
    const RETRY_MS = 4_321;
    const armed = new Set<unknown>();
    const setTimer = globalThis.setTimeout,
      clearTimer = globalThis.clearTimeout;
    const set = spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      ms?: number,
    ) => {
      const handle: unknown = setTimer(() => {
        armed.delete(handle);
        run();
      }, ms);
      if (ms === RETRY_MS) armed.add(handle);
      return handle;
    }) as unknown as typeof setTimeout);
    const clear = spyOn(globalThis, "clearTimeout").mockImplementation(((handle: unknown) => {
      armed.delete(handle);
      clearTimer(handle as Parameters<typeof clearTimeout>[0]);
    }) as unknown as typeof clearTimeout);
    try {
      let attempts = 0;
      const record = host(
        d,
        warnings,
        () => {
          attempts++;
          return refused();
        },
        RETRY_MS,
      );
      record.observe(unavailable("home_mode"));
      record.observe(available);
      await settle();
      expect(armed.size, "GOOGLE_AVAILABILITY_REFUSAL_ARMS_A_RETRY_CONTROL").toBe(1);
      record.close();
      expect(armed.size, "GOOGLE_AVAILABILITY_CLOSE_DISARMS_THE_RETRY").toBe(0);
      record.observe(unavailable("home_owner"));
      await Bun.sleep(50);
      expect({ attempts, changes: changes(d) }, "GOOGLE_AVAILABILITY_CLOSED_RECORD_STOPS").toEqual({
        attempts: 1,
        changes: [],
      });
      // What the close dropped is named once, in the order it was seen; nothing after the close is.
      expect(warnings, "GOOGLE_AVAILABILITY_CLOSE_WARNS_WHAT_IT_DROPS").toEqual([
        expect.stringContaining(`Google availability (home_mode) ${REFUSED_WRITE_WARN}`),
        expect.stringContaining(
          "2 Google availability changes were not kept as governance events when the record stopped (home_mode, available)",
        ),
      ]);
    } finally {
      set.mockRestore();
      clear.mockRestore();
    }
  });

  test("a write the writer refuses only after the record closed arms no retry, and is named (#5612 item 83)", async () => {
    const d = db(),
      warnings: string[] = [];
    const MINUTE = 60_000;
    let timers: ReturnType<typeof heldRetryTimers> | undefined;
    let record: ReturnType<typeof host> | undefined;
    try {
      timers = heldRetryTimers(MINUTE);
      let refuse: ((error: Error) => void) | undefined;
      let attempts = 0;
      record = host(
        d,
        warnings,
        () => {
          attempts++;
          return new Promise((_, reject) => (refuse = reject));
        },
        MINUTE,
      );
      record.observe(unavailable("home_mode"));
      // The record stops while its write is with the writer, which refuses it afterwards.
      record.close();
      refuse!(new GovernanceEventError("the writer is closed"));
      await settle();
      expect(
        { armed: timers.armed(), attempts },
        "GOOGLE_AVAILABILITY_REFUSAL_AFTER_CLOSE_ARMS_NOTHING",
      ).toEqual({ armed: 0, attempts: 1 });
      expect(warnings, "GOOGLE_AVAILABILITY_REFUSAL_AFTER_CLOSE_NAMED").toEqual([
        expect.stringContaining(
          "1 Google availability change was not kept as a governance event when the record stopped (home_mode); " +
            "the first was being written and may still be kept",
        ),
        expect.stringContaining(`Google availability (home_mode) ${REFUSED_WRITE_WARN}`),
      ]);
    } finally {
      record?.close();
      timers?.restore();
      d.close();
    }
  });

  test("the newest availability event outlives the unbound retention as the baseline a restart compares with; an older one does not (#5612 item 67)", async () => {
    const d = db(),
      warnings: string[] = [];
    const old = NOW - UNBOUND_GOVERNANCE_RETENTION_MS - DAY;
    const unbound = {
      actor: "server" as const,
      sessionId: null,
      turnId: null,
      model: null,
      profile: null,
    };
    recordGovernanceEvent(d, {
      ...unbound,
      kind: "google_availability",
      payload: { state: "unavailable", reason: "home_moved", previous: null },
      at: old - DAY,
    });
    recordGovernanceEvent(d, {
      ...unbound,
      kind: "google_availability",
      payload: { state: "unavailable", reason: "home_mode", previous: "home_moved" },
      at: old,
    });
    // A later unbound event prunes what the retention has passed.
    recordGovernanceEvent(d, event("budget_block", { sessionId: null, turnId: "turn-refused" }));
    expect(changes(d), "GOOGLE_AVAILABILITY_BASELINE_SURVIVES_THE_PRUNE").toEqual([
      server({ state: "unavailable", reason: "home_mode", previous: "home_moved" }),
    ]);
    // A restart that finds the refusal unchanged records nothing; one that finds it repaired records its end.
    let record = host(d, warnings);
    record.observe(unavailable("home_mode"));
    await settle();
    record.close();
    record = host(d, warnings);
    record.observe(available);
    await eventually(
      () => changes(d).some((change) => change.payload.state === "available"),
      "the refusal's end kept",
    );
    // The end is the newest baseline now: the expired one it replaces goes with its insert (#5612 item 73).
    expect(changes(d), "GOOGLE_AVAILABILITY_RESTART_JUDGED_AGAINST_THE_KEPT_BASELINE").toEqual([
      server({ state: "available", reason: null, previous: "home_mode" }),
    ]);
    expect(warnings, "GOOGLE_AVAILABILITY_BASELINE_NO_WARNING_CONTROL").toEqual([]);
    record.close();
  });

  test("an availability event that replaces an expired baseline prunes it in its own insert, and the baseline kept is the newest by id, not by time (#5612 items 73 and 75)", () => {
    const d = db();
    const old = NOW - UNBOUND_GOVERNANCE_RETENTION_MS - DAY;
    recordedBefore(d, { state: "unavailable", reason: "home_moved", previous: null }, old);
    // The newest by id carries the older stamp: a clock that stepped back between two changes.
    recordedBefore(
      d,
      { state: "unavailable", reason: "home_mode", previous: "home_moved" },
      old - DAY,
    );
    recordGovernanceEvent(d, event("budget_block", { sessionId: null, turnId: "turn-refused" }));
    expect(changes(d), "GOOGLE_AVAILABILITY_BASELINE_IS_THE_NEWEST_BY_ID").toEqual([
      server({ state: "unavailable", reason: "home_mode", previous: "home_moved" }),
    ]);
    // The change that replaces it is the only one left once its own insert commits.
    recordedBefore(d, { state: "available", reason: null, previous: "home_mode" }, NOW);
    expect(changes(d), "GOOGLE_AVAILABILITY_REPLACED_BASELINE_PRUNED_WITH_THE_INSERT").toEqual([
      server({ state: "available", reason: null, previous: "home_mode" }),
    ]);
    // A change inside the retention keeps the one before it.
    recordedBefore(d, { state: "unavailable", reason: "home_owner", previous: null }, NOW + DAY);
    expect(
      changes(d).map((change) => change.payload.state),
      "GOOGLE_AVAILABILITY_RECENT_PREDECESSOR_KEPT",
    ).toEqual(["available", "unavailable"]);
  });

  test("a restart compares with the newest availability event by id, though the clock stepped back when it was kept (#5612 item 83)", async () => {
    const d = db(),
      warnings: string[] = [];
    let record: ReturnType<typeof host> | undefined;
    try {
      recordedBefore(d, { state: "unavailable", reason: "home_moved", previous: null }, NOW);
      // The end is kept after the begin, under a clock that stepped back a day: the newest by id, not by time.
      recordedBefore(d, { state: "available", reason: null, previous: "home_moved" }, NOW - DAY);
      record = host(d, warnings);
      // The home is as the end left it: nothing to keep.
      record.observe(available);
      await settle();
      record.close();
      expect(changes(d), "GOOGLE_AVAILABILITY_RESTART_BASELINE_IS_THE_NEWEST_BY_ID").toEqual([
        server({ state: "unavailable", reason: "home_moved", previous: null }),
        server({ state: "available", reason: null, previous: "home_moved" }),
      ]);
    } finally {
      record?.close();
      d.close();
    }
  });

  test("a last change that cannot be read is a WARN, and a refusal that begins is still kept", () => {
    const d = db(),
      broken = db(),
      warnings: string[] = [];
    broken.close();
    const record = createGoogleAvailabilityRecord({
      db: broken,
      record: (input) => Promise.resolve(recordGovernanceEvent(d, input)),
      report: (body) => warnings.push(body),
    });
    record.observe(unavailable("home_owner"));
    expect(warnings, "GOOGLE_AVAILABILITY_UNREADABLE_LAST_WARNS").toEqual([
      expect.stringContaining("could not be read"),
    ]);
    expect(changes(d), "GOOGLE_AVAILABILITY_BEGINNING_KEPT_WITHOUT_THE_LAST").toEqual([
      server({ state: "unavailable", reason: "home_owner", previous: null }),
    ]);
  });

  test("a change that may end a refusal waits while the last change cannot be read, is judged against it once a later change reads it, and WARNs once each way (#5612 item 74)", async () => {
    const d = db(),
      warnings: string[] = [];
    recordedBefore(d, { state: "unavailable", reason: "home_owner", previous: null });
    const { reads, connection } = flakyReads(d);
    const record = createGoogleAvailabilityRecord({
      db: connection,
      record: (input) => Promise.resolve(recordGovernanceEvent(d, input)),
      report: (body) => warnings.push(body),
      now: () => NOW,
      retryMs: 60_000,
    });
    // The home is repaired while the record cannot read what it last kept: whether this ends a refusal is unknown.
    record.observe(available);
    // Another refusal begins behind it, and waits with it.
    record.observe(unavailable("home_mode"));
    await settle();
    expect(
      { changes: changes(d).length, reads: reads.attempts },
      "GOOGLE_AVAILABILITY_UNJUDGED_END_WAITS_AND_EACH_CHANGE_READS_AGAIN",
    ).toEqual({ changes: 1, reads: 2 });
    reads.failing = false;
    record.observe(unavailable("home_mode"));
    await settle();
    record.close();
    expect(changes(d), "GOOGLE_AVAILABILITY_END_JUDGED_ONCE_THE_LAST_IS_READ").toEqual([
      server({ state: "unavailable", reason: "home_owner", previous: null }),
      server({ state: "available", reason: null, previous: "home_owner" }),
      server({ state: "unavailable", reason: "home_mode", previous: null }),
    ]);
    expect(warnings, "GOOGLE_AVAILABILITY_UNKNOWN_BASELINE_WARNS_ONCE_EACH_WAY").toEqual([
      expect.stringContaining(UNKNOWN_BASELINE_WARN),
      expect.stringContaining(KNOWN_BASELINE_WARN),
    ]);
  });

  test("a waiting change the last one read shows unchanged is dropped, the changes behind it keep their order, and the record's own timer reads again without a further change (#5612 item 74)", async () => {
    const d = db(),
      warnings: string[] = [];
    // The last change kept ended the refusal: Google was available.
    recordedBefore(d, { state: "available", reason: null, previous: "home_mode" });
    const { reads, connection } = flakyReads(d);
    const record = createGoogleAvailabilityRecord({
      db: connection,
      record: (input) => Promise.resolve(recordGovernanceEvent(d, input)),
      report: (body) => warnings.push(body),
      now: () => NOW,
      retryMs: 5,
    });
    record.observe(unavailable("token_missing"));
    record.observe(unavailable("home_moved"));
    await settle();
    expect(changes(d).length, "GOOGLE_AVAILABILITY_CHANGES_WAIT_BEHIND_AN_UNJUDGED_ONE").toBe(1);
    // No further change: the record's retry reads the last change again on its own.
    reads.failing = false;
    await eventually(() => changes(d).length >= 2, "the waiting changes judged");
    record.close();
    expect(changes(d), "GOOGLE_AVAILABILITY_UNCHANGED_WAITING_CHANGE_DROPPED").toEqual([
      server({ state: "available", reason: null, previous: "home_mode" }),
      server({ state: "unavailable", reason: "home_moved", previous: null }),
    ]);
    expect(warnings, "GOOGLE_AVAILABILITY_TIMER_READ_WARNS_ONCE_EACH_WAY").toEqual([
      expect.stringContaining(UNKNOWN_BASELINE_WARN),
      expect.stringContaining(KNOWN_BASELINE_WARN),
    ]);
  });

  test("a refusal that begins while the last change cannot be read is recorded at once, at the cost of repeating a begin kept before the start (#5612 item 74)", async () => {
    const d = db(),
      warnings: string[] = [];
    recordedBefore(d, { state: "unavailable", reason: "home_owner", previous: null });
    const { reads, connection } = flakyReads(d);
    // The begin's first write is refused, as at a start whose writer is not ready: the baseline stays unknown until it commits.
    let attempts = 0;
    const record = createGoogleAvailabilityRecord({
      db: connection,
      record: (input) =>
        ++attempts === 1 ? refused() : Promise.resolve(recordGovernanceEvent(d, input)),
      report: (body) => warnings.push(body),
      now: () => NOW,
      retryMs: 5,
    });
    record.observe(unavailable("home_owner"));
    await eventually(() => changes(d).length >= 2, "the begin kept on its retry");
    // What the record commits is its baseline: the end that follows needs no read.
    record.observe(available);
    await settle();
    record.close();
    expect(
      { changes: changes(d), reads: reads.attempts },
      "GOOGLE_AVAILABILITY_BEGIN_KEPT_WITHOUT_THE_LAST",
    ).toEqual({
      changes: [
        server({ state: "unavailable", reason: "home_owner", previous: null }),
        server({ state: "unavailable", reason: "home_owner", previous: null }),
        server({ state: "available", reason: null, previous: "home_owner" }),
      ],
      // Read again at the begin's retry (#5612 item 74): still unreadable, so it is written as handed out.
      reads: 2,
    });
    // The baseline is known once the begin commits, never when its write is handed out.
    expect(warnings, "GOOGLE_AVAILABILITY_COMMIT_ENDS_THE_UNKNOWN_BASELINE").toEqual([
      expect.stringContaining(UNKNOWN_BASELINE_WARN),
      expect.stringContaining(`Google availability (home_owner) ${REFUSED_WRITE_WARN}`),
      expect.stringContaining(KNOWN_BASELINE_WARN),
    ]);
  });

  test("a begin handed out while the last change could not be read is judged again once the read recovers, though its write is still refused (#5612 item 74)", async () => {
    const d = db(),
      warnings: string[] = [];
    recordedBefore(d, { state: "unavailable", reason: "home_owner", previous: null });
    const { reads, connection } = flakyReads(d);
    let attempts = 0;
    const record = createGoogleAvailabilityRecord({
      db: connection,
      record: (input) =>
        ++attempts === 1 ? refused() : Promise.resolve(recordGovernanceEvent(d, input)),
      report: (body) => warnings.push(body),
      now: () => NOW,
      retryMs: 5,
    });
    record.observe(unavailable("home_owner"));
    await settle();
    // The read recovers before the refused begin's retry: the baseline already records that begin.
    reads.failing = false;
    await eventually(() => reads.attempts >= 2, "the baseline read again at the retry");
    await settle();
    record.observe(available);
    await eventually(() => changes(d).length >= 2, "the end recorded");
    record.close();
    expect(
      { changes: changes(d), attempts },
      "GOOGLE_AVAILABILITY_HANDED_OUT_BEGIN_JUDGED_ON_RECOVERY",
    ).toEqual({
      changes: [
        server({ state: "unavailable", reason: "home_owner", previous: null }),
        server({ state: "available", reason: null, previous: "home_owner" }),
      ],
      attempts: 2,
    });
  });

  test("a begin handed out while the last change could not be read keeps its event once the read recovers to another change (#5612 item 83)", async () => {
    const d = db(),
      warnings: string[] = [];
    let record: ReturnType<typeof host> | undefined;
    try {
      recordedBefore(d, { state: "unavailable", reason: "home_owner", previous: null });
      const { reads, connection } = flakyReads(d);
      const handed: unknown[] = [];
      // The writer refuses until the read recovers: the write after that is one the recovered baseline judged.
      record = createGoogleAvailabilityRecord({
        db: connection,
        record: (input) => {
          handed.push(input.payload);
          return reads.failing ? refused() : Promise.resolve(recordGovernanceEvent(d, input));
        },
        report: (body) => warnings.push(body),
        now: () => NOW,
        retryMs: 5,
      });
      // Another refusal begins while the last change cannot be read: written at once, without the one before it.
      record.observe(unavailable("home_mode"));
      await settle();
      // The read recovers before the refused begin's retry: the last change is another refusal.
      reads.failing = false;
      await eventually(() => changes(d).length >= 2, "the begin kept on its retry");
      record.close();
      const begin = { state: "unavailable", reason: "home_mode", previous: null };
      expect(
        {
          handed: [...new Set(handed.map((payload) => JSON.stringify(payload)))],
          changes: changes(d),
        },
        "GOOGLE_AVAILABILITY_HANDED_OUT_BEGIN_NEVER_REWRITTEN",
      ).toEqual({
        handed: [JSON.stringify(begin)],
        changes: [
          server({ state: "unavailable", reason: "home_owner", previous: null }),
          server(begin),
        ],
      });
    } finally {
      record?.close();
      d.close();
    }
  });

  test("a queue of exactly the documented 32 changes is kept whole: the cut starts past it (#5612 item 83)", async () => {
    const d = db(),
      warnings: string[] = [];
    let record: ReturnType<typeof host> | undefined;
    try {
      let refuse = true;
      record = host(d, warnings, (input) =>
        refuse ? refused() : Promise.resolve(recordGovernanceEvent(d, input)),
      );
      record.observe(unavailable("home_mode"));
      await settle();
      // 31 changes behind the refused head: 32 queued.
      for (let i = 1; i < 32; i++)
        record.observe(i % 2 === 1 ? unavailable("token_missing") : unavailable("home_owner"));
      await settle();
      refuse = false;
      // An observation that changes nothing retries the head; the rest follow in order.
      record.observe(unavailable("token_missing"));
      await eventually(() => changes(d).length >= 32, "every queued change written");
      await settle();
      record.close();
      expect(
        { kept: changes(d).length, warnings },
        "GOOGLE_AVAILABILITY_QUEUE_OF_32_KEPT_WHOLE",
      ).toEqual({
        kept: 32,
        warnings: [
          expect.stringContaining(`Google availability (home_mode) ${REFUSED_WRITE_WARN}`),
        ],
      });
    } finally {
      record?.close();
      d.close();
    }
  });

  test("a queue past its limit keeps the refused head and the newest change, collapses those between into one change from the head to the newest, and WARNs once (#5612 item 80)", async () => {
    const d = db(),
      warnings: string[] = [];
    let refuse = true;
    const record = host(d, warnings, (input) =>
      refuse ? refused() : Promise.resolve(recordGovernanceEvent(d, input)),
    );
    // The head, then alternating changes until one more than the limit are queued: the first cut.
    record.observe(unavailable("home_mode"));
    await settle();
    for (let i = 1; i <= QUEUE_LIMIT; i++)
      record.observe(i % 2 === 1 ? unavailable("token_missing") : unavailable("home_owner"));
    await settle();
    // As many again behind the collapsed change: a second cut, which WARNs no more.
    for (let i = 1; i < QUEUE_LIMIT; i++)
      record.observe(
        i % 2 === 1 ? unavailable("home_barrier_lapsed") : unavailable("token_missing"),
      );
    await settle();
    refuse = false;
    // A further observation retries the head; the rest follow in order.
    record.observe(unavailable("home_barrier_lapsed"));
    await eventually(() => changes(d).length >= 2, "the kept changes written");
    await settle();
    record.close();
    expect(changes(d), "GOOGLE_AVAILABILITY_CUT_KEEPS_HEAD_AND_NEWEST").toEqual([
      server({ state: "unavailable", reason: "home_mode", previous: null }),
      server({ state: "unavailable", reason: "home_barrier_lapsed", previous: "home_mode" }),
    ]);
    expect(warnings, "GOOGLE_AVAILABILITY_CUT_WARNS_ONCE").toEqual([
      expect.stringContaining(`Google availability (home_mode) ${REFUSED_WRITE_WARN}`),
      expect.stringContaining(
        "More than 32 Google availability changes wait behind one that could not be kept",
      ),
    ]);
  });

  test("a queue cut whose newest change leaves Google as the head does keeps the head alone (#5612 item 80)", async () => {
    const d = db(),
      warnings: string[] = [];
    let refuse = true;
    const record = host(d, warnings, (input) =>
      refuse ? refused() : Promise.resolve(recordGovernanceEvent(d, input)),
    );
    record.observe(unavailable("home_mode"));
    // An even count past the head ends on the head's own reason, as the push that cuts.
    for (let i = 1; i <= QUEUE_LIMIT; i++)
      record.observe(i % 2 === 1 ? available : unavailable("home_mode"));
    await settle();
    refuse = false;
    record.observe(unavailable("home_mode"));
    await eventually(() => changes(d).length >= 1, "the head written");
    await settle();
    record.close();
    expect(changes(d), "GOOGLE_AVAILABILITY_CUT_TO_THE_HEAD_ALONE").toEqual([
      server({ state: "unavailable", reason: "home_mode", previous: null }),
    ]);
    // The cut runs while the head's refusal is still settling: its WARN comes first.
    expect(warnings, "GOOGLE_AVAILABILITY_CUT_TO_THE_HEAD_ALONE_WARNS").toEqual([
      expect.stringContaining(
        "More than 32 Google availability changes wait behind one that could not be kept as a governance event (home_mode): " +
          "the 31 between it and the newest (home_mode) are collapsed",
      ),
      expect.stringContaining(`Google availability (home_mode) ${REFUSED_WRITE_WARN}`),
    ]);
  });

  test("the payload names a home reason it enters or leaves, and an available state has no reason", () => {
    const spec = GOVERNANCE_EVENT_SCHEMAS.google_availability.payload;
    for (const [payload, valid] of [
      [{ state: "unavailable", reason: "home_moved", previous: null }, true],
      [{ state: "unavailable", reason: "token_missing", previous: "home_mode" }, true],
      [{ state: "available", reason: null, previous: "home_mode" }, true],
      [{ state: "available", reason: null, previous: null }, false],
      [{ state: "unavailable", reason: "token_missing", previous: null }, false],
      [{ state: "available", reason: "home_moved", previous: "home_mode" }, false],
      [{ state: "unavailable", reason: null, previous: "home_mode" }, false],
      [{ state: "unavailable", reason: "home_moved", previous: "token_missing" }, false],
      [{ state: "unavailable", reason: "Home Moved", previous: null }, false],
      // #5612 item 69: each name is at most 64 characters.
      [{ state: "unavailable", reason: `home_${"x".repeat(59)}`, previous: null }, true],
      [{ state: "unavailable", reason: `home_${"x".repeat(60)}`, previous: null }, false],
      [{ state: "unavailable", reason: "token_missing", previous: `home_${"x".repeat(59)}` }, true],
      [
        { state: "unavailable", reason: "token_missing", previous: `home_${"x".repeat(60)}` },
        false,
      ],
    ] as const)
      expect(
        { payload, valid: spec.safeParse(payload).success },
        `GOOGLE_AVAILABILITY_PAYLOAD_RULES: ${payload.state}/${payload.reason}/${payload.previous}`,
      ).toEqual({ payload, valid });
    // The record retries a refused write until it commits: every change it can queue is one the schema takes.
    const homes = GOOGLE_HOME_REASONS.filter((reason) => reason !== "home_unset");
    const refusedPayloads = homes.flatMap((home) => [
      { state: "unavailable", reason: home, previous: null },
      { state: "available", reason: null, previous: home },
      ...GOOGLE_UNAVAILABLE_REASONS.map((reason) => ({
        state: "unavailable",
        reason,
        previous: home,
      })),
    ]);
    expect(
      refusedPayloads.filter((payload) => !spec.safeParse(payload).success),
      "GOOGLE_AVAILABILITY_EVERY_QUEUED_CHANGE_VALIDATES",
    ).toEqual([]);
  });

  test("every event the record itself hands its writer validates and names the change it left: each home reason, a judged wait and a cut (#5612 item 75)", async () => {
    const d = db(),
      warnings: string[] = [];
    const spec = GOVERNANCE_EVENT_SCHEMAS.google_availability.payload;
    const handed: unknown[] = [];
    let refuse = false;
    recordedBefore(d, { state: "unavailable", reason: "home_owner", previous: null });
    const { reads, connection } = flakyReads(d);
    const record = createGoogleAvailabilityRecord({
      db: connection,
      record: (input) => {
        handed.push(input.payload);
        return refuse ? refused() : Promise.resolve(recordGovernanceEvent(d, input));
      },
      report: (body) => warnings.push(body),
      now: () => NOW,
      retryMs: 60_000,
    });
    // A change that waits for the last one to be read, then judged once it is: the end of that refusal.
    record.observe(unavailable("token_missing"));
    reads.failing = false;
    // Every home reason entered from Google available, left for every reason, and ended.
    for (const home of GOOGLE_HOME_REASONS.filter((reason) => reason !== "home_unset")) {
      record.observe(unavailable(home));
      for (const reason of GOOGLE_UNAVAILABLE_REASONS) {
        record.observe(unavailable(reason));
        record.observe(unavailable(home));
        await settle();
      }
      record.observe(available);
      await settle();
    }
    // A refused head with more changes queued behind it than the limit: a cut.
    refuse = true;
    record.observe(unavailable("home_mode"));
    await settle();
    for (let i = 1; i <= QUEUE_LIMIT; i++)
      record.observe(i % 2 === 1 ? unavailable("token_missing") : unavailable("home_owner"));
    await settle();
    refuse = false;
    record.observe(unavailable("home_owner"));
    const all = () =>
      queryGovernanceEvents(d, { kinds: ["google_availability"], limit: 10_000 }).map(
        (change) => change.payload as GovernanceEventPayload<"google_availability">,
      );
    await eventually(() => all().at(-1)?.reason === "home_owner", "the cut's changes written");
    record.close();
    expect(
      handed.filter((payload) => !spec.safeParse(payload).success),
      "GOOGLE_AVAILABILITY_RECORD_HANDS_ONLY_VALID_EVENTS",
    ).toEqual([]);
    const kept = all();
    const homeOf = (payload: GovernanceEventPayload<"google_availability"> | undefined) =>
      payload?.state === "unavailable" &&
      payload.reason?.startsWith("home_") &&
      payload.reason !== "home_unset"
        ? payload.reason
        : null;
    expect(
      kept.filter((payload, i) => payload.previous !== homeOf(kept[i - 1])),
      "GOOGLE_AVAILABILITY_RECORD_PREVIOUS_IS_THE_CHANGE_LEFT",
    ).toEqual([]);
    expect(kept.length, "GOOGLE_AVAILABILITY_RECORD_DRIVE_CONTROL").toBeGreaterThan(400);
    expect(warnings, "GOOGLE_AVAILABILITY_RECORD_DRIVE_WARNINGS").toEqual([
      expect.stringContaining(UNKNOWN_BASELINE_WARN),
      expect.stringContaining(KNOWN_BASELINE_WARN),
      expect.stringContaining(`Google availability (home_mode) ${REFUSED_WRITE_WARN}`),
      expect.stringContaining(
        "More than 32 Google availability changes wait behind one that could not be kept",
      ),
    ]);
  });
});

test("egress_denial accepts optional taintReason only when reason is taint_allowlist (#5709)", () => {
  const schema = GOVERNANCE_EVENT_SCHEMAS.egress_denial.payload;
  // Historical record without taintReason still validates.
  expect(
    schema.safeParse({
      host: "sirens.example",
      port: 443,
      method: "GET",
      reason: "taint_allowlist",
      bytes: 0,
    }).success,
  ).toBe(true);
  for (const taintReason of [
    "taint_not_allowed",
    "taint_not_approved",
    "network_approval_expired",
    "network_approval_unconfirmed",
  ]) {
    expect(
      schema.safeParse({
        host: "sirens.example",
        port: 443,
        method: "GET",
        reason: "taint_allowlist",
        taintReason,
        bytes: 0,
      }).success,
      `EGRESS_DENIAL_SCHEMA_${taintReason}`,
    ).toBe(true);
  }
  for (const reason of ["denied_host", "not_allowlisted", "byte_cap"] as const) {
    expect(
      schema.safeParse({
        host: "sirens.example",
        port: 443,
        method: "GET",
        reason,
        taintReason: "taint_not_allowed",
        bytes: 0,
      }).success,
      `EGRESS_DENIAL_SCHEMA_REJECTS_TAINT_REASON_ON_${reason}`,
    ).toBe(false);
  }
});
