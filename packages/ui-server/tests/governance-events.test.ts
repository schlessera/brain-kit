import { describe, expect, test } from "bun:test";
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
    const again = recordGovernanceEvent(
      d,
      event("budget_warning", { dedupeKey: "sess-ithaca:day:usd", at: NOW + 1 }),
    );
    expect(again).toEqual({ id: first.id, recorded: false });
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
    expect(queryGovernanceEvents(d, { limit: 10 }).map((e) => e.turnId)).toEqual([
      "turn-ithaca",
      "turn-recent",
      "turn-ithaca",
    ]);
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
  /** A host's record over `d`, committing as the host's writer does once it commits, its clock at `NOW`. */
  function host(
    d: Database,
    warnings: string[],
    record = (input: GovernanceEventInput) => Promise.resolve(recordGovernanceEvent(d, input)),
    retryMs = 60_000,
  ) {
    return createGoogleAvailabilityRecord({
      db: d,
      record,
      report: (body) => warnings.push(body),
      now: () => NOW,
      retryMs,
    });
  }
  /** Lets the record's settled writes run their continuations. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  /** Waits, at most a watchdog's bound, for `condition`; the labelled assertion after it says what was missed. */
  const eventually = (condition: () => boolean, what: string) =>
    until(condition, what).catch(() => {});
  const refused = () => Promise.reject(new GovernanceEventError("the writer is closed"));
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
    let refusals = 2;
    const record = host(
      d,
      warnings,
      (input) => (refusals-- > 0 ? refused() : Promise.resolve(recordGovernanceEvent(d, input))),
      5,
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
    let attempts = 0;
    const record = host(
      d,
      warnings,
      (input) => {
        const stored = recordGovernanceEvent(d, input);
        // The first write commits, and its answer is lost.
        return ++attempts === 1
          ? Promise.reject(new GovernanceEventError("the answer was lost"))
          : Promise.resolve(stored);
      },
      5,
    );
    record.observe(unavailable("home_moved"));
    await eventually(() => attempts >= 2, "the retry");
    await settle();
    expect({ attempts, changes: changes(d) }, "GOOGLE_AVAILABILITY_RETRY_NEVER_DUPLICATES").toEqual(
      {
        attempts: 2,
        changes: [server({ state: "unavailable", reason: "home_moved", previous: null })],
      },
    );
    record.close();
  });

  test("a closed record drops what is queued and never writes again", async () => {
    const d = db(),
      warnings: string[] = [];
    let attempts = 0;
    const record = host(
      d,
      warnings,
      (input) => (++attempts === 1 ? refused() : Promise.resolve(recordGovernanceEvent(d, input))),
      5,
    );
    record.observe(unavailable("home_mode"));
    await settle();
    record.close();
    record.observe(available);
    await Bun.sleep(50);
    expect({ attempts, changes: changes(d) }, "GOOGLE_AVAILABILITY_CLOSED_RECORD_STOPS").toEqual({
      attempts: 1,
      changes: [],
    });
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
    await eventually(() => changes(d).length >= 2, "the refusal's end kept");
    expect(changes(d), "GOOGLE_AVAILABILITY_RESTART_JUDGED_AGAINST_THE_KEPT_BASELINE").toEqual([
      server({ state: "unavailable", reason: "home_mode", previous: "home_moved" }),
      server({ state: "available", reason: null, previous: "home_mode" }),
    ]);
    expect(warnings, "GOOGLE_AVAILABILITY_BASELINE_NO_WARNING_CONTROL").toEqual([]);
    record.close();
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
});
