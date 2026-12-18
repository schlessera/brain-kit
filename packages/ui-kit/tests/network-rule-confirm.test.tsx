/**
 * A Network card's "Always allow this host" (#5687): the choice when offered,
 * and its inline confirm, which names the host's canonical punycode
 * `host:port` and that any account on that host becomes a destination.
 */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import {
  NetworkApprovalCard,
  networkRuleConfirmText,
} from "../src/decisions/NetworkApprovalCard.js";

const noop = () => {};
const text = (html: string) => html.replace(/<[^>]+>/g, "");

describe("Network card standing rule (#5687)", () => {
  test("not offered: the card draws no rule choice", () => {
    const html = renderToStaticMarkup(
      <NetworkApprovalCard originLabel="ithaca.example" onSelectScope={noop} onDeny={noop} />,
    );
    expect(html).not.toContain("Always allow this host");
    expect(html).not.toContain("data-kit-network-rule");
  });

  test("a managed acquisition never draws it, even when asked to", () => {
    const html = renderToStaticMarkup(
      <NetworkApprovalCard
        originLabel="api.github.com"
        managedReference
        recipientRule={{ state: "offered" }}
        onRequestRule={noop}
      />,
    );
    expect(html).not.toContain("Always allow this host");
  });

  test("offered: the choice sits beside the per-chat scopes", () => {
    const html = renderToStaticMarkup(
      <NetworkApprovalCard
        originLabel="ithaca.example"
        recipientRule={{ state: "offered" }}
        onRequestRule={noop}
        onSelectScope={noop}
        onDeny={noop}
      />,
    );
    expect(text(html)).toContain("Always allow this host");
    expect(text(html)).toContain("Allow once");
  });

  test("the confirm shows the punycode host:port and the any-account wording, and replaces the other choices", () => {
    const authority = "xn--bcher-kva.example:443";
    const html = renderToStaticMarkup(
      <NetworkApprovalCard
        originLabel="xn--bcher-kva.example"
        recipientRule={{ state: "confirm", authority }}
        onConfirmRule={noop}
        onCancelRule={noop}
        onSelectScope={noop}
        onDeny={noop}
      />,
    );
    const shown = text(html);
    expect(shown).toContain(networkRuleConfirmText(authority));
    expect(shown).toContain(`Always allow ${authority}.`);
    expect(shown).toContain("Any restricted chat may send requests to this host");
    expect(shown).toContain("any account on this host");
    expect(shown).toContain("Remove it in Settings → Security.");
    expect(shown).toContain("Save rule and allow");
    expect(shown).toContain("Cancel");
    expect(shown).not.toContain("Allow once");
    expect(shown).not.toContain("Always allow this host");
  });

  test("a refusal is said on the card", () => {
    const html = renderToStaticMarkup(
      <NetworkApprovalCard
        originLabel="ithaca.example"
        recipientRule={{ state: "refused", message: "A rule could not be prepared here." }}
      />,
    );
    expect(text(html)).toContain("A rule could not be prepared here.");
  });
});
