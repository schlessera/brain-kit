/**
 * "Always allow this host" in the chat's network stack (#5687): the choice asks
 * the host for its review, the inline confirm shows the reviewed `host:port`,
 * and only the confirm sends a `tool_approval`, echoing that review and no
 * scope. A refusal or a cancel sends nothing.
 */
import {
  registerNetworkApprovalStackDom,
  unregisterNetworkApprovalStackDom,
} from "./network-approval-stack-dom.js";

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ClientMessage, NetworkApprovalOffer } from "@schlessera/brain-ui-sdk/protocol";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { ChatApprovalStack } from "../../src/components/chat/approval-stack.js";
import { NetworkTurn } from "../../src/components/chat/network-turns.js";

beforeAll(registerNetworkApprovalStackDom);
afterEach(() => {
  cleanup();
});
afterAll(unregisterNetworkApprovalStackDom);

const review = {
  requestId: "req-ithaca",
  reviewId: "rev-ithaca",
  reviewedBytesHash: "a".repeat(64),
  authority: "xn--bcher-kva.example:443",
  selector: "tunnel_authority" as const,
  expiresAt: 1_783_900_000_000,
};

function openStack(network: Partial<NetworkApprovalOffer> = {}) {
  const root = createBrainUiRoot({ storage: null });
  const sent: ClientMessage[] = [];
  const send = (msg: ClientMessage) => {
    sent.push(msg);
    return true;
  };
  const chat = root.stores.chat.getState();
  chat.setActiveSession("ithaca");
  chat.requestToolApproval(
    "ithaca",
    "net-1",
    "Network",
    { host: "xn--bcher-kva.example", port: 443, method: "CONNECT" },
    "Allow xn--bcher-kva.example?",
    "command",
    false,
    "turn-1",
    undefined,
    {
      origin: "connect://xn--bcher-kva.example:443",
      revision: "card-rev-1",
      network: {
        transport: "connect",
        scheme: "connect",
        host: "xn--bcher-kva.example",
        port: 443,
        scopes: ["once", "origin", "session"],
        classes: ["web_fetch"],
        recipientRule: true,
        ...network,
      },
    },
  );
  const view = render(
    <BrainUiProvider root={root}>
      <ChatApprovalStack send={send} armingMs={0} />
      <NetworkTurn turnId="turn-1" />
    </BrainUiProvider>,
  );
  return { root, sent, view };
}

describe("Always allow this host in the network stack (#5687)", () => {
  test("choose → host review → confirm sends one tool_approval echoing the review and no scope; the turn's line names the rule", () => {
    const { root, sent, view } = openStack();
    try {
      fireEvent.click(view.getByText("Always allow this host"));
      expect(sent, "CHOICE_ASKS_FOR_A_REVIEW_ONLY").toEqual([
        {
          type: "network_rule_prepare",
          toolUseId: "net-1",
          turnId: "turn-1",
          revision: "card-rev-1",
        },
      ]);
      expect(view.getByText("Preparing rule…")).toBeTruthy();
      act(() => {
        root.stores.chat.getState().applyNetworkRuleReview({
          type: "network_rule_review",
          toolUseId: "net-1",
          turnId: "turn-1",
          review,
        });
      });
      const confirm = view.container.querySelector("[data-kit-network-rule-confirm]");
      expect(confirm?.textContent, "CONFIRM_SHOWS_THE_REVIEWED_PUNYCODE_AUTHORITY").toContain(
        "Always allow xn--bcher-kva.example:443.",
      );
      expect(confirm?.textContent).toContain("any account on this host");
      fireEvent.click(view.getByText("Save rule and allow"));
      expect(sent.at(-1), "CONFIRM_ECHOES_THE_REVIEW_WITHOUT_A_SCOPE").toEqual({
        type: "tool_approval",
        toolUseId: "net-1",
        turnId: "turn-1",
        revision: "card-rev-1",
        networkRule: {
          requestId: "req-ithaca",
          reviewId: "rev-ithaca",
          reviewedBytesHash: "a".repeat(64),
        },
        channel: "card",
      });
      expect(sent).toHaveLength(2);
      act(() => {
        root.stores.chat.getState().applyToolResolution({
          type: "tool_resolution",
          toolUseId: "net-1",
          outcome: "granted",
          sessionId: "ithaca",
          turnId: "turn-1",
          reason: "Always allowed · xn--bcher-kva.example:443",
        });
        root.stores.chat.getState().setNetworkTurns("ithaca", [
          {
            turnId: "turn-1",
            sites: [{ host: "xn--bcher-kva.example", rule: 1 }],
            exceptions: [],
          },
        ]);
      });
      fireEvent.click(view.getByRole("button", { name: /^Network, 1 connection allowed/ }));
      const site = view.container.querySelector('[data-network-turn-site="xn--bcher-kva.example"]');
      expect(site?.textContent).toBe("xn--bcher-kva.examplestanding rule1");
    } finally {
      root.dispose();
    }
  });

  test("cancel leaves the confirm and sends nothing; a refusal is said on the card", () => {
    const { root, sent, view } = openStack();
    try {
      fireEvent.click(view.getByText("Always allow this host"));
      act(() => {
        root.stores.chat.getState().applyNetworkRuleReview({
          type: "network_rule_review",
          toolUseId: "net-1",
          review,
        });
      });
      fireEvent.click(view.getByText("Cancel"));
      expect(view.container.querySelector("[data-kit-network-rule-confirm]")).toBeNull();
      expect(sent, "CANCEL_SENDS_NOTHING").toHaveLength(1);
      fireEvent.click(view.getByText("Always allow this host"));
      act(() => {
        root.stores.chat.getState().applyNetworkRuleReview({
          type: "network_rule_review",
          toolUseId: "net-1",
          refused: { code: "unauthorized" },
        });
      });
      expect(
        view.getByText("Only the owner, signed in with a password or passkey, can save a rule."),
      ).toBeTruthy();
      expect(
        sent.filter((m) => m.type === "tool_approval"),
        "REFUSAL_SENDS_NOTHING",
      ).toEqual([]);
    } finally {
      root.dispose();
    }
  });

  test("with the confirm open, `a` and `d` make no choice: the card draws neither Allow once nor Deny (#5579)", () => {
    const { root, sent, view } = openStack();
    root.stores.ui.getState().setSingleKeyShortcuts(true);
    try {
      fireEvent.click(view.getByText("Always allow this host"));
      act(() => {
        root.stores.chat.getState().applyNetworkRuleReview({
          type: "network_rule_review",
          toolUseId: "net-1",
          review,
        });
      });
      const group = view.container.querySelector("[data-network-approval-group]") as HTMLElement;
      fireEvent.keyDown(group, { key: "a" });
      fireEvent.keyDown(group, { key: "d" });
      expect(sent, "KEYS_ON_THE_CONFIRM_SEND_NOTHING").toEqual([
        {
          type: "network_rule_prepare",
          toolUseId: "net-1",
          turnId: "turn-1",
          revision: "card-rev-1",
        },
      ]);
      // Back from the confirm, `a` makes the card's narrowest drawn choice again.
      fireEvent.click(view.getByText("Cancel"));
      fireEvent.keyDown(group, { key: "a" });
      expect(sent.at(-1), "KEYS_RETURN_WITH_THE_CHOICES").toMatchObject({
        type: "tool_approval",
        networkScope: "once",
      });
    } finally {
      root.dispose();
    }
  });

  test("a review lost with its socket does not hold the choice: the host's redelivery frees it, and choosing again asks again", () => {
    const { root, sent, view } = openStack();
    try {
      fireEvent.click(view.getByText("Always allow this host"));
      expect(view.getByText("Preparing rule…")).toBeTruthy();
      // The socket dropped before the host answered; on reconnect the host sends the card again.
      act(() => {
        root.stores.chat
          .getState()
          .requestToolApproval(
            "ithaca",
            "net-1",
            "Network",
            { host: "xn--bcher-kva.example", port: 443, method: "CONNECT" },
            "Allow xn--bcher-kva.example?",
            "command",
            false,
            "turn-1",
            undefined,
            {
              origin: "connect://xn--bcher-kva.example:443",
              revision: "card-rev-1",
              network: {
                transport: "connect",
                scheme: "connect",
                host: "xn--bcher-kva.example",
                port: 443,
                scopes: ["once", "origin", "session"],
                classes: ["web_fetch"],
                recipientRule: true,
              },
            },
          );
      });
      expect(view.queryByText("Preparing rule…"), "REDELIVERY_FREES_THE_CHOICE").toBeNull();
      fireEvent.click(view.getByText("Always allow this host"));
      expect(
        sent.filter((m) => m.type === "network_rule_prepare"),
        "CHOOSING_AGAIN_ASKS_AGAIN",
      ).toHaveLength(2);
    } finally {
      root.dispose();
    }
  });

  test("a confirm the host found stale closes with its refusal, and choosing again asks for a fresh review", () => {
    const { root, sent, view } = openStack();
    try {
      fireEvent.click(view.getByText("Always allow this host"));
      act(() => {
        root.stores.chat.getState().applyNetworkRuleReview({
          type: "network_rule_review",
          toolUseId: "net-1",
          review,
        });
      });
      act(() => {
        root.stores.chat.getState().applyNetworkRuleReview({
          type: "network_rule_review",
          toolUseId: "net-1",
          refused: { code: "review_stale" },
        });
      });
      expect(
        view.container.querySelector("[data-kit-network-rule-confirm]"),
        "STALE_CONFIRM_CLOSES",
      ).toBeNull();
      expect(
        view.getByText("Your rules changed since this was prepared. Choose again to review it."),
      ).toBeTruthy();
      fireEvent.click(view.getByText("Always allow this host"));
      expect(
        sent.filter((m) => m.type === "network_rule_prepare"),
        "CHOOSING_AGAIN_ASKS",
      ).toHaveLength(2);
    } finally {
      root.dispose();
    }
  });

  test("a card the host does not offer it on draws no choice, and an unasked review is dropped", () => {
    const { root, sent, view } = openStack({ recipientRule: undefined });
    try {
      expect(view.queryByText("Always allow this host")).toBeNull();
      act(() => {
        root.stores.chat.getState().applyNetworkRuleReview({
          type: "network_rule_review",
          toolUseId: "net-1",
          review,
        });
      });
      expect(view.container.querySelector("[data-kit-network-rule-confirm]")).toBeNull();
      expect(sent).toEqual([]);
    } finally {
      root.dispose();
    }
  });
});
