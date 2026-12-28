// Settings › Google wired to the owner-only routes (#4218): the container
// for the kit's GoogleSettingsSection, GooglePolicyControls,
// GoogleTrainingConfirmations and GoogleDisconnectFlow, with the remembered
// approvals (#4212) inside it. The double is the root's `request`, the one
// transport every API call goes through; every test asserts the requests it
// caused, method, path and body, in order. Same containment contract as
// google-standing.test.tsx: the DOM module first, `afterAll(unregister)`, and
// queries off `render()`.
import { registerGoogleStandingDom, unregisterGoogleStandingDom } from "./google-standing-dom.js";

registerGoogleStandingDom();

import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { GOOGLE_SETTINGS_CLASS_MODES } from "@schlessera/brain-ui-kit";
import type {
  GoogleDisconnectPreviewRead,
  GoogleDisconnectResultRead,
  GoogleSettingsRead,
} from "@schlessera/brain-ui-sdk/protocol";
import { GOOGLE_CLASS_MODES } from "@schlessera/brain-ui-sdk/tool-contracts";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { GoogleSection } from "../../src/components/settings/google-section.js";
import { checkHiddenLabel, checkSendTo } from "../../src/lib/google-settings.js";
import * as googleSettingsLib from "../../src/lib/google-settings.js";

/** The backoff's first step: a status read showing a check this screen did not start is read again after one second. */
const FIRST_REREAD_MS = 1_000;

const ODYSSEUS = "odysseus@example.com";
const NOW = new Date(2026, 6, 12, 18, 30).getTime();
const READ = "https://www.googleapis.com/auth/gmail.readonly";
const WRITE = "https://www.googleapis.com/auth/gmail.modify";
const HASH = "a".repeat(64);
const OPERATIONS = [
  ["gmail.search", "read"],
  ["gmail.thread.get", "read"],
  ["gmail.message.get", "read"],
  ["gmail.draft.get", "read"],
  ["gmail.labels.list", "read"],
  ["gmail.modify", "reversible"],
  ["gmail.draft.save", "reversible"],
  ["gmail.trash", "irreversible"],
  ["gmail.draft.send", "irreversible"],
] as const;

function status(over: Partial<GoogleSettingsRead["account"]> = {}): GoogleSettingsRead {
  return {
    account: {
      state: "available",
      reason: null,
      detail: null,
      email: ODYSSEUS,
      connectedAt: new Date(2026, 6, 6, 7, 30).toISOString(),
      scopes: [
        { scope: READ, granted: true, needed: true },
        { scope: "openid", granted: true, needed: true },
        { scope: "email", granted: true, needed: true },
        { scope: WRITE, granted: true, needed: true },
      ],
      write: true,
      policyWrites: true,
      revocation: null,
      disconnect: null,
      ...over,
    },
    endpoints: [
      {
        service: "gmail",
        url: "https://gmailmcp.googleapis.com/mcp/v1",
        state: "unchecked",
        reason: null,
        missingTools: null,
        incompatibleTools: null,
        checkedAt: null,
      },
    ],
    checking: false,
    policy: {
      path: "context/policies/governance.md",
      hash: HASH,
      valid: true,
      enabled: true,
      account: ODYSSEUS,
      services: ["gmail"],
      modes: { read: "allow", reversible: "ask", irreversible: "ask" },
      operations: OPERATIONS.map(([id, base]) => ({
        id,
        base,
        override: id === "gmail.trash" ? ("deny" as const) : null,
      })),
      sendTo: ["self", "*@example.com"],
      invite: ["telemachus@example.com"],
      hiddenLabels: ["Label_7"],
    },
    voice: { account: ODYSSEUS, providers: ["gpt-live", "gemini-live"] },
  };
}
const RESTRICTED = status({
  state: "unavailable",
  reason: "revoked",
  detail: "Google refused to refresh the connected account's access.",
  revocation: {
    cause: "refresh_refused",
    at: new Date(2026, 6, 11, 9, 14).toISOString(),
    kept: true,
  },
});
const CLAUDE = {
  kind: "model" as const,
  backend: "claude",
  origin: "https://api.anthropic.com",
  billing: "subscription" as const,
  vendor: "anthropic",
};
const CONFIRMATIONS = [
  {
    id: "conf-claude",
    recipient: CLAUDE,
    account: ODYSSEUS,
    confirmedAt: new Date(2026, 6, 9, 8, 5).getTime(),
  },
];
const GPT_CONFIRMATION = {
  id: "conf-gpt",
  recipient: { kind: "voice" as const, provider: "gpt-live" as const },
  account: ODYSSEUS,
  confirmedAt: NOW,
};
const review = (state: string, extra: Record<string, unknown> = {}) => ({
  requestId: "google-1",
  turnId: "settings-google-1",
  path: "context/policies/governance.md",
  state,
  rationale: "Settings: set Google reads to Allow.",
  baseHash: HASH,
  proposedHash: "b".repeat(64),
  frontmatterDiff: "+     reversible: allow",
  bodyChanged: false,
  bodyDiff: "",
  sections: ["google.modes.reversible"],
  message: state === "updated" ? "Policy updated." : "Policy unchanged.",
  warnings: [],
  ...extra,
});
const PROPOSAL = {
  turn_id: "settings-google-1",
  request_id: "google-1",
  review: review("pending"),
};
const PREVIEW: GoogleDisconnectPreviewRead = {
  credential: { state: "available", reason: null, account: ODYSSEUS, revocation: null },
  chats: [
    {
      sessionId: "chat-loom",
      title: "Reply to Penelope about the loom",
      markedAt: new Date(2026, 6, 10, 17, 40).toISOString(),
    },
    {
      sessionId: "chat-suitors",
      title: "Sort the suitors' letters",
      markedAt: new Date(2026, 6, 11, 9, 14).toISOString(),
    },
    {
      sessionId: "chat-untitled",
      title: null,
      markedAt: new Date(2026, 6, 11, 9, 20).toISOString(),
    },
  ],
  unfinished: [],
  purges: ["google_home", "google_read_grants"],
  unreachable: [
    "provider_copies",
    "backups",
    "exports",
    "note_history",
    "activity_records",
    "gmail_write_receipts",
    "turn_journals",
    "offline_devices",
    "google_always_choices",
  ],
};
const RESULT: GoogleDisconnectResultRead = {
  status: "complete",
  account: ODYSSEUS,
  revocation: { state: "revoked", reason: null, manualStep: null },
  token: "removed",
  intent: "kept",
  home: { removed: ["token.enc"], failed: [] },
  stores: [{ store: "google_read_grants", outcome: "purged" }],
  unrecordedWrites: 0,
  chats: {
    deleted: ["chat-loom", "chat-untitled"],
    kept: [{ sessionId: "chat-suitors", holdsGoogleData: true }],
    failed: [],
  },
  unreachable: [
    "provider_copies",
    "backups",
    "exports",
    "note_history",
    "activity_records",
    "gmail_write_receipts",
    "turn_journals",
    "offline_devices",
    "google_always_choices",
  ],
};

interface Sent {
  path: string;
  method: string;
  body: unknown;
}
type Answer = { status?: number; body: unknown } | Promise<{ status?: number; body: unknown }>;
const roots: BrainUiRoot[] = [];
let sent: Sent[] = [];
let answers: Map<string, Array<() => Answer>>;
let clock: ReturnType<typeof spyOn> | undefined;

/** The routes' default answers; a test queues its own with `answer`, each used once, before these. */
function defaults(request: Sent): Answer {
  const key = `${request.method} ${request.path}`;
  if (key === "GET /api/google/status") return { body: status() };
  if (key === "GET /api/google/training-confirmations")
    return { body: { confirmations: CONFIRMATIONS } };
  if (key === "GET /api/google/approvals") return { body: { approvals: [] } };
  if (key === "GET /api/google/disconnect") return { body: PREVIEW };
  return { status: 500, body: { error: `unexpected ${key}` } };
}
function answer(key: string, ...queued: Array<() => Answer>) {
  answers.set(key, [...(answers.get(key) ?? []), ...queued]);
}
/** An answer the test releases itself. */
function held() {
  const gate = Promise.withResolvers<{ status?: number; body: unknown }>();
  return {
    answer: () => gate.promise,
    release: (body: unknown, status = 200) => gate.resolve({ status, body }),
  };
}

beforeEach(() => {
  clock = spyOn(Date, "now").mockReturnValue(NOW);
  answers = new Map();
  sent = [];
});
afterEach(async () => {
  await act(async () => {
    cleanup();
    for (const root of roots.splice(0)) root.dispose();
  });
  clock?.mockRestore();
});
afterAll(async () => {
  await unregisterGoogleStandingDom();
});

const flush = () =>
  act(async () => {
    for (let i = 0; i < 6; i++) await new Promise((done) => setTimeout(done, 0));
  });

function mount(layout: "inline" | "row" = "inline") {
  const root = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const request: Sent = {
        path: new URL(String(url), "http://localhost/").pathname,
        method: init?.method ?? "GET",
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      };
      sent.push(request);
      const key = `${request.method} ${request.path}`;
      const queued = answers.get(key)?.shift();
      const { status = 200, body } = await (queued ? queued() : defaults(request));
      return Response.json(body, { status });
    },
  });
  roots.push(root);
  const view = render(
    <BrainUiProvider root={root}>
      <GoogleSection active layout={layout} />
    </BrainUiProvider>,
  );
  const $ = <T extends HTMLElement = HTMLElement>(
    selector: string,
    scope: ParentNode = view.container,
  ) => {
    const found = scope.querySelector<T>(selector);
    if (!found) throw new Error(`nothing matches ${selector}`);
    return found;
  };
  const named = (name: string, scope: ParentNode = view.container): HTMLElement => {
    const found = [
      ...scope.querySelectorAll<HTMLElement>(
        "button, [role='button'], [role='radio'], [role='switch'], input",
      ),
    ].find((el) => (el.getAttribute("aria-label") ?? el.textContent?.trim()) === name);
    if (!found) throw new Error(`no control named ${name}`);
    return found;
  };
  const click = async (el: HTMLElement) => {
    await act(async () => el.click());
    await flush();
  };
  return { root, view, $, named, click };
}
/** Every request after the section's first reads, as [method, path] or [method, path, body]. */
const after = (count: number) =>
  sent
    .slice(count)
    .map((r) => (r.body === undefined ? [r.method, r.path] : [r.method, r.path, r.body]));
const FIRST_READS = [
  ["GET", "/api/google/status"],
  ["GET", "/api/google/training-confirmations"],
];

describe("the section's read", () => {
  test("the phone row says Disconnected after the owner's disconnect, whatever its kept record's phase, and Unavailable for any other reason (#5599 item 44)", async () => {
    const at = new Date(2026, 6, 11, 9, 14).toISOString();
    for (const [reason, disconnect, words, label] of [
      [
        "disconnected",
        { phase: "started", cause: "revocation_failed", at, manualStep: null },
        "Disconnected",
        "GOOGLE_ROW_DISCONNECTED_STARTED",
      ],
      [
        "disconnected",
        { phase: "ended", cause: null, at, manualStep: null },
        "Disconnected",
        "GOOGLE_ROW_DISCONNECTED_ENDED",
      ],
      [
        "disconnected",
        { phase: null, cause: "record_unreadable", at: null, manualStep: null },
        "Disconnected",
        "GOOGLE_ROW_DISCONNECTED_UNREADABLE",
      ],
      ["token_key_mismatch", null, "Unavailable", "GOOGLE_ROW_UNAVAILABLE"],
    ] as const) {
      answer("GET /api/google/status", () => ({
        body: status({
          state: "unavailable",
          reason,
          detail: "Google is closed on this host.",
          disconnect: disconnect && { ...disconnect },
        }),
      }));
      const s = mount("row");
      await flush();
      const text = s.view.container.textContent ?? "";
      expect([text.includes("Disconnected"), text.includes("Unavailable")], label).toEqual([
        words === "Disconnected",
        words === "Unavailable",
      ]);
      cleanup();
    }
  });

  test("draws the account, its grant, the endpoints and the policy from the status read", async () => {
    const s = mount();
    await flush();
    expect(sent.map((r) => [r.method, r.path]).slice(0, 2), "GOOGLE_SECTION_FIRST_READS").toEqual(
      FIRST_READS,
    );
    expect(s.$("[data-google-account-email]").textContent, "GOOGLE_SECTION_FROM_STATUS").toBe(
      ODYSSEUS,
    );
    expect(
      [...s.view.container.querySelectorAll("[data-google-scope]")].map((li) =>
        li.getAttribute("data-google-scope"),
      ),
    ).toEqual(["granted", "granted", "granted", "granted"]);
    expect(s.$("[data-google-write]").getAttribute("data-google-write")).toBe("granted");
    expect(s.$("[data-google-endpoint-state]").textContent).toBe("Not checked yet");
    expect(s.$("[data-google-entries='send_to']").textContent).toContain("*@example.com");
    expect(
      s.$("[data-google-approvals-section]"),
      "the remembered approvals sit inside the section",
    ).toBeTruthy();
    expect(s.$("[data-google-settings] [data-google-approvals-section]")).toBeTruthy();
  });

  test("restricted: the cause, the purge and taking consent back, and nothing that would contact Google", async () => {
    answer("GET /api/google/status", () => ({ body: RESTRICTED }));
    const s = mount();
    await flush();
    expect(s.view.container.textContent, "GOOGLE_SECTION_RESTRICTED_CAUSE").toContain(
      "Google refused to renew Brain's access: it was revoked at Google.",
    );
    const controls = [
      ...s.view.container.querySelectorAll("[data-google-settings] [role='button']"),
    ].map((el) => el.getAttribute("aria-label") ?? el.textContent?.trim());
    expect(controls, "GOOGLE_SECTION_RESTRICTED_ONLY_PURGE").toEqual([
      "Purge and disconnect…",
      `Withdraw the confirmation for Anthropic (Claude · subscription) and ${ODYSSEUS}`,
    ]);
  });

  test("restricted: the training confirmations stay listed, and each can be withdrawn (#5599 item 34)", async () => {
    answer("GET /api/google/status", () => ({ body: RESTRICTED }));
    answer("POST /api/google/training-confirmations/withdraw", () => ({
      body: { withdrawn: true },
    }));
    answer("GET /api/google/training-confirmations", () => ({
      body: { confirmations: CONFIRMATIONS },
    }));
    answer("GET /api/google/training-confirmations", () => ({ body: { confirmations: [] } }));
    const s = mount();
    await flush();
    const list = s.view.container.querySelector(
      "[data-google-settings] [data-google-training-confirmations='ready']",
    );
    expect(list, "GOOGLE_SECTION_RESTRICTED_TRAINING_LISTED").toBeTruthy();
    // Restricted offers no way to give a confirmation: Settings takes consent back, never extends it.
    expect(
      list!.querySelector("[data-google-voice-give]"),
      "GOOGLE_SECTION_RESTRICTED_NO_VOICE_CONFIRM",
    ).toBeNull();
    // Still honest: the restriction is drawn, and nothing that would contact Google is offered.
    expect(s.$("[data-google-restricted]")).toBeTruthy();
    expect(s.view.container.textContent).not.toContain("Check again");
    expect(s.view.container.querySelector("[data-google-entries]")).toBeNull();
    const before = sent.length;
    await s.click(
      s.named(`Withdraw the confirmation for Anthropic (Claude · subscription) and ${ODYSSEUS}`),
    );
    expect(after(before), "GOOGLE_SECTION_RESTRICTED_TRAINING_WITHDRAWN").toEqual([
      ["POST", "/api/google/training-confirmations/withdraw", { id: "conf-claude" }],
      ["GET", "/api/google/training-confirmations"],
    ]);
    expect(
      s.view.container.querySelector("[data-google-training-row]"),
      "GOOGLE_SECTION_RESTRICTED_TRAINING_WITHDRAWN",
    ).toBeNull();
  });

  test("a disconnect kept on this host is drawn after a restart, with its phase, cause and date (#5599 item 36)", async () => {
    answer("GET /api/google/status", () => ({
      body: status({
        state: "unavailable",
        reason: "disconnected",
        detail: "The owner disconnected Google on this host.",
        scopes: null,
        write: null,
        disconnect: {
          phase: "started",
          cause: "revocation_failed",
          at: new Date(2026, 6, 11, 9, 14).toISOString(),
          manualStep:
            "Remove brain-kit's access by hand at https://myaccount.google.com/connections.",
        },
      }),
    }));
    const s = mount();
    await flush();
    const records = [...s.view.container.querySelectorAll("[data-google-disconnect-record]")];
    expect(
      records.map((record) => [
        record.getAttribute("data-google-disconnect-record"),
        record.textContent,
      ]),
      "GOOGLE_SECTION_DISCONNECT_RECORD_DRAWN",
    ).toEqual([
      [
        "started",
        "A disconnect began on Sat 11 Jul and didn't finish.Brain couldn't revoke its access at Google, so Google may still allow it.Remove brain-kit's access by hand at https://myaccount.google.com/connections.Disconnect again to finish it.",
      ],
    ]);
    expect(
      records[0]?.querySelector("time")?.getAttribute("title"),
      "GOOGLE_SECTION_DISCONNECT_RECORD_DATED",
    ).toContain("11 July 2026");
  });

  test("restricted: the remembered approvals stay listed, and each can be revoked on its own (review F6)", async () => {
    answer("GET /api/google/status", () => ({ body: RESTRICTED }));
    answer("GET /api/google/approvals", () => ({
      body: {
        approvals: [
          {
            id: "appr-archive",
            principal_id: "owner-odysseus",
            brain_id: "brain-ithaca",
            account_identity: ODYSSEUS,
            operation: "gmail.modify",
            entity: "archive",
            approved_at: new Date(2026, 6, 11, 9, 0).getTime(),
          },
        ],
      },
    }));
    answer("POST /api/google/approvals/revoke", () => ({ body: { revoked: true } }));
    const s = mount();
    await flush();
    const revoke = s.view.container.querySelector<HTMLElement>(
      "[data-google-settings] [data-google-approvals-section] [role='button'][aria-label^='Revoke ']",
    );
    expect(revoke, "GOOGLE_SECTION_RESTRICTED_APPROVALS_LISTED").toBeTruthy();
    expect(
      [
        ...s.view.container.querySelectorAll(
          "[data-google-settings] :is(h2, h3, [role='heading'])",
        ),
      ].map((h) => `${h.getAttribute("aria-level") ?? h.tagName.slice(1)} ${h.textContent}`),
      "GOOGLE_SECTION_RESTRICTED_OUTLINE",
    ).toEqual([
      "2 Google",
      "3 Google's MCP endpoints",
      "3 Remembered Gmail approvals",
      "3 Doesn't train on your data",
    ]);
    expect(
      sent.map((r) => [r.method, r.path]),
      "GOOGLE_SECTION_RESTRICTED_APPROVALS_LISTED",
    ).toContainEqual(["GET", "/api/google/approvals"]);
    const before = sent.length;
    await s.click(revoke!);
    expect(after(before), "GOOGLE_SECTION_RESTRICTED_APPROVAL_REVOKED").toEqual([
      ["POST", "/api/google/approvals/revoke", { id: "appr-archive" }],
    ]);
    expect(
      s.view.container.querySelector("[aria-label^='Revoke ']"),
      "GOOGLE_SECTION_RESTRICTED_APPROVAL_REVOKED",
    ).toBeNull();
    // Nothing that would contact Google appears beside them: no endpoint check, no policy controls.
    expect(s.view.container.textContent).not.toContain("Check again");
    expect(s.view.container.querySelector("[data-google-entries]")).toBeNull();
  });

  test("a server without the routes, or a principal who is not the owner, sees no section", async () => {
    for (const code of [403, 404]) {
      answer("GET /api/google/status", () => ({ status: code, body: { error: "no" } }));
      const s = mount();
      await flush();
      expect(
        s.view.container.querySelector("[data-google-settings]"),
        `GOOGLE_SECTION_HIDDEN_${code}`,
      ).toBeNull();
      cleanup();
    }
    // A 401 is the root's sign-in: nothing of the owner's is drawn.
    answer("GET /api/google/status", () => ({ status: 401, body: { error: "no" } }));
    const s = mount();
    await flush();
    expect(
      s.view.container.querySelector("[data-google-account-email]"),
      "GOOGLE_SECTION_401_DRAWS_NOTHING",
    ).toBeNull();
  });

  test("Google offers Disconnect for a pending first connect only while the attempt exists (#6031)", async () => {
    for (const pendingConnect of [false, true]) {
      answer("GET /api/google/status", () => ({
        body: status({
          state: "unavailable",
          reason: "token_missing",
          email: null,
          pendingConnect,
        }),
      }));
      const s = mount();
      await flush();
      const button = s.view.container.querySelector<HTMLElement>(
        '[aria-label="Disconnect Google…"]',
      );
      expect(Boolean(button), "GOOGLE_PENDING_CONNECT_DISCONNECT").toBe(pendingConnect);
      if (button) {
        await s.click(button);
        expect(sent.some((r) => r.path === "/api/google/disconnect" && r.method === "GET")).toBe(
          true,
        );
      }
      cleanup();
    }
  });

  test("the status route through not set up, off in the policy and on: the panel says which, and offers only what applies (#6014)", async () => {
    const off = (over: Partial<GoogleSettingsRead["policy"]> = {}) => ({
      ...status().policy,
      enabled: false,
      account: null,
      services: [],
      ...over,
    });
    const controls = (s: ReturnType<typeof mount>) =>
      [
        ...s.view.container.querySelectorAll<HTMLElement>(
          "[data-google-settings] :is(button, [role='button'], [role='radio'], [role='switch'], input, a[href])",
        ),
      ].map((el) => el.getAttribute("aria-label") ?? el.textContent?.trim());

    // Not set up: no `BRAIN_UI_GOOGLE_*` setting, no `google` block.
    const NOT_SET_UP: GoogleSettingsRead = {
      ...status({
        state: "unavailable",
        reason: "home_unset",
        detail: "BRAIN_UI_GOOGLE_HOME is not set.",
        email: null,
        connectedAt: null,
        scopes: null,
        write: null,
        policyWrites: false,
      }),
      endpoints: [],
      policy: off(),
      voice: { account: null, providers: [] },
    };
    answer("GET /api/google/status", () => ({ body: NOT_SET_UP }));
    let s = mount();
    await flush();
    expect(
      s.view.container
        .querySelector("[data-google-account-card]")
        ?.getAttribute("data-google-account-card"),
      "GOOGLE_SECTION_NOT_SET_UP",
    ).toBe("not_set_up");
    expect(controls(s), "GOOGLE_SECTION_NOT_SET_UP_ONLY_THE_GUIDE").toEqual([
      "Google set-up guide, opens in a new tab",
    ]);
    expect(
      s.view.container.querySelector("[data-google-setup-guide]")?.getAttribute("href") ?? null,
      "GOOGLE_SECTION_NOT_SET_UP_GUIDE",
    ).toBe("https://github.com/schlessera/brain-kit/blob/main/docs/hosting/google.md");
    expect(
      s.view.container.querySelector(
        "[data-google-policy], [data-google-approvals-section], [data-google-training-confirmations]",
      ),
      "GOOGLE_SECTION_NOT_SET_UP_NO_CONTROLS",
    ).toBeNull();
    cleanup();
    answer("GET /api/google/status", () => ({ body: NOT_SET_UP }));
    s = mount("row");
    await flush();
    expect(s.view.container.textContent, "GOOGLE_ROW_NOT_SET_UP").toContain("Not set up");
    cleanup();

    // Connected, and the policy has no `google` block: `brain google status` says `not_enabled`.
    answer("GET /api/google/status", () => ({
      body: {
        ...status({
          scopes: [
            { scope: READ, granted: true, needed: false },
            { scope: "openid", granted: true, needed: false },
            { scope: "email", granted: true, needed: false },
            { scope: WRITE, granted: true, needed: false },
          ],
          policyWrites: false,
        }),
        endpoints: [],
        policy: off(),
        voice: { account: null, providers: ["gpt-live"] },
      },
    }));
    s = mount();
    await flush();
    expect(s.$("[data-google-account-email]").textContent, "GOOGLE_SECTION_OFF_ACCOUNT").toBe(
      ODYSSEUS,
    );
    expect(
      s.view.container.querySelector("[data-google-policy-off]")?.textContent ?? null,
      "GOOGLE_SECTION_OFF",
    ).toContain("Google is off in your policy.");
    const text = s.view.container.textContent ?? "";
    expect(
      [text.includes("allows no changes"), text.includes("doesn't use it")],
      "GOOGLE_SECTION_OFF_NO_OLD_COPY",
    ).toEqual([false, false]);
    expect(
      [
        s.view.container.querySelector("[data-google-policy-readonly]")?.textContent ?? null,
        [...s.view.container.querySelectorAll("[data-google-policy] [role='radio']")].every(
          (radio) => radio.getAttribute("aria-disabled") === "true",
        ),
      ],
      "GOOGLE_SECTION_OFF_CONTROLS_HELD",
    ).toEqual(["Google is off in your policy, so these can't be changed until it's on.", true]);
    const before = sent.length;
    await s.click(
      [
        ...s.view.container.querySelectorAll<HTMLElement>(
          "[data-google-class='read'] [role='radio']",
        ),
      ].find((radio) => radio.getAttribute("aria-checked") === "false")!,
    );
    expect(after(before), "GOOGLE_SECTION_OFF_PROPOSES_NOTHING").toEqual([]);
    expect(s.named(`Disconnect ${ODYSSEUS}…`), "GOOGLE_SECTION_OFF_DISCONNECT_STAYS").toBeTruthy();
    cleanup();

    // The policy turned Gmail on: the host's read started the endpoint check by itself, and the screen reads again
    // until it settles, with no press.
    answer("GET /api/google/status", () => ({ body: { ...status(), checking: true } }));
    answer("GET /api/google/status", () => ({
      body: {
        ...status(),
        endpoints: [
          {
            ...status().endpoints[0]!,
            state: "answered",
            missingTools: [],
            incompatibleTools: [],
            checkedAt: new Date(NOW).toISOString(),
          },
        ],
      },
    }));
    s = mount();
    await flush();
    expect(
      [
        s.$("[data-google-endpoint-state]").textContent,
        s.named("Checking…").getAttribute("aria-disabled"),
        s.view.container.querySelector("[data-google-policy-off]"),
        s.view.container.querySelector("[data-google-policy-readonly]"),
      ],
      "GOOGLE_SECTION_JUST_ENABLED",
    ).toEqual(["Not checked yet", "true", null, null]);
    const pressed = sent.length;
    await act(async () => {
      await new Promise((done) => setTimeout(done, FIRST_REREAD_MS + 300));
    });
    await flush();
    expect(
      [after(pressed), s.$("[data-google-endpoint-state]").textContent],
      "GOOGLE_SECTION_JUST_ENABLED_SETTLES",
    ).toEqual([[["GET", "/api/google/status"]], "Answering · checked 18:30"]);
  });

  test("Check again lists the endpoints once and draws the answer", async () => {
    const check = held();
    answer("POST /api/google/endpoints/check", check.answer);
    const s = mount();
    await flush();
    const before = sent.length;
    await s.click(s.named("Check again"));
    await s.click(s.named("Checking…"));
    expect(after(before), "GOOGLE_SECTION_CHECK_ONCE").toEqual([
      ["POST", "/api/google/endpoints/check", {}],
    ]);
    check.release({
      endpoints: [
        {
          service: "gmail",
          url: "https://gmailmcp.googleapis.com/mcp/v1",
          state: "refused",
          reason: "http_403",
          missingTools: null,
          checkedAt: new Date(NOW).toISOString(),
        },
      ],
    });
    await flush();
    expect(s.$("[data-google-endpoint-state]").textContent, "GOOGLE_SECTION_CHECK_DRAWN").toBe(
      "Refused Brain's request · checked 18:30",
    );
  });

  test("Check again draws the tools Brain uses that an endpoint no longer offers (#5599 item 33)", async () => {
    answer("POST /api/google/endpoints/check", () => ({
      body: {
        endpoints: [
          {
            service: "gmail",
            url: "https://gmailmcp.googleapis.com/mcp/v1",
            state: "answered",
            reason: null,
            missingTools: ["get_draft", "send_message"],
            checkedAt: new Date(NOW).toISOString(),
          },
        ],
      },
    }));
    const s = mount();
    await flush();
    expect(
      s.view.container.querySelector("[data-google-endpoint-missing]"),
      "nothing is named before the check",
    ).toBeNull();
    await s.click(s.named("Check again"));
    expect(
      [...s.view.container.querySelectorAll("[data-google-endpoint-missing]")].map(
        (el) => el.textContent,
      ),
      "GOOGLE_SECTION_CHECK_NAMES_MISSING_TOOLS",
    ).toEqual([
      "Doesn't offer 2 tools Brain uses: get_draft, send_message. The calls that need them fail.",
    ]);
    expect(s.$("[data-google-endpoint-state]").textContent).toBe("Answering · checked 18:30");
  });

  test("Check again announces what it found: tools an endpoint no longer offers, counted, ahead of the one endpoint that changed and what it does now, nothing changed, or how many changed, counting endpoints shown or no longer shown and tools offered again (#5599 item 45)", async () => {
    const gmail = (state: string, missingTools: string[] | null = null) => ({
      service: "gmail",
      url: "https://gmailmcp.googleapis.com/mcp/v1",
      state,
      reason: state === "answered" ? null : "http_503",
      missingTools,
      checkedAt: new Date(NOW).toISOString(),
    });
    const calendarAt = (state: string, missingTools: string[] | null = null) => ({
      service: "calendar",
      url: "https://calendarmcp.googleapis.com/mcp/v1",
      state,
      reason: state === "answered" ? null : "http_403",
      missingTools,
      checkedAt: new Date(NOW).toISOString(),
    });
    const calendar = calendarAt("refused");
    const s = mount();
    await flush();
    const said = () => s.$("[data-google-settings-container] > p[role='status']").textContent;
    // The status read shows Gmail unchecked: the check finds it answering.
    for (const [endpoints, words, label] of [
      [
        [gmail("answered")],
        "Checked Google's endpoints: Gmail answers now.",
        "CHECK_SAYS_ENDPOINT_CHANGED",
      ],
      [
        [gmail("answered")],
        "Checked Google's endpoints: nothing changed.",
        "CHECK_SAYS_NOTHING_CHANGED",
      ],
      [
        [gmail("not_answered")],
        "Checked Google's endpoints: Gmail doesn't answer now.",
        "CHECK_SAYS_ENDPOINT_STOPPED",
      ],
      [
        [gmail("answered"), calendar],
        "Checked Google's endpoints: 2 of them changed.",
        "CHECK_SAYS_HOW_MANY_CHANGED",
      ],
      // No state changed: the missing tools are what the check found.
      [
        [gmail("answered", ["get_draft", "send_message"]), calendar],
        "Checked Google's endpoints: Gmail doesn't offer 2 tools Brain uses.",
        "CHECK_SAYS_MISSING_TOOLS",
      ],
      [
        [gmail("answered", ["get_draft"]), calendar],
        "Checked Google's endpoints: Gmail doesn't offer a tool Brain uses.",
        "CHECK_SAYS_ONE_MISSING_TOOL",
      ],
      // Calendar changed too, and lacks a tool: the missing tools come first, counted by endpoint.
      [
        [gmail("answered", ["get_draft"]), calendarAt("answered", ["list_events"])],
        "Checked Google's endpoints: 2 of them don't offer every tool Brain uses.",
        "CHECK_SAYS_HOW_MANY_MISS_TOOLS",
      ],
      // Gmail stops answering, and Calendar offers again the tool it lacked: two changes.
      [
        [gmail("not_answered"), calendarAt("answered", [])],
        "Checked Google's endpoints: 2 of them changed.",
        "CHECK_COUNTS_TOOLS_OFFERED_AGAIN",
      ],
      // A changed state and missing tools on one endpoint: the missing tools, which say it answered.
      [
        [gmail("answered", ["get_draft", "send_message"]), calendarAt("answered", [])],
        "Checked Google's endpoints: Gmail doesn't offer 2 tools Brain uses.",
        "CHECK_SAYS_MISSING_TOOLS_AHEAD_OF_CHANGE",
      ],
      // Gmail offers every tool again, and nothing else changed: that is what the check found.
      [
        [gmail("answered", []), calendarAt("answered", null)],
        "Checked Google's endpoints: Gmail offers every tool Brain uses now.",
        "CHECK_SAYS_EVERY_TOOL_OFFERED_AGAIN",
      ],
      // Only an answered endpoint's catalog says which tools it lacks.
      [
        [gmail("refused", ["get_draft"]), calendarAt("answered", [])],
        "Checked Google's endpoints: Gmail refuses Brain's request now.",
        "CHECK_SAYS_MISSING_TOOLS_ONLY_WHEN_ANSWERED",
      ],
      // Calendar is no longer shown: a change, though every endpoint still shown is as it was.
      [
        [gmail("refused")],
        "Checked Google's endpoints: Calendar isn't checked now.",
        "CHECK_SAYS_ENDPOINT_NO_LONGER_SHOWN",
      ],
      [
        [gmail("answered")],
        "Checked Google's endpoints: Gmail answers now.",
        "CHECK_SAYS_ENDPOINT_ANSWERS_AGAIN",
      ],
      // Calendar is shown again, not yet checked: a change too.
      [
        [gmail("answered"), calendarAt("unchecked")],
        "Checked Google's endpoints: Calendar isn't checked now.",
        "CHECK_SAYS_ENDPOINT_SHOWN_AGAIN",
      ],
      [
        [gmail("answered"), calendarAt("unchecked")],
        "Checked Google's endpoints: nothing changed.",
        "CHECK_SAYS_NOTHING_CHANGED_AGAIN",
      ],
    ] as const) {
      answer("POST /api/google/endpoints/check", () => ({ body: { endpoints } }));
      await s.click(s.named("Check again"));
      expect(said(), label).toBe(words);
    }
    // The same words twice in a row: the live region still changes, so they are said again.
    const before = said();
    answer("POST /api/google/endpoints/check", () => ({
      body: { endpoints: [gmail("answered"), calendarAt("unchecked")] },
    }));
    await s.click(s.named("Check again"));
    expect(said()?.trim(), "CHECK_SAME_WORDS_SAID_AGAIN").toBe(
      "Checked Google's endpoints: nothing changed.",
    );
    expect(said(), "CHECK_SAME_WORDS_LIVE_REGION_CHANGES").not.toBe(before);
    // Neither endpoint is shown now: two changes, not nothing.
    answer("POST /api/google/endpoints/check", () => ({ body: { endpoints: [] } }));
    await s.click(s.named("Check again"));
    expect(said(), "CHECK_COUNTS_EVERY_ENDPOINT_NO_LONGER_SHOWN").toBe(
      "Checked Google's endpoints: 2 of them changed.",
    );
  });

  test("Check again draws the tools an endpoint changed on their own line, apart from the ones it no longer offers (#5604 item 39)", async () => {
    // The host names every tool it can no longer call, and of those the ones Google still lists in a changed shape.
    answer("POST /api/google/endpoints/check", () => ({
      body: {
        endpoints: [
          {
            service: "gmail",
            url: "https://gmailmcp.googleapis.com/mcp/v1",
            state: "answered",
            reason: null,
            missingTools: ["get_draft", "send_message"],
            incompatibleTools: ["send_message"],
            checkedAt: new Date(NOW).toISOString(),
          },
        ],
      },
    }));
    const s = mount();
    await flush();
    await s.click(s.named("Check again"));
    expect(
      [
        ...s.view.container.querySelectorAll(
          "[data-google-endpoint-missing], [data-google-endpoint-changed]",
        ),
      ].map((el) => el.textContent),
      "GOOGLE_SECTION_CHECK_NAMES_CHANGED_TOOLS",
    ).toEqual([
      "Doesn't offer a tool Brain uses: get_draft. The calls that need it fail.",
      "Changed a tool Brain uses: send_message. The calls that need it fail.",
    ]);
  });

  test("Check again announces changed tools as changed, never as tools the endpoint no longer offers (#5604 item 39)", async () => {
    const gmail = (missingTools: string[], incompatibleTools?: string[]) => ({
      service: "gmail",
      url: "https://gmailmcp.googleapis.com/mcp/v1",
      state: "answered",
      reason: null,
      missingTools,
      ...(incompatibleTools ? { incompatibleTools } : {}),
      checkedAt: new Date(NOW).toISOString(),
    });
    const calendar = (missingTools: string[], incompatibleTools: string[]) => ({
      ...gmail(missingTools, incompatibleTools),
      service: "calendar",
      url: "https://calendarmcp.googleapis.com/mcp/v1",
    });
    const s = mount();
    await flush();
    const said = () => s.$("[data-google-settings-container] > p[role='status']").textContent;
    for (const [endpoints, words, label] of [
      [
        [gmail(["send_message"], ["send_message"])],
        "Checked Google's endpoints: Gmail changed a tool Brain uses.",
        "CHECK_SAYS_CHANGED_TOOL",
      ],
      [
        [gmail(["get_draft", "get_thread", "send_message"], ["get_thread", "send_message"])],
        "Checked Google's endpoints: Gmail doesn't offer a tool and changed 2 tools Brain uses.",
        "CHECK_SAYS_MISSING_AND_CHANGED_TOOLS",
      ],
      // An older host names no changed tools: every tool it lacks reads as no longer offered, as before.
      [
        [gmail(["send_message"])],
        "Checked Google's endpoints: Gmail doesn't offer a tool Brain uses.",
        "CHECK_OLDER_HOST_SAYS_MISSING",
      ],
      [
        [gmail(["send_message"], ["send_message"]), calendar(["list_events"], [])],
        "Checked Google's endpoints: 2 of them changed or don't offer tools Brain uses.",
        "CHECK_SAYS_HOW_MANY_CHANGED_OR_MISS_TOOLS",
      ],
    ] as const) {
      answer("POST /api/google/endpoints/check", () => ({ body: { endpoints } }));
      await s.click(s.named("Check again"));
      expect(said(), label).toBe(words);
    }
  });

  test("a check this screen did not start is read again until it settles, then Check again comes back (#5599 item 26)", async () => {
    answer("GET /api/google/status", () => ({ body: { ...status(), checking: true } }));
    answer("GET /api/google/status", () => ({ body: { ...status(), checking: false } }));
    const s = mount();
    await flush();
    expect(
      s.named("Checking…").getAttribute("aria-disabled"),
      "GOOGLE_SECTION_FOREIGN_CHECK_HELD",
    ).toBe("true");
    const before = sent.length;
    // The first read again comes after the backoff's first step.
    await act(async () => {
      await new Promise((done) => setTimeout(done, FIRST_REREAD_MS + 300));
    });
    await flush();
    expect(after(before), "GOOGLE_SECTION_FOREIGN_CHECK_REREAD").toEqual([
      ["GET", "/api/google/status"],
    ]);
    expect(
      s.named("Check again").getAttribute("aria-disabled"),
      "GOOGLE_SECTION_FOREIGN_CHECK_SETTLES",
    ).not.toBe("true");
  });

  test("a read again that fails ends the hold and the reads: Check again comes back (#5599 part B review F1)", async () => {
    answer("GET /api/google/status", () => ({ body: { ...status(), checking: true } }));
    answer("GET /api/google/status", () => ({ status: 500, body: { error: "unavailable" } }));
    const s = mount();
    await flush();
    expect(s.named("Checking…"), "GOOGLE_SECTION_FOREIGN_CHECK_HELD").toBeTruthy();
    const before = sent.length;
    await act(async () => {
      await new Promise((done) => setTimeout(done, FIRST_REREAD_MS + 300));
    });
    await flush();
    expect(after(before), "GOOGLE_SECTION_FAILED_REREAD_SENT").toEqual([
      ["GET", "/api/google/status"],
    ]);
    const control = [...document.querySelectorAll<HTMLElement>("button, [role='button']")].find(
      (el) => ["Check again", "Checking…"].includes(el.textContent?.trim() ?? ""),
    );
    expect(
      [control?.textContent?.trim(), control?.getAttribute("aria-disabled") === "true"],
      "GOOGLE_SECTION_FAILED_REREAD_RELEASES_CHECK",
    ).toEqual(["Check again", false]);
    const settled = sent.length;
    // The backoff's next step would have read again after two seconds.
    await act(async () => {
      await new Promise((done) => setTimeout(done, 2 * FIRST_REREAD_MS + 300));
    });
    expect(after(settled), "GOOGLE_SECTION_FAILED_REREAD_STOPS").toEqual([]);
  }, 15_000);

  test("the read again stops when the section unmounts (#5599 item 26)", async () => {
    answer("GET /api/google/status", () => ({ body: { ...status(), checking: true } }));
    const s = mount();
    await flush();
    expect(s.named("Checking…")).toBeTruthy();
    const before = sent.length;
    await act(async () => {
      cleanup();
    });
    await act(async () => {
      await new Promise((done) => setTimeout(done, FIRST_REREAD_MS + 300));
    });
    expect(after(before), "GOOGLE_SECTION_POLL_ONLY_MOUNTED").toEqual([]);
  });

  test("the read again backs off, and its step is bounded (#5599 item 26)", () => {
    expect(
      Array.from({ length: 8 }, (_, attempt) => googleSettingsLib.checkingPollDelay(attempt)),
      "GOOGLE_CHECKING_POLL_BOUNDED",
    ).toEqual([1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000, 15_000]);
  });
});

describe("policy controls", () => {
  for (const enabled of [false, true]) {
    test(`Google ${enabled ? "disable" : "enable"} sends only the switch, then waits for review (#6015)`, async () => {
      const shown = status();
      shown.policy.enabled = enabled;
      if (!enabled) {
        shown.policy.hash = null;
        shown.policy.account = null;
        shown.policy.services = [];
      }
      answer("GET /api/google/status", () => ({ body: shown }));
      answer("POST /api/google/policy", () => ({ body: PROPOSAL }));
      answer("POST /api/google/policy/settings-google-1/google-1", () => ({
        body: review("updated"),
      }));
      const s = mount();
      await flush();
      const before = sent.length;
      await s.click(s.named(enabled ? "Turn Google off" : "Turn Gmail on"));
      expect(after(before), "GOOGLE_SWITCH_NO_ACCOUNT").toEqual([
        [
          "POST",
          "/api/google/policy",
          { edit: { enabled: !enabled }, baseHash: shown.policy.hash },
        ],
      ]);
      expect(s.$("[data-google-policy-pending=enabled] [data-google-review]")).toBeTruthy();
      const proposed = sent.length;
      await s.click(s.named("Approve and write"));
      expect(after(proposed), "GOOGLE_SWITCH_REVIEW_ONLY").toEqual([
        ["POST", "/api/google/policy/settings-google-1/google-1", { approve: true }],
        ["GET", "/api/google/status"],
      ]);
    });
  }

  test("Google enable is absent without an available connection or valid policy (#6015)", async () => {
    for (const shown of [
      status({ state: "unavailable", reason: "token_missing", email: null }),
      status({ email: null }),
      status(),
    ]) {
      shown.policy.enabled = false;
      if (shown.account.email) shown.policy.valid = false;
      answer("GET /api/google/status", () => ({ body: shown }));
      const s = mount();
      await flush();
      const buttons = [...s.view.container.querySelectorAll("button, [role=button]")].map(
        (el) => el.textContent,
      );
      expect(buttons, "GOOGLE_ENABLE_NOT_OFFERED").not.toContain("Turn Gmail on");
      expect(buttons).not.toContain("Turn Google off");
      cleanup();
    }
  });

  test("a mode proposes the complete modes object for review, and nothing else; Approve and write is the only write", async () => {
    answer("POST /api/google/policy", () => ({ body: PROPOSAL }));
    answer("POST /api/google/policy/settings-google-1/google-1", () => ({
      body: review("updated"),
    }));
    const s = mount();
    await flush();
    const before = sent.length;
    await s.click(s.named("Allow", s.$("[data-google-class='reversible'] [role='radiogroup']")));
    expect(after(before), "GOOGLE_POLICY_MODES_PROPOSAL").toEqual([
      [
        "POST",
        "/api/google/policy",
        {
          edit: { modes: { read: "allow", reversible: "allow", irreversible: "ask" } },
          baseHash: HASH,
        },
      ],
    ]);
    expect(s.$("[data-google-review]").textContent).toContain(
      "Settings: set Google reads to Allow.",
    );
    expect(document.activeElement).toBe(s.$("[data-google-review]"));
    const proposed = sent.length;
    await s.click(s.named("Approve and write"));
    expect(after(proposed), "GOOGLE_POLICY_ONLY_THE_REVIEW_WRITES").toEqual([
      ["POST", "/api/google/policy/settings-google-1/google-1", { approve: true }],
      ["GET", "/api/google/status"],
    ]);
    expect(s.view.container.querySelector("[data-google-review]")).toBeNull();
  });

  test("calendar guests only propose edits to the invitation policy", async () => {
    const s = mount();
    await flush();
    const input = s.$<HTMLInputElement>("[data-google-entries='invite'] input");
    const refuse = () => ({ status: 409, body: { error: "Unchanged.", code: "unchanged" } });
    answer("POST /api/google/policy", refuse, refuse);
    await act(async () => {
      input.value = "Penelope <penelope@example.com>";
    });
    await s.click(s.named("Add invitee"));
    expect(sent.filter((r) => r.method === "POST")).toHaveLength(0);
    await act(async () => {
      input.value = " penelope@example.com ";
    });
    await s.click(s.named("Add invitee"));
    await s.click(s.named("Remove invitee telemachus@example.com"));
    expect(
      sent.filter((r) => r.method === "POST").map((r) => [r.path, r.body]),
      "CALENDAR_PROPOSALS_ONLY",
    ).toEqual([
      [
        "/api/google/policy",
        { edit: { invite: ["telemachus@example.com", "penelope@example.com"] }, baseHash: HASH },
      ],
      ["/api/google/policy", { edit: { invite: [] }, baseHash: HASH }],
    ]);
  });

  test("each other control proposes the complete new value of its own key", async () => {
    const s = mount();
    await flush();
    const proposals = () =>
      sent.filter((r) => r.method === "POST" && r.path === "/api/google/policy").map((r) => r.body);
    // Each proposal is refused, so the controls answer again at once and the next one can propose.
    const refuse = () => ({
      status: 409,
      body: { error: "The policy already says this.", code: "unchanged" },
    });
    answer("POST /api/google/policy", refuse, refuse, refuse, refuse);
    await s.click(s.$("[data-google-operations-toggle]"));
    await s.click(s.named("Allow", s.$("[data-google-operation='gmail.draft.save']")));
    const input = s.$<HTMLInputElement>("[data-google-entries='send_to'] input");
    await act(async () => {
      input.value = " penelope@example.com ";
    });
    await s.click(s.named("Add recipient"));
    await s.click(s.named("Unhide Label_7"));
    await s.click(s.named("Remove *@example.com"));
    expect(proposals(), "GOOGLE_POLICY_EACH_KEY_COMPLETE").toEqual([
      {
        edit: { operations: { "gmail.trash": "deny", "gmail.draft.save": "allow" } },
        baseHash: HASH,
      },
      { edit: { send_to: ["self", "*@example.com", "penelope@example.com"] }, baseHash: HASH },
      { edit: { hidden_labels: [] }, baseHash: HASH },
      { edit: { send_to: ["self"] }, baseHash: HASH },
    ]);
    expect(
      sent.filter((r) => r.method === "POST" && r.path !== "/api/google/policy"),
      "GOOGLE_POLICY_NO_DIRECT_WRITE",
    ).toEqual([]);
  });

  test("a list entry the policy schema refuses is refused in place and proposes nothing", async () => {
    const s = mount();
    await flush();
    const before = sent.length;
    const input = s.$<HTMLInputElement>("[data-google-entries='hidden_labels'] input");
    await act(async () => {
      input.value = "Suitors";
    });
    await s.click(s.named("Hide label"));
    expect(
      s.$("[data-google-entries='hidden_labels'] [data-google-refusal]").textContent,
      "GOOGLE_POLICY_LABEL_REFUSED",
    ).toBe("Use a Gmail label id, such as INBOX or Label_123, never a label name.");
    expect(after(before)).toEqual([]);
  });

  test("the container's checks are the policy schema's rules and bounds", () => {
    expect(checkSendTo("self", []), "GOOGLE_CHECK_SEND_TO").toBeNull();
    expect(checkSendTo("*@example.com", [])).toBeNull();
    expect(checkSendTo("Penelope <penelope@example.com>", []), "GOOGLE_CHECK_SEND_TO_REFUSES").toBe(
      "Use self, *@domain for exactly one domain, or one plain address with no display name.",
    );
    expect(checkSendTo("*@*.example.com", [])).not.toBeNull();
    expect(checkSendTo("telemachus@example.com", Array(256).fill("self"))).toBe(
      "The list holds at most 256 entries.",
    );
    expect(checkHiddenLabel("Label_12", []), "GOOGLE_CHECK_HIDDEN_LABEL").toBeNull();
    expect(checkHiddenLabel("INBOX", [])).toBeNull();
    expect(checkHiddenLabel("Suitors", [])).not.toBeNull();
    expect(checkHiddenLabel("Label_1", Array(256).fill("INBOX"))).toBe(
      "The list holds at most 256 labels.",
    );
  });

  test("the kit's class modes are the policy schema's", () => {
    expect(GOOGLE_SETTINGS_CLASS_MODES, "GOOGLE_SETTINGS_CLASS_MODES_PINNED").toEqual(
      GOOGLE_CLASS_MODES as unknown as typeof GOOGLE_SETTINGS_CLASS_MODES,
    );
  });

  test("a proposal's promise settles with its request: fulfilled with the review, rejected on a refusal", async () => {
    const proposal = held();
    answer("POST /api/google/policy", proposal.answer);
    const s = mount();
    await flush();
    await s.click(s.named("Deny", s.$("[data-google-class='read'] [role='radiogroup']")));
    expect(
      s
        .named("Ask", s.$("[data-google-class='reversible'] [role='radiogroup']"))
        .getAttribute("aria-disabled"),
      "GOOGLE_POLICY_HELD_UNTIL_SETTLED",
    ).toBe("true");
    proposal.release({ error: "Answer the open policy reviews first.", code: "busy" }, 409);
    await flush();
    expect(
      s
        .named("Ask", s.$("[data-google-class='reversible'] [role='radiogroup']"))
        .getAttribute("aria-disabled"),
      "GOOGLE_POLICY_REFUSAL_RELEASES",
    ).not.toBe("true");
    expect(s.view.container.textContent).toContain(
      "Unchanged: Answer the open policy reviews first.",
    );
  });
});

describe("training confirmations", () => {
  test("giving a voice confirmation names the policy's account, holds until it settles, and reads the list again", async () => {
    const give = held();
    answer("POST /api/google/training-confirmations/confirm", give.answer);
    answer("GET /api/google/training-confirmations", () => ({
      body: { confirmations: CONFIRMATIONS },
    }));
    answer("GET /api/google/training-confirmations", () => ({
      body: { confirmations: [...CONFIRMATIONS, GPT_CONFIRMATION] },
    }));
    const s = mount();
    await flush();
    const before = sent.length;
    await s.click(s.named(`Confirm GPT-Live for ${ODYSSEUS}…`));
    await s.click(s.named("Confirm: GPT-Live does not train on my data"));
    expect(
      s.$("[data-google-training-confirmations]").textContent,
      "GOOGLE_TRAINING_HELD_WHILE_GIVING",
    ).toContain("Confirming…");
    await s.click(s.named("Confirm: GPT-Live does not train on my data"));
    expect(after(before), "GOOGLE_TRAINING_VOICE_PAYLOAD").toEqual([
      [
        "POST",
        "/api/google/training-confirmations/confirm",
        { recipient: { kind: "voice", provider: "gpt-live" }, account: ODYSSEUS },
      ],
    ]);
    give.release({ confirmation: GPT_CONFIRMATION });
    await flush();
    expect(after(before).slice(1), "GOOGLE_TRAINING_GIVE_REREADS").toEqual([
      ["GET", "/api/google/training-confirmations"],
    ]);
    expect(
      s.named(`Withdraw the confirmation for GPT-Live (Voice) and ${ODYSSEUS}`),
      "the new confirmation is listed",
    ).toBeTruthy();
  });

  test("withdrawing sends exactly that id, reads the list again, and a refusal is drawn", async () => {
    answer("POST /api/google/training-confirmations/withdraw", () => ({
      body: { withdrawn: true },
    }));
    answer("GET /api/google/training-confirmations", () => ({
      body: { confirmations: CONFIRMATIONS },
    }));
    answer("GET /api/google/training-confirmations", () => ({ body: { confirmations: [] } }));
    const s = mount();
    await flush();
    const before = sent.length;
    await s.click(
      s.named(`Withdraw the confirmation for Anthropic (Claude · subscription) and ${ODYSSEUS}`),
    );
    expect(after(before), "GOOGLE_TRAINING_WITHDRAW_REREADS").toEqual([
      ["POST", "/api/google/training-confirmations/withdraw", { id: "conf-claude" }],
      ["GET", "/api/google/training-confirmations"],
    ]);
    expect(
      s.view.container.querySelector("[data-google-training-confirmations] [role='alert']"),
    ).toBeNull();
  });

  test("a refused withdrawal is drawn, reads the list again, and the confirmation stays listed (#5599 item 30)", async () => {
    answer("POST /api/google/training-confirmations/withdraw", () => ({
      status: 500,
      body: { error: "The confirmations couldn't be written. Nothing was withdrawn." },
    }));
    const s = mount();
    await flush();
    const before = sent.length;
    const name = `Withdraw the confirmation for Anthropic (Claude · subscription) and ${ODYSSEUS}`;
    await s.click(s.named(name));
    expect(after(before), "GOOGLE_TRAINING_REFUSED_WITHDRAW_REREADS").toEqual([
      ["POST", "/api/google/training-confirmations/withdraw", { id: "conf-claude" }],
      ["GET", "/api/google/training-confirmations"],
    ]);
    expect(
      [
        ...s.view.container.querySelectorAll("[data-google-training-confirmations] [role='alert']"),
      ].map((alert) => alert.textContent),
      "GOOGLE_TRAINING_WITHDRAW_REFUSAL_DRAWN",
    ).toEqual(["Couldn't withdraw: The confirmations couldn't be written. Nothing was withdrawn."]);
    expect(
      s.named(name).getAttribute("aria-disabled"),
      "GOOGLE_TRAINING_REFUSED_STAYS_LISTED",
    ).not.toBe("true");
  });

  test("a confirmation for an account other than the policy's is marked with that account (#5599 item 20)", async () => {
    const PENELOPE = "penelope@example.com";
    answer("GET /api/google/training-confirmations", () => ({
      body: {
        confirmations: [
          ...CONFIRMATIONS,
          { ...CONFIRMATIONS[0]!, id: "conf-penelope", account: PENELOPE },
        ],
      },
    }));
    const s = mount();
    await flush();
    expect(
      [...s.view.container.querySelectorAll("[data-google-training-row]")].map((row) => [
        row.getAttribute("data-google-target"),
        row.querySelector("[data-google-training-other-account]")?.textContent ?? null,
      ]),
      "GOOGLE_TRAINING_OTHER_ACCOUNT_MARKED",
    ).toEqual([
      ["conf-claude", null],
      ["conf-penelope", `For ${PENELOPE}, not the account your policy names`],
    ]);
    expect(
      s.named(`Withdraw the confirmation for Anthropic (Claude · subscription) and ${PENELOPE}`),
      "GOOGLE_TRAINING_OTHER_ACCOUNT_WITHDRAWABLE",
    ).toBeTruthy();
  });

  test("a refused voice confirmation is drawn, and the control answers again", async () => {
    answer("POST /api/google/training-confirmations/confirm", () => ({
      status: 409,
      body: {
        error: "Google revoked Brain's access to this account. Nothing was recorded.",
        code: "google_restricted",
      },
    }));
    const s = mount();
    await flush();
    await s.click(s.named(`Confirm GPT-Live for ${ODYSSEUS}…`));
    await s.click(s.named("Confirm: GPT-Live does not train on my data"));
    expect(s.view.container.textContent, "GOOGLE_TRAINING_REFUSAL_DRAWN").toContain(
      "Couldn't confirm: Google revoked Brain's access to this account. Nothing was recorded.",
    );
  });
});

describe("disconnect", () => {
  const keep = (s: ReturnType<typeof mount>, title: string) => s.named(`Keep “${title}”`);

  test("sends exactly the reviewed and kept chats, and draws the answer", async () => {
    answer("POST /api/google/disconnect", () => ({ body: RESULT }));
    const s = mount();
    await flush();
    await s.click(s.named(`Disconnect ${ODYSSEUS}…`));
    expect(s.view.container.textContent).toContain("Untitled chat");
    await s.click(keep(s, "Sort the suitors' letters"));
    await s.click(s.named("Continue"));
    const before = sent.length;
    await s.click(s.named("Disconnect and delete 2 chats"));
    expect(after(before).slice(0, 1), "GOOGLE_DISCONNECT_REVIEWED_AND_KEPT").toEqual([
      [
        "POST",
        "/api/google/disconnect",
        { reviewed: ["chat-loom", "chat-suitors", "chat-untitled"], keep: ["chat-suitors"] },
      ],
    ]);
    expect(
      s.view.container.querySelector("[data-google-disconnect='done']"),
      "GOOGLE_DISCONNECT_ANSWER_DRAWN",
    ).toBeTruthy();
    expect(s.view.container.textContent).toContain("still hold");
  });

  test("a chat marked since the preview (409) reads the preview again and reviews the new list", async () => {
    answer("POST /api/google/disconnect", () => ({
      status: 409,
      body: {
        error: "GOOGLE_DISCONNECT_STALE",
        reason: "stale",
        message:
          "A chat received Google data since the preview. Review the list again; nothing was changed.",
      },
    }));
    answer("GET /api/google/disconnect", () => ({ body: PREVIEW }));
    answer("GET /api/google/disconnect", () => ({
      body: {
        ...PREVIEW,
        chats: [
          ...PREVIEW.chats,
          {
            sessionId: "chat-raft",
            title: "Build the raft",
            markedAt: new Date(NOW).toISOString(),
          },
        ],
      },
    }));
    const s = mount();
    await flush();
    await s.click(s.named(`Disconnect ${ODYSSEUS}…`));
    await s.click(s.named("Continue"));
    const before = sent.length;
    await s.click(s.named("Disconnect and delete 3 chats"));
    expect(after(before), "GOOGLE_DISCONNECT_409_REREADS").toEqual([
      [
        "POST",
        "/api/google/disconnect",
        { reviewed: ["chat-loom", "chat-suitors", "chat-untitled"], keep: [] },
      ],
      ["GET", "/api/google/disconnect"],
    ]);
    expect(keep(s, "Build the raft"), "GOOGLE_DISCONNECT_NEW_REVIEW").toBeTruthy();
    expect(s.view.container.querySelector("[data-google-disconnect='done']")).toBeNull();
  });

  test("restricted: the purge opens the same flow, and sends nothing to Google itself", async () => {
    answer("GET /api/google/status", () => ({ body: RESTRICTED }));
    answer("GET /api/google/disconnect", () => ({
      body: {
        ...PREVIEW,
        credential: {
          ...PREVIEW.credential,
          state: "unavailable",
          reason: "revoked",
          revocation: RESTRICTED.account.revocation,
        },
      },
    }));
    const s = mount();
    await flush();
    const before = sent.length;
    await s.click(s.named("Purge and disconnect…"));
    expect(after(before), "GOOGLE_DISCONNECT_PURGE_PREVIEWS").toEqual([
      ["GET", "/api/google/disconnect"],
    ]);
    expect(s.$("[data-google-disconnect]").getAttribute("data-google-disconnect")).toBe("review");
  });

  test("an unreadable restriction record: the purge never says nothing is sent to Google, and says Brain still tries to revoke (#5599 item 27)", async () => {
    const revocation = { cause: "record_unreadable" as const, at: null, kept: true };
    answer("GET /api/google/status", () => ({
      body: status({
        state: "unavailable",
        reason: "revoked",
        detail: "Google refused to refresh the connected account's access.",
        revocation,
      }),
    }));
    answer("GET /api/google/disconnect", () => ({
      body: {
        ...PREVIEW,
        credential: { ...PREVIEW.credential, state: "unavailable", reason: "revoked", revocation },
      },
    }));
    const s = mount();
    await flush();
    await s.click(s.named("Purge and disconnect…"));
    const intro = s.$("[data-google-disconnect-intro]").textContent ?? "";
    expect(intro, "GOOGLE_DISCONNECT_UNREADABLE_NO_PROMISE").not.toContain(
      "nothing is sent to Google",
    );
    expect(intro, "GOOGLE_DISCONNECT_UNREADABLE_STILL_REVOKES").toContain(
      "it still tries to revoke the grant at Google",
    );
    await s.click(s.named("Continue"));
    const summary = s.$("[data-google-disconnect-summary]").textContent ?? "";
    expect(summary, "GOOGLE_DISCONNECT_UNREADABLE_CONFIRM_NO_PROMISE").not.toContain(
      "Nothing is sent to Google",
    );
    expect(summary, "GOOGLE_DISCONNECT_UNREADABLE_CONFIRM_STILL_REVOKES").toContain(
      "Still tries to revoke Brain's access at Google",
    );
  });

  test("a confirmed revocation still says nothing is sent to Google (#5599 item 27)", async () => {
    answer("GET /api/google/status", () => ({ body: RESTRICTED }));
    answer("GET /api/google/disconnect", () => ({
      body: {
        ...PREVIEW,
        credential: {
          ...PREVIEW.credential,
          state: "unavailable",
          reason: "revoked",
          revocation: RESTRICTED.account.revocation,
        },
      },
    }));
    const s = mount();
    await flush();
    await s.click(s.named("Purge and disconnect…"));
    await s.click(s.named("Continue"));
    expect(
      s.$("[data-google-disconnect-summary]").textContent,
      "GOOGLE_DISCONNECT_REVOKED_NOTHING_SENT",
    ).toContain("Nothing is sent to Google: access is already revoked.");
  });

  test("an earlier disconnect's unfinished deletions are drawn in the review and the confirmation (#5599 item 8)", async () => {
    answer("GET /api/google/disconnect", () => ({
      body: {
        ...PREVIEW,
        unfinished: [
          { sessionId: "chat-raft", operationId: "google-disconnect:raft", cleanup: "partial" },
        ],
      },
    }));
    const s = mount();
    await flush();
    await s.click(s.named(`Disconnect ${ODYSSEUS}…`));
    const unfinished = (scope: string) =>
      [...s.view.container.querySelectorAll(`${scope} [data-google-disconnect-unfinished]`)].map(
        (el) => el.textContent,
      );
    expect(
      unfinished("[data-google-disconnect-chats]"),
      "GOOGLE_DISCONNECT_UNFINISHED_DRAWN",
    ).toEqual(["Brain also tries again to delete 1 chat an earlier disconnect started."]);
    await s.click(s.named("Continue"));
    expect(
      unfinished("[data-google-disconnect-summary]"),
      "GOOGLE_DISCONNECT_UNFINISHED_CONFIRMED",
    ).toEqual(["Tries again to delete 1 chat an earlier disconnect started."]);
  });

  test("cancelled Google writes that may have reached Google are drawn under what didn't finish (#5599 item 35)", async () => {
    answer("POST /api/google/disconnect", () => ({ body: { ...RESULT, unrecordedWrites: 2 } }));
    const s = mount();
    await flush();
    await s.click(s.named(`Disconnect ${ODYSSEUS}…`));
    await s.click(s.named("Continue"));
    await s.click(s.named("Disconnect and delete 3 chats"));
    expect(
      [...s.view.container.querySelectorAll("[data-google-disconnect-retry] li")].map(
        (li) => li.textContent,
      ),
      "GOOGLE_DISCONNECT_UNRECORDED_WRITES_DRAWN",
    ).toEqual([
      "Google may have received 2 changes before disconnect. Their outcomes are unknown. No audit entries were kept.",
    ]);
  });

  test("cancelled Google writes are drawn under what didn't finish when Google didn't take the revocation (#5599 item 46)", async () => {
    answer("POST /api/google/disconnect", () => ({
      body: {
        ...RESULT,
        status: "revocation_failed",
        revocation: {
          state: "failed",
          reason: "network",
          manualStep:
            "Remove brain-kit's access by hand at https://myaccount.google.com/connections.",
        },
        unrecordedWrites: 1,
      },
    }));
    const s = mount();
    await flush();
    await s.click(s.named(`Disconnect ${ODYSSEUS}…`));
    await s.click(s.named("Continue"));
    await s.click(s.named("Disconnect and delete 3 chats"));
    expect(
      s.$("[data-google-disconnect-answer]").getAttribute("data-google-disconnect-answer"),
    ).toBe("revocation_failed");
    expect(
      [...s.view.container.querySelectorAll("[data-google-disconnect-retry] li")].map(
        (li) => li.textContent,
      ),
      "GOOGLE_DISCONNECT_UNRECORDED_WRITES_REVOCATION_FAILED_DRAWN",
    ).toEqual([
      "Google may have received 1 change before disconnect. Its outcome is unknown. No audit entry was kept.",
    ]);
  });

  test("a disconnect record that couldn't be kept is drawn as a step that didn't finish (#5599 item 28)", async () => {
    answer("POST /api/google/disconnect", () => ({
      body: { ...RESULT, status: "partial", intent: "failed" },
    }));
    const s = mount();
    await flush();
    await s.click(s.named(`Disconnect ${ODYSSEUS}…`));
    await s.click(s.named("Continue"));
    await s.click(s.named("Disconnect and delete 3 chats"));
    expect(
      s.$("[data-google-disconnect-answer]").getAttribute("data-google-disconnect-answer"),
    ).toBe("partial");
    expect(
      [...s.view.container.querySelectorAll("[data-google-disconnect-retry] li")].map(
        (li) => li.textContent,
      ),
      "GOOGLE_DISCONNECT_RECORD_FAILED_DRAWN",
    ).toEqual(["Brain's record of this disconnect, which keeps Google closed after a restart"]);
  });
});
