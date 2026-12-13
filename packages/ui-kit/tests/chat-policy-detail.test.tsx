/**
 * #5982: the chat policy panel's inner views, as markup. What each part draws
 * only when given, the words every glyph carries, and the scope picker's
 * radio semantics. The browser behaviour (Back, focus, scroll, keys, reach)
 * is in `stories/chrome/ChatPolicyDetail.stories.tsx`.
 */
import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";

import {
  PolicyHostDetail,
  PolicyInnerView,
  PolicyRuleScreen,
  type PolicyHostDetailProps,
  type PolicyScopeOption,
} from "../src/chrome/ChatPolicyDetail.js";

function mount(node: ReactElement) {
  const window = new Window();
  const host = window.document.createElement("div");
  host.innerHTML = renderToStaticMarkup(node);
  return host;
}

const noop = () => {};

const DETAIL: PolicyHostDetailProps = {
  source: "Network",
  label: "harbor.ithaca.example",
  summary: "The proxy saw these connections but couldn't tell which tool opened them.",
  occurrences: [
    { id: "a", state: "review", time: "Today 08:27", meta: "http · :80", onShow: noop },
    { id: "b", state: "blocked", time: "Today 08:31", meta: "not confirmed", repeat: 18 },
    { id: "c", state: "accepted", time: "Today 08:40" },
    { id: "d", state: "accepting", time: "Today 08:41" },
    { id: "e", state: "unknown", time: "Today 08:42" },
    { id: "f", state: "arriving", time: "Now" },
  ],
};

describe("host detail", () => {
  test("every occurrence's glyph comes with its word", () => {
    const host = mount(<PolicyHostDetail {...DETAIL} />);
    expect(
      [...host.querySelectorAll("[data-occurrence]")].map(
        (row) => row.querySelector(".bk-sr-only")?.textContent,
      ),
    ).toEqual([
      "To review: ",
      "Blocked: ",
      "Accepted: ",
      "Accepting: ",
      "Result unknown: ",
      "Arriving: ",
    ]);
  });

  test("a repeat count reads as words, and Show names its occurrence", () => {
    const host = mount(<PolicyHostDetail {...DETAIL} />);
    expect(host.querySelector("[data-occurrence-repeat]")?.textContent).toBe("×1818 times");
    expect(
      host.querySelector("[data-occurrence='review'] button")?.getAttribute("aria-label"),
    ).toBe("Show Today 08:27 in chat");
  });

  test("facts, the reason and the actions are drawn only when given", () => {
    const bare = mount(<PolicyHostDetail {...DETAIL} />);
    expect(bare.querySelector("[data-policy-facts]")).toBeNull();
    expect(bare.querySelector("[data-policy-detail-reason]")).toBeNull();
    expect(bare.querySelector("[data-policy-detail-actions]")).toBeNull();
    const full = mount(
      <PolicyHostDetail
        {...DETAIL}
        facts={[{ label: "Tool", text: "Unknown." }]}
        reason={{ kind: "arriving", text: "Still arriving." }}
        primary={{ label: "Accept", onPress: noop, disabled: true }}
        secondary={{ label: "Always allow…", onPress: noop, look: "rule" }}
      />,
    );
    expect(full.querySelector("[data-policy-facts]")?.textContent).toBe("ToolUnknown.");
    const reason = full.querySelector("[data-policy-detail-reason]")!;
    expect(reason.textContent).toBe("Still arriving.");
    const actions = [...full.querySelector("[data-policy-detail-actions]")!.children];
    expect(actions.map((a) => a.textContent)).toEqual(["Accept", "Always allow…"]);
    // The disabled action points at the reason that explains it.
    expect(actions[0]!.getAttribute("aria-describedby")).toBe(reason.getAttribute("id"));
  });

  test("an occurrence's step draws its tool, and its argument verbatim as untrusted code on one line (#6025)", () => {
    const host = mount(
      <PolicyHostDetail
        {...DETAIL}
        occurrences={[
          {
            id: "a",
            state: "review",
            time: "Today 08:27",
            step: { tool: "Grep", argument: "``raft`` *suitors*\n[map](https://ogygia.example)" },
          },
          { id: "b", state: "review", time: "Today 08:28", step: { tool: "Gmail" } },
          { id: "c", state: "review", time: "Today 08:29" },
        ]}
      />,
    );
    const [a, b, c] = [...host.querySelectorAll("[data-occurrence]")];
    expect(a!.querySelector("[data-occurrence-tool]")?.textContent).toBe("Grep");
    const untrusted = a!.querySelector("[data-occurrence-step] [data-untrusted-text]")!;
    // One code span, whatever backticks, emphasis, links or newlines it holds.
    expect([...untrusted.querySelectorAll("code")].map((code) => code.textContent)).toEqual([
      "``raft`` *suitors* [map](https://ogygia.example)",
    ]);
    expect(untrusted.querySelector("em, a, button"), "nothing is markup").toBeNull();
    expect(b!.querySelector("[data-occurrence-tool]")?.textContent).toBe("Gmail");
    expect(b!.querySelector("[data-untrusted-text]"), "no argument, no field").toBeNull();
    expect(c!.querySelector("[data-occurrence-step]"), "no step, no line").toBeNull();
  });

  test("a long argument is cut before it is fenced, so the rest never reads as markup", () => {
    const host = mount(
      <PolicyHostDetail
        {...DETAIL}
        occurrences={[
          {
            id: "a",
            state: "review",
            time: "Today 08:27",
            step: { tool: "Grep", argument: `${"a".repeat(199)}\`*b*\`` },
          },
        ]}
      />,
    );
    const code = [...host.querySelectorAll("[data-untrusted-text] code")];
    expect(code.map((c) => c.textContent)).toEqual([`${"a".repeat(199)}\`…`]);
  });

  test("an occurrence's Accept is drawn only when given, named, and disabled when asked", () => {
    const bare = mount(<PolicyHostDetail {...DETAIL} />);
    expect(bare.querySelector("[data-occurrence-accept]")).toBeNull();
    const host = mount(
      <PolicyHostDetail
        {...DETAIL}
        occurrences={[
          {
            id: "a",
            state: "review",
            time: "Today 08:27",
            onShow: noop,
            accept: { onPress: noop, ariaLabel: "Accept the input from Today 08:27" },
          },
          {
            id: "b",
            state: "review",
            time: "Today 08:28",
            accept: { onPress: noop, disabled: true },
          },
        ]}
      />,
    );
    const [a, b] = [...host.querySelectorAll("[data-occurrence-accept]")];
    expect(a?.textContent).toBe("Accept");
    expect(a?.getAttribute("aria-label")).toBe("Accept the input from Today 08:27");
    expect(b?.getAttribute("aria-label"), "named by its time by default").toBe(
      "Accept Today 08:28",
    );
    expect(b?.hasAttribute("disabled")).toBe(true);
  });

  test("the strip names Back's destination and carries the state in words", () => {
    const host = mount(
      <PolicyInnerView backLabel="Inputs" onBack={noop} status="4 to review">
        <PolicyHostDetail {...DETAIL} />
      </PolicyInnerView>,
    );
    expect(host.querySelector("[data-policy-back]")?.textContent).toBe("Back to Inputs");
    expect(host.querySelector("[data-policy-view-status]")?.textContent).toBe("4 to review");
  });
});

const SCOPES: PolicyScopeOption[] = [
  {
    value: "domain",
    label: "*.ithaca.example",
    sublabel: "every host under ithaca.example",
    tag: "not-yet",
    disabled: "needs host support",
  },
  {
    value: "host",
    label: "harbor.ithaca.example",
    sublabel: "this host, any port",
    tag: "recommended",
  },
  { value: "exact", label: "http://harbor.ithaca.example:80", sublabel: "this exact address" },
];

const rule = (value: string | null) =>
  mount(
    <PolicyRuleScreen
      scopes={SCOPES}
      value={value}
      onScope={noop}
      switches={[
        {
          label: "Trust what it sends back",
          description: "Its input won't restrict a chat",
          on: true,
          onChange: noop,
        },
      ]}
      effects={[
        { will: true, text: "Trust it in every future chat" },
        { will: false, text: "Not lift this chat's restriction" },
      ]}
      save={{ label: "Save rule", onPress: noop }}
    />,
  );

describe("rule screen", () => {
  test("the scopes are one radio group of nested boxes, the broadest holding the rest", () => {
    const host = rule("host");
    const groups = host.querySelectorAll("[role='radiogroup']");
    expect(groups).toHaveLength(1);
    const domain = host.querySelector("[data-scope-box='domain']")!;
    expect(domain.querySelector("[data-scope-box='host'] [data-scope-box='exact']")).not.toBeNull();
    expect(
      [...groups[0]!.querySelectorAll("[role='radio']")].map((r) => [
        r.getAttribute("data-scope"),
        r.getAttribute("aria-checked"),
        r.getAttribute("tabindex"),
      ]),
    ).toEqual([
      ["domain", "false", "-1"],
      ["host", "true", "0"],
      ["exact", "false", "-1"],
    ]);
  });

  test("a disabled scope says why, in place of its sublabel, to assistive technology too", () => {
    const host = rule("host");
    const domain = host.querySelector("[data-scope='domain']")!;
    expect(domain.getAttribute("aria-disabled")).toBe("true");
    const described = domain
      .getAttribute("aria-describedby")!
      .split(" ")
      .map((id) => host.querySelector(`[id='${id}']`)?.textContent);
    expect(described).toEqual(["needs host support", "Not yet"]);
  });

  test("a selected disabled scope is no tab stop; the first enabled one is", () => {
    const host = rule("domain");
    expect(
      [...host.querySelectorAll("[role='radio']")].map((r) => [
        r.getAttribute("aria-checked"),
        r.getAttribute("tabindex"),
      ]),
    ).toEqual([
      ["false", "-1"],
      ["false", "0"],
      ["false", "-1"],
    ]);
  });

  test("the This will lines read on their own, the glyph hidden", () => {
    const host = rule("host");
    const list = host.querySelector("[data-policy-effects] ul")!;
    const heading = host.querySelector(`[id='${list.getAttribute("aria-labelledby")}']`);
    expect(heading?.textContent).toBe("This will");
    expect(
      [...list.querySelectorAll("li")].map((li) => [
        li.getAttribute("data-will"),
        li.firstElementChild?.getAttribute("aria-hidden"),
        li.lastElementChild?.textContent,
      ]),
    ).toEqual([
      ["will", "true", "Trust it in every future chat"],
      ["will-not", "true", "Not lift this chat's restriction"],
    ]);
  });

  test("a switch is named by its visible label", () => {
    const host = rule("host");
    const sw = host.querySelector("[role='switch']")!;
    expect(host.querySelector(`[id='${sw.getAttribute("aria-labelledby")}']`)?.textContent).toBe(
      "Trust what it sends back",
    );
  });
});
