// A retained checkout receipt damaged outside the product still renders (#4430).
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { CodeChangeReceipt } from "@schlessera/brain-ui-sdk/protocol";

import { CodeChanges } from "../src/components/chat/code-changes.js";

const oid = "a".repeat(40);
const receipt = (paths: unknown) =>
  ({
    checkout: "workspaces/argo",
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
const render = (paths: unknown) =>
  renderToStaticMarkup(
    <CodeChanges receipt={receipt(paths)} sessionId="ithaca" turnId="voyage" canRevert />,
  );
const chart = { path: "chart.md", kind: "modified", untracked: false };

for (const [name, paths] of Object.entries({
  "not a list": null,
  "a null entry": [chart, null],
  "an entry without a path": [chart, { kind: "added" }],
  "an unknown change kind": [chart, { path: "raft.md", kind: "scuttled" }],
}))
  test(`an unusable path list reads as incomplete and offers no revert: ${name}`, () => {
    const html = render(paths);
    expect(html).toContain("Path list unavailable");
    expect(html).toContain("Incomplete endpoint capture");
    expect(html, "A_PARTIAL_LIST_IS_NOT_SHOWN_AS_THE_CHANGE").not.toContain("chart.md");
    expect(html, "NO_REVERT_WITHOUT_ITS_PATHS").not.toContain("Revert code changes");
  });

test("a usable path list is shown and can be reverted", () => {
  const html = render([chart]);
  expect(html).toContain("1 paths");
  expect(html).toContain("chart.md · modified");
  expect(html).toContain("Revert code changes");
  expect(html).not.toContain("Incomplete endpoint capture");
});
