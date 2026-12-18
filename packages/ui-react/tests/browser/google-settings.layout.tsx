/**
 * #4218: Settings › Accounts › Google in the real Settings panel, on
 * fixtures, at a phone width (the Google drill-in) and a desktop width (the
 * section beside Apify), in both themes. The section must sit inside its
 * column without widening the page, keep the outline its kit section draws,
 * propose a policy change only through the policy route and draw the review
 * in place; restricted, it offers the purge, which opens the disconnect
 * review, and keeps the remembered approvals revocable (#4218 review F6)
 * and the training confirmations withdrawable (#5599 item 34), and nothing
 * that would contact Google. Captures are review images for the
 * placement sign-off, not baselines.
 */
import { expect, test } from "vitest";
import { commands, page } from "vitest/browser";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { SettingsPanel } from "../../src/components/settings/settings-panel.js";
import { CHUNK_POLL } from "./chunk-poll.js";

const ODYSSEUS = "odysseus@example.com";
const HASH = "a".repeat(64);
const OPERATIONS = [
  ["calendar.calendars.list", "read"],
  ["calendar.events.list", "read"],
  ["calendar.events.search", "read"],
  ["calendar.events.get", "read"],
  ["calendar.freebusy", "read"],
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
const account = {
  state: "available",
  reason: null,
  detail: null,
  email: ODYSSEUS,
  connectedAt: new Date(2026, 6, 6, 7, 30).toISOString(),
  scopes: [
    { scope: "https://www.googleapis.com/auth/gmail.readonly", granted: true, needed: true },
    { scope: "openid", granted: true, needed: true },
    { scope: "email", granted: true, needed: true },
    { scope: "https://www.googleapis.com/auth/gmail.modify", granted: true, needed: true },
  ],
  write: true,
  policyWrites: true,
  revocation: null,
  disconnect: null,
};
const status = (over: Record<string, unknown> = {}) => ({
  account: { ...account, ...over },
  endpoints: [
    {
      service: "gmail",
      url: "https://gmailmcp.googleapis.com/mcp/v1",
      state: "answered",
      reason: null,
      checkedAt: new Date(2026, 6, 12, 18, 2).toISOString(),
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
    operations: OPERATIONS.map(([id, base]) => ({ id, base, override: null })),
    invite: ["self", "telemachus@example.com"],
    sendTo: ["self", "*@example.com", "penelope@example.com"],
    hiddenLabels: ["Label_7"],
  },
  voice: { account: ODYSSEUS, providers: ["gpt-live", "gemini-live"] },
});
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
const CONFIRMATIONS = [
  {
    id: "conf-claude",
    recipient: {
      kind: "model",
      backend: "claude",
      origin: "https://api.anthropic.com",
      billing: "subscription",
      vendor: "anthropic",
    },
    account: ODYSSEUS,
    confirmedAt: new Date(2026, 6, 9, 8, 5).getTime(),
  },
];
const APPROVALS = [
  {
    id: "appr-archive",
    principal_id: "owner-odysseus",
    brain_id: "brain-ithaca",
    account_identity: ODYSSEUS,
    operation: "gmail.modify",
    entity: "archive",
    approved_at: new Date(2026, 6, 11, 9, 14).getTime(),
  },
];
const PREVIEW = {
  credential: {
    state: "unavailable",
    reason: "revoked",
    account: ODYSSEUS,
    revocation: { cause: "refresh_refused", at: null, kept: true },
  },
  chats: [
    {
      sessionId: "chat-loom",
      title: "Reply to Penelope about the loom",
      markedAt: new Date(2026, 6, 10, 17, 40).toISOString(),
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
const PROPOSAL = {
  turn_id: "settings-google-1",
  request_id: "google-1",
  review: {
    requestId: "google-1",
    turnId: "settings-google-1",
    path: "context/policies/governance.md",
    state: "pending",
    rationale:
      "Settings: set Google reads to Allow, reversible changes to Allow and irreversible changes to Ask.",
    baseHash: HASH,
    proposedHash: "b".repeat(64),
    frontmatterDiff: "-     reversible: ask\n+     reversible: allow",
    bodyChanged: false,
    bodyDiff: "",
    sections: ["google.modes.reversible"],
    message: "",
    warnings: [],
  },
};

async function scene(
  ctx: { onTestFinished: (fn: () => Promise<void>) => void },
  width: number,
  theme: "dark" | "light",
  read: unknown,
) {
  const before = {
    width: innerWidth,
    height: innerHeight,
    theme: document.documentElement.dataset.theme,
  };
  const outer = await commands.formViewport(width, 900);
  await page.viewport(width, 900);
  document.documentElement.dataset.theme = theme;
  const style = document.createElement("style");
  style.textContent = await commands.formConsumerStyles();
  document.head.append(style);
  const host = document.createElement("div");
  host.style.height = "900px";
  document.body.append(host);
  const sent: Array<{ path: string; method: string; body: unknown }> = [];
  const ui = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const path = new URL(String(url), location.href).pathname;
      sent.push({
        path,
        method: init?.method ?? "GET",
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      });
      if (path.endsWith("/google/status")) return Response.json(read);
      if (path.endsWith("/google/training-confirmations"))
        return Response.json({ confirmations: CONFIRMATIONS });
      if (path.endsWith("/google/approvals")) return Response.json({ approvals: APPROVALS });
      if (path.endsWith("/google/policy")) return Response.json(PROPOSAL);
      if (path.endsWith("/google/disconnect")) return Response.json(PREVIEW);
      if (path.endsWith("/apify"))
        return Response.json({ error: "Not configured" }, { status: 404 });
      return Response.json({ providers: [], configured: false });
    },
  });
  ui.stores.ui.setState({ theme });
  ui.stores.ui.getState().openSettings("accounts");
  const react = createRoot(host);
  ctx.onTestFinished(async () => {
    flushSync(() => react.unmount());
    ui.dispose();
    host.remove();
    style.remove();
    if (before.theme === undefined) delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = before.theme;
    await page.viewport(before.width, before.height);
    await commands.formViewport(outer.width - 100, outer.height - 120);
  });
  flushSync(() =>
    react.render(
      <BrainUiProvider root={ui}>
        <SettingsPanel open onClose={() => {}} />
      </BrainUiProvider>,
    ),
  );
  await import("../../src/components/settings/accounts-tab.js");
  if (width < 900) {
    await expect
      .poll(() => document.querySelector('[data-google-drill] [role="button"]'))
      .toBeTruthy();
    document.querySelector<HTMLElement>('[data-google-drill] [role="button"]')!.click();
  }
  await expect
    .poll(() =>
      document.querySelector("[data-google-settings]")?.getAttribute("data-google-settings"),
    )
    .toBe("ready");
  if (!(read as { account?: { revocation?: unknown } })?.account?.revocation) {
    await expect
      .poll(() => document.querySelector("[data-google-class='read']"), CHUNK_POLL)
      .toBeTruthy();
  }
  await expect
    .poll(
      () =>
        document
          .querySelector("[data-google-training-confirmations]")
          ?.getAttribute("data-google-training-confirmations"),
      CHUNK_POLL,
    )
    .toBe("ready");
  const panel = page.getByRole("tabpanel").element() as HTMLElement;
  const section = document.querySelector<HTMLElement>("[data-google-settings]")!;
  /** Nothing wider than the page, the column or the section. */
  const fits = () => {
    const p = panel.getBoundingClientRect(),
      s = section.getBoundingClientRect();
    return {
      page: document.documentElement.scrollWidth <= innerWidth,
      column: s.left >= p.left - 0.5 && s.right <= p.right + 0.5,
      children: [...section.querySelectorAll<HTMLElement>("*")].every((node) => {
        const r = node.getBoundingClientRect();
        return r.width === 0 || (r.left >= s.left - 0.5 && r.right <= s.right + 0.5);
      }),
    };
  };
  return { sent, panel, section, fits };
}

for (const width of [320, 1280])
  for (const theme of ["dark", "light"] as const) {
    test(`Calendar-only access at ${width} ${theme}`, async (ctx) => {
      const read = status({
        scopes: [
          {
            scope: "https://www.googleapis.com/auth/calendar.readonly",
            granted: true,
            needed: true,
          },
          { scope: "openid", granted: true, needed: true },
          { scope: "email", granted: true, needed: true },
        ],
        write: false,
        policyWrites: false,
      });
      read.policy.services = ["calendar"];
      read.endpoints = [
        {
          ...read.endpoints[0]!,
          service: "calendar",
          url: "https://calendarmcp.googleapis.com/mcp/v1",
        },
      ];
      const s = await scene(ctx, width, theme, read);
      expect(s.section.querySelector("[data-google-write]")).toBeNull();
      expect(s.section.querySelector("[data-google-scope='granted']")?.textContent).toContain(
        "Read calendars and events",
      );
      const invite = s.section.querySelector("[data-google-entries='invite']")!;
      expect(invite.textContent).toContain("telemachus@example.com");
      expect(invite.querySelector("input")?.getAttribute("aria-label")).toBe(
        "Calendar invitee to add",
      );
      const control = s.section.querySelector<HTMLElement>("[data-google-class='read']")!;
      expect(control.textContent).toContain("Gmail and Calendar reads");
      expect(s.fits()).toEqual({ page: true, column: true, children: true });
      control.scrollIntoView({ block: "center" });
      await new Promise((done) => requestAnimationFrame(() => done(null)));
      await page.screenshot({
        path: `../../.vitest-attachments/google-settings/calendar-${theme}-${width}.png`,
      });
    });

    test(`Accounts › Google at ${width} ${theme}`, async (ctx) => {
      const s = await scene(ctx, width, theme, status());
      await expect
        .poll(() =>
          s.section.querySelector("[data-google-approvals]")?.getAttribute("data-google-approvals"),
        )
        .toBe("ready");
      expect(
        // Three of the kit's headings are `role="heading"` elements with an `aria-level`, not `h3`s.
        [...s.section.querySelectorAll("h2, h3, [role='heading']")]
          .map((h) => `${h.getAttribute("aria-level") ?? h.tagName.slice(1)} ${h.textContent}`)
          .slice(0, 5),
        "GOOGLE_SECTION_BROWSER_OUTLINE",
      ).toEqual([
        "2 Google",
        "3 Google's MCP endpoints",
        "3 What Brain may do in Google Workspace",
        "3 Remembered Gmail approvals",
        "3 Doesn't train on your data",
      ]);
      expect(s.fits(), "GOOGLE_SECTION_BROWSER_NO_OVERFLOW").toEqual({
        page: true,
        column: true,
        children: true,
      });
      s.section.scrollIntoView({ block: "start" });
      await new Promise((done) => requestAnimationFrame(() => done(null)));
      await page.screenshot({
        path: `../../.vitest-attachments/google-settings/section-${theme}-${width}.png`,
      });

      // A mode proposes through the policy route only, and the review is drawn in place.
      const reversible = s.section.querySelector<HTMLElement>(
        "[data-google-class='reversible'] [role='radiogroup']",
      )!;
      const allow = [...reversible.querySelectorAll<HTMLElement>("[role='radio']")].find(
        (radio) => radio.textContent === "Allow",
      )!;
      allow.click();
      await expect
        .poll(() => s.section.querySelector("[data-google-review]"), CHUNK_POLL)
        .toBeTruthy();
      expect(
        s.sent.filter((request) => request.method === "POST"),
        "GOOGLE_SECTION_BROWSER_PROPOSES",
      ).toEqual([
        {
          path: "/api/google/policy",
          method: "POST",
          body: {
            edit: { modes: { read: "allow", reversible: "allow", irreversible: "ask" } },
            baseHash: HASH,
          },
        },
      ]);
      expect(s.fits(), "GOOGLE_SECTION_BROWSER_REVIEW_FITS").toEqual({
        page: true,
        column: true,
        children: true,
      });
      s.section.querySelector("[data-google-review]")!.scrollIntoView({ block: "center" });
      await new Promise((done) => requestAnimationFrame(() => done(null)));
      await page.screenshot({
        path: `../../.vitest-attachments/google-settings/review-${theme}-${width}.png`,
      });
    });

    test(`Accounts › Google, restricted, at ${width} ${theme}`, async (ctx) => {
      const s = await scene(ctx, width, theme, RESTRICTED);
      await expect
        .poll(() =>
          s.section.querySelector("[data-google-approvals]")?.getAttribute("data-google-approvals"),
        )
        .toBe("ready");
      await expect
        .poll(() =>
          s.section
            .querySelector("[data-google-training-confirmations]")
            ?.getAttribute("data-google-training-confirmations"),
        )
        .toBe("ready");
      const controls = () =>
        [...s.section.querySelectorAll<HTMLElement>("[role='button']")].map(
          (el) => el.getAttribute("aria-label") ?? el.textContent?.trim(),
        );
      const [purge, ...rest] = controls();
      expect(purge, "GOOGLE_SECTION_BROWSER_RESTRICTED_PURGE_FIRST").toBe("Purge and disconnect…");
      // The approvals stay revocable and the confirmations withdrawable; nothing else, which would contact Google.
      expect(
        rest.filter((name) => name?.startsWith("Revoke ")).length,
        "GOOGLE_SECTION_BROWSER_RESTRICTED_APPROVALS",
      ).toBe(APPROVALS.length);
      expect(
        rest.filter((name) => name?.startsWith("Withdraw ")).length,
        "GOOGLE_SECTION_BROWSER_RESTRICTED_WITHDRAWALS",
      ).toBe(CONFIRMATIONS.length);
      expect(rest.length, "GOOGLE_SECTION_BROWSER_RESTRICTED_NOTHING_ELSE").toBe(
        APPROVALS.length + CONFIRMATIONS.length,
      );
      expect(
        [...s.section.querySelectorAll("h2, h3, [role='heading']")].map(
          (h) => `${h.getAttribute("aria-level") ?? h.tagName.slice(1)} ${h.textContent}`,
        ),
        "GOOGLE_SECTION_BROWSER_RESTRICTED_OUTLINE",
      ).toEqual([
        "2 Google",
        "3 Google's MCP endpoints",
        "3 Remembered Gmail approvals",
        "3 Doesn't train on your data",
      ]);
      expect(s.section.textContent).toContain("Google refused to renew Brain's access");
      [...s.section.querySelectorAll<HTMLElement>("[role='button']")][0]!.click();
      await expect
        .poll(() =>
          s.section
            .querySelector("[data-google-disconnect]")
            ?.getAttribute("data-google-disconnect"),
        )
        .toBe("review");
      expect(s.sent.filter((request) => request.path.endsWith("/google/disconnect"))).toEqual([
        { path: "/api/google/disconnect", method: "GET", body: undefined },
      ]);
      expect(s.fits(), "GOOGLE_SECTION_BROWSER_PURGE_FITS").toEqual({
        page: true,
        column: true,
        children: true,
      });
      await page.screenshot({
        path: `../../.vitest-attachments/google-settings/restricted-${theme}-${width}.png`,
      });
    });
  }
