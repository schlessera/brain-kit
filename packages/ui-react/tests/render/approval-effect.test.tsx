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
import type { PermissionRequest } from "@schlessera/brain-ui-sdk/server";
import { createScheduleTools } from "../../../ui-server/src/schedules/tools.js";
import {
  cronDefinition,
  scheduleFixture,
} from "../../../ui-server/tests/helpers/schedule-fixture.js";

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

// Allowing a schedule approves a stored task (#916), so the card shows the whole request the host asks about,
// on every surface that can allow it. The requests come from the host's own schedule tools, over its real store.
describe("a schedule approval shows the exact request", () => {
  /** The card the host raises for `operation`, as the frame carries it. Nothing is approved. */
  async function hostRequest(
    backend: "claude" | "pi",
    operation: "schedule_task" | "cancel_scheduled_task",
  ): Promise<ToolCall> {
    const f = scheduleFixture();
    try {
      const service = f.service();
      // Longer than one capped value, with text that other views would read as a link or markup.
      const prompt =
        "Read notes/ithaca.md and <b>report</b> [the raft](https://raft.example).\n" +
        "Count the oars again. ".repeat(600) +
        "\nLAST LINE OF THE PROMPT";
      const targets = Array.from({ length: 20 }, (_, i) => `notes/${"harbour-".repeat(25)}${i}.md`);
      const definition = {
        ...cronDefinition("0 7 * * 1-5", { endAt: "2026-09-01T00:00:00.000Z" }),
        prompt,
        scope: {
          operation: "Report outstanding Ithaca checks",
          tools: [{ name: "brain_read", inputs: { path: targets.at(-1)! } }],
          targets,
          egress: [],
          variableInputs: [],
        },
        limits: { attemptTimeoutMs: 120_000, maxOperations: 2 },
        notifyOnSuccess: true,
      };
      let input: unknown = { key: "ithaca-01", definition };
      if (operation === "cancel_scheduled_task") {
        const { proposal } = await service.propose(f.owner, { key: "ithaca-01", definition });
        await service.approve(f.owner, proposal.id, {
          fingerprint: proposal.fingerprint,
          decision: "approve",
        });
        const { task } = await service.publish(f.owner, { proposalId: proposal.id });
        input = { id: task.id, key: "cancel-01" };
      }
      let asked: PermissionRequest | undefined;
      await createScheduleTools(f.db, service).call(
        {
          principalId: f.owner.id,
          voice: false,
          clientTimeZone: undefined,
          toolName: (name) => (backend === "claude" ? `mcp__brain-ui__${name}` : name),
          requestPermission: async (request) => {
            asked = request;
            return { behavior: "deny", message: "Not now" };
          },
          answered: () => undefined,
          confirmAuthority: async () => {},
        },
        { tool: operation, input } as never,
      );
      const frame = JSON.parse(JSON.stringify(asked)) as PermissionRequest;
      return pending({
        id: frame.toolUseId,
        name: frame.toolName,
        input: frame.input,
        inputJson: JSON.stringify(frame.input, null, 2),
        approvalDescription: frame.description,
        approvalRememberable: false,
      });
    } finally {
      await f.close();
    }
  }

  /** The request as the card's fields spell it: text as it is, anything else as JSON. */
  function drawnInput(card: HTMLElement): Record<string, unknown> {
    const fields = [...card.querySelectorAll("[data-plain-input-field]")];
    return Object.fromEntries(
      fields.map((field) => {
        const key = field.firstElementChild!.textContent!.slice(0, -1);
        const value = field.lastElementChild!.textContent!;
        return [key, key === "prompt" || key === "zoneSource" ? value : JSON.parse(value)];
      }),
    );
  }

  for (const backend of ["claude", "pi"] as const)
    for (const operation of ["schedule_task", "cancel_scheduled_task"] as const)
      test(`${backend} ${operation}: the Actions-pane card and the transcript's card show all of it`, async () => {
        const tool = await hostRequest(backend, operation);
        // The identity, timing, scope and limits the operator decides on are in the host's request.
        const task = (tool.input.task ?? tool.input) as Record<string, unknown>;
        expect(Object.keys(tool.input), "HOST_REQUEST").toEqual(
          operation === "schedule_task"
            ? [
                "prompt",
                "when",
                "zoneSource",
                "scope",
                "limits",
                "notifyOnSuccess",
                "executionPolicy",
                "proposal",
              ]
            : ["task"],
        );
        expect(task.prompt).toEndWith("LAST LINE OF THE PROMPT");
        expect(task).toMatchObject({
          when: { cron: "0 7 * * 1-5", timeZone: "Europe/Athens" },
          limits: { attemptTimeoutMs: 120_000, maxOperations: 2 },
          notifyOnSuccess: true,
        });

        const decisions: boolean[] = [];
        const view = render(
          <ApprovalCard
            tool={tool}
            origin="this conversation"
            keys={false}
            onDecide={(approved) => void decisions.push(approved)}
          />,
        );
        const card = view.getByRole("group", { name: `Approval: ${operation}` });
        expect(drawnInput(card), "ACTIVITY_CARD_SHOWS_THE_WHOLE_REQUEST").toEqual(tool.input);
        expect(card.querySelector("[data-plain-input-cut], [data-plain-input-more]")).toBeNull();
        expect(card.querySelector("a, b"), "REQUEST_IS_PLAIN_TEXT").toBeNull();
        expect(card.textContent, "EFFECT_STAYS").toContain(tool.approvalDescription!);
        expect(within(card).queryByRole("button", { name: /^Always allow/ })).toBeNull();
        fireEvent.click(within(card).getByRole("button", { name: "Allow" }));
        expect(decisions, "ALLOW_STILL_ALLOWS").toEqual([true]);
        cleanup();

        const transcript = render(<ToolMessage toolCalls={[tool]} onApproval={() => {}} />);
        const chat = transcript.getByRole("group", { name: `Approval: ${operation}` });
        expect(
          isInaccessible(within(chat).getByText(JSON.stringify(tool.input))),
          "TRANSCRIPT_CARD_SHOWS_THE_WHOLE_REQUEST",
        ).toBe(false);
      });

  test("another tool's Actions-pane card draws no input", () => {
    for (const name of ["Bash", "list_scheduled_tasks", "mcp__external__schedule_task"]) {
      const view = render(
        <ApprovalCard
          tool={pending({ name })}
          origin="this conversation"
          keys={false}
          onDecide={() => {}}
        />,
      );
      expect(view.container.querySelector("[data-plain-input]"), name).toBeNull();
      cleanup();
    }
  });
});
