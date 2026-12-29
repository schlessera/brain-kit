// Settings › Security names a host-on-any-port rule in words, lists it, and
// removes it through the existing prepare/commit flow (#5980). Queries come
// from `render()`, never `screen` — see tests/render/dom.ts for why.
import { registerTrustHostRuleDom, unregisterTrustHostRuleDom } from "./trust-host-rule-dom.js";
registerTrustHostRuleDom();

import { afterAll, afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { TrustSettingsSection } from "../../src/components/settings/trust-settings-section.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { trustTarget, type TrustRule } from "../../src/lib/trust-settings.js";

const roots: BrainUiRoot[] = [];
afterEach(() => {
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
});
afterAll(unregisterTrustHostRuleDom);

const hostRule: TrustRule = {
  id: "ithaca-host",
  label: "Ithaca, any port",
  incomingContent: true,
  recipientWhileRestricted: false,
  selector: { kind: "host", host: "ithaca.example" },
};
const coverage =
  "Covers ithaca.example on any port: web addresses over https and plain http, and opaque tunnels. Subdomains and parent domains are not included.";

test("trustTarget names the host scope's transports and ports in words", () => {
  expect(trustTarget(hostRule.selector)).toBe(
    "ithaca.example · any port · https, plain http and opaque tunnels",
  );
});

test("Settings › Security lists a host rule in words and removes it after showing its coverage", async () => {
  const calls: { path: string; body?: any }[] = [];
  const read = {
    revision: "1",
    policyHash: "a".repeat(64),
    error: null,
    rules: [hostRule],
    origins: [hostRule],
    repositories: [],
    instances: { [hostRule.id]: "birth-1" },
    mutationAllowed: true,
    capabilities: {
      originRules: true,
      hostRules: true,
      recipientRules: true,
      repositoryRules: false,
      repositoryIdentity: false,
      readOnlyReason: null,
    },
  };
  const root = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const path = new URL(String(url), "http://ithaca.invalid").pathname,
        body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ path, body });
      if (path.endsWith("/trust-settings/prepare"))
        return Response.json({
          receipt: {
            requestId: "ithaca-review",
            stage: "prepared",
            publication: "not_published",
            currentRule: "unknown",
            enforcement: "unavailable",
            reason: null,
          },
          review: {
            reviewId: "ithaca-bytes",
            reviewedBytesHash: "b".repeat(64),
            base: "before",
            proposed: "after",
            diff: "- before\n+ after",
            expiresAt: Date.now() + 60_000,
            expired: false,
            includesFutureRepositories: false,
            coverage,
          },
          policy: read,
          capabilities: read.capabilities,
        });
      if (path.endsWith("/trust-settings")) return Response.json(read);
      return Response.json({ reason: "unavailable" }, { status: 404 });
    },
  });
  roots.push(root);
  root.stores.connection.getState().setVpnStatus("connected", "odysseus");
  const view = render(
    <BrainUiProvider root={root}>
      <TrustSettingsSection active />
    </BrainUiProvider>,
  );
  await waitFor(() => expect(view.getByText(trustTarget(hostRule.selector))).toBeTruthy());
  expect(
    view.getByText(/Covers this host on every port: web addresses over https and plain http/),
    "SETTINGS_NAMES_HOST_SCOPE",
  ).toBeTruthy();
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: `Remove ${trustTarget(hostRule.selector)}` }));
  });
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Review change" }));
  });
  await waitFor(() =>
    expect(view.getByText(coverage), "SETTINGS_REVIEW_SHOWS_COVERAGE").toBeTruthy(),
  );
  expect(calls.find((c) => c.path.endsWith("/trust-settings/prepare"))?.body?.change).toEqual({
    action: "remove",
    ruleId: hostRule.id,
  });
});

// #5976: a domain rule, and the needs-review state the host reports for it.
const domainRule: TrustRule = {
  id: "ithaca-domain",
  label: "Ithaca, every name",
  incomingContent: true,
  recipientWhileRestricted: false,
  selector: { kind: "domain", domain: "ithaca.example", listVersion: "tldts@7.5.4" },
};
test("trustTarget names the domain scope, every name under it, and its transports in words", () => {
  expect(trustTarget(domainRule.selector)).toBe(
    "ithaca.example and every name under it · any port · https, plain http and opaque tunnels",
  );
});
function domainSettings(needsReview: unknown[], beforeRead?: () => Promise<void> | undefined) {
  const calls: { path: string; body?: any }[] = [];
  const read = {
    revision: "1",
    policyHash: "a".repeat(64),
    error: null,
    rules: [hostRule, domainRule],
    origins: [hostRule, domainRule],
    repositories: [],
    needsReview,
    instances: { [hostRule.id]: "birth-1", [domainRule.id]: "birth-2" },
    mutationAllowed: true,
    capabilities: {
      originRules: true,
      hostRules: true,
      domainRules: true,
      recipientRules: true,
      repositoryRules: false,
      repositoryIdentity: false,
      readOnlyReason: null,
    },
  };
  const root = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const path = new URL(String(url), "http://ithaca.invalid").pathname,
        body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ path, body });
      if (path.endsWith("/trust-settings")) {
        await beforeRead?.();
        return Response.json(read);
      }
      return Response.json({ reason: "unavailable" }, { status: 404 });
    },
  });
  roots.push(root);
  root.stores.connection.getState().setVpnStatus("connected", "odysseus");
  const view = render(
    <BrainUiProvider root={root}>
      <TrustSettingsSection active />
    </BrainUiProvider>,
  );
  return { root, view, calls };
}
test("Settings › Security lists a domain rule in words with the list it was saved with, and removes it", async () => {
  const { view, calls } = domainSettings([]);
  await waitFor(() => expect(view.getByText(trustTarget(domainRule.selector))).toBeTruthy());
  expect(
    view.getByText(/Covers ithaca\.example and every name under it on every port/),
    "SETTINGS_NAMES_DOMAIN_SCOPE",
  ).toBeTruthy();
  expect(view.getByText(/Public Suffix List tldts@7\.5\.4/)).toBeTruthy();
  expect(view.container.querySelector("[data-trust-needs-review]"), "NO_REVIEW_NEEDED").toBeNull();
  await act(async () => {
    fireEvent.click(
      view.getByRole("button", { name: `Remove ${trustTarget(domainRule.selector)}` }),
    );
  });
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Review change" }));
  });
  await waitFor(() =>
    expect(calls.find((c) => c.path.endsWith("/trust-settings/prepare"))?.body?.change).toEqual({
      action: "remove",
      ruleId: domainRule.id,
    }),
  );
});
test("Settings › Security shows a domain rule the host's list calls a public suffix as needing review, and no other rule", async () => {
  const { view } = domainSettings([
    {
      ruleId: domainRule.id,
      reason: "domain_is_public_suffix",
      domain: "ithaca.example",
      savedWithListVersion: "tldts@7.5.4",
      listVersion: "tldts@7.9.0",
    },
  ]);
  await waitFor(() => expect(view.getByText(trustTarget(domainRule.selector))).toBeTruthy());
  const flagged = view.container.querySelectorAll("[data-trust-needs-review]");
  expect(flagged.length, "ONE_RULE_NEEDS_REVIEW").toBe(1);
  expect(flagged[0]!.textContent, "NEEDS_REVIEW_IN_WORDS").toContain(
    "Needs review: the Public Suffix List this host ships (tldts@7.9.0) now lists ithaca.example as a public suffix",
  );
  expect(flagged[0]!.textContent).toContain("matches nothing until you remove it");
});

for (const mode of ["trust", "move", "remount", "ordinary"] as const) {
  test(`a delayed Trust read restores draft focus only on ordinary entry: ${mode}`, async () => {
    let delayed: Promise<void> | undefined;
    const { root, view } = domainSettings([], () => delayed);
    const edit = await view.findByRole("button", {
      name: `Edit ${trustTarget(hostRule.selector)}`,
    });
    fireEvent.click(edit);
    const label = view.getByLabelText("Label");
    act(() => label.focus());
    expect(document.activeElement === label).toBe(true);
    view.unmount();
    let release!: () => void;
    delayed = new Promise((resolve) => {
      release = resolve;
    });
    root.stores.ui.getState().openSettings("security", mode === "ordinary" ? undefined : "trust");
    const security = (key: number) => (
      <BrainUiProvider root={root}>
        <button>Another destination</button>
        <TrustSettingsSection key={key} active />
      </BrainUiProvider>
    );
    const next = render(security(1));
    const heading = next.getByRole("heading", { name: "Source trust and data sending" });
    const destination = next.getByText("Another destination");
    if (mode !== "ordinary") {
      await waitFor(() => expect(document.activeElement === heading).toBe(true));
      if (mode !== "trust") act(() => destination.focus());
      if (mode === "remount") next.rerender(security(2));
    }
    await act(async () => {
      release();
      await delayed;
    });
    await next.findByText(/Trust revision 1/);
    const retained = next.getByLabelText("Label");
    expect((retained as HTMLInputElement).value).toBe(hostRule.label);
    const intended = mode === "ordinary" ? retained : mode === "trust" ? heading : destination;
    expect(document.activeElement === intended, "RESPECT_THE_REQUESTED_FOCUS").toBe(true);
  });
}
