/// <reference types="@vitest/browser-playwright" />
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ActionCard, Button, Surface, TextButton } from "@schlessera/brain-ui-kit";
import type { ActivityIntent } from "@schlessera/brain-ui-sdk/protocol";

import { IntentCard } from "../../src/components/activity/activity-views.js";
import { installConsumerStyles } from "./harness.js";

installConsumerStyles();

let cleanupHost: (() => void) | null = null;

afterEach(() => {
  cleanupHost?.();
  cleanupHost = null;
  delete document.documentElement.dataset.theme;
  document.documentElement.classList.remove("dark");
});

function mountHost(node: React.ReactElement, theme: "dark" | "light" = "dark") {
  document.documentElement.dataset.theme = theme;
  document.documentElement.classList.toggle("dark", theme === "dark");
  const host = document.createElement("div");
  host.style.padding = "16px";
  host.style.maxWidth = "480px";
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() => root.render(node));
  cleanupHost = () => {
    flushSync(() => root.unmount());
    host.remove();
  };
  return host;
}

const SAMPLE_INTENT: ActivityIntent = {
  id: 1,
  runId: "run-ithaca-42",
  spanId: null,
  kind: "failure",
  tag: "job:harbour-beacon",
  title: "Morning tide brief failed",
  body: "The harbour beacon script exited before writing the note.",
  status: "sent",
  acknowledged: false,
  createdAt: Date.parse("2026-07-12T08:00:00.000Z"),
  lastError: "beacon exited with status 1",
};

for (const theme of ["dark", "light"] as const) {
  test(`${theme}: IntentCard Dismiss activates once on Enter, Space, and pointer click without opening the outer card`, async () => {
    await page.viewport(1280, 900);
    const onOpen = vi.fn();
    const onDismiss = vi.fn();
    const host = mountHost(
      <IntentCard intent={SAMPLE_INTENT} when="2m ago" onOpen={onOpen} onDismiss={onDismiss} />,
      theme,
    );

    const card = host.querySelector<HTMLElement>("button.bk-stretched-trigger")!;
    const dismiss = page
      .getByRole("button", { name: "Dismiss", exact: true })
      .element() as HTMLButtonElement;
    expect(card, "outer ActionCard uses stretched native button").toBeTruthy();
    expect(card.tagName, "outer ActionCard trigger is a native button").toBe("BUTTON");
    expect(dismiss.tagName, "Dismiss is a native button").toBe("BUTTON");

    // Enter on nested Dismiss button: dismisses once, never opens outer card.
    dismiss.focus();
    expect(document.activeElement).toBe(dismiss);
    await userEvent.keyboard("{Enter}");
    expect(onDismiss, "INTENT_DISMISS_ENTER_ONCE").toHaveBeenCalledTimes(1);
    expect(onOpen, "INTENT_DISMISS_ENTER_NO_OPEN").toHaveBeenCalledTimes(0);

    // Space on nested Dismiss button: dismisses once, never opens outer card.
    dismiss.focus();
    expect(document.activeElement).toBe(dismiss);
    await userEvent.keyboard(" ");
    expect(onDismiss, "INTENT_DISMISS_SPACE_ONCE").toHaveBeenCalledTimes(2);
    expect(onOpen, "INTENT_DISMISS_SPACE_NO_OPEN").toHaveBeenCalledTimes(0);

    // Pointer click on nested Dismiss button: dismisses once, never opens outer card.
    await userEvent.click(dismiss);
    expect(onDismiss, "INTENT_DISMISS_POINTER_ONCE").toHaveBeenCalledTimes(3);
    expect(onOpen, "INTENT_DISMISS_POINTER_NO_OPEN").toHaveBeenCalledTimes(0);

    // Enter directly on the outer ActionCard: opens once, never dismisses.
    card.focus();
    expect(document.activeElement).toBe(card);
    await userEvent.keyboard("{Enter}");
    expect(onOpen, "INTENT_CARD_ENTER_ONCE").toHaveBeenCalledTimes(1);
    expect(onDismiss, "INTENT_CARD_ENTER_NO_DISMISS").toHaveBeenCalledTimes(3);

    // Space directly on the outer ActionCard: opens once, never dismisses.
    card.focus();
    expect(document.activeElement).toBe(card);
    await userEvent.keyboard(" ");
    expect(onOpen, "INTENT_CARD_SPACE_ONCE").toHaveBeenCalledTimes(2);
    expect(onDismiss, "INTENT_CARD_SPACE_NO_DISMISS").toHaveBeenCalledTimes(3);

    // Pointer click on the outer ActionCard title text: opens once, never dismisses.
    await userEvent.click(page.getByText("Morning tide brief failed"));
    expect(onOpen, "INTENT_CARD_POINTER_ONCE").toHaveBeenCalledTimes(3);
    expect(onDismiss, "INTENT_CARD_POINTER_NO_DISMISS").toHaveBeenCalledTimes(3);
  });

  test(`${theme}: IntentCard Latest error <pre> stays scrollable and selectable`, async () => {
    await page.viewport(1280, 900);
    const onOpen = vi.fn();
    const onDismiss = vi.fn();
    const longError = Array.from(
      { length: 24 },
      (_, i) => `frame ${i + 1}: beacon script exited at harbour-watch.ts`,
    ).join("\n");
    const host = mountHost(
      <IntentCard
        intent={{ ...SAMPLE_INTENT, lastError: longError }}
        when="2m ago"
        onOpen={onOpen}
        onDismiss={onDismiss}
      />,
      theme,
    );

    const pre = host.querySelector<HTMLPreElement>('pre[aria-label="Latest error"]')!;
    expect(pre, "Latest error <pre> renders").not.toBeNull();
    expect(pre.scrollHeight, "Latest error <pre> overflows max-h-32").toBeGreaterThan(
      pre.clientHeight,
    );

    const rect = pre.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    expect(hit, "pointer hits <pre> above stretched trigger overlay").toBe(pre);

    // Clicking and selecting inside <pre> never activates the outer ActionCard.
    await userEvent.click(pre);
    expect(onOpen, "INTENT_PRE_CLICK_NO_OPEN").toHaveBeenCalledTimes(0);

    const range = document.createRange();
    range.selectNodeContents(pre);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(selection.toString(), "Latest error text is selectable").toContain("frame 1:");
    selection.removeAllRanges();

    pre.scrollTop = 48;
    expect(pre.scrollTop, "Latest error <pre> scrolls").toBeGreaterThan(0);

    // Clicking the card body outside <pre> still opens the card once.
    const body = page.getByText("The harbour beacon script exited before writing the note.");
    await userEvent.click(body, { force: true });
    expect(onOpen, "INTENT_BODY_CLICK_OPENS_ONCE").toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(0);
  });

  test(`${theme}: ActionCard and Surface ignore nested interactive controls on Enter, Space, and click while activating directly`, async () => {
    await page.viewport(1280, 900);
    const onCardOpen = vi.fn();
    const onCardAction = vi.fn();
    const onHeadAction = vi.fn();
    const onDisabledAction = vi.fn();
    const onSurfaceOpen = vi.fn();
    const onSurfaceAction = vi.fn();

    const host = mountHost(
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        <div data-direct-action-card="">
          <ActionCard
            kind="fyi"
            kindLabel="Notice"
            title="Harbour roster"
            body="Direct child controls without a stopPropagation wrapper."
            onClick={onCardOpen}
            headAction={<TextButton tone="meta" label="Why this" onClick={onHeadAction} />}
          >
            <div style={{ display: "flex", gap: 8 }}>
              <Button
                label="Acknowledge"
                tone="quiet"
                size="sm"
                block={false}
                onClick={onCardAction}
              />
              <Button
                label="Locked action"
                tone="quiet"
                size="sm"
                block={false}
                ariaDisabled
                onClick={onDisabledAction}
              />
            </div>
          </ActionCard>
        </div>
        <div data-direct-surface="">
          <Surface label="Watch" onClick={onSurfaceOpen}>
            <div>
              <p>Oars are stowed for dawn.</p>
              <Button
                label="Inspect oars"
                tone="quiet"
                size="sm"
                block={false}
                onClick={onSurfaceAction}
              />
            </div>
          </Surface>
        </div>
      </div>,
      theme,
    );

    const actionCard = host.querySelector<HTMLElement>(
      "[data-direct-action-card] button.bk-stretched-trigger",
    )!;
    const ackBtn = page
      .getByRole("button", { name: "Acknowledge", exact: true })
      .element() as HTMLButtonElement;
    const headBtn = page
      .getByRole("button", { name: "Why this", exact: true })
      .element() as HTMLButtonElement;
    const lockedBtn = page
      .getByRole("button", { name: "Locked action", exact: true })
      .element() as HTMLButtonElement;

    // Direct child native Button inside ActionCard (no caller stopPropagation wrapper).
    ackBtn.focus();
    await userEvent.keyboard("{Enter}");
    expect(onCardAction, "ACTION_CARD_CHILD_ENTER").toHaveBeenCalledTimes(1);
    expect(onCardOpen, "ACTION_CARD_CHILD_ENTER_NO_BUBBLE").toHaveBeenCalledTimes(0);

    ackBtn.focus();
    await userEvent.keyboard(" ");
    expect(onCardAction, "ACTION_CARD_CHILD_SPACE").toHaveBeenCalledTimes(2);
    expect(onCardOpen, "ACTION_CARD_CHILD_SPACE_NO_BUBBLE").toHaveBeenCalledTimes(0);

    await userEvent.click(ackBtn);
    expect(onCardAction, "ACTION_CARD_CHILD_CLICK").toHaveBeenCalledTimes(3);
    expect(onCardOpen, "ACTION_CARD_CHILD_CLICK_NO_BUBBLE").toHaveBeenCalledTimes(0);

    // headAction TextButton inside ActionCard.
    headBtn.focus();
    await userEvent.keyboard("{Enter}");
    expect(onHeadAction, "ACTION_CARD_HEAD_ENTER").toHaveBeenCalledTimes(1);
    expect(onCardOpen, "ACTION_CARD_HEAD_ENTER_NO_BUBBLE").toHaveBeenCalledTimes(0);

    await userEvent.click(headBtn);
    expect(onHeadAction, "ACTION_CARD_HEAD_CLICK").toHaveBeenCalledTimes(2);
    expect(onCardOpen, "ACTION_CARD_HEAD_CLICK_NO_BUBBLE").toHaveBeenCalledTimes(0);

    // ariaDisabled nested Button stays focusable, runs its explanatory handler once per press,
    // and never opens the outer ActionCard.
    lockedBtn.focus();
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    await userEvent.click(lockedBtn, { force: true });
    expect(onDisabledAction, "ACTION_CARD_ARIA_DISABLED_CHILD_EXPLAINS").toHaveBeenCalledTimes(3);
    expect(onCardOpen, "ACTION_CARD_ARIA_DISABLED_CHILD_NO_OPEN").toHaveBeenCalledTimes(0);

    // Direct keyboard & pointer activation on ActionCard itself still works once each.
    actionCard.focus();
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    await userEvent.click(page.getByText("Harbour roster"));
    expect(onCardOpen, "ACTION_CARD_DIRECT_ACTIVATION").toHaveBeenCalledTimes(3);

    // Interactive Surface with nested Button (no caller stopPropagation wrapper).
    const surface = host.querySelector<HTMLElement>(
      "[data-direct-surface] button.bk-stretched-trigger",
    )!;
    const surfaceBtn = page
      .getByRole("button", { name: "Inspect oars", exact: true })
      .element() as HTMLButtonElement;

    surfaceBtn.focus();
    await userEvent.keyboard("{Enter}");
    expect(onSurfaceAction, "SURFACE_CHILD_ENTER").toHaveBeenCalledTimes(1);
    expect(onSurfaceOpen, "SURFACE_CHILD_ENTER_NO_BUBBLE").toHaveBeenCalledTimes(0);

    surfaceBtn.focus();
    await userEvent.keyboard(" ");
    expect(onSurfaceAction, "SURFACE_CHILD_SPACE").toHaveBeenCalledTimes(2);
    expect(onSurfaceOpen, "SURFACE_CHILD_SPACE_NO_BUBBLE").toHaveBeenCalledTimes(0);

    await userEvent.click(surfaceBtn);
    expect(onSurfaceAction, "SURFACE_CHILD_CLICK").toHaveBeenCalledTimes(3);
    expect(onSurfaceOpen, "SURFACE_CHILD_CLICK_NO_BUBBLE").toHaveBeenCalledTimes(0);

    surface.focus();
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    await userEvent.click(page.getByText("Oars are stowed for dawn."), { force: true });
    expect(onSurfaceOpen, "SURFACE_DIRECT_ACTIVATION").toHaveBeenCalledTimes(3);
  });
}
