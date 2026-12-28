/**
 * Settings › Google (#4218): the owner's read of the section, the endpoint
 * check, the policy edits through the existing review, and the voice
 * training confirmation Settings gives. Through the real routes, a real
 * governance file, the real policy writer, the real confirmation store and
 * the loopback MCP fixture from packages/common/tests/support. The host's
 * credential is a double that records whether anything asked it for a token:
 * nothing here reaches Google, and the test preload refuses non-loopback
 * network. Keyless and offline.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { Hono } from "hono";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import type {
  GoogleEndpointCheckRead,
  GooglePolicyProposalRead,
  GoogleSettingsRead,
} from "@schlessera/brain-ui-sdk/protocol";
import { GOOGLE_CLASS_MODES } from "@schlessera/brain-ui-sdk/tool-contracts";
import { parseGovernancePolicy } from "@schlessera/brain-common/internal/governance-policy";
import { GOOGLE_MCP_ENDPOINTS } from "@schlessera/brain-common/internal/google-mcp";
import { calendarCatalog } from "./fixtures/google-host-fixture.js";
import { fakeMcp, fixture, type Listed, type Step } from "../../common/tests/support/google-mcp.js";
import type { AppEnv } from "../src/app-env.js";
import { createUiDb } from "../src/db/client.js";
import { createPolicyProposals } from "../src/brain/policy-proposal.js";
import type { OwnerPolicyJournal } from "../src/brain/owner-policy-reviews.js";
import { runCli } from "../../core/tests/cli-harness.js";
import { connectGoogleOAuth } from "../../core/src/lib/google/oauth.js";
import { createGoogleTokenReader } from "@schlessera/brain-common/internal/google-token";
import { googleWorkerMasks } from "../src/google/home.js";
import {
  GOOGLE_TEST_KEY,
  googleTokenFetch,
  seedGoogleToken,
} from "./fixtures/google-host-fixture.js";
import { createGoogleCredential, type GoogleAvailabilityStatus } from "../src/google/credential.js";
import {
  createGoogleEndpointCheck,
  createGooglePolicyEdits,
  editGooglePolicy,
  GoogleSettingsError,
  type GooglePolicyEdits,
} from "../src/google/settings.js";
import { createGoogleToolsHost } from "../src/google/host.js";
import { GOOGLE_DISCONNECT_MANUAL_STEP } from "../src/google/disconnect.js";
import { createGoogleTrainingConfirmations } from "../src/google/training-confirmations.js";
import { googleVoiceConfirmed } from "../src/google/training.js";
import { TRAINING_CONFIRMED } from "./fixtures/google-host-fixture.js";
import { createGoogleSettingsRoutes } from "../src/routes/google-settings.js";
import { until } from "../../../tests/helpers/until";
import { createGoogleTrainingConfirmationRoutes } from "../src/routes/google-training-confirmations.js";

const ODYSSEUS = "odysseus@example.com";
const READ = "https://www.googleapis.com/auth/gmail.readonly";
const WRITE = "https://www.googleapis.com/auth/gmail.modify";
const LONG_EMAIL = "https://www.googleapis.com/auth/userinfo.email";
const NOW = Date.parse("2026-07-12T18:02:00.000Z");
const BRAIN = "brain-ithaca";
const POLICY = `---
schema_version: 1
# The household's mail stays with Odysseus.
google:
  enabled: true
  account: odysseus@Example.COM
  services: [gmail]
  modes:
    read: allow
    reversible: ask
    irreversible: ask
  operations:
    gmail.trash: deny
  gmail:
    send_to: [self, "*@example.com"]
    hidden_labels: [Label_7]
# Providers stay with the household.
providers: []
---
Odysseus decides what leaves Ithaca.
`;

const cleanups: Array<() => void | Promise<void>> = [];
let brain: string;
let path: string;
beforeEach(() => {
  mkdirSync(resolve("tmp"), { recursive: true });
  brain = mkdtempSync(resolve("tmp/google-settings-"));
  mkdirSync(join(brain, "context/policies"), { recursive: true });
  path = join(brain, "context/policies/governance.md");
  writeFileSync(path, POLICY);
});
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  rmSync(brain, { recursive: true, force: true });
});
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const AVAILABLE: GoogleAvailabilityStatus = {
  state: "available",
  reason: null,
  detail: null,
  home: { path: "/ithaca/google", check: "ok" },
  token: { present: true, opens: true },
  account: { email: ODYSSEUS, subject: "ithaca-1" },
  scopes: [READ, "openid", LONG_EMAIL, WRITE],
  writeScope: true,
  connectedAt: "2026-07-06T07:30:00.000Z",
  revoked: false,
  revocation: null,
  disconnect: null,
};
const RESTRICTED: Partial<GoogleAvailabilityStatus> = {
  state: "unavailable",
  reason: "revoked",
  detail: "Google refused to refresh the connected account's access.",
  revoked: true,
  revocation: { cause: "refresh_refused", at: "2026-07-11T09:14:00.000Z", kept: true },
};

/**
 * The host's credential, as a double that counts every token it is asked for.
 * `hold` makes the next status reads wait until the test releases them.
 */
function credential(initial: Partial<GoogleAvailabilityStatus> = {}) {
  let current: GoogleAvailabilityStatus = { ...AVAILABLE, ...initial };
  const asked = { status: [] as (string | undefined)[], tokens: 0, invalid: 0 };
  let held: Promise<void> | null = null,
    token: Promise<void> | null = null;
  return {
    asked,
    set(next: Partial<GoogleAvailabilityStatus>) {
      current = { ...AVAILABLE, ...next };
    },
    hold() {
      const gate = Promise.withResolvers<void>();
      held = gate.promise;
      return () => {
        held = null;
        gate.resolve();
      };
    },
    status: async (expected?: string) => {
      asked.status.push(expected);
      if (held) await held;
      return structuredClone(current);
    },
    /** The next tokens wait until the test releases them. */
    holdToken() {
      const gate = Promise.withResolvers<void>();
      token = gate.promise;
      return () => {
        token = null;
        gate.resolve();
      };
    },
    accessToken: async () => {
      asked.tokens++;
      if (token) await token;
      return "loom";
    },
    onInvalidToken: async () => {
      asked.invalid++;
      return false;
    },
  };
}

/** The loopback MCP fixture; every request it saw stays in `requests`. */
function mcp(list: Step[] = []) {
  const fake = fakeMcp({ list });
  cleanups.push(() => fake.stop());
  return fake;
}

/** The real policy writer, with a journal that admits a write only inside a begun user window. */
function writer(cred: ReturnType<typeof credential>) {
  const db = createUiDb(":memory:");
  cleanups.push(() => db.close());
  const active = new Set<string>(),
    windows: string[] = [];
  const journal: OwnerPolicyJournal = {
    async begin(turnId, metadata) {
      expect(metadata.actor).toBe("user");
      active.add(turnId);
      windows.push(turnId);
    },
    async finish(turnId) {
      active.delete(turnId);
    },
  };
  const proposals = createPolicyProposals({
    root: brain,
    db,
    lock: createKeyedLock(),
    observeUserPolicy: (turnId, write) => {
      if (!active.has(turnId))
        throw new Error("approved policy write requires an active complete observation window");
      write();
    },
    recordEvent: () => undefined,
  });
  const edits = createGooglePolicyEdits({
    credential: cred,
    root: brain,
    proposals,
    journal,
    authorized: () => true,
  });
  cleanups.push(() => edits.close());
  return { edits, windows };
}

/**
 * The settings routes behind a principal the test switches; `owner` is the
 * Google owner. The endpoint check runs under a real tools host's admission,
 * whose disconnect fence a test raises with `tools.fence()`.
 */
function settings(
  options: {
    credential?: ReturnType<typeof credential>;
    fake?: ReturnType<typeof mcp>;
    authorized?: (id: string) => boolean;
    edits?: Pick<GooglePolicyEdits, "propose" | "decide">;
    shutdown?: AbortSignal;
  } = {},
) {
  const cred = options.credential ?? credential();
  const fake = options.fake ?? mcp();
  const tools = createGoogleToolsHost({
    training: TRAINING_CONFIRMED,
    credential: cred,
    principal: () => "owner",
    untrusted: async () => {},
    fetch: fake.fetch,
    fenceDrainMs: 2_000,
  });
  cleanups.push(() => tools.close?.());
  const endpoints = createGoogleEndpointCheck({
    credential: cred,
    admission: tools,
    ...(options.shutdown ? { shutdown: options.shutdown } : {}),
    fetch: fake.fetch,
    now: () => NOW,
    timeoutMs: 5_000,
  });
  // A check a read started by itself (#6014) settles before the tools host and the fake stop: none outlives its test.
  cleanups.push(() => until(() => !endpoints.checking(), "the endpoint check to settle"));
  const written = writer(cred);
  const edits = options.edits ?? written.edits;
  const windows = written.windows;
  let principal: { id: string } | null = { id: "odysseus" };
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    if (principal) c.set("principal", principal as never);
    await next();
  });
  app.route(
    "/api",
    createGoogleSettingsRoutes({
      brainPath: brain,
      credential: cred,
      endpoints,
      edits,
      voiceProviders: () => ["gemini-live", "ithaca-voice", "gpt-live"],
      authorized: options.authorized ?? ((id) => id === "odysseus"),
    }),
  );
  const post = (url: string, body: unknown, type = "application/json") =>
    app.request(url, {
      method: "POST",
      headers: { "content-type": type },
      body: JSON.stringify(body),
    });
  return {
    app,
    cred,
    fake,
    tools,
    windows,
    post,
    /** The host's endpoint check behind the routes: whether a check runs, without a read that could start one. */
    endpoints,
    as(id: string | null) {
      principal = id === null ? null : { id };
    },
    read: async () =>
      (await (await app.request("/api/google/status")).json()) as GoogleSettingsRead,
    check: () => post("/api/google/endpoints/check", {}),
  };
}

/** The actual encrypted file and token session, with only the OAuth endpoint replaced. */
function liveCredential(onLoad: (phase: "initial" | "retry") => void = () => {}) {
  const home = mkdtempSync(resolve("tmp/ithaca-google-"));
  const layout = { brainPath: brain, workerMounts: [], tempAreas: [] };
  const masks = googleWorkerMasks(home, layout, { hold: true });
  cleanups.push(() => {
    masks.close();
    rmSync(home, { recursive: true, force: true });
  });
  const reader = createGoogleTokenReader();
  let phase: "initial" | "retry" | undefined;
  let refreshes = 0;
  const real = createGoogleCredential({
    env: { home, tokenKey: () => GOOGLE_TEST_KEY, ledgerPath: undefined },
    layout,
    masks,
    tokenReader: {
      forget: reader.forget,
      async read(...args) {
        const answer = await reader.read(...args);
        if (phase) onLoad(phase);
        return answer;
      },
    },
    fetch: async () => {
      refreshes++;
      return googleTokenFetch();
    },
  });
  const cred = Object.assign(credential(), {
    status: real.status.bind(real),
    accessToken: (...args: Parameters<typeof real.accessToken>) => {
      phase = "initial";
      return real.accessToken(...args);
    },
    onInvalidToken: (...args: Parameters<typeof real.onInvalidToken>) => {
      phase = "retry";
      return real.onInvalidToken(...args);
    },
  });
  return { home, cred, refreshes: () => refreshes };
}

describe("Google policy switches (#6015)", () => {
  const change = (s: ReturnType<typeof settings>, enabled: boolean, baseHash: string | null) =>
    s.post("/api/google/policy", { edit: { enabled }, baseHash });
  const decision = (p: GooglePolicyProposalRead) =>
    `/api/google/policy/${p.turn_id}/${p.request_id}`;

  test("a real token proposes the identity and strictest Gmail defaults, written only after approval", async () => {
    rmSync(path);
    const live = liveCredential();
    await seedGoogleToken(live.home, undefined, "penelope@example.com");
    const s = settings({ credential: live.cred });
    const answer = await change(s, true, null);
    expect(answer.status, "GOOGLE_ENABLE_PROPOSAL").toBe(200);
    const p = (await answer.json()) as GooglePolicyProposalRead;
    expect(p.review.state).toBe("pending");
    expect(p.review.frontmatterDiff, "GOOGLE_ENABLE_VERIFIED_ADDRESS").toContain(
      "penelope@example.com",
    );
    expect(p.review.rationale).not.toContain("@");
    expect([existsSync(path), s.windows], "GOOGLE_ENABLE_WAITS").toEqual([false, []]);
    expect((await (await s.post(decision(p), { approve: true })).json()).state).toBe("updated");
    const result = await runCli(brain, ["policy", "check", "--json"]);
    expect(result.code, result.stderr).toBe(0);
    const checked = JSON.parse(result.stdout);
    expect(checked.status).toBe("valid");
    expect(checked.effective.google, "GOOGLE_ENABLE_DENIES_ALL").toMatchObject({
      enabled: true,
      account: "penelope@example.com",
      services: ["gmail"],
      modes: { read: "deny", reversible: "deny", irreversible: "deny" },
      gmail: { send_to: [] },
      standalone: { reversible: "deny" },
    });
    expect(live.refreshes()).toBe(0);
    expect(s.fake.requests).toHaveLength(0);
  });

  test("the account cannot come from the request or an unavailable or malformed identity", async () => {
    rmSync(path);
    const s = settings();
    for (const edit of [
      { enabled: true, account: "penelope@example.com" },
      { enabled: "true" },
      { enabled: true, services: ["calendar"] },
    ]) {
      expect(
        (await s.post("/api/google/policy", { edit, baseHash: null })).status,
        "GOOGLE_ENABLE_NO_FREE_TEXT",
      ).toBe(400);
    }
    for (const account of [
      RESTRICTED,
      { account: null },
      { account: { email: "Odysseus", subject: null } },
    ]) {
      s.cred.set(account);
      const refused = await change(s, true, null);
      expect(refused.status, "GOOGLE_ENABLE_REQUIRES_CONNECTION").toBe(409);
      expect(await refused.json()).toMatchObject({ code: "google_unavailable" });
    }
    expect(existsSync(path)).toBe(false);
  });

  test("enabling a disabled policy drops prior admissions but preserves limits, privacy and other keys", async () => {
    const prior = POLICY.replace("enabled: true", "enabled: false")
      .replace("odysseus@Example.COM", "telemachus@example.com")
      .replace("gmail.trash: deny", "gmail.modify: allow")
      .replace(
        "  gmail:",
        "  standalone: { reversible: allow }\n  limits: { items_per_call: 2 }\n  gmail:\n    max_recipients: 3",
      );
    writeFileSync(path, prior);
    const s = settings();
    const response = await change(s, true, sha(prior));
    expect(response.status, "GOOGLE_ENABLE_EXISTING_PROPOSAL").toBe(200);
    const p = (await response.json()) as GooglePolicyProposalRead;
    expect(readFileSync(path, "utf8")).toBe(prior);
    expect((await (await s.post(decision(p), { approve: true })).json()).state).toBe("updated");
    const written = readFileSync(path, "utf8");
    const google = parseGovernancePolicy(Buffer.from(written)).effective.google;
    expect(google.operations, "GOOGLE_ENABLE_NO_OLD_OVERRIDES").toEqual({});
    expect(google, "GOOGLE_ENABLE_RESET_AUTHORITY").toMatchObject({
      account: ODYSSEUS,
      enabled: true,
      services: ["gmail"],
      modes: { read: "deny", reversible: "deny", irreversible: "deny" },
      gmail: { send_to: [], max_recipients: 3, hidden_labels: ["Label_7"] },
      standalone: { reversible: "deny" },
      limits: { items_per_call: 2 },
    });
    expect(written).toContain("# Providers stay with the household.");
  });

  test("an enable request cannot reset an active policy", async () => {
    const s = settings();
    expect((await change(s, true, sha(POLICY))).status, "GOOGLE_ENABLE_NO_RESET_WHILE_ON").toBe(
      409,
    );
    expect(readFileSync(path, "utf8")).toBe(POLICY);
  });

  test("turning Google off reviews just enabled, even without a token, and honors decline", async () => {
    const s = settings({
      credential: credential({ state: "unavailable", reason: "token_missing", account: null }),
    });
    for (const approve of [false, true]) {
      const answer = await change(s, false, sha(POLICY));
      expect(answer.status, "GOOGLE_DISABLE_PROPOSAL").toBe(200);
      const p = (await answer.json()) as GooglePolicyProposalRead;
      expect(p.review.sections).toEqual(["google.enabled"]);
      expect(p.review.frontmatterDiff, "GOOGLE_DISABLE_DIFF").toContain("enabled: false");
      expect(readFileSync(path, "utf8"), "GOOGLE_DISABLE_WAITS").toBe(POLICY);
      const result = await s.post(decision(p), { approve });
      expect(result.status).toBe(200);
      if (!approve) expect(readFileSync(path, "utf8"), "GOOGLE_DISABLE_DECLINED").toBe(POLICY);
    }
    const before = parseGovernancePolicy(Buffer.from(POLICY)).effective.google;
    expect(parseGovernancePolicy(readFileSync(path)).effective.google).toEqual({
      ...before,
      enabled: false,
    });
    expect(s.cred.asked.status).toEqual([]);
  });
});

describe("Google Settings with the real token session (#6031)", () => {
  for (const lost of ["initial", "retry"] as const) {
    test(`losing authority during the ${lost} token load sends no further OAuth or MCP request`, async () => {
      let owner = true;
      const live = liveCredential((phase) => {
        if (phase === lost) owner = false;
      });
      await seedGoogleToken(live.home);
      const s = settings({
        credential: live.cred,
        fake: mcp([{ status: 401 }]),
        authorized: () => owner,
      });
      const result = await s.check();
      expect(owner).toBe(false);
      const sentBeforeLoss = lost === "initial" ? 0 : 1;
      expect(
        [live.refreshes(), s.fake.requests.length],
        "GOOGLE_NO_REQUEST_AFTER_OWNER_LOSS",
      ).toEqual([sentBeforeLoss, sentBeforeLoss]);
      expect(result.status).toBe(403);
    });
  }

  test("a real pending first connect exposes only the flag that offers Disconnect", async () => {
    const live = liveCredential();
    const s = settings({ credential: live.cred });
    const before = (await s.read()).account;
    expect(before.reason).toBe("token_missing");
    const client = join(live.home, "client.json");
    writeFileSync(client, JSON.stringify({ installed: { client_id: "ithaca-desktop" } }));
    await connectGoogleOAuth(
      { credentials: client, remote: true, write: false },
      {
        home: live.home,
        key: GOOGLE_TEST_KEY,
        address: ODYSSEUS,
        scopes: [READ],
        checkHome() {},
        deps: { stderr() {} },
      },
    );
    expect((await s.read()).account, "GOOGLE_FIRST_CONNECT_CAN_DISCONNECT").toEqual({
      ...before,
      pendingConnect: true,
    });
    expect(before.pendingConnect).toBe(false);
    expect(live.refreshes()).toBe(0);
  });
});

describe("the status read", () => {
  test("the Google owner only, private and never stored", async () => {
    const s = settings();
    const owner = await s.app.request("/api/google/status");
    expect(owner.status).toBe(200);
    expect(owner.headers.get("Cache-Control"), "GOOGLE_STATUS_NO_STORE").toBe("private, no-store");
    s.as("eurymachus");
    const other = await s.app.request("/api/google/status");
    expect(other.status, "GOOGLE_STATUS_OWNER_ONLY").toBe(403);
    expect(other.headers.get("Cache-Control")).toBe("private, no-store");
    expect(JSON.stringify(await other.json())).not.toContain(ODYSSEUS);
    s.as(null);
    expect((await s.app.request("/api/google/status")).status).toBe(401);
  });

  test("an owner whose authority lapses while the read runs learns nothing", async () => {
    let asked = 0;
    const s = settings({ authorized: () => asked++ === 0 });
    const answer = await s.app.request("/api/google/status");
    expect(answer.status, "GOOGLE_STATUS_AUTHORITY_REREAD").toBe(403);
    expect(JSON.stringify(await answer.json())).not.toContain(ODYSSEUS);
  });

  test("a kept disconnect reaches the account, naming the manual step only for a grant it could not revoke (#5599 part C, review F1)", async () => {
    const at = "2026-07-11T09:00:00.000Z";
    for (const [phase, cause, manualStep] of [
      ["ended", "revocation_failed", GOOGLE_DISCONNECT_MANUAL_STEP],
      ["started", "revocation_failed", GOOGLE_DISCONNECT_MANUAL_STEP],
      ["ended", "token_not_removed", null],
      ["ended", null, null],
      [null, "record_unreadable", null],
    ] as const) {
      const s = settings({
        credential: credential({
          state: "unavailable",
          reason: "disconnected",
          disconnect: { phase, cause, at },
        }),
      });
      expect(
        (await s.read()).account.disconnect,
        `GOOGLE_STATUS_DISCONNECT_MANUAL_STEP ${phase} ${cause}`,
      ).toEqual({ phase, cause, at, manualStep });
    }
    expect(GOOGLE_DISCONNECT_MANUAL_STEP, "GOOGLE_DISCONNECT_MANUAL_STEP_NAMES_THE_PAGE").toContain(
      "https://myaccount.google.com/connections",
    );
  });

  test("draws the account, its scopes against the policy, the endpoints, the policy and the voice binding, and never reaches Google", async () => {
    const s = settings();
    // The first read in this process owes the unchecked endpoint its check, which it starts and does not wait for
    // (#6014); the answer is what the host knew before it.
    const read = await s.read();
    expect(read.checking, "GOOGLE_STATUS_FIRST_READ_STARTS_CHECK").toBe(true);
    await until(() => !s.endpoints.checking(), "the check the first read started");
    const sent = {
      requests: s.fake.requests.length,
      tokens: s.cred.asked.tokens,
      invalid: s.cred.asked.invalid,
    };
    expect(sent, "the check lists the catalog once").toEqual({
      requests: 1,
      tokens: 1,
      invalid: 0,
    });
    // A read that sees no change sends Google nothing.
    expect((await s.read()).checking, "GOOGLE_STATUS_SAME_READ_STARTS_NOTHING").toBe(false);
    expect(
      {
        requests: s.fake.requests.length,
        tokens: s.cred.asked.tokens,
        invalid: s.cred.asked.invalid,
      },
      "GOOGLE_STATUS_NEVER_REACHES_GOOGLE",
    ).toEqual(sent);
    expect(read.account, "GOOGLE_STATUS_ACCOUNT").toEqual({
      pendingConnect: false,
      state: "available",
      reason: null,
      detail: null,
      email: ODYSSEUS,
      connectedAt: "2026-07-06T07:30:00.000Z",
      scopes: [
        { scope: READ, granted: true, needed: true },
        { scope: "openid", granted: true, needed: true },
        { scope: LONG_EMAIL, granted: true, needed: true },
        { scope: WRITE, granted: true, needed: true },
      ],
      write: true,
      policyWrites: true,
      revocation: null,
      disconnect: null,
    });
    expect(read.endpoints, "GOOGLE_STATUS_ENDPOINTS_UNCHECKED").toEqual([
      {
        service: "gmail",
        url: GOOGLE_MCP_ENDPOINTS.gmail,
        state: "unchecked",
        reason: null,
        missingTools: null,
        incompatibleTools: null,
        checkedAt: null,
      },
    ]);
    expect(read.policy, "GOOGLE_STATUS_POLICY").toMatchObject({
      path: "context/policies/governance.md",
      hash: sha(POLICY),
      valid: true,
      enabled: true,
      services: ["gmail"],
      modes: { read: "allow", reversible: "ask", irreversible: "ask" },
      sendTo: ["self", "*@example.com"],
      hiddenLabels: ["Label_7"],
    });
    expect(read.policy.operations.find((op) => op.id === "gmail.trash")).toEqual({
      id: "gmail.trash",
      base: "irreversible",
      override: "deny",
    });
    expect(read.policy.operations.find((op) => op.id === "gmail.search")).toEqual({
      id: "gmail.search",
      base: "read",
      override: null,
    });
    // The voice binding is the account the voice check looks up, and only the providers a confirmation can name.
    expect(read.voice, "GOOGLE_STATUS_VOICE").toEqual({
      account: ODYSSEUS,
      providers: ["gemini-live", "gpt-live"],
    });
    expect(
      [...new Set(s.cred.asked.status)],
      "the probe, the read's and the check's, is asked for the policy's account",
    ).toEqual([ODYSSEUS]);
  });

  test("a read-only grant under a policy that changes mail misses the write scope; a policy that changes nothing needs none", async () => {
    const s = settings({
      credential: credential({ scopes: [READ, "openid", "email"], writeScope: false }),
    });
    expect((await s.read()).account.scopes, "GOOGLE_STATUS_WRITE_MISSING").toEqual([
      { scope: READ, granted: true, needed: true },
      { scope: "openid", granted: true, needed: true },
      { scope: "email", granted: true, needed: true },
      { scope: WRITE, granted: false, needed: true },
    ]);
    writeFileSync(
      path,
      POLICY.replace(
        "reversible: ask\n    irreversible: ask",
        "reversible: deny\n    irreversible: deny",
      ).replace("    gmail.trash: deny\n", "    gmail.trash: deny\n    gmail.modify: deny\n"),
    );
    const s2 = settings();
    const account = (await s2.read()).account;
    expect(account.policyWrites, "GOOGLE_STATUS_POLICY_WRITES").toBe(false);
    expect(account.scopes!.find((scope) => scope.scope === WRITE)).toEqual({
      scope: WRITE,
      granted: true,
      needed: false,
    });
  });

  test("restricted after Google revoked access: the cause, and still nothing sent", async () => {
    const s = settings({ credential: credential(RESTRICTED) });
    const read = await s.read();
    expect(read.account.revocation, "GOOGLE_STATUS_RESTRICTED_CAUSE").toEqual({
      cause: "refresh_refused",
      at: "2026-07-11T09:14:00.000Z",
      kept: true,
    });
    expect(read.account.state).toBe("unavailable");
    expect(read.account.reason).toBe("revoked");
    expect(s.fake.requests).toHaveLength(0);
  });
});

describe("the endpoint check", () => {
  test("the Google owner only, strict JSON, and a refused caller sends Google nothing", async () => {
    const s = settings();
    s.as("eurymachus");
    expect((await s.check()).status, "GOOGLE_CHECK_OWNER_ONLY").toBe(403);
    s.as(null);
    expect((await s.check()).status).toBe(401);
    s.as("odysseus");
    expect(
      (await s.post("/api/google/endpoints/check", { service: "gmail" })).status,
      "GOOGLE_CHECK_STRICT",
    ).toBe(400);
    expect((await s.post("/api/google/endpoints/check", {}, "text/plain")).status).toBe(415);
    expect({ requests: s.fake.requests.length, tokens: s.cred.asked.tokens }).toEqual({
      requests: 0,
      tokens: 0,
    });
  });

  test("lists the catalog once and nothing else; the read then shows the answer", async () => {
    const s = settings();
    const answer = await s.check();
    expect(answer.status).toBe(200);
    expect(answer.headers.get("Cache-Control")).toBe("private, no-store");
    expect((await answer.json()) as GoogleEndpointCheckRead, "GOOGLE_CHECK_ANSWERED").toEqual({
      endpoints: [
        {
          service: "gmail",
          url: GOOGLE_MCP_ENDPOINTS.gmail,
          state: "answered",
          reason: null,
          missingTools: [],
          incompatibleTools: [],
          checkedAt: new Date(NOW).toISOString(),
        },
      ],
    });
    expect(
      s.fake.requests.map((request) => request.method),
      "GOOGLE_CHECK_ONLY_CATALOG",
    ).toEqual(["tools/list"]);
    expect(s.fake.calls, "no tool is called").toEqual([]);
    expect((await s.read()).endpoints[0]!.state).toBe("answered");
  });

  test("an endpoint that refuses, and one that gives no usable answer, are told apart by the host's own reason", async () => {
    const refused = settings({ fake: mcp([{ status: 403 }]) });
    expect(
      ((await (await refused.check()).json()) as GoogleEndpointCheckRead).endpoints[0],
      "GOOGLE_CHECK_REFUSED",
    ).toMatchObject({
      state: "refused",
      reason: "http_403",
      // A catalog it never listed says nothing about its tools (#5599 item 33, #5604 item 39).
      missingTools: null,
      incompatibleTools: null,
    });
    const down = settings({ fake: mcp([{ status: 503 }, { status: 503 }]) });
    expect(
      ((await (await down.check()).json()) as GoogleEndpointCheckRead).endpoints[0],
      "GOOGLE_CHECK_NOT_ANSWERED",
    ).toMatchObject({
      state: "not_answered",
      reason: "transient_http",
    });
    // Google's own words never reach the answer: only the host's reason code.
    const garbled = settings({
      fake: mcp([{ result: { error: "Penelope's loom refused the suitors" } }]),
    });
    const body = await (await garbled.check()).text();
    expect(body, "GOOGLE_CHECK_NO_GOOGLE_TEXT").not.toContain("Penelope");
    expect(JSON.parse(body).endpoints[0]).toMatchObject({
      state: "not_answered",
      reason: "catalog_shape",
    });
  });

  test("an answered catalog that dropped an allow-listed tool names it, in allow-list order (#5599 item 33)", async () => {
    // Google no longer lists get_draft, and send_message now requires an argument Brain never sends, so the
    // catalog reader drops it: both are gone from what Brain can call, though the endpoint answered.
    const tools = (structuredClone(fixture.tools) as Listed[])
      .filter((tool) => tool.name !== "get_draft")
      .map((tool) =>
        tool.name === "send_message"
          ? { ...tool, inputSchema: { ...tool.inputSchema, required: ["ithacaSeal"] } }
          : tool,
      );
    const fake = fakeMcp({ tools });
    cleanups.push(() => fake.stop());
    const s = settings({ fake });
    const answer = (await (await s.check()).json()) as GoogleEndpointCheckRead;
    expect(answer.endpoints[0], "GOOGLE_CHECK_NAMES_MISSING_TOOLS").toMatchObject({
      state: "answered",
      reason: null,
      missingTools: ["get_draft", "send_message"],
    });
    // Of those, the one Google still lists, whose input no longer takes what Brain sends (#5604 item 39).
    expect(answer.endpoints[0]!.incompatibleTools, "GOOGLE_CHECK_NAMES_INCOMPATIBLE_TOOLS").toEqual(
      ["send_message"],
    );
    expect(
      (await s.read()).endpoints[0]!.missingTools,
      "GOOGLE_STATUS_KEEPS_MISSING_TOOLS",
    ).toEqual(["get_draft", "send_message"]);
    expect(
      (await s.read()).endpoints[0]!.incompatibleTools,
      "GOOGLE_STATUS_KEEPS_INCOMPATIBLE_TOOLS",
    ).toEqual(["send_message"]);
    expect(
      s.fake.requests.map((request) => request.method),
      "still only the catalog",
    ).toEqual(["tools/list"]);
    // A catalog listing a tool twice gives Brain neither copy: it is missing too.
    const twice = fakeMcp({
      tools: [
        ...(structuredClone(fixture.tools) as Listed[]),
        structuredClone(fixture.tools[1]) as Listed,
      ],
    });
    cleanups.push(() => twice.stop());
    const again = settings({ fake: twice });
    const doubled = ((await (await again.check()).json()) as GoogleEndpointCheckRead).endpoints[0]!;
    expect(doubled.missingTools, "GOOGLE_CHECK_DUPLICATE_TOOL_MISSING").toEqual([
      fixture.tools[1]!.name,
    ]);
    // Listed, in a shape the host does not accept: it is the changed one, as `brain google status --catalog` says.
    expect(doubled.incompatibleTools, "GOOGLE_CHECK_DUPLICATE_TOOL_INCOMPATIBLE").toEqual([
      fixture.tools[1]!.name,
    ]);
  });

  test("the tools a catalog lacks keep allow-list order, which is not alphabetical (#5604 item 58)", async () => {
    // Google no longer lists get_draft, and now requires an argument Brain never sends on search_threads and
    // get_message. The allow-list names search_threads first, so a sorted list would read differently.
    const tools = (structuredClone(fixture.tools) as Listed[])
      .filter((tool) => tool.name !== "get_draft")
      .map((tool) =>
        tool.name === "search_threads" || tool.name === "get_message"
          ? { ...tool, inputSchema: { ...tool.inputSchema, required: ["ithacaSeal"] } }
          : tool,
      );
    expect(
      tools.map((tool) => tool.name).filter((name) => /^(search_threads|get_message)$/.test(name)),
      "both changed tools are listed",
    ).toHaveLength(2);
    const fake = fakeMcp({ tools });
    cleanups.push(() => fake.stop());
    const endpoint = ((await (await settings({ fake }).check()).json()) as GoogleEndpointCheckRead)
      .endpoints[0]!;
    expect(endpoint.missingTools, "GOOGLE_CHECK_MISSING_IN_ALLOW_LIST_ORDER").toEqual([
      "search_threads",
      "get_message",
      "get_draft",
    ]);
    expect(endpoint.incompatibleTools, "GOOGLE_CHECK_CHANGED_IN_ALLOW_LIST_ORDER").toEqual([
      "search_threads",
      "get_message",
    ]);
  });

  test("a live tool the allow-list does not name is not reported, and every allow-listed tool listed as Brain sends it is neither missing nor changed (#5604 item 39)", async () => {
    const tools = [
      ...(structuredClone(fixture.tools) as Listed[]),
      { name: "ithaca_weave_shroud", inputSchema: { type: "object", properties: {} } },
    ];
    const fake = fakeMcp({ tools });
    cleanups.push(() => fake.stop());
    const s = settings({ fake });
    const body = await (await s.check()).text();
    expect(JSON.parse(body).endpoints[0], "GOOGLE_CHECK_UNLISTED_NOT_REPORTED").toMatchObject({
      state: "answered",
      missingTools: [],
      incompatibleTools: [],
    });
    expect(body, "GOOGLE_CHECK_NAMES_NO_UNLISTED_TOOL").not.toContain("ithaca_weave_shroud");
    expect(Object.keys(JSON.parse(body).endpoints[0]), "no other field").not.toContain("unlisted");
  });

  test("a failing check after one that named missing tools clears them to null: a catalog it never listed says nothing about its tools (#5599 item 46)", async () => {
    // The same checker: the first list answers without get_draft, the second is refused.
    const fake = fakeMcp({
      tools: (structuredClone(fixture.tools) as Listed[]).filter(
        (tool) => tool.name !== "get_draft",
      ),
      list: [{}, { status: 403 }],
    });
    cleanups.push(() => fake.stop());
    const s = settings({ fake });
    expect(
      ((await (await s.check()).json()) as GoogleEndpointCheckRead).endpoints[0],
      "the first check names the missing tool",
    ).toMatchObject({ state: "answered", missingTools: ["get_draft"] });
    expect(
      ((await (await s.check()).json()) as GoogleEndpointCheckRead).endpoints[0],
      "GOOGLE_CHECK_FAILED_AFTER_ANSWER_CLEARS_MISSING_TOOLS",
    ).toMatchObject({
      state: "refused",
      reason: "http_403",
      missingTools: null,
      incompatibleTools: null,
    });
    expect(
      (await s.read()).endpoints[0],
      "GOOGLE_STATUS_FAILED_AFTER_ANSWER_CLEARS_MISSING_TOOLS",
    ).toMatchObject({ state: "refused", missingTools: null, incompatibleTools: null });
    expect(
      s.fake.requests.map((request) => request.method),
      "two catalog requests, one per check",
    ).toEqual(["tools/list", "tools/list"]);
  });

  test("while the credential is unavailable, nothing is sent and the check refuses with the reason", async () => {
    for (const status of [RESTRICTED, { state: "unavailable", reason: "disconnected" } as const]) {
      const s = settings({ credential: credential(status) });
      const answer = await s.check();
      expect(answer.status, "GOOGLE_CHECK_UNAVAILABLE_REFUSED").toBe(409);
      expect(await answer.json()).toMatchObject({
        code: "google_unavailable",
        reason: status.reason,
      });
      expect(
        { requests: s.fake.requests.length, tokens: s.cred.asked.tokens },
        "GOOGLE_CHECK_UNAVAILABLE_SENDS_NOTHING",
      ).toEqual({ requests: 0, tokens: 0 });
      expect((await s.read()).endpoints[0]!.state).toBe("unchecked");
    }
  });

  test("one check at a time: a second request while one runs joins it and gets its answer", async () => {
    const gate = Promise.withResolvers<void>();
    const s = settings({ fake: mcp([{ wait: gate.promise }]) });
    const first = s.check();
    await until(() => s.fake.active === 1);
    const second = s.check();
    expect((await s.read()).checking, "GOOGLE_CHECK_SHOWS_CHECKING").toBe(true);
    gate.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await b.json(), "GOOGLE_CHECK_JOINS_RUNNING").toEqual(await a.json());
    expect(
      s.fake.requests.map((request) => request.method),
      "GOOGLE_CHECK_ONE_AT_A_TIME",
    ).toEqual(["tools/list"]);
    expect((await s.read()).checking).toBe(false);
    // Once it settled, the next check runs again.
    await s.check();
    expect(s.fake.requests).toHaveLength(2);
  });

  test("a policy that names an endpoint twice gets one row and one request for it (review F4)", async () => {
    writeFileSync(path, POLICY.replace("services: [gmail]", "services: [gmail, gmail]"));
    const s = settings();
    // Checked first, so the read finds the endpoint answered and owes it no check of its own (#6014).
    const answer = (await (await s.check()).json()) as GoogleEndpointCheckRead;
    expect(answer.endpoints, "GOOGLE_CHECK_ONE_ROW_PER_ENDPOINT").toHaveLength(1);
    expect(
      s.fake.requests.map((request) => request.method),
      "GOOGLE_CHECK_ONE_REQUEST_PER_ENDPOINT",
    ).toEqual(["tools/list"]);
    expect(s.cred.asked.tokens).toBe(1);
    const read = await s.read();
    expect(read.policy.valid, "the duplicate is a valid policy").toBe(true);
    expect(read.endpoints, "GOOGLE_STATUS_ONE_ROW_PER_ENDPOINT").toHaveLength(1);
    expect(read.checking).toBe(false);
  });

  test("every answer is private and never stored, a refused media type included (review F9)", async () => {
    const s = settings();
    for (const url of [
      "/api/google/endpoints/check",
      "/api/google/policy",
      "/api/google/policy/settings-google-1/google-1",
    ]) {
      const answer = await s.post(url, {}, "text/plain");
      expect(answer.status).toBe(415);
      expect(answer.headers.get("Cache-Control"), `GOOGLE_SETTINGS_415_NO_STORE ${url}`).toBe(
        "private, no-store",
      );
    }
    expect(s.fake.requests).toHaveLength(0);
  });
});

describe("the endpoint check runs by itself after a change the owner's read sees (#6014)", () => {
  const OFF = POLICY.replace("  enabled: true\n", "  enabled: false\n");
  const methods = (s: ReturnType<typeof settings>) => s.fake.requests.map((r) => r.method);
  const settled = (s: ReturnType<typeof settings>) =>
    until(() => !s.endpoints.checking(), "the check the read started");

  test("a policy change that turns Gmail on: the next read checks it once, with no press", async () => {
    writeFileSync(path, OFF);
    const s = settings();
    const off = await s.read();
    expect(
      [off.endpoints, off.checking, methods(s)],
      "GOOGLE_AUTO_CHECK_NOTHING_WHILE_OFF",
    ).toEqual([[], false, []]);
    // The owner approves the incoming policy change that turns Gmail on: the policy in force changes.
    writeFileSync(path, POLICY);
    const on = await s.read();
    expect(on.checking, "GOOGLE_AUTO_CHECK_ON_ENABLE").toBe(true);
    expect(on.endpoints[0]!.state, "the answer is what the host knew before the check").toBe(
      "unchecked",
    );
    await settled(s);
    expect((await s.read()).endpoints[0]!.state, "GOOGLE_AUTO_CHECK_ANSWERED").toBe("answered");
    // Read again, as the screen does while it shows a check: no change, so nothing more.
    expect((await s.read()).checking, "GOOGLE_AUTO_CHECK_NOT_AGAIN").toBe(false);
    expect(methods(s), "GOOGLE_AUTO_CHECK_ONCE").toEqual(["tools/list"]);
  });

  test("a connect: once the account becomes available, the next read checks once", async () => {
    const s = settings({
      credential: credential({
        state: "unavailable",
        reason: "token_missing",
        detail: "No Google account is connected.",
        token: { present: false, opens: false },
        account: null,
        scopes: null,
        writeScope: null,
        connectedAt: null,
      }),
    });
    const before = await s.read();
    expect(
      [before.checking, methods(s), s.cred.asked.tokens],
      "GOOGLE_AUTO_CHECK_NOTHING_UNAVAILABLE",
    ).toEqual([false, [], 0]);
    // `brain google connect` completes from the host's shell.
    s.cred.set({});
    expect((await s.read()).checking, "GOOGLE_AUTO_CHECK_AFTER_CONNECT").toBe(true);
    await settled(s);
    expect((await s.read()).endpoints[0]!.state).toBe("answered");
    await s.read();
    expect(methods(s), "GOOGLE_AUTO_CHECK_ONCE_AFTER_CONNECT").toEqual(["tools/list"]);
  });

  test("an account that becomes available again is checked again, once: a reconnect may hold another grant", async () => {
    const s = settings();
    expect((await s.check()).status).toBe(200);
    s.cred.set({ state: "unavailable", reason: "disconnected", account: null, scopes: null });
    // The first read finds the endpoint checked already, and the account unavailable: nothing owed, nothing sent.
    expect((await s.read()).checking).toBe(false);
    s.cred.set({});
    expect((await s.read()).checking, "GOOGLE_AUTO_CHECK_AVAILABLE_AGAIN").toBe(true);
    await settled(s);
    await s.read();
    expect(methods(s), "GOOGLE_AUTO_CHECK_ONCE_PER_CHANGE").toEqual(["tools/list", "tools/list"]);
  });

  test("never while a check runs: a read during the owner's own check starts nothing, and owes nothing it covers", async () => {
    const gate = Promise.withResolvers<void>();
    const s = settings({ fake: mcp([{ wait: gate.promise }]) });
    const pressed = s.check();
    await until(() => s.fake.active === 1, "the pressed check on the wire");
    // The first read in this process sees an endpoint no run has answered yet; the running check lists it.
    expect((await s.read()).checking).toBe(true);
    expect((await s.read()).checking).toBe(true);
    gate.resolve();
    expect((await pressed).status).toBe(200);
    expect((await s.read()).checking, "GOOGLE_AUTO_CHECK_NOT_WHILE_RUNNING").toBe(false);
    expect(methods(s), "GOOGLE_AUTO_CHECK_PAID_BY_RUNNING").toEqual(["tools/list"]);
  });

  test("a check that refuses is not tried again until the next change: never in a loop", async () => {
    // A policy that names no account: the check refuses `account_missing` before it asks for anything.
    writeFileSync(path, POLICY.replace("  account: odysseus@Example.COM\n", ""));
    const s = settings();
    expect((await s.read()).checking, "GOOGLE_AUTO_CHECK_STARTS_THEN_REFUSES").toBe(true);
    await settled(s);
    const reads: boolean[] = [];
    for (let i = 0; i < 3; i++) reads.push((await s.read()).checking);
    expect(reads, "GOOGLE_AUTO_CHECK_NO_LOOP").toEqual([false, false, false]);
    expect({ requests: s.fake.requests.length, tokens: s.cred.asked.tokens }).toEqual({
      requests: 0,
      tokens: 0,
    });
  });

  test("only the Google owner's read starts one, under that owner's authority: lost before the request leaves, nothing is sent or kept", async () => {
    let owner = true;
    const s = settings({ authorized: (id) => owner && id === "odysseus" });
    s.as("eurymachus");
    expect((await s.app.request("/api/google/status")).status).toBe(403);
    s.as(null);
    expect((await s.app.request("/api/google/status")).status).toBe(401);
    expect(
      [s.endpoints.checking(), s.cred.asked.status.length],
      "GOOGLE_AUTO_CHECK_OWNER_ONLY",
    ).toEqual([false, 0]);
    s.as("odysseus");
    const release = s.cred.holdToken();
    expect((await s.read()).checking, "GOOGLE_AUTO_CHECK_UNDER_READER").toBe(true);
    await until(() => s.cred.asked.tokens > 0, "the started check's token");
    owner = false;
    release();
    await settled(s);
    expect(
      { tokens: s.cred.asked.tokens, requests: s.fake.requests.length },
      "GOOGLE_AUTO_CHECK_AUTHORITY_AT_SEND",
    ).toEqual({ tokens: 1, requests: 0 });
    owner = true;
    expect(
      (await s.read()).endpoints[0]!.state,
      "GOOGLE_AUTO_CHECK_LOST_AUTHORITY_KEEPS_NOTHING",
    ).toBe("unchecked");
  });
});

describe("the endpoint check behind the disconnect fence (review F2)", () => {
  /** A catalog whose first page waits on the wire and names a second page. */
  const paged = (wait: Promise<void>): Step[] => [
    { wait, result: { tools: [], nextCursor: "page-2" } },
    { result: { tools: [] } },
  ];

  test("a raised fence refuses a check before it asks for a token, though the credential is still available", async () => {
    // As after a disconnect whose kept record failed (`keepDisconnect()` answered `failed`): the fence stands, the
    // credential still answers available, and only the fence keeps Google closed.
    const s = settings();
    await s.tools.fence();
    const answer = await s.check();
    expect(
      { tokens: s.cred.asked.tokens, requests: s.fake.requests.length },
      "GOOGLE_CHECK_FENCED_SENDS_NOTHING",
    ).toEqual({ tokens: 0, requests: 0 });
    expect(answer.status, "GOOGLE_CHECK_FENCED_REFUSED").toBe(409);
    expect(await answer.json(), "GOOGLE_CHECK_FENCED_REFUSED").toMatchObject({
      code: "google_unavailable",
      reason: "disconnected",
    });
    expect((await s.read()).endpoints[0]!.state).toBe("unchecked");
  });

  test("a fence raised while a check runs aborts it: nothing more is asked for or sent, and nothing is kept", async () => {
    const gate = Promise.withResolvers<void>();
    const s = settings({ fake: mcp(paged(gate.promise)) });
    const pending = s.check();
    await until(() => s.fake.active === 1, "the first catalog page on the wire");
    const atFence = { tokens: s.cred.asked.tokens, requests: s.fake.requests.length };
    await s.tools.fence();
    gate.resolve();
    const answer = await pending;
    await s.fake.whenIdle();
    expect(
      { tokens: s.cred.asked.tokens, requests: s.fake.requests.length },
      "GOOGLE_CHECK_FENCE_ABORTS_IN_FLIGHT",
    ).toEqual(atFence);
    expect(answer.status, "GOOGLE_CHECK_FENCE_ABORTS_IN_FLIGHT").toBe(409);
    expect(await answer.json(), "GOOGLE_CHECK_FENCE_ABORTS_IN_FLIGHT").toMatchObject({
      code: "google_unavailable",
      reason: "disconnected",
    });
    expect(atFence, "only the request already on the wire").toEqual({ tokens: 1, requests: 1 });
    expect((await s.read()).endpoints[0]!.state, "GOOGLE_CHECK_FENCED_RECORDS_NOTHING").toBe(
      "unchecked",
    );
  });

  test("host shutdown aborts a running check, and a check asked for afterwards sends nothing", async () => {
    const gate = Promise.withResolvers<void>();
    const shutdown = new AbortController();
    const s = settings({ fake: mcp(paged(gate.promise)), shutdown: shutdown.signal });
    const pending = s.check();
    await until(() => s.fake.active === 1, "the first catalog page on the wire");
    const atShutdown = { tokens: s.cred.asked.tokens, requests: s.fake.requests.length };
    shutdown.abort(new Error("Server shutting down"));
    gate.resolve();
    const answer = await pending;
    await s.fake.whenIdle();
    expect(
      { tokens: s.cred.asked.tokens, requests: s.fake.requests.length },
      "GOOGLE_CHECK_SHUTDOWN_ABORTS",
    ).toEqual(atShutdown);
    expect(answer.status, "GOOGLE_CHECK_SHUTDOWN_ABORTS").toBe(409);
    expect(await answer.json(), "GOOGLE_CHECK_SHUTDOWN_ABORTS").toMatchObject({
      code: "google_unavailable",
      reason: "shutting_down",
    });
    const later = await s.check();
    expect(later.status, "GOOGLE_CHECK_AFTER_SHUTDOWN_SENDS_NOTHING").toBe(409);
    expect(
      { tokens: s.cred.asked.tokens, requests: s.fake.requests.length },
      "GOOGLE_CHECK_AFTER_SHUTDOWN_SENDS_NOTHING",
    ).toEqual(atShutdown);
  });
});

describe("authority is current at dispatch (review F3)", () => {
  test("an owner revoked while the check's body streams: the checker never runs", async () => {
    let owner = true,
      asked = 0;
    const s = settings({
      authorized: (id) => {
        asked++;
        return owner && id === "odysseus";
      },
    });
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const pending = s.app.request("/api/google/endpoints/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          body = controller;
        },
      }),
      duplex: "half",
    } as RequestInit);
    await until(() => asked > 0, "the owner check at entry");
    owner = false;
    body.enqueue(new TextEncoder().encode("{}"));
    body.close();
    const answer = await pending;
    expect(answer.status, "GOOGLE_CHECK_AUTHORITY_AFTER_BODY").toBe(403);
    expect(
      {
        status: s.cred.asked.status.length,
        tokens: s.cred.asked.tokens,
        requests: s.fake.requests.length,
      },
      "GOOGLE_CHECK_AUTHORITY_AFTER_BODY",
    ).toEqual({ status: 0, tokens: 0, requests: 0 });
  });

  test("an owner revoked while the check reads the credential: no token is asked for and nothing is sent", async () => {
    let owner = true;
    const s = settings({ authorized: (id) => owner && id === "odysseus" });
    const release = s.cred.hold();
    const pending = s.check();
    await until(() => s.cred.asked.status.length > 0, "the check's credential read");
    owner = false;
    release();
    const answer = await pending;
    expect(
      { tokens: s.cred.asked.tokens, requests: s.fake.requests.length },
      "GOOGLE_CHECK_AUTHORITY_AT_DISPATCH",
    ).toEqual({ tokens: 0, requests: 0 });
    expect(answer.status, "GOOGLE_CHECK_AUTHORITY_AT_DISPATCH").toBe(403);
    owner = true;
    expect((await s.read()).endpoints[0]!.state).toBe("unchecked");
  });

  test("an owner revoked while the request's token loads: the request never leaves", async () => {
    let owner = true;
    const s = settings({ authorized: (id) => owner && id === "odysseus" });
    const release = s.cred.holdToken();
    const pending = s.check();
    await until(() => s.cred.asked.tokens > 0, "the request's token");
    owner = false;
    release();
    const answer = await pending;
    expect(
      { tokens: s.cred.asked.tokens, requests: s.fake.requests.length },
      "GOOGLE_CHECK_AUTHORITY_AT_SEND",
    ).toEqual({ tokens: 1, requests: 0 });
    expect(answer.status, "GOOGLE_CHECK_AUTHORITY_AT_SEND").toBe(403);
    owner = true;
    expect((await s.read()).endpoints[0]!.state, "GOOGLE_CHECK_LOST_AUTHORITY_KEEPS_NOTHING").toBe(
      "unchecked",
    );
  });

  test("an owner revoked while a policy body streams proposes and decides nothing", async () => {
    const calls: string[] = [];
    let owner = true,
      asked = 0;
    const s = settings({
      authorized: (id) => {
        asked++;
        return owner && id === "odysseus";
      },
      edits: {
        propose: async () => {
          calls.push("propose");
          throw new Error("never proposed");
        },
        decide: async () => {
          calls.push("decide");
          throw new Error("never decided");
        },
      },
    });
    for (const [url, json, label] of [
      [
        "/api/google/policy",
        { edit: { send_to: [] }, baseHash: sha(POLICY) },
        "GOOGLE_POLICY_AUTHORITY_AFTER_BODY",
      ],
      [
        "/api/google/policy/settings-google-1/google-1",
        { approve: true },
        "GOOGLE_POLICY_DECIDE_AUTHORITY_AFTER_BODY",
      ],
    ] as const) {
      owner = true;
      asked = 0;
      let body!: ReadableStreamDefaultController<Uint8Array>;
      const pending = s.app.request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            body = controller;
          },
        }),
        duplex: "half",
      } as RequestInit);
      await until(() => asked > 0, "the owner check at entry");
      owner = false;
      body.enqueue(new TextEncoder().encode(JSON.stringify(json)));
      body.close();
      const answer = await pending;
      expect(calls, label).toEqual([]);
      expect(answer.status, label).toBe(403);
    }
    expect(readFileSync(path, "utf8")).toBe(POLICY);
  });
});

describe("policy edits", () => {
  test("each edit replaces exactly its key; every other byte, comment and key stays", () => {
    const modes = editGooglePolicy(POLICY, {
      modes: { read: "deny", reversible: "allow", irreversible: "ask" },
    });
    expect(modes.split("google:")[0]).toBe(POLICY.split("google:")[0]);
    expect(modes, "GOOGLE_EDIT_KEEPS_OTHER_KEYS").toContain(
      "# Providers stay with the household.\nproviders: []\n---\nOdysseus decides what leaves Ithaca.\n",
    );
    const parse = (text: string) => {
      const parsed = parseGovernancePolicy(Buffer.from(text));
      expect(parsed.ok).toBe(true);
      return parsed.effective.google;
    };
    expect(parse(modes).modes, "GOOGLE_EDIT_MODES").toEqual({
      read: "deny",
      reversible: "allow",
      irreversible: "ask",
    });
    expect(parse(modes).gmail.send_to).toEqual(["self", "*@example.com"]);
    const operations = parse(editGooglePolicy(POLICY, { operations: { "gmail.modify": "allow" } }));
    expect(operations.operations, "GOOGLE_EDIT_OPERATIONS").toEqual({ "gmail.modify": "allow" });
    expect(
      editGooglePolicy(POLICY, { operations: {} }),
      "an empty map removes the key",
    ).not.toContain("operations:");
    const sendTo = parse(editGooglePolicy(POLICY, { send_to: ["self", "penelope@example.com"] }));
    expect(sendTo.gmail, "GOOGLE_EDIT_SEND_TO").toMatchObject({
      send_to: ["self", "penelope@example.com"],
      hidden_labels: ["Label_7"],
    });
    const hidden = parse(editGooglePolicy(POLICY, { hidden_labels: [] }));
    expect(hidden.gmail, "GOOGLE_EDIT_HIDDEN_LABELS").toMatchObject({
      send_to: ["self", "*@example.com"],
      hidden_labels: [],
    });
    expect(
      () => editGooglePolicy(POLICY, { hidden_labels: ["Label_7"] }),
      "GOOGLE_EDIT_UNCHANGED",
    ).toThrow(GoogleSettingsError);
    // A policy with no google block gains one.
    expect(
      parse(editGooglePolicy("---\nschema_version: 1\n---\n", { send_to: ["self"] })).gmail.send_to,
    ).toEqual(["self"]);
  });

  test("an edit splices its block by its bytes: mixed line endings, comments and other blocks stay byte for byte (#5599 item 29)", () => {
    // CRLF lines, with a comment and another block's last line ending in a bare LF.
    const before =
      "---\r\nschema_version: 1\r\n# Written on Ithaca, copied on Scheria.\nbudgets:\r\n  turn: { warn_usd: 2, block_usd: 4 }\n";
    const block = "google:\r\n  enabled: true\r\n  services: [gmail]\r\n";
    const after =
      "# Providers stay with the household.\nproviders: []\r\n---\r\nOdysseus decides what leaves Ithaca.\n";
    const next = editGooglePolicy(before + block + after, { send_to: ["self"] });
    expect(next.slice(0, before.length), "POLICY_SPLICE_KEEPS_BYTES_BEFORE").toBe(before);
    expect(next.slice(next.length - after.length), "POLICY_SPLICE_KEEPS_BYTES_AFTER").toBe(after);
    // The new block ends its lines as the line it replaces did.
    const spliced = next.slice(before.length, next.length - after.length);
    expect(spliced.replaceAll("\r\n", ""), "POLICY_SPLICE_BLOCK_KEEPS_ITS_ENDING").not.toContain(
      "\n",
    );
    const parsed = parseGovernancePolicy(Buffer.from(next));
    expect(parsed.ok).toBe(true);
    expect(parsed.effective.google.gmail.send_to).toEqual(["self"]);
    // A block added to a policy without one goes before the closing delimiter, every other byte as it was.
    const bare = "---\nschema_version: 1\r\n# No Google yet.\n---\nBody.\r\n";
    const added = editGooglePolicy(bare, { send_to: ["self"] });
    expect(
      [
        added.startsWith("---\nschema_version: 1\r\n# No Google yet.\ngoogle:\n"),
        added.endsWith("\n---\nBody.\r\n"),
      ],
      "POLICY_SPLICE_ADDED_BLOCK_KEEPS_BYTES",
    ).toEqual([true, true]);
  });

  test("the route is the Google owner's, strict, and refuses what the policy schema refuses", async () => {
    const s = settings();
    const propose = (body: unknown) => s.post("/api/google/policy", body);
    const base = sha(POLICY);
    s.as("eurymachus");
    expect(
      (await propose({ edit: { send_to: [] }, baseHash: base })).status,
      "GOOGLE_POLICY_OWNER_ONLY",
    ).toBe(403);
    s.as("odysseus");
    for (const edit of [
      { send_to: [], hidden_labels: [] },
      { modes: { read: "ask", reversible: "ask", irreversible: "ask" } },
      { modes: { read: "allow", reversible: "ask" } },
      { operations: { "gmail.draft.send": "allow" } },
      { operations: { "gmail.unknown": "deny" } },
      { send_to: ["Penelope <penelope@example.com>"] },
      { invite: ["Penelope <penelope@example.com>"] },
      { invite: ["*@*"] },
      { invite: [], send_to: [] },
      { hidden_labels: ["Suitors"] },
      { limits: { items_per_call: 1 } },
    ])
      expect(
        (await propose({ edit, baseHash: base })).status,
        `GOOGLE_POLICY_STRICT ${JSON.stringify(edit)}`,
      ).toBe(400);
    expect((await propose({ edit: { send_to: [] }, baseHash: base, extra: 1 })).status).toBe(400);
    expect((await propose({ edit: { send_to: [] }, baseHash: "older" })).status).toBe(400);
    const stale = await propose({ edit: { send_to: [] }, baseHash: sha("older") });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "stale" });
    expect(readFileSync(path, "utf8")).toBe(POLICY);
  });

  test("calendar invitation policy changes require a separate owner review and preserve Gmail", async () => {
    const s = settings();
    const invite = ["telemachus@example.com", "*@ithaca.example"];
    const body = { edit: { invite }, baseHash: sha(POLICY) };
    s.as("eurymachus");
    expect((await s.post("/api/google/policy", body)).status).toBe(403);
    s.as("odysseus");
    const answer = await s.post("/api/google/policy", body);
    expect(answer.status, "CALENDAR_INVITE_PROPOSAL").toBe(200);
    const proposal = (await answer.json()) as GooglePolicyProposalRead;
    expect(proposal.review.state).toBe("pending");
    expect(proposal.review.frontmatterDiff).toContain(invite[0]!);
    expect(proposal.review.rationale).not.toContain("@");
    expect(readFileSync(path, "utf8"), "CALENDAR_REVIEW_BEFORE_WRITE").toBe(POLICY);
    const route = `/api/google/policy/${proposal.turn_id}/${proposal.request_id}`;
    s.as("eurymachus");
    expect((await s.post(route, { approve: true })).status).toBe(403);
    expect(readFileSync(path, "utf8")).toBe(POLICY);
    s.as("odysseus");
    expect((await (await s.post(route, { approve: true })).json()).state).toBe("updated");
    expect((await s.read()).policy).toMatchObject({ invite, sendTo: ["self", "*@example.com"] });
    expect((await s.post("/api/google/policy", { ...body, edit: { invite: [] } })).status).toBe(
      409,
    );
  });

  test("a control proposes the complete file for review; nothing is written until the owner approves it", async () => {
    const s = settings();
    const answer = await s.post("/api/google/policy", {
      edit: { modes: { read: "allow", reversible: "allow", irreversible: "ask" } },
      baseHash: sha(POLICY),
    });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("Cache-Control")).toBe("private, no-store");
    const proposal = (await answer.json()) as GooglePolicyProposalRead;
    expect(proposal.review.state).toBe("pending");
    expect(proposal.review.sections, "GOOGLE_POLICY_REVIEW_NAMES_ONLY_THE_CHANGE").toEqual([
      "google.modes.reversible",
    ]);
    expect(proposal.review.frontmatterDiff).toContain("+     reversible: allow");
    expect(proposal.review.rationale).toBe(
      "Settings: set Google reads to Allow, reversible changes to Allow and irreversible changes to Ask.",
    );
    expect(readFileSync(path, "utf8"), "GOOGLE_POLICY_NO_EARLY_APPLY").toBe(POLICY);
    expect(s.windows).toEqual([]);
    s.as("eurymachus");
    expect(
      (
        await s.post(`/api/google/policy/${proposal.turn_id}/${proposal.request_id}`, {
          approve: true,
        })
      ).status,
      "GOOGLE_POLICY_DECIDE_OWNER_ONLY",
    ).toBe(403);
    s.as("odysseus");
    expect(
      (
        await s.post(`/api/google/policy/${proposal.turn_id}/${proposal.request_id}`, {
          approve: "yes",
        })
      ).status,
    ).toBe(400);
    const decided = await s.post(`/api/google/policy/${proposal.turn_id}/${proposal.request_id}`, {
      approve: true,
    });
    expect((await decided.json()).state).toBe("updated");
    expect(
      parseGovernancePolicy(readFileSync(path)).effective.google.modes,
      "GOOGLE_POLICY_APPROVED_WRITES",
    ).toEqual({
      read: "allow",
      reversible: "allow",
      irreversible: "ask",
    });
    expect(s.windows).toEqual([proposal.turn_id]);
    // The read now shows the approved policy.
    expect((await s.read()).policy.modes.reversible).toBe("allow");
  });

  test("the edit schema offers each class only the modes the policy schema allows", () => {
    expect(GOOGLE_CLASS_MODES).toEqual({
      read: ["deny", "allow"],
      reversible: ["deny", "ask", "allow"],
      irreversible: ["deny", "ask"],
    });
  });
});

describe("the voice training confirmation", () => {
  function voice(
    options: {
      account?: string | null | (() => string | null);
      status?: Partial<GoogleAvailabilityStatus>;
      withVoice?: boolean;
      authorized?: (id: string) => boolean;
    } = {},
  ) {
    const db = createUiDb(":memory:");
    cleanups.push(() => db.close());
    const store = createGoogleTrainingConfirmations(db);
    const cred = credential(options.status);
    const policyAccount = () =>
      typeof options.account === "function"
        ? options.account()
        : options.account === undefined
          ? "odysseus@Example.COM"
          : options.account;
    let principal: { id: string } | null = { id: "odysseus" };
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      if (principal) c.set("principal", principal as never);
      await next();
    });
    app.route(
      "/api",
      createGoogleTrainingConfirmationRoutes({
        brainId: BRAIN,
        store,
        authorized: options.authorized ?? ((id) => id === "odysseus"),
        ...(options.withVoice === false
          ? {}
          : {
              voice: {
                account: policyAccount,
                status: (expected: string) => cred.status(expected),
                now: () => NOW,
              },
            }),
      }),
    );
    const give = (body: unknown) =>
      app.request("/api/google/training-confirmations/confirm", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const withdraw = (id: string) =>
      app.request("/api/google/training-confirmations/withdraw", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      });
    return {
      store,
      cred,
      give,
      withdraw,
      as(id: string | null) {
        principal = id === null ? null : { id };
      },
      confirmed: (provider: string, account = ODYSSEUS) =>
        googleVoiceConfirmed(store, BRAIN, provider, account),
    };
  }
  const GPT = { recipient: { kind: "voice", provider: "gpt-live" }, account: ODYSSEUS };

  test("records the row the warning card records, for the policy's account; withdrawing it applies to the next voice check", async () => {
    const v = voice();
    const answer = await v.give({ ...GPT, account: "odysseus@EXAMPLE.com" });
    expect(answer.status, "VOICE_CONFIRM_RECORDS_ROW").toBe(200);
    expect(answer.headers.get("Cache-Control")).toBe("private, no-store");
    const { confirmation } = (await answer.json()) as {
      confirmation: ReturnType<typeof v.store.list>[number];
    };
    expect(confirmation, "VOICE_CONFIRM_RECORDS_ROW").toEqual({
      id: expect.any(String),
      recipient: { kind: "voice", provider: "gpt-live" },
      account: ODYSSEUS,
      confirmedAt: NOW,
    });
    expect(v.store.list(BRAIN)).toEqual([confirmation]);
    expect(v.cred.asked.status, "VOICE_CONFIRM_STATUS_NAMES_POLICY_ACCOUNT").toEqual([ODYSSEUS]);
    expect(v.confirmed("gpt-live"), "VOICE_CONFIRM_SEEN_BY_VOICE_CHECK").toBe(true);
    expect(v.confirmed("gemini-live"), "another provider stays unconfirmed").toBe(false);
    expect(await (await v.withdraw(confirmation.id)).json()).toEqual({ withdrawn: true });
    expect(v.confirmed("gpt-live"), "VOICE_WITHDRAWAL_SEEN_BY_VOICE_CHECK").toBe(false);
  });

  test("the Google owner only, and strict JSON", async () => {
    const v = voice();
    v.as("eurymachus");
    expect((await v.give(GPT)).status, "VOICE_CONFIRM_OWNER_ONLY").toBe(403);
    v.as(null);
    expect((await v.give(GPT)).status).toBe(401);
    v.as("odysseus");
    for (const body of [
      { ...GPT, extra: true },
      { recipient: { kind: "voice", provider: "ithaca-voice" }, account: ODYSSEUS },
      { recipient: { kind: "voice", provider: "gpt-live", extra: 1 }, account: ODYSSEUS },
      { recipient: { kind: "voice", provider: "gpt-live" } },
    ]) {
      const answer = await v.give(body);
      expect(answer.status, `VOICE_CONFIRM_STRICT ${JSON.stringify(body)}`).toBe(400);
      expect(await answer.json()).toMatchObject({ code: "invalid" });
    }
    expect(v.store.list(BRAIN)).toEqual([]);
  });

  test("an owner whose authority lapses before the row is written records nothing", async () => {
    let asked = 0;
    const v = voice({ authorized: () => asked++ === 0 });
    const answer = await v.give(GPT);
    expect(answer.status, "VOICE_CONFIRM_AUTHORITY_REREAD").toBe(403);
    expect(v.store.list(BRAIN)).toEqual([]);
  });

  test("refuses a model recipient: model confirmations come only from the warning card", async () => {
    const v = voice();
    const answer = await v.give({
      recipient: {
        kind: "model",
        backend: "claude",
        origin: "https://api.anthropic.com",
        billing: "subscription",
        vendor: "anthropic",
      },
      account: ODYSSEUS,
    });
    expect(answer.status, "VOICE_CONFIRM_REFUSES_MODEL").toBe(400);
    expect(await answer.json(), "VOICE_CONFIRM_REFUSES_MODEL").toMatchObject({
      code: "model_recipient",
    });
    expect(v.store.list(BRAIN)).toEqual([]);
  });

  test("binds the confirmation to the policy's account", async () => {
    const other = await voice().give({ ...GPT, account: "telemachus@example.com" });
    expect(other.status, "VOICE_CONFIRM_ACCOUNT_BINDING").toBe(409);
    expect(await other.json(), "VOICE_CONFIRM_ACCOUNT_BINDING").toMatchObject({
      code: "account_mismatch",
    });
    const none = voice({ account: null });
    const answer = await none.give(GPT);
    expect(answer.status, "a policy with no account confirms nothing").toBe(409);
    expect(none.store.list(BRAIN)).toEqual([]);
  });

  test("refuses while Google is restricted or disconnected", async () => {
    const restricted = voice({ status: RESTRICTED });
    const answer = await restricted.give(GPT);
    expect(answer.status, "VOICE_CONFIRM_REFUSES_RESTRICTED").toBe(409);
    expect(await answer.json(), "VOICE_CONFIRM_REFUSES_RESTRICTED").toMatchObject({
      code: "google_restricted",
      reason: "revoked",
    });
    expect(restricted.store.list(BRAIN)).toEqual([]);
    for (const status of [
      {
        state: "unavailable",
        reason: "disconnected",
        disconnect: { phase: "ended", cause: null, at: null },
      },
      {
        state: "unavailable",
        reason: "token_missing",
        account: null,
        scopes: null,
        writeScope: null,
      },
    ] as const) {
      const v = voice({ status });
      const refused = await v.give(GPT);
      expect(refused.status, "VOICE_CONFIRM_REFUSES_DISCONNECTED").toBe(409);
      expect(await refused.json(), "VOICE_CONFIRM_REFUSES_DISCONNECTED").toMatchObject({
        code: "google_disconnected",
        reason: status.reason,
      });
      expect(v.store.list(BRAIN)).toEqual([]);
    }
  });

  test("refuses whenever the credential is not available, with the credential's own reason (review F1)", async () => {
    for (const reason of ["connect_incomplete", "token_unreadable"] as const) {
      const v = voice({ status: { state: "unavailable", reason, detail: "Not yet." } });
      const answer = await v.give(GPT);
      expect(answer.status, `VOICE_CONFIRM_REFUSES_UNAVAILABLE ${reason}`).toBe(409);
      expect(await answer.json(), `VOICE_CONFIRM_REFUSES_UNAVAILABLE ${reason}`).toMatchObject({
        code: "google_unavailable",
        reason,
      });
      expect(v.store.list(BRAIN), `VOICE_CONFIRM_REFUSES_UNAVAILABLE ${reason}`).toEqual([]);
    }
  });

  test("records only for the connected account the policy names (review F1)", async () => {
    // The credential answers for another connected account, as one that does not check the expected account would.
    const other = voice({
      status: { account: { email: "telemachus@example.com", subject: "ithaca-2" } },
    });
    const answer = await other.give(GPT);
    expect(answer.status, "VOICE_CONFIRM_CONNECTED_ACCOUNT").toBe(409);
    expect(await answer.json(), "VOICE_CONFIRM_CONNECTED_ACCOUNT").toMatchObject({
      code: "account_mismatch",
    });
    expect(other.store.list(BRAIN), "VOICE_CONFIRM_CONNECTED_ACCOUNT").toEqual([]);
    // The credential's own check against the policy's account refused it.
    const refused = voice({
      status: {
        state: "unavailable",
        reason: "account_mismatch",
        account: { email: "telemachus@example.com", subject: "ithaca-2" },
      },
    });
    const mismatch = await refused.give(GPT);
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json(), "VOICE_CONFIRM_CREDENTIAL_ACCOUNT_MISMATCH").toMatchObject({
      code: "account_mismatch",
    });
    expect(refused.store.list(BRAIN)).toEqual([]);
  });

  test("a policy that names another account while the credential is read records nothing (review F1)", async () => {
    let account = "odysseus@Example.COM";
    const v = voice({ account: () => account });
    const release = v.cred.hold();
    const pending = v.give(GPT);
    await until(() => v.cred.asked.status.length > 0, "the credential read");
    account = "telemachus@example.com";
    release();
    const answer = await pending;
    expect(answer.status, "VOICE_CONFIRM_BINDING_REREAD").toBe(409);
    expect(await answer.json(), "VOICE_CONFIRM_BINDING_REREAD").toMatchObject({
      code: "account_mismatch",
    });
    expect(v.store.list(BRAIN), "VOICE_CONFIRM_BINDING_REREAD").toEqual([]);
  });

  test("without the voice checks the route is not there", async () => {
    const answer = await voice({ withVoice: false }).give(GPT);
    expect(answer.status).toBe(404);
  });
});

for (const combined of [true, false])
  test(`calendar Settings checks ${combined ? "combined" : "Calendar-only"} scopes and the matching endpoint`, async () => {
    writeFileSync(path, POLICY.replace("[gmail]", combined ? "[gmail, calendar]" : "[calendar]"));
    const prefix = "https://www.googleapis.com/auth/calendar.";
    const scopes = [
      prefix + "calendarlist.readonly",
      prefix + "events.readonly",
      prefix + "events.freebusy",
    ];
    const loop = mcp();
    const endpoints: string[] = [];
    const fetch = loop.fetch;
    loop.fetch = (url, init) => {
      endpoints.push(url);
      return fetch(url, init);
    };
    const s = settings({
      fake: loop,
      credential: credential({
        scopes: [...(combined ? [READ, WRITE] : []), ...scopes.slice(0, 2), "openid", "email"],
      }),
    });
    const read = await s.read();
    expect(read.account.scopes?.filter((row) => row.scope.startsWith(prefix))).toEqual(
      [...scopes, prefix + "events"].map((scope, index) => ({
        scope,
        needed: true,
        granted: index < 2,
      })),
    );
    expect(read.account.scopes?.some((row) => row.scope === READ && row.needed)).toBe(combined);
    await until(() => !s.endpoints.checking(), "Calendar endpoint discovery");
    expect(endpoints).toEqual([
      ...(combined ? [GOOGLE_MCP_ENDPOINTS.gmail] : []),
      GOOGLE_MCP_ENDPOINTS.calendar,
    ]);
    const result = (await s.read()).endpoints.find((row) => row.service === "calendar");
    expect(result?.missingTools).toEqual(calendarCatalog().map((tool) => tool.name));
    expect(loop.calls).toEqual([]);
  });

test("calendar Settings reports actual broader grants once and only flags uncovered access", async () => {
  writeFileSync(path, POLICY.replace("[gmail]", "[calendar]"));
  const prefix = "https://www.googleapis.com/auth/calendar";
  const list = prefix + ".calendarlist.readonly";
  const events = prefix + ".events.readonly";
  const slots = prefix + ".events.freebusy";
  const s = settings({
    credential: credential({ scopes: ["openid", "email"], writeScope: false }),
  });
  async function rows(...grants: string[]) {
    s.cred.set({ scopes: [...grants, "openid", "email"] });
    return (await s.read()).account.scopes?.filter((row) => row.scope.startsWith(prefix));
  }
  const used = (scope: string) => ({ scope, granted: true, needed: true });
  const missingWrite = { scope: prefix + ".events", granted: false, needed: true };
  for (const grant of [prefix, prefix + ".readonly"])
    expect(await rows(grant), "CALENDAR_ACTUAL_GRANT").toEqual([used(grant), missingWrite]);
  expect(await rows(prefix + ".events")).toEqual([
    { scope: list, granted: false, needed: true },
    used(prefix + ".events"),
  ]);
  expect(await rows(prefix + ".calendarlist", events, prefix + ".freebusy")).toEqual([
    used(prefix + ".calendarlist"),
    used(events),
    used(prefix + ".freebusy"),
    missingWrite,
  ]);
  expect(await rows(prefix + ".readonly", list, events, slots)).toEqual([
    used(list),
    used(events),
    used(slots),
    missingWrite,
    { scope: prefix + ".readonly", granted: true, needed: false },
  ]);
});
