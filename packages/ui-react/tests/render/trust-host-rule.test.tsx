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
