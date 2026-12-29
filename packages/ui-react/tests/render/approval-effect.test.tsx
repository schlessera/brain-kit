// A destructive-command approval says what the command will do (#112): the
// matched confirm pattern's effect reaches the card as the request's
// description, and both places a pending approval is drawn show it. Same
// containment contract as the smoke-*.test.tsx files: the DOM module first,
// `afterAll(unregisterDom)`, queries off `render()` and never `screen`.
import {
  registerApprovalEffectDom,
  unregisterApprovalEffectDom as unregisterDom,
} from "./approval-effect-dom.js";
registerApprovalEffectDom();

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, isInaccessible, render, within } from "@testing-library/react";

import { ApprovalCard } from "../../src/components/activity/approval-card.js";
import { ToolMessage } from "../tool-message.js";
import type { ToolCall } from "../../src/stores/chat-store.js";

afterEach(cleanup);
afterAll(async () => {
  await unregisterDom();
});

const EFFECT = "delete a directory and everything inside it";

function pending(overrides: Partial<ToolCall> = {}): ToolCall {
  return {
    id: "t1",
    name: "Bash",
    input: { command: "rm -rf notes/old" },
    inputJson: '{"command":"rm -rf notes/old"}',
    status: "pending_approval",
    approvalKind: "command",
    approvalDescription: EFFECT,
    ...overrides,
  };
}

describe("the effect of a confirmed command, on the card", () => {
  test("the Actions-pane card shows it", () => {
    const view = render(
      <ApprovalCard tool={pending()} origin="this conversation" keys={false} onDecide={() => {}} />,
    );
    const card = view.getByRole("group", { name: "Approval: Bash" });
    expect(card.textContent).toContain(EFFECT);
  });

  test("the transcript's card shows it", () => {
    const view = render(<ToolMessage toolCalls={[pending()]} onApproval={() => {}} />);
    // Collapsed timeline cells stay mounted. Require the card and its effect on screen.
    const card = view.getByRole("group", { name: "Approval: Bash" });
    expect(isInaccessible(within(card).getByText(EFFECT))).toBe(false);
  });

  test("a tool grant shows no line: its description is the runtime's, not an effect", () => {
    const grant = pending({
      name: "mcp__external__publish",
      input: { id: 7 },
      inputJson: '{"id":7}',
      approvalKind: "tool",
      approvalDescription: 'Tool "mcp__external__publish" is not auto-allowed in this deployment.',
    });
    const card = render(
      <ApprovalCard tool={grant} origin="this conversation" keys={false} onDecide={() => {}} />,
    );
    const action = card.getByRole("group", { name: "Approval: publish" });
    expect(isInaccessible(within(action).getByText("publish"))).toBe(false);
    expect(card.container.textContent).not.toContain("not auto-allowed");
    cleanup();
    const transcript = render(<ToolMessage toolCalls={[grant]} onApproval={() => {}} />);
    const approval = transcript.getByRole("group", { name: "Approval: publish" });
    expect(isInaccessible(within(approval).getByText(grant.name))).toBe(false);
    expect(transcript.container.textContent).not.toContain("not auto-allowed");
  });

  test("once decided, the transcript no longer shows it, even with the details open", () => {
    // Pending first, so the line is on screen; then decided, and the details
    // reopened by hand — the entry collapses on a decision, and a collapsed
    // entry would hide the line whether or not the pending guard held.
    const view = render(<ToolMessage live toolCalls={[pending()]} onApproval={() => {}} />);
    const card = view.getByRole("group", { name: "Approval: Bash" });
    expect(isInaccessible(within(card).getByText(EFFECT))).toBe(false);

    view.rerender(
      <ToolMessage live toolCalls={[pending({ status: "approved" })]} onApproval={() => {}} />,
    );
    // The header repeats the command even when the input is closed.
    const inputs = () =>
      view.queryAllByText("rm -rf notes/old").filter((el) => !el.closest("button"));
    expect(inputs()).toHaveLength(0);
    fireEvent.click(view.getByRole("button", { name: /^Bash/ }));
    expect(inputs().some((el) => !isInaccessible(el))).toBe(true);
    expect(view.container.textContent ?? "").not.toContain(EFFECT);
  });
});

// A tainted session's new destination asks (#3430). The host sends a
// `Network` command approval whose input carries the destination as `target`
// and whose description names what tainted the session and what allowing
// does; both cards draw them, from the existing request shape.
describe("a tainted session's destination card", () => {
  const COPY =
    "This session fetched a web page, so content you did not write may be steering it. " +
    "Allow it to connect to aeaea.example:443? Allowing lets it send data to aeaea.example for the rest of this session without asking again.";
  const network = pending({
    id: "net-1",
    name: "Network",
    input: { host: "aeaea.example", port: 443, method: "CONNECT", target: "aeaea.example:443" },
    inputJson:
      '{"host":"aeaea.example","port":443,"method":"CONNECT","target":"aeaea.example:443"}',
    approvalDescription: COPY,
  });

  test("the Actions-pane card names the destination, the taint source and the consequence", () => {
    const view = render(
      <ApprovalCard tool={network} origin="this conversation" keys={false} onDecide={() => {}} />,
    );
    const card = view.getByRole("group", { name: "Approval: Network" });
    expect(card.textContent, "TAINTED_CARD_DESTINATION").toContain("aeaea.example:443");
    expect(card.textContent, "TAINTED_CARD_SOURCE").toContain("This session fetched a web page");
    expect(card.textContent, "TAINTED_CARD_CONSEQUENCE").toContain("for the rest of this session");
  });

  test("the transcript's card says the same and offers no always-allow", () => {
    const view = render(<ToolMessage toolCalls={[network]} onApproval={() => {}} />);
    const card = view.getByRole("group", { name: "Approval: Network" });
    const panel = within(card);
    expect(panel.getAllByText("aeaea.example:443").some((el) => !isInaccessible(el))).toBe(true);
    expect(isInaccessible(panel.getByText(COPY))).toBe(false);
    expect(panel.getByRole("button", { name: /^Allow/ })).toBeTruthy();
    expect(view.container.textContent?.toLowerCase(), "TAINTED_CARD_NOT_REMEMBERED").not.toContain(
      "always",
    );
  });
});
