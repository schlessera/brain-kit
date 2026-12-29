import { afterEach, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type {
  CodeChangeReceipt,
  TurnJournalDetails,
  TurnJournalSummary,
} from "@schlessera/brain-ui-sdk/protocol";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { TurnJournal } from "../../src/components/chat/turn-journal.js";

// A retained checkout receipt damaged outside the product, in the turn history
// an owner opens (#4430): it reads as incomplete and offers no revert, and the
// receipt beside it is still reviewed and reverted. The unit test
// (`packages/ui-react/tests/code-changes-damaged.test.tsx`) owns every shape of
// damage; this proves the drawer renders one of them in a real browser.
const sessionId = "ithaca",
  turnId = "voyage",
  oid = "a".repeat(40);
const summary: TurnJournalSummary = {
  state: "complete",
  changedFiles: 0,
  steeringFiles: 0,
  keptFiles: 0,
  costUsd: null,
  costIsEstimate: null,
  profile: "governed",
  actor: "interactive",
  model: null,
  policyHash: null,
  sharedAttribution: false,
  observedAt: Date.UTC(2026, 6, 12),
};
const receipt = (checkout: string, paths: unknown) =>
  ({
    checkout,
    state: "complete",
    head_before: { commit: oid, ref: null },
    head_after: { commit: oid, ref: null },
    tree_before: oid,
    tree_after: oid,
    paths,
    bytes: 16,
    untracked: 0,
    ignore_changed: false,
  }) as CodeChangeReceipt;
const chart = { path: "chart.md", kind: "modified", untracked: false };
const details: TurnJournalDetails = {
  turnId,
  sessionId,
  summary,
  missing: [],
  changes: [],
  codeChanges: [
    receipt("workspaces/raft", [{ ...chart, path: "mast.md" }, null]),
    receipt("workspaces/argo", [chart]),
  ],
};

let renderer: Root | undefined, root: BrainUiRoot | undefined, host: HTMLDivElement | undefined;
afterEach(() => {
  if (renderer) flushSync(() => renderer!.unmount());
  root?.dispose();
  host?.remove();
  renderer = root = host = undefined;
});

test("a damaged checkout receipt reads as incomplete without a revert, and its sibling still reverts", async () => {
  const requests: { path: string; body: unknown }[] = [];
  root = createBrainUiRoot({
    storage: null,
    request: async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      if (init?.method === "POST")
        requests.push({ path, body: JSON.parse(String(init.body)) as unknown });
      if (path.endsWith("/journal")) return Response.json(details);
      if (path.endsWith("/code/revert")) return Response.json({ id: "return", status: "restored" });
      if (path.endsWith("/revert")) return Response.json({ receipt: null });
      if (path.endsWith("/plan")) return Response.json({ turnId, action: "revert", paths: [] });
      if (path.endsWith("/google/inverses"))
        return Response.json({
          inverses: [],
          truncated: false,
          unknown: { count: 0, changes: [] },
        });
      throw new Error(`Unexpected journal request: ${path}`);
    },
  });
  root.stores.chat.getState().setActiveSession(sessionId);
  host = document.createElement("div");
  document.body.append(host);
  renderer = createRoot(host);
  flushSync(() =>
    renderer!.render(
      <BrainUiProvider root={root!}>
        <TurnJournal turnId={turnId} summary={summary} />
      </BrainUiProvider>,
    ),
  );
  await userEvent.click(page.getByRole("button", { name: /changed file/ }));

  const damaged = page.getByRole("region", { name: "Code changes workspaces/raft" }),
    intact = page.getByRole("region", { name: "Code changes workspaces/argo" });
  await expect.element(damaged, { message: "THE_DRAWER_SURVIVES_THE_DAMAGE" }).toBeVisible();
  await expect.element(damaged).toHaveTextContent("Path list unavailable");
  await expect.element(damaged).toHaveTextContent("Incomplete endpoint capture");
  expect(damaged.element().textContent, "A_PARTIAL_LIST_IS_NOT_SHOWN").not.toContain("mast.md");
  expect(
    damaged.getByRole("button", { name: "Revert code changes" }).elements(),
    "NO_REVERT_WITHOUT_ITS_PATHS",
  ).toHaveLength(0);

  await expect.element(intact).toHaveTextContent("chart.md · modified");
  await userEvent.click(intact.getByRole("button", { name: "Revert code changes" }));
  await userEvent.click(intact.getByRole("button", { name: "Confirm code revert" }));
  await expect
    .element(intact.getByRole("status"))
    .toHaveTextContent("Checkout paths restored. Commits and branch refs are unchanged.");
  expect(
    requests.filter(({ path }) => path.endsWith("/code/revert")),
    "ONLY_THE_INTACT_CHECKOUT_IS_REVERTED",
  ).toEqual([
    {
      path: `/api/sessions/${sessionId}/turns/${turnId}/journal/code/revert`,
      body: { checkout: "workspaces/argo", id: expect.any(String) as string },
    },
  ]);
});
