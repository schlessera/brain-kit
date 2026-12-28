import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ToolCallTimeline } from "../../src/components/chat/tool-call-timeline.js";
import { googleApproval } from "../fixtures/google-approval.js";
import { mount } from "./hit-reach-scene.js";
import { OWNED, edgeOwners, touchFloor, scrollForReach } from "./hit-reach.js";

function approvalEdges(button: HTMLElement) {
  scrollForReach(button);
  expect(touchFloor(button)).toBe("met");
  return edgeOwners(button, 44);
}

for (const width of [320, 1280])
  test(`Google approval Allow and Deny own their reach at ${width}`, async (ctx) => {
    const scene = await mount(ctx, width, async () => {
      throw new Error("No approval lookup");
    });
    const replies: unknown[] = [];
    const tools = (["gmail.draft.send", "gmail.modify"] as const).map((operation, index) => ({
      id: `google-${index}`,
      name: index ? "brain_google_gmail_modify" : "brain_google_gmail_send",
      status: "pending_approval" as const,
      approvalKind: "google" as const,
      inputJson: "",
      input: googleApproval(operation, index === 0),
    }));
    scene.draw(
      <div className="px-4 md:px-6">
        <ToolCallTimeline
          live
          toolCalls={tools}
          onApproval={(drawn, ...args) => {
            replies.push([drawn.id, ...args]);
          }}
        />
      </div>,
    );
    const buttons = [
      ...scene.host.querySelectorAll<HTMLElement>("[data-kit-approval-actions] [role=button]"),
    ];
    expect(buttons).toHaveLength(4);
    // These are full-size buttons. Their paint can meet the size floor even
    // when the action is entirely clipped. Exercise the same probe both ways.
    const panel = scene.host;
    const deny = buttons[3]!;
    panel.style.height = "160px";
    panel.style.overflow = "hidden";
    const resting = panel.scrollTop;
    expect(deny.getBoundingClientRect().top).toBeGreaterThan(panel.getBoundingClientRect().bottom);
    expect.soft(approvalEdges(deny), "APPROVAL_HIDDEN_EDGES_AT_REST").not.toEqual(OWNED);
    expect.soft(panel.scrollTop, "APPROVAL_HIDDEN_OFFSET_PRESERVED").toBe(resting);
    panel.style.overflow = "auto";
    expect(approvalEdges(deny), "APPROVAL_SCROLLABLE_EDGES").toEqual(OWNED);
    expect(panel.scrollTop, "APPROVAL_PANEL_SCROLLED").toBeGreaterThan(resting);
    panel.scrollTop = resting;
    panel.style.removeProperty("overflow");
    panel.style.removeProperty("height");

    for (const button of buttons) expect(approvalEdges(button)).toEqual(OWNED);
    await userEvent.click(page.getByRole("button", { name: /^Send email/ }));
    await userEvent.click(buttons[3]!);
    expect(replies).toEqual([
      ["google-0", true, undefined],
      ["google-1", false, undefined],
    ]);
  });
