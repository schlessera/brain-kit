/**
 * The Activity page's card for a schedule request (#916), in the real page: a
 * phone and a desktop width both paint the whole request, above the buttons
 * that approve it. `approval-effect.test.tsx` holds the card to the host's own
 * requests; the ones here have the same shape.
 */
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type { ClientMessage } from "@schlessera/brain-ui-sdk/protocol";
import { ActivityPage } from "../../src/components/activity/activity-page.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";

let renderer: Root | undefined,
  root: BrainUiRoot | undefined,
  host: HTMLDivElement | undefined,
  styles: HTMLStyleElement;
let viewport: { width: number; height: number },
  outer: { width: number; height: number },
  previousTheme: string | undefined;
beforeAll(async () => {
  styles = document.createElement("style");
  styles.textContent = await commands.formConsumerStyles();
  document.head.append(styles);
});
afterAll(() => styles.remove());
afterEach(async () => {
  if (renderer) flushSync(() => renderer!.unmount());
  root?.dispose();
  host?.remove();
  renderer = undefined;
  root = undefined;
  host = undefined;
  if (previousTheme === undefined) delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = previousTheme;
  await page.viewport(viewport.width, viewport.height);
  await commands.formViewport(outer.width - 100, outer.height - 120);
});

const TARGET = `notes/${"harbour-".repeat(20)}ithaca.md`;
const definition = {
  prompt: `Read the harbour notes and report outstanding checks.\n${"Count the oars again. ".repeat(250)}\nLAST LINE OF THE PROMPT`,
  when: {
    kind: "cron",
    cron: "0 7 * * 1-5",
    timeZone: "Europe/Athens",
    endAt: "2026-09-01T00:00:00.000Z",
  },
  scope: {
    operation: "Report outstanding Ithaca checks",
    tools: [{ name: "brain_read", inputs: { path: TARGET } }],
    targets: [TARGET],
    egress: [],
    variableInputs: [],
  },
  limits: { attemptTimeoutMs: 600_000, maxOperations: 3 },
  notifyOnSuccess: false,
};
const REQUESTS = {
  schedule_task: {
    ...definition,
    zoneSource: "explicit",
    executionPolicy: {
      backendId: "fixture",
      profileId: null,
      inferenceOrigins: ["https://inference.example"],
    },
    proposal: {
      id: "proposal_ithaca",
      fingerprint: "0123456789abcdef".repeat(4),
      expiresAt: "2026-07-13T06:00:00.000Z",
    },
  },
  cancel_scheduled_task: {
    task: {
      id: "task_ithaca",
      state: "active",
      nextDueAt: "2026-07-13T04:00:00.000Z",
      creatorPrincipalId: "principal_penelope",
      ...definition,
    },
  },
} as const;

for (const width of [320, 1280])
  for (const [backend, prefix] of [
    ["claude", "mcp__brain-ui__"],
    ["pi", ""],
  ] as const)
    for (const operation of ["schedule_task", "cancel_scheduled_task"] as const)
      test(`${width} ${backend} ${operation}: the Activity page paints the whole request above its decision`, async () => {
        viewport = { width: innerWidth, height: innerHeight };
        previousTheme = document.documentElement.dataset.theme;
        document.documentElement.dataset.theme = width === 320 ? "dark" : "light";
        outer = await commands.formViewport(width, 900);
        await page.viewport(width, 900);
        const sent: ClientMessage[] = [];
        const app = createBrainUiRoot({
          storage: null,
          request: async () => {
            throw new Error("No schedule lookup");
          },
        });
        root = app;
        app.connection.send = (frame) => {
          sent.push(frame);
          return true;
        };
        const chat = app.stores.chat.getState();
        chat.setActiveSession("ithaca");
        chat.startAssistantMessage("ithaca", "turn-ithaca");
        const input = REQUESTS[operation];
        chat.requestToolApproval(
          "ithaca",
          "schedule-ithaca",
          `${prefix}${operation}`,
          input,
          "What approving does.",
          "command",
          false,
          "turn-ithaca",
        );
        host = document.createElement("div");
        host.style.cssText = "height:900px;display:flex;flex-direction:column";
        document.body.append(host);
        renderer = createRoot(host);
        flushSync(() =>
          renderer!.render(
            <BrainUiProvider root={app}>
              <ActivityPage />
            </BrainUiProvider>,
          ),
        );
        await expect.poll(() => host!.querySelector("[data-approval-card]")).not.toBeNull();
        const card = host.querySelector<HTMLElement>("[data-approval-card]")!;
        const request = card.querySelector<HTMLElement>("[data-plain-input]");
        expect(request, "REQUEST_IS_DRAWN").not.toBeNull();
        for (const [key, value] of Object.entries(input))
          expect(request!.textContent, `REQUEST_FIELD ${key}`).toContain(
            `${key}:${typeof value === "string" ? value : JSON.stringify(value, null, 1)}`,
          );

        // All of it is painted: nothing between the text and the card clips it or scrolls on its own,
        // and no line leaves the card sideways.
        for (const node of [card, ...card.querySelectorAll<HTMLElement>("*")]) {
          if (!node.contains(request) && !request!.contains(node)) continue;
          expect(getComputedStyle(node).overflowY, "NOTHING_CLIPS_THE_REQUEST").toBe("visible");
        }
        const text = document.createRange();
        text.selectNodeContents(request!);
        const box = card.getBoundingClientRect();
        for (const line of text.getClientRects()) {
          expect(line.left, "LINE_INSIDE_THE_CARD").toBeGreaterThanOrEqual(box.left);
          expect(line.right, "LINE_INSIDE_THE_CARD").toBeLessThanOrEqual(box.right);
        }
        expect(box.right, "CARD_INSIDE_THE_PAGE").toBeLessThanOrEqual(width);

        // The decision comes after the request, and scrolling reaches it.
        const allow = [...card.querySelectorAll<HTMLElement>('[role="button"]')].find(
          (button) => button.textContent?.trim() === "Allow",
        )!;
        expect(allow.getBoundingClientRect().top, "DECISION_AFTER_THE_REQUEST").toBeGreaterThan(
          request!.getBoundingClientRect().bottom,
        );
        card.scrollIntoView({ block: "start" });
        await page.screenshot({
          path: `../../.vitest-attachments/schedule-approval/${operation}-${backend}-${width}-top.png`,
        });
        allow.scrollIntoView({ block: "end" });
        await page.screenshot({
          path: `../../.vitest-attachments/schedule-approval/${operation}-${backend}-${width}-end.png`,
        });
        await userEvent.click(allow);
        await expect.poll(() => sent.length).toBe(1);
        expect(sent[0]).toMatchObject({
          type: "tool_approval",
          toolUseId: "schedule-ithaca",
          channel: "card",
        });
      });
