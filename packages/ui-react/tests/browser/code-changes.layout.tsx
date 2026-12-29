import { afterEach, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type { CodeChangeReceipt, TurnJournalSummary } from "@schlessera/brain-ui-sdk/protocol";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { TurnJournal } from "../../src/components/chat/turn-journal.js";

// The checkout entry of a turn's history (#4368): what a refused, unseen or
// never recorded revert leaves behind, and which endpoint a review belongs to.
const turnId = "odysseus-journal",
  at = Date.UTC(2026, 6, 12);
const oid = (letter: string) => letter.repeat(40);
const summary = (state: "recording" | "complete"): TurnJournalSummary => ({
  state,
  changedFiles: 1,
  steeringFiles: 0,
  keptFiles: 1,
  costUsd: null,
  costIsEstimate: null,
  profile: "governed",
  actor: "interactive",
  model: null,
  policyHash: null,
  sharedAttribution: false,
  observedAt: state === "complete" ? at + 1 : at,
});
const receipt = (state: CodeChangeReceipt["state"], tree: string): CodeChangeReceipt => ({
  checkout: "workspaces/argo",
  state,
  head_before: { commit: oid("a"), ref: "refs/heads/main" },
  head_after: { commit: oid("a"), ref: "refs/heads/main" },
  tree_before: oid("b"),
  tree_after: tree,
  paths: [{ path: "chart.md", kind: "modified", untracked: false }],
  bytes: 16,
  untracked: 0,
  ignore_changed: false,
});

type Answer = () => Response | Promise<Response>;
let renderer: Root | undefined, root: BrainUiRoot | undefined, host: HTMLDivElement | undefined;
afterEach(() => {
  if (renderer) flushSync(() => renderer!.unmount());
  root?.dispose();
  host?.remove();
  renderer = root = host = undefined;
});

function scene(answers: { revert?: Answer; status?: Answer; preview?: Answer } = {}) {
  const served = { receipt: receipt("complete", oid("c")), summary: summary("complete") },
    posts: string[] = [],
    reads: string[] = [];
  root = createBrainUiRoot({
    storage: null,
    request: async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      if (path.endsWith("/journal/code/preview"))
        return (
          answers.preview?.() ??
          Response.json({ inline: true, diff: `@@ -1 +1 @@\n-Ithaca\n+Scheria\n` })
        );
      if (path.endsWith("/journal/code/revert")) {
        posts.push((JSON.parse(String(init!.body)) as { id: string }).id);
        return answers.revert!();
      }
      if (path.includes("/journal/code/revert/")) {
        reads.push(path.split("/").at(-1)!);
        return answers.status!();
      }
      if (path.endsWith("/journal"))
        return Response.json({
          turnId,
          sessionId: "ithaca",
          summary: served.summary,
          missing: [],
          changes: [],
          codeChanges: [served.receipt],
        });
      if (path.endsWith("/plan")) return Response.json({ turnId, action: "revert", paths: [] });
      if (path.endsWith("/revert")) return Response.json({ receipt: null });
      if (path.endsWith("/google/inverses"))
        return Response.json({
          inverses: [],
          truncated: false,
          unknown: { count: 0, changes: [] },
        });
      throw new Error(`Unexpected journal request: ${path}`);
    },
  });
  root.stores.chat.getState().setActiveSession("ithaca");
  host = document.createElement("div");
  document.body.append(host);
  renderer = createRoot(host);
  const show = () =>
    flushSync(() =>
      renderer!.render(
        <BrainUiProvider root={root!}>
          <TurnJournal turnId={turnId} summary={served.summary} />
        </BrainUiProvider>,
      ),
    );
  show();
  return { served, posts, reads, show };
}
const button = (name: string) => page.getByRole("button", { name, exact: true });
const history = () => page.getByRole("button", { name: /changed file/ });
const changes = page.getByRole("region", { name: "Code changes workspaces/argo" });
async function revert() {
  await userEvent.click(button("Revert code changes"));
  await userEvent.click(button("Confirm code revert"));
}
const refused = (status: number, error: string) => () => Response.json({ error }, { status });

test("a refused revert is shown and leaves revert available", async () => {
  const { posts } = scene({ revert: refused(409, "Argo is no longer eligible.") });
  await userEvent.click(history());
  await revert();
  await expect
    .element(changes, { message: "THE_REFUSAL_IS_SHOWN" })
    .toHaveTextContent("The revert was refused. Argo is no longer eligible.");
  await expect
    .element(button("Revert code changes"), { message: "REVERT_IS_AVAILABLE_AGAIN" })
    .toBeVisible();
  expect(button("Check original operation").elements(), "A_REFUSAL_LEAVES_NO_OPERATION").toEqual(
    [],
  );
  await revert();
  await expect
    .poll(() => new Set(posts).size, { message: "A_NEW_ATTEMPT_HAS_ITS_OWN_IDENTITY" })
    .toBe(2);
});

test("a lost response keeps its operation through closing the history, until its result is read", async () => {
  let recorded = false;
  const { posts, reads } = scene({
    revert: refused(502, "Bad gateway"),
    status: () =>
      recorded
        ? Response.json({ id: "", status: "restored" })
        : Response.json({ id: "", status: "unknown", error: "Still settling." }),
  });
  await userEvent.click(history());
  await revert();
  await expect.element(changes).toHaveTextContent("The response was lost.");
  await userEvent.click(history());
  await expect.poll(() => changes.elements().length).toBe(0);
  await userEvent.click(history());
  await expect
    .element(button("Check original operation"), { message: "THE_OPERATION_SURVIVES_REOPENING" })
    .toBeVisible();
  await expect.element(changes).toHaveTextContent("The result of the last revert was not seen.");
  expect(button("Revert code changes").elements(), "NO_SECOND_REVERT_WHILE_UNSEEN").toEqual([]);
  await userEvent.click(button("Check original operation"));
  await expect.element(changes).toHaveTextContent("Still settling.");
  recorded = true;
  await userEvent.click(button("Check original operation"));
  await expect.element(changes).toHaveTextContent("Checkout paths restored.");
  expect(reads, "ONLY_THE_ORIGINAL_IDENTITY_IS_READ").toEqual([posts[0], posts[0]]);
  await userEvent.click(history());
  await expect.poll(() => changes.elements().length).toBe(0);
  await userEvent.click(history());
  await expect
    .element(button("Revert code changes"), { message: "A_SETTLED_OPERATION_IS_FORGOTTEN" })
    .toBeVisible();
});

test("an operation the server never recorded is cleared", async () => {
  scene({
    revert: () => Promise.reject(new TypeError("Failed to fetch")),
    status: refused(404, "No such code history operation."),
  });
  await userEvent.click(history());
  await revert();
  await expect.element(changes).toHaveTextContent("The response was lost.");
  await userEvent.click(button("Check original operation"));
  await expect.element(changes).toHaveTextContent("The original revert was never recorded.");
  await expect
    .element(button("Revert code changes"), { message: "UNRECORDED_IS_CLEARED" })
    .toBeVisible();
});

test("a live turn's changes are reviewed when it ends, and a review belongs to one endpoint", async () => {
  let preview = Promise.withResolvers<Response>();
  const diff = (word: string) =>
    Response.json({ inline: true, diff: `@@ -1 +1 @@\n-Ithaca\n+${word}\n` });
  const { served, show } = scene({ preview: () => preview.promise });
  served.summary = summary("recording");
  served.receipt = receipt("recording", oid("c"));
  show();
  await userEvent.click(history());
  await expect
    .element(changes, { message: "A_LIVE_TURN_SAYS_WHEN" })
    .toHaveTextContent("You can review these changes when the turn ends.");
  expect(button("Review code changes").elements(), "NO_REVIEW_WHILE_RECORDING").toEqual([]);

  served.summary = summary("complete");
  served.receipt = receipt("complete", oid("c"));
  show();
  await userEvent.click(button("Review code changes"));
  preview.resolve(diff("Scheria"));
  await expect.element(changes).toHaveTextContent("Scheria");
  await userEvent.click(button("Revert code changes"));
  await expect.element(button("Confirm code revert")).toBeVisible();

  served.summary = { ...summary("complete"), observedAt: at + 2 };
  served.receipt = receipt("complete", oid("d"));
  show();
  await expect
    .poll(() => changes.element().textContent, { message: "A_STALE_REVIEW_IS_CLEARED" })
    .not.toContain("Scheria");
  expect(button("Confirm code revert").elements(), "A_STALE_CONFIRMATION_IS_CLEARED").toEqual([]);

  // An answer that was still on its way belongs to the endpoint it was asked for.
  preview = Promise.withResolvers();
  await userEvent.click(button("Review code changes"));
  served.summary = { ...summary("complete"), observedAt: at + 3 };
  served.receipt = { ...receipt("complete", oid("e")), bytes: 99 };
  show();
  await expect.element(changes).toHaveTextContent("99 changed bytes");
  preview.resolve(diff("Ogygia"));
  await expect
    .poll(() => button("Review code changes").element().getAttribute("aria-disabled"))
    .not.toBe("true");
  expect(changes.element().textContent, "A_LATE_REVIEW_IS_NOT_SHOWN").not.toContain("Ogygia");
});

test("a restore that left differences names them, and a cut path list says so", async () => {
  const { served, show } = scene({
    revert: () =>
      Response.json({
        id: "",
        status: "restored",
        residual: {
          paths: [{ path: "raft.md", kind: "added" }],
          paths_total: 1200,
          paths_truncated: true,
        },
      }),
  });
  await userEvent.click(history());
  await revert();
  await expect
    .element(changes, { message: "A_PARTIAL_RESTORE_IS_NOT_A_PLAIN_ONE" })
    .toHaveTextContent("the checkout still differs from its earlier state");
  const left = changes.getByRole("group", { name: "Remaining differences" });
  await expect.element(left).toHaveTextContent("raft.md · added");
  await expect
    .element(left, { message: "A_CUT_LIST_SAYS_SO" })
    .toHaveTextContent("Showing 1 of 1200 paths.");
  served.summary = { ...summary("complete"), observedAt: at + 2 };
  served.receipt = receipt("complete", oid("d"));
  show();
  await expect
    .poll(() => left.elements().length, { message: "ANOTHER_ENDPOINT_HAS_ITS_OWN_RESULT" })
    .toBe(0);
});
