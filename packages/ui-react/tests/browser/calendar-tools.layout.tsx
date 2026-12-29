// Exercise the socket's retained-session path and the transcript's own disclosure controls.
import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { visibleToolName } from "@schlessera/brain-ui-sdk/client";
import { CALENDAR_TOOL_NAMES } from "@schlessera/brain-ui-sdk/tool-contracts";
import { MessageBubble } from "../../src/components/chat/message-bubble.js";
import { registerBuiltinRenderers } from "../../src/components/chat/renderers/index.js";
import { BrainUiProvider, useRootStore } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import {
  agenda,
  bearing,
  busy,
  busyInput,
  calendar,
  cursor,
  eventsInput,
  output,
  suggestionInput,
  suggestions,
  untrusted,
} from "../calendar-fixtures.js";

const sessionId = "calendar-at-ogygia";
function Transcript() {
  const messages = useRootStore("chat", (state) => state.buffers[sessionId]?.messages);
  return (
    <>
      {messages?.map((message) => (
        <MessageBubble
          key={message.id}
          message={message}
          onToolApproval={() => {}}
          onAskUserSubmit={() => {}}
          onAskUserCancel={() => {}}
          onAskUserListSubmit={() => {}}
        />
      ))}
    </>
  );
}

for (const [input, result, backend] of [
  [{ ...eventsInput, view: "content" }, agenda, "claude"],
  [busyInput, busy, "pi"],
  [{ ...suggestionInput, duration_minutes: 15 }, suggestions, "claude"],
] as const) {
  test(`replaying and opening Calendar ${result.kind} leaves the stored call intact`, async () => {
    await page.viewport(390, 850);
    const requests: string[] = [];
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        requests.push(String(url));
        return Response.json({}, { status: 404 });
      },
    });
    const host = document.createElement("div");
    document.body.append(host);
    const renderer = createRoot(host);
    try {
      root.stores.chat.getState().setActiveSession(sessionId);
      registerBuiltinRenderers(root.renderers);
      const call = {
        id: "stored",
        name: visibleToolName(
          CALENDAR_TOOL_NAMES.read,
          backend === "claude" ? "mcp__brain-ui__" : "",
        ),
        input,
        output: output(result),
      };
      const saved = JSON.stringify(call);
      root.connection.handleServerMessage({
        type: "session_history",
        sessionId,
        messages: [
          { role: "user", content: "Check the plans for the raft.", toolCalls: [] },
          {
            role: "assistant",
            content: "",
            toolCalls: [call],
            parts: [{ kind: "tool", toolIndex: 0 }],
          },
        ],
      });
      const history = () => JSON.stringify(root.stores.chat.getState());
      const before = history();
      const stored = root.stores.chat
        .getState()
        .buffers[sessionId]!.messages.flatMap((m) => m.toolCalls)
        .find((t) => t.id === call.id)!;
      expect(stored.output).toBe(call.output);
      expect(stored.input).toEqual(input);
      flushSync(() =>
        renderer.render(
          <BrainUiProvider root={root}>
            <Transcript />
          </BrainUiProvider>,
        ),
      );
      await userEvent.click(
        [...host.querySelectorAll("button")].find((b) => b.textContent === "1 step")!,
      );
      await userEvent.click(host.querySelector<HTMLElement>("[data-tool-call='stored'] button")!);
      const card = () => host.querySelector<HTMLElement>("[data-calendar-card]");
      await expect.poll(card).not.toBeNull();
      const shown = card()!;
      expect(shown.getBoundingClientRect().width).toBeGreaterThan(0);
      expect(shown.scrollWidth).toBeLessThanOrEqual(shown.clientWidth + 1);
      if (result.kind === "events") {
        expect(shown.textContent).toContain(untrusted.title);
        expect(shown.textContent).not.toContain(untrusted.description);
        await userEvent.click(shown.querySelector<HTMLElement>("button[aria-expanded]")!);
        await expect.poll(() => shown.textContent).toContain(untrusted.description);
      } else if (result.kind === "busy") {
        expect(shown.querySelectorAll('[data-kind="free"]')).toHaveLength(2);
        expect(shown.textContent).toContain("Incomplete coverage");
      } else {
        expect(shown.querySelector('[data-kind="suggested"]')).not.toBeNull();
        expect(shown.textContent).toContain("30 min");
        expect(shown.textContent).toContain("joint availability unknown");
        expect(host.textContent).not.toContain(suggestionInput.attendees[0]!);
      }
      for (const token of [calendar, bearing.event, cursor])
        expect(host.innerHTML).not.toContain(token);
      expect(history()).toBe(before);
      expect(JSON.stringify(call)).toBe(saved);
      expect(requests).toEqual([]);
    } finally {
      flushSync(() => renderer.unmount());
      root.dispose();
      host.remove();
    }
  });
}
