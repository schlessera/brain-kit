// Settings › Apify on a local server that does nothing the repository's policy
// says (#3136). The root's transport is a stub; the refusal is the shape the
// real server answers (`local-apify-trust.test.ts` in ui-server).
import { registerApifySettingsDom, unregisterApifySettingsDom } from "./apify-settings-dom.js";
registerApifySettingsDom();

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import {
  CAPABILITY_REASONS,
  type ApifySettingsRead,
  type CapabilityRefusal,
} from "@schlessera/brain-ui-sdk/protocol";

import { ApifySection } from "../../src/components/settings/apify-section.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";

const roots: BrainUiRoot[] = [];
afterEach(() => {
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
});
afterAll(unregisterApifySettingsDom);

const refusal = (reason: "pre_trust" | "identity_changed") =>
  ({
    error: "capability_unavailable",
    capabilityId: "repository_code",
    reason,
    ...CAPABILITY_REASONS[reason],
  }) satisfies CapabilityRefusal;
const said = (reason: "pre_trust" | "identity_changed") =>
  `Brain doesn't use Apify here. ${CAPABILITY_REASONS[reason].message} Restart the server with this repository trusted.`;

const READ: ApifySettingsRead = {
  state: "configured",
  reason: null,
  account: { id: "IthacaHousehold01", username: "penelope" },
  pending_account: null,
  checked_at: "2026-07-12T08:00:00.000Z",
  policy: {
    path: "context/policies/governance.md",
    valid: true,
    enabled: true,
    discovery: "ask",
    actors: "ask",
    grants: [],
    limits: null,
    budgets: { turn_usd: 4, session_usd: 20, day_usd: 40 },
    hash: "a".repeat(64),
  },
  spend: {
    ledger: "absent",
    observed_at: "2026-07-12T08:00:00.000Z",
    coverage: null,
    day: null,
    brain_day: null,
    unresolved: [],
  },
  actor_approvals: [],
};

/** Each settings read takes the next answer; the last one repeats. */
async function mount(layout: "inline" | "row", answers: (() => Response)[]) {
  let next = 0;
  const present: (boolean | null)[] = [];
  const root = createBrainUiRoot({
    storage: null,
    request: async (url) =>
      new URL(url, "https://ithaca.example").pathname === "/api/apify"
        ? answers[Math.min(next++, answers.length - 1)]!()
        : Response.json({ error: "not_found" }, { status: 404 }),
  });
  roots.push(root);
  const view = render(
    <BrainUiProvider root={root}>
      <ApifySection active layout={layout} onPresence={(value) => present.push(value)} />
    </BrainUiProvider>,
  );
  const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 5))));
  await settle();
  return {
    view,
    present,
    text: () => view.container.textContent ?? "",
    /** The window regains focus, which reads the settings again in the background. */
    async refocus() {
      act(() => void window.dispatchEvent(new Event("focus")));
      await settle();
    },
  };
}
const refuse = (reason: "pre_trust" | "identity_changed") => () =>
  Response.json(refusal(reason), { status: 503 });

describe("a local server that does nothing the policy says", () => {
  test("before trust, the section says why and what helps, and not that loading failed", async () => {
    const section = await mount("inline", [refuse("pre_trust")]);
    expect(section.text(), "APIFY_SECTION_REFUSAL").toBe(said("pre_trust"));
    expect(section.present.at(-1)).toBe(true);
    expect((await mount("row", [refuse("pre_trust")])).text(), "APIFY_ROW_REFUSAL").toContain(
      "Not in use",
    );
  });

  test("a background read refused after the repository was replaced takes the old facts away", async () => {
    const section = await mount("inline", [
      () => Response.json(READ),
      refuse("identity_changed"),
      () => Response.json(READ),
    ]);
    expect(section.text()).toContain("penelope");
    await section.refocus();
    expect(section.text(), "APIFY_OLD_FACTS_WITHHELD").toBe(said("identity_changed"));
    await section.refocus();
    expect(section.text(), "APIFY_RECOVERS").toContain("penelope");
  });

  test("any other failure still says the settings didn't load", async () => {
    const down = () =>
      Response.json({ error: "Apify state is temporarily unavailable." }, { status: 503 });
    expect((await mount("inline", [down])).text()).toBe(
      "Apify settings didn't load. Nothing has changed.",
    );
    expect((await mount("row", [down])).text()).toContain("Couldn't load");
  });
});
