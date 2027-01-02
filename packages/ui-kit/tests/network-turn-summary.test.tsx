/**
 * One turn's network use as markup (#6570): a pure function of props. What only
 * a browser can answer (which wording a width draws, heights, the scroll box)
 * is in the play functions of `stories/decisions/NetworkTurnSummary.stories.tsx`.
 */
import { describe, expect, test } from "bun:test";
import type { NetworkTurnTally } from "@schlessera/brain-ui-sdk/protocol";
import { Window } from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";

import { busyHarbours, everyOutcome, harbours } from "../fixtures/network-turns.js";
import {
  NetworkTurnSummary,
  type NetworkTurnSummaryProps,
} from "../src/decisions/NetworkTurnSummary.js";

function draw(p: Partial<NetworkTurnSummaryProps>): Document {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(
    <NetworkTurnSummary sites={[]} exceptions={[]} open={false} onOpenChange={() => {}} {...p} />,
  );
  return document as unknown as Document;
}
const row = (doc: Document) => doc.querySelector('[role="button"]')!;
const icon = (p: Partial<NetworkTurnSummaryProps>) => row(draw(p)).querySelector("svg")!.outerHTML;

describe("a turn's network line", () => {
  test("compile-time proof (tsc, not this runner): a host tally fits without a cast", () => {
    const tally: NetworkTurnTally = {
      turnId: "turn-1",
      sites: [{ host: "ithaca.example", session: 2 }],
      exceptions: [],
    };
    const props: NetworkTurnSummaryProps = { ...tally, open: false, onOpenChange: () => {} };
    expect(row(draw(props)).getAttribute("aria-label")).toBe(
      "Network, 2 connections allowed, ithaca.example",
    );
  });

  test("the line is never a live region, closed or open", () => {
    for (const open of [false, true]) {
      const doc = draw({ sites: busyHarbours, exceptions: everyOutcome, open });
      expect(doc.querySelectorAll('[role="status"], [role="alert"], [aria-live]')).toHaveLength(0);
    }
  });

  test("each outcome has its own word, and denied never reads as withdrawn", () => {
    const words = everyOutcome.map((entry) => {
      const doc = draw({ exceptions: [{ ...entry, count: 1 }] });
      return row(doc).getAttribute("aria-label");
    });
    expect(words).toEqual([
      "Denied, troy.example",
      "Expired, scylla.example",
      "Withdrawn, charybdis.example",
      "Unknown, site not reported",
    ]);
  });

  test("the leading icon follows the outcomes", () => {
    const [denied, expired, withdrawn, unknown] = everyOutcome;
    const allowed = icon({ sites: harbours });
    const failed = icon({ sites: harbours, exceptions: [expired!] });
    expect(new Set([allowed, failed, icon({ exceptions: [denied!] })]).size).toBe(3);
    expect(icon({ exceptions: [withdrawn!] })).not.toBe(icon({ exceptions: [denied!] }));
    expect(icon({ exceptions: [unknown!] })).toBe(failed);
    expect(icon({ exceptions: [denied!, withdrawn!] })).toBe(failed);
  });

  test("a connection without a reported site is counted and never named", () => {
    const doc = draw({ unreported: { session: 3, once: 1 }, open: true });
    expect(row(doc).getAttribute("aria-label")).toBe("Network, 4 connections allowed");
    const sites = [...doc.querySelectorAll("[data-network-turn-site]")];
    expect(sites.map((site) => [...site.children].map((cell) => cell.textContent))).toEqual([
      ["Site not reported", "all-sites grant 3 · once 1", "4"],
    ]);
  });

  test("a full list of sites does not claim the rest were unreported", () => {
    const doc = draw({ sites: harbours, unreported: { session: 3 }, sitesFull: true, open: true });
    expect(doc.body.textContent).toContain("Other sites, or not reported");
    expect(doc.body.textContent).not.toContain("Site not reported");
    const outcomes = (outcomesFull: boolean) =>
      draw({
        exceptions: [{ outcome: "denied", count: 2 }],
        outcomesFull,
        open: true,
      }).querySelector("[data-network-turn-outcome]")!.textContent;
    expect(outcomes(true)).toBe("Denied · other sites, or not reported2");
    expect(outcomes(false)).toBe("Denied · site not reported2");
  });

  test("a standing rule is named; an unreported grant is said, not guessed", () => {
    const rule = draw({ sites: [{ host: "ithaca.example", rule: 1 }], open: true });
    expect(rule.querySelector(".bk-network-turn-by")!.textContent).toBe("standing rule");
    const doc = draw({ sites: [{ host: "ithaca.example", unscoped: 1 }], open: true });
    expect(row(doc).getAttribute("aria-label")).toBe(
      "Network, 1 connection allowed, ithaca.example",
    );
    expect(doc.querySelector(".bk-network-turn-by")!.textContent).toBe("no grant reported");
  });

  test("a lower bound never reads as the count", () => {
    const some = draw({ sites: harbours, incomplete: true, open: true });
    expect(row(some).getAttribute("aria-label")).toBe(
      "Network, at least 34 connections allowed, 6 known sites",
    );
    expect(some.querySelector("[data-network-turn-incomplete]")).not.toBeNull();
    const none = draw({ incomplete: true });
    expect(row(none).getAttribute("aria-label")).toBe("Network, count incomplete");
    const one = draw({ sites: [{ host: "ithaca.example", once: 1 }], incomplete: true });
    expect(row(one).getAttribute("aria-label")).toBe(
      "Network, at least 1 connection allowed, 1 known site",
    );
  });
});
