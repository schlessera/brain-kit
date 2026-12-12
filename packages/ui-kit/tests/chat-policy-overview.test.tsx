/**
 * The chat policy overview's guards as a markup truth table (#5978). The
 * tooltip's hover, focus, tap and Escape, the 44px reach, reduced motion and
 * the 320px sheet are browser claims and live in the stories'
 * play functions (`stories/chrome/ChatPolicyOverview.stories.tsx`).
 */
import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";

import type { ChatPolicyState } from "../src/chrome/ChatPolicy.js";
import {
  PolicyBand,
  PolicyFilters,
  PolicyHostRow,
  PolicySpend,
  formatSpendUsd,
  policyBandAction,
  type ChatPolicyUnknown,
  type PolicyFilter,
  type PolicySpendFigure,
} from "../src/chrome/ChatPolicyOverview.js";

function mount(node: ReactElement) {
  const window = new Window();
  const host = window.document.createElement("div");
  host.innerHTML = renderToStaticMarkup(node);
  return host;
}

const noop = () => {};

/** Every band the epic's table draws, with the action it may offer. */
const BANDS: {
  name: string;
  state: ChatPolicyState;
  unknown?: ChatPolicyUnknown;
  action: string | null;
}[] = [
  { name: "1.1 review", state: "review", action: "Review" },
  { name: "1.2 restricted", state: "restricted", action: "New chat" },
  { name: "1.4 recording", state: "recording", action: null },
  { name: "1.6 unknown, reading", state: "unknown", unknown: "reading", action: null },
  { name: "1.7 unknown, offline", state: "unknown", unknown: "offline", action: null },
  { name: "1.8 unknown, unavailable", state: "unknown", unknown: "unavailable", action: "Refresh" },
  { name: "1.9 normal", state: "normal", action: null },
];

describe("the band offers at most one action, and none where the state has none", () => {
  for (const band of BANDS) {
    test(band.name, () => {
      // Every band is asked for an action, the close control and the tooltip.
      const host = mount(
        <PolicyBand
          state={band.state}
          unknown={band.unknown}
          count={4}
          subtitle="Two pages from the harbour board"
          limits={{ lines: [{ icon: "link", text: "Pushes and sends ask you first" }] }}
          onAction={noop}
          onClose={noop}
        />,
      );
      const actions = [...host.querySelectorAll("[data-policy-action]")].map((b) => b.textContent);
      expect(actions, "the band draws only its state's action").toEqual(
        band.action ? [band.action] : [],
      );
      // Close and the tooltip trigger are the only other controls.
      const others = [...host.querySelectorAll("button")].filter(
        (b) => !b.hasAttribute("data-policy-action"),
      );
      expect(others.map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(
        band.state === "normal" ? ["Close chat policy"] : ["What's limited?", "Close chat policy"],
      );
      expect(policyBandAction(band.state, band.unknown)).toBe(band.action as never);
    });
  }
});

describe("unknown never looks normal", () => {
  for (const unknown of ["reading", "offline", "unavailable"] as const) {
    test(unknown, () => {
      const band = mount(<PolicyBand state="unknown" unknown={unknown} />).firstElementChild!;
      const normal = mount(<PolicyBand state="normal" />).firstElementChild!;
      expect(band.getAttribute("data-band-tone")).toBe("unknown");
      expect(band.getAttribute("data-band-tone")).not.toBe(normal.getAttribute("data-band-tone"));
      expect(band.querySelector("h2")!.textContent).not.toMatch(/normal/i);
      // Its glyph is its own shape, not the normal shield.
      expect(band.querySelector(".bk-policy-band-glyph")!.innerHTML).not.toBe(
        normal.querySelector(".bk-policy-band-glyph")!.innerHTML,
      );
    });
  }
});

describe("count filters", () => {
  const drawn = (counts: Partial<Record<PolicyFilter, number>>, active?: PolicyFilter | null) => {
    const host = mount(
      <PolicyFilters total={34} counts={counts} active={active} onFilter={noop} />,
    );
    return host;
  };

  test("the total is a label, not a button; the filters are a toolbar of aria-pressed buttons", () => {
    const host = drawn({ review: 4, blocked: 30 }, "blocked");
    const total = host.querySelector("[data-policy-total]")!;
    expect(total.tagName).toBe("P");
    expect(total.textContent).toBe("34total");
    expect(total.closest("button")).toBeNull();
    const toolbar = host.querySelector("[role='toolbar']")!;
    const buttons = [...toolbar.querySelectorAll("button")];
    expect(
      buttons.map((b) => [b.getAttribute("aria-label"), b.getAttribute("aria-pressed")]),
    ).toEqual([
      ["4 to review", "false"],
      ["30 blocked", "true"],
    ]);
  });

  test("a zero count is not drawn", () => {
    const host = drawn({ review: 4, blocked: 30, cleared: 0, rules: 0 });
    expect(
      [...host.querySelectorAll("[data-filter]")].map((b) => b.getAttribute("data-filter")),
    ).toEqual(["review", "blocked"]);
  });

  test("the active filter stays drawn at 0 so the list does not jump", () => {
    const host = drawn({ review: 4, blocked: 30, rules: 0 }, "rules");
    const rules = host.querySelector("[data-filter='rules']")!;
    expect(rules.getAttribute("aria-label")).toBe("0 rules");
    expect(rules.getAttribute("aria-pressed")).toBe("true");
  });
  test("an omitted count is zero, and the active filter still draws at 0", () => {
    const host = drawn({}, "rules");
    const rules = host.querySelector("[data-filter='rules']");
    expect(rules?.getAttribute("aria-label")).toBe("0 rules");
    expect(rules?.getAttribute("aria-pressed")).toBe("true");
  });
});

describe("host rows", () => {
  test("an action replaces the chevron: one trailing control, never both", () => {
    const host = mount(
      <ul>
        <PolicyHostRow
          state="cleared"
          label="harbor.ithaca.example"
          onOpen={noop}
          action={{ label: "Undo", onPress: noop }}
        />
        <PolicyHostRow state="review" label="tides.ithaca.example" onOpen={noop} />
      </ul>,
    );
    const [withAction, withOpen] = [...host.querySelectorAll("li")];
    expect(
      [...withAction!.querySelectorAll("button")].map((b) => b.getAttribute("aria-label")),
    ).toEqual(["Undo harbor.ithaca.example"]);
    expect(withAction!.querySelector("button.bk-policy-row-main")).toBeNull();
    expect(withOpen!.querySelectorAll("button.bk-policy-row-main")).toHaveLength(1);
  });
});

describe("spend", () => {
  const figures = (host: ReturnType<typeof mount>) =>
    [...host.querySelectorAll("[data-spend-figure]")].map((f) => ({
      level: f.getAttribute("data-spend-level"),
      value: f.querySelector("[data-spend-value]")!.textContent,
      caption: f.querySelector("[data-spend-caption]")!.textContent,
    }));
  const spend = (list: PolicySpendFigure[], extra: { asOf?: string; note?: string } = {}) =>
    mount(<PolicySpend figures={list} linkLabel="Governed · Limits" onLink={noop} {...extra} />);

  test("an unknown figure draws — and not reported, never $0", () => {
    const host = spend([{ label: "today", usd: null, warnUsd: 2000, stopUsd: 4000 }]);
    expect(figures(host)).toEqual([
      { level: "unknown", value: "—", caption: "today · not reported" },
    ]);
    expect(host.textContent).not.toContain("$0");
  });

  const css = (el: { getAttribute(name: string): string | null } | null, prop: string) =>
    (el?.getAttribute("style") ?? "").match(new RegExp(`(?:^|;)${prop}:([^;]+)`))?.[1] ?? null;
  const bars = (host: ReturnType<typeof mount>) =>
    [...host.querySelectorAll("[data-spend-figure]")].map((f) => ({
      fill: css(f.querySelector("[data-meter-marks] > span > span"), "width"),
      marks: [...f.querySelectorAll("[data-meter-mark]")].map((m) => css(m, "left")),
    }));

  test("a $0 threshold keeps its mark, and a $0 stop is reached at once", () => {
    const host = spend([
      { label: "turn", usd: 1, warnUsd: 0, stopUsd: 10 },
      { label: "chat", usd: 0, warnUsd: 0, stopUsd: 0 },
      { label: "today", usd: 5, warnUsd: 10, stopUsd: 20 },
    ]);
    expect(figures(host).map((f) => f.level)).toEqual(["warned", "stopped", "ok"]);
    expect(bars(host)).toEqual([
      { fill: "10%", marks: ["0%", "100%"] },
      { fill: "100%", marks: ["100%", "100%"] },
      { fill: "25%", marks: ["50%", "100%"] },
    ]);
  });

  test("past warn and at stop, the label says so in words", () => {
    const host = spend([
      { label: "turn", usd: 200, warnUsd: 100, stopUsd: 200 },
      { label: "chat", usd: 310, warnUsd: 2000, stopUsd: 4000 },
      { label: "today", usd: 2500, warnUsd: 2000, stopUsd: 4000 },
    ]);
    expect(figures(host)).toEqual([
      { level: "stopped", value: "$200", caption: "turn · stopped at $200" },
      { level: "ok", value: "$310", caption: "chat · of $4k" },
      { level: "warned", value: "$2.5k", caption: "today · warned at $2k" },
    ]);
  });

  test("the receipt's own flags count too", () => {
    const host = spend([{ label: "turn", usd: 1, warnUsd: 5, stopUsd: 10, warned: true }]);
    expect(figures(host)[0]!.caption).toBe("turn · warned at $5");
  });

  test("the as-of label and the coverage note are drawn when given", () => {
    const bare = spend([{ label: "turn", usd: 4, stopUsd: 200 }]);
    expect(bare.querySelector("[data-policy-as-of]")).toBeNull();
    expect(bare.querySelector("[data-policy-spend-note]")).toBeNull();
    const full = spend([{ label: "turn", usd: 4, stopUsd: 200 }], {
      asOf: "as of 08:31",
      note: "Web search is not metered.",
    });
    expect(full.querySelector("[data-policy-as-of]")!.textContent).toBe(" · as of 08:31");
    expect(full.querySelector("[data-policy-spend-note]")!.textContent).toBe(
      "Web search is not metered.",
    );
  });

  test("figures", () => {
    expect([0, 0.4, 4, 9.5, 310, 1200, 2000, 4000, 12_345].map(formatSpendUsd)).toEqual([
      "$0",
      "$0.40",
      "$4",
      "$9.50",
      "$310",
      "$1.2k",
      "$2k",
      "$4k",
      "$12.3k",
    ]);
  });
});
