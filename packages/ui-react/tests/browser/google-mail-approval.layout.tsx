import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type { ClientMessage } from "@schlessera/brain-ui-sdk/protocol";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { GoogleReadAnsweredTurn } from "../../src/components/chat/google-read-answered.js";
import { timelineHeaders } from "./timeline-headers.js";
import { ActivityPage } from "../../src/components/activity/activity-page.js";
import { ToolMessage } from "../tool-message.js";
import { activeChat, useChatStore, type ToolCall } from "../../src/stores/chat-store.js";
import { replyToToolApproval } from "../../src/lib/tool-approval.js";
import { googleApproval } from "../fixtures/google-approval.js";
import { calendarApproval, guest } from "../fixtures/calendar-approval.js";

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
for (const width of [320, 1280])
  for (const theme of ["light", "dark"]) {
    test(`${theme} ${width}: Google send and modify in the chat timeline fit and settle`, async () => {
      viewport = { width: innerWidth, height: innerHeight };
      previousTheme = document.documentElement.dataset.theme;
      outer = await commands.formViewport(width, 1100);
      await page.viewport(width, 1100);
      document.documentElement.dataset.theme = theme;
      const requests: string[] = [],
        sent: ClientMessage[] = [];
      root = createBrainUiRoot({
        storage: null,
        request: async (url) => {
          requests.push(String(url));
          throw new Error("No approval lookup");
        },
      });
      root.stores.ui.getState().setSingleKeyShortcuts(true);
      root.stores.chat.getState().startAssistantMessage(null, "turn-ithaca");
      root.stores.chat
        .getState()
        .requestToolApproval(
          null,
          "google-send",
          "brain_google_gmail_send",
          googleApproval("gmail.draft.send", true),
          undefined,
          "google",
        );
      root.stores.chat
        .getState()
        .requestToolApproval(
          null,
          "google-modify",
          "brain_google_gmail_modify",
          googleApproval(),
          undefined,
          "google",
        );
      root.connection.send = (frame) => {
        sent.push(frame);
        return true;
      };
      const decide = (
        drawn: ToolCall,
        approved: boolean,
        always?: boolean,
        forSession?: boolean | { choice: string; forSession?: boolean },
      ) =>
        replyToToolApproval(
          root!,
          null,
          root!.connection.send,
          drawn,
          approved,
          always,
          forSession,
        );
      function View() {
        const messages = useChatStore((s) => activeChat(s).messages);
        return (
          <div className="px-4 md:px-6">
            <div className="mx-auto max-w-3xl">
              <ToolMessage
                live
                toolCalls={messages.flatMap((m) => m.toolCalls)}
                onApproval={decide}
              />
              <textarea data-composer aria-label="Continue the chat" />
            </div>
          </div>
        );
      }
      host = document.createElement("div");
      host.style.cssText = `width:${width}px;background:var(--bk-color-canvas);color:var(--bk-color-ink)`;
      document.body.append(host);
      renderer = createRoot(host);
      flushSync(() =>
        renderer!.render(
          <BrainUiProvider root={root!}>
            <View />
          </BrainUiProvider>,
        ),
      );
      const cards = [...host.querySelectorAll<HTMLElement>("[data-google-mail-approval]")];
      expect(cards).toHaveLength(2);
      expect(cards[0]!.textContent).toContain("penelope@ithaca.example");
      expect(cards[0]!.querySelector("[data-google-taint-banner]")).not.toBeNull();
      expect(cards[1]!.textContent).toContain("Always allow");
      expect(cards[1]!.querySelector("[data-google-taint-banner]")).toBeNull();
      expect(host.scrollWidth, "timeline has no horizontal overflow").toBeLessThanOrEqual(
        host.clientWidth + 1,
      );
      for (const card of cards)
        expect(card.scrollWidth, "full card fits its timeline slot").toBeLessThanOrEqual(
          card.clientWidth + 1,
        );
      await commands.formViewport(width, Math.ceil(host.scrollHeight) + 32);
      await page.viewport(width, Math.ceil(host.scrollHeight) + 32);
      await page.screenshot({
        element: host,
        path: `../../.vitest-attachments/google-mail-approval/chat-${theme}-${width}.png`,
      });
      const scopes = [...host.querySelectorAll<HTMLElement>("[data-approval-card]")];
      scopes[0]!.focus();
      await userEvent.keyboard("a");
      expect(sent).toEqual([]);
      await userEvent.click(page.getByRole("button", { name: "Send email, irreversible" }));
      await expect.poll(() => sent.length).toBe(1);
      expect(sent[0]).toEqual({ type: "tool_approval", toolUseId: "google-send", channel: "card" });
      await expect.poll(() => document.activeElement).toBe(scopes[1]);
      await userEvent.keyboard("d");
      await expect.poll(() => sent.length).toBe(2);
      expect(sent[1]).toEqual({
        type: "tool_denial",
        toolUseId: "google-modify",
        channel: "card",
        message: "Denied by user",
      });
      expect(host.querySelectorAll("[data-google-mail-approval]")).toHaveLength(0);
      expect(timelineHeaders(host)).toHaveLength(2);
      expect(requests).toEqual([]);
    });
  }

/** A card's two decision labels as drawn, printed key included. */
const decisions = (card: Element) =>
  [...card.querySelectorAll("[data-kit-approval-actions] [data-bk-button]")]
    .slice(0, 2)
    .map((button) => button.querySelector("span")?.textContent ?? "");
for (const surface of ["chat", "Actions pane"] as const)
  for (const effect of ["reversible", "irreversible"] as const)
    test(`${surface}: a real a press never allows a ${effect} trash, d denies it, and a modify keeps its a (#6003)`, async () => {
      viewport = { width: innerWidth, height: innerHeight };
      previousTheme = document.documentElement.dataset.theme;
      outer = await commands.formViewport(1280, 1100);
      await page.viewport(1280, 1100);
      expect(matchMedia("(pointer: fine)").matches, "a fine pointer prints the keys").toBe(true);
      const sent: ClientMessage[] = [];
      const app = createBrainUiRoot({
        storage: null,
        request: async () => {
          throw new Error("No approval lookup");
        },
      });
      root = app;
      app.stores.ui.getState().setSingleKeyShortcuts(true);
      app.connection.send = (frame) => {
        sent.push(frame);
        return true;
      };
      const chat = app.stores.chat.getState();
      chat.setActiveSession("ithaca");
      chat.startAssistantMessage("ithaca", "turn-ithaca");
      const ask = (id: string, tool: string, input: Record<string, unknown>) =>
        chat.requestToolApproval(
          "ithaca",
          id,
          tool,
          input,
          undefined,
          "google",
          false,
          "turn-ithaca",
        );
      const trash = { ...googleApproval("gmail.trash"), effect };
      ask("trash-allowed", "brain_google_gmail_trash", trash);
      ask("trash-denied", "brain_google_gmail_trash", trash);
      ask("modify", "brain_google_gmail_modify", googleApproval());
      const reply = (drawn: ToolCall, approved: boolean, always?: boolean) =>
        replyToToolApproval(app, "ithaca", app.connection.send, drawn, approved, always);
      function View() {
        const messages = useChatStore((s) => activeChat(s).messages);
        return surface === "chat" ? (
          <ToolMessage live toolCalls={messages.flatMap((m) => m.toolCalls)} onApproval={reply} />
        ) : (
          <ActivityPage />
        );
      }
      host = document.createElement("div");
      document.body.append(host);
      renderer = createRoot(host);
      flushSync(() =>
        renderer!.render(
          <BrainUiProvider root={app}>
            <View />
            <textarea data-composer aria-label="Continue the chat" />
          </BrainUiProvider>,
        ),
      );
      const cards = () => [...host!.querySelectorAll<HTMLElement>("[data-approval-card]")];
      const named = (operation: string) =>
        cards().filter((card) =>
          card.querySelector(`[data-google-mail-approval="${operation}"][data-effect]`),
        );
      await expect.poll(() => cards().length).toBe(3);
      for (const card of named("gmail.trash")) {
        expect(card.querySelector("[data-effect]")!.getAttribute("data-effect")).toBe(effect);
        await expect
          .poll(() => decisions(card), { message: "TRASH_PRINTS_D_ONLY" })
          .toEqual(["Move 1 to Trash", "Don't trash d"]);
      }
      await expect
        .poll(() => decisions(named("gmail.modify")[0]!), { message: "MODIFY_PRINTS_BOTH" })
        .toEqual([expect.stringMatching(/ a$/), expect.stringMatching(/ d$/)]);
      const first = named("gmail.trash")[0]!;
      first.focus();
      expect(document.activeElement).toBe(first);
      await userEvent.keyboard("a");
      expect(sent, "TRASH_A_SENDS_NOTHING").toEqual([]);
      expect(cards(), "TRASH_A_KEEPS_THE_CARD").toHaveLength(3);
      expect(document.activeElement, "TRASH_A_KEEPS_FOCUS").toBe(first);
      // The explicit choice still answers, by a real press on its button.
      await userEvent.click(first.querySelector("[data-kit-approval-actions] [data-bk-button]")!);
      await expect.poll(() => sent.length).toBe(1);
      expect(sent[0], "TRASH_BUTTON_ALLOWS_ONCE").toMatchObject({
        type: "tool_approval",
        channel: "card",
      });
      await expect.poll(() => named("gmail.trash").length).toBe(1);
      named("gmail.trash")[0]!.focus();
      await userEvent.keyboard("d");
      await expect.poll(() => sent.length).toBe(2);
      expect(sent[1], "TRASH_D_DENIES").toMatchObject({ type: "tool_denial", channel: "card" });
      await expect.poll(() => cards().length).toBe(1);
      named("gmail.modify")[0]!.focus();
      await userEvent.keyboard("a");
      await expect.poll(() => sent.length).toBe(3);
      expect(sent[2], "MODIFY_A_ALLOWS").toMatchObject({
        type: "tool_approval",
        toolUseId: "modify",
      });
    });

test("Calendar invitation in the timeline sends only an exact, current card", async () => {
  viewport = { width: innerWidth, height: innerHeight };
  previousTheme = document.documentElement.dataset.theme;
  outer = await commands.formViewport(320, 1300);
  await page.viewport(320, 1300);
  const sent: ClientMessage[] = [];
  const app = createBrainUiRoot({
    storage: null,
    request: async () => {
      throw new Error("No Calendar lookup");
    },
  });
  root = app;
  app.stores.ui.getState().setSingleKeyShortcuts(true);
  const chat = app.stores.chat.getState();
  chat.startAssistantMessage(null, "turn-ithaca");
  const invitation = calendarApproval("create");
  const ask = (id: string, input: Record<string, unknown>) =>
    chat.requestToolApproval(
      null,
      id,
      "mcp__brain-ui__brain_google_calendar_event",
      input,
      undefined,
      "google",
      false,
      "turn-ithaca",
    );
  ask("invite", invitation);
  const send = (message: ClientMessage) => {
    sent.push(message);
    return true;
  };
  const reply = (drawn: ToolCall, approved: boolean) =>
    replyToToolApproval(app, null, send, drawn, approved);
  function View() {
    const messages = useChatStore((s) => activeChat(s).messages);
    return (
      <>
        <ToolMessage live toolCalls={messages.flatMap((m) => m.toolCalls)} onApproval={reply} />
        <GoogleReadAnsweredTurn turnId="turn-ithaca" />
      </>
    );
  }
  host = document.createElement("div");
  document.body.append(host);
  renderer = createRoot(host);
  flushSync(() =>
    renderer!.render(
      <BrainUiProvider root={app}>
        <View />
      </BrainUiProvider>,
    ),
  );
  const card = () => host!.querySelector<HTMLElement>("[data-google-calendar-approval]")!;
  expect(card()?.textContent, "INVITATION_BROWSER").toContain(guest);
  expect(card().scrollWidth).toBeLessThanOrEqual(card().clientWidth + 1);
  host.querySelector<HTMLElement>("[data-approval-card]")!.focus();
  await userEvent.keyboard("a");
  expect(sent).toEqual([]);
  const drawn = activeChat(app.stores.chat.getState())
    .messages.flatMap((m) => m.toolCalls)
    .find((t) => t.id === "invite")!;
  const changed = { ...invitation, payload: { ...invitation.payload, notification: "none" } };
  expect(reply({ ...drawn, input: changed }, true)).toBe(false);
  const pressed = card().querySelector<HTMLElement>(
    "[data-kit-approval-actions] :is(button, [role=button])",
  )!;
  await expect.element(pressed).toBeVisible();
  await expect.element(pressed).toBeEnabled();
  pressed.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  flushSync(() => ask("invite", changed));
  pressed.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  pressed.click();
  expect(sent, "CALENDAR_OLD_BUTTON").toEqual([]);
  expect(pressed.isConnected).toBe(false);
  expect(reply(drawn, true)).toBe(false);
  expect(card().textContent).toContain("No one is emailed");
  await userEvent.click(page.getByRole("button", { name: "Don’t invite" }));
  expect(sent).toMatchObject([{ type: "tool_denial", toolUseId: "invite" }]);
  flushSync(() => ask("second", invitation));
  await userEvent.click(page.getByRole("button", { name: "Invite 1 irreversible" }));
  expect(sent.filter((m) => m.type === "tool_approval")).toEqual([
    { type: "tool_approval", toolUseId: "second", channel: "card", updatedInput: invitation },
  ]);
  flushSync(() =>
    chat.addCalendarAnswer(null, {
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      id: "calendar-write:assembly",
      tool: "create_event",
      separate: false,
      at: 1783846800000,
      choice: "ALLOW_ONCE",
      choices: ["ALLOW_ONCE", "ALLOW_AUDIENCE_ALWAYS", "DENY_ONCE"],
      message: "**Assembly** [Details](https://ithaca.example/loom)",
      question: "Allow create_event?",
      labels: ["Allow all future changes", "Always for these guests", "Decline"],
    }),
  );
  const receipt = host.querySelector<HTMLElement>("[data-calendar-answered]")!;
  receipt.querySelector("summary")!.click();
  expect(receipt.innerText).toContain("ALLOW_ONCE (sent)");
  expect(receipt.innerText).toContain("Allow all future changes");
  expect(receipt.querySelector("a, img, input, button")).toBeNull();
  expect(receipt.scrollWidth, "CALENDAR_DIALOG_FITS").toBeLessThanOrEqual(receipt.clientWidth + 1);
  expect(sent).toHaveLength(2);
  const cancellation = calendarApproval("delete");
  cancellation.payload.eventId = "raft".repeat(64);
  flushSync(() => ask("cancellation", cancellation));
  expect(card().textContent).toContain('Event ID "' + cancellation.payload.eventId + '"');
  expect(card().scrollWidth, "CALENDAR_TARGET_FITS").toBeLessThanOrEqual(card().clientWidth + 1);
});
