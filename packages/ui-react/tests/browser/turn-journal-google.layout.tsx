import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type {
  JournalOutwardAction,
  TurnJournalDetails,
  TurnJournalSummary,
} from "@schlessera/brain-ui-sdk/protocol";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { TurnJournal } from "../../src/components/chat/turn-journal.js";

// The turn journal's two Google classes (#4216) under the consumer stylesheet
// alone (`@schlessera/brain-ui-react/styles.css`), the only CSS a ui-react host
// loads: the kit list's rhythm must come from the kit tokens it imports. The
// host lists a live undo for one reversible call and for the escalated draft
// update's receipt (#4217), so an Undo sits in each list.
const turnId = "odysseus-journal",
  draft = "r-8f2c41d9e0b7a6c5",
  at = Date.UTC(2026, 6, 12);
// The longest draft id Gmail's pattern admits (`GMAIL_DRAFT_ID_PATTERN`,
// packages/common/src/google/ids.ts:19): a letter, a hyphen and 24 digits.
const longestDraft = `r-${"12072026".repeat(3)}`;
const summary: TurnJournalSummary = {
  state: "complete",
  changedFiles: 1,
  steeringFiles: 0,
  keptFiles: 1,
  costUsd: null,
  costIsEstimate: null,
  profile: "governed",
  actor: "interactive",
  model: null,
  policyHash: null,
  sharedAttribution: false,
  observedAt: at,
};
const version = {
  kind: "file" as const,
  mode: 420,
  bytes: 32,
  hash: "odysseus-retained",
  ignored: false,
};
const reversible = (
  id: number,
  operation: string,
  decision: "allowed" | "approved" | "declined",
  target: string,
  admission: "session_allowance" | null,
) => ({
  id,
  at,
  callId: `call-${id}`,
  tool: "brain_google_gmail",
  operation,
  effect: "reversible" as const,
  target,
  tainted: true,
  decision,
  admission,
  revertible: false as const,
  undoAvailable: false as const,
});
const google = (
  id: number,
  decision: JournalOutwardAction["decision"],
  target: string,
  operation: string,
): JournalOutwardAction => ({
  id,
  at,
  tool: "brain_google_gmail",
  action: "google_write",
  target,
  decision,
  historyRewrite: false,
  revertible: false,
  google: { callId: `call-${id}`, operation, effect: "irreversible" },
});
const details: TurnJournalDetails = {
  turnId,
  sessionId: "ithaca",
  summary,
  missing: [],
  changes: [
    {
      sequence: 2,
      path: "notes/voyage.md",
      scope: "",
      class: "content",
      actor: "agent",
      before: version,
      after: version,
      overlappingTurnIds: [],
    },
  ],
  googleActions: [
    reversible(11, "gmail.modify", "allowed", "gmail.modify", "session_allowance"),
    reversible(12, "gmail.draft.save", "approved", draft, null),
    reversible(13, "gmail.modify", "declined", "gmail.modify", null),
  ],
  outwardActions: [
    google(21, "approved", draft, "gmail.draft.send"),
    google(22, "refused", "gmail.trash", "gmail.trash"),
    google(24, "approved", longestDraft, "gmail.draft.save"),
    {
      id: 23,
      at,
      tool: "Bash",
      action: "git_push",
      target: "github.com/odysseus/voyage.git",
      decision: "approved",
      historyRewrite: false,
      revertible: false,
    },
  ],
};

const undo = (callId: string, inverseId: string, operation: string) => ({
  inverseId,
  callId,
  turnId,
  operation,
  createdAt: at,
  expiresAt: at + 7 * 86_400_000,
  undo: { available: true, reason: null },
});
const inverses = {
  inverses: [
    undo("call-11", "inv-11", "gmail.modify"),
    undo("call-24", "inv-24", "gmail.draft.save"),
  ],
  truncated: false,
  unknown: { count: 0, changes: [] },
};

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
    test(`${theme} ${width}: a confirmed Calendar change stays confirmed while its review is held back, then offers it again`, async () => {
      viewport = { width: innerWidth, height: innerHeight };
      previousTheme = document.documentElement.dataset.theme;
      outer = await commands.formViewport(width, 700);
      await page.viewport(width, 700);
      document.documentElement.dataset.theme = theme;
      const operation = "calendar.event.create";
      const change = {
        ...undo("call-31", "inv-31", operation),
        expiresAt: Date.now() + 7 * 86_400_000,
        undo: { available: false, reason: "separate_approval" },
      };
      let connected = false;
      root = createBrainUiRoot({
        storage: null,
        request: async (input) => {
          const path = new URL(String(input), location.href).pathname;
          if (path === "/api/sessions/ithaca/google/inverses")
            return Response.json({
              inverses: [{ ...change, compensation: connected }],
              truncated: false,
              unknown: { count: 0, changes: [] },
              ...(connected ? {} : { withheld: true }),
            });
          if (path.endsWith("/journal"))
            return Response.json({
              ...details,
              googleActions: [],
              outwardActions: [google(31, "approved", operation, operation)],
            });
          if (path.endsWith("/plan")) return Response.json({ turnId, action: "revert", paths: [] });
          throw new Error(`Unexpected journal request: ${path}`);
        },
      });
      root.stores.chat.getState().setActiveSession("ithaca");
      host = document.createElement("div");
      host.style.cssText = `width:${width}px;background:var(--bk-color-canvas);color:var(--bk-color-ink)`;
      document.body.append(host);
      renderer = createRoot(host);
      flushSync(() =>
        renderer!.render(
          <BrainUiProvider root={root!}>
            <TurnJournal turnId={turnId} summary={summary} />
          </BrainUiProvider>,
        ),
      );
      const shot = (state: string) =>
        page.screenshot({
          element: host!,
          path: `../../.vitest-attachments/turn-journal-google/calendar-${state}-${theme}-${width}.png`,
        });
      await userEvent.click(page.getByRole("button", { name: /changed file/ }));
      await expect
        .poll(() => host!.querySelector("[data-calendar-receipt]")?.textContent)
        .toBe("Calendar event creation · Irreversible · Approved · Confirmed.");
      expect(
        host.querySelectorAll("[data-calendar-receipt] :is(button, [role='button'])").length,
      ).toBe(0);
      await shot("withheld");
      // Nothing is pressed: the open journal asks the host again.
      connected = true;
      await expect
        .poll(() => host!.querySelector("[data-calendar-receipt] button")?.textContent, {
          timeout: 10_000,
        })
        .toBe("Review separate change");
      const receipt = host.querySelector<HTMLElement>("[data-calendar-receipt]")!;
      expect(receipt.textContent).toContain("Confirmed.");
      expect(
        receipt.querySelector("button")!.getBoundingClientRect().right,
        "the review fits its row",
      ).toBeLessThanOrEqual(receipt.getBoundingClientRect().right + 1);
      expect(host.scrollWidth, "journal has no horizontal overflow").toBeLessThanOrEqual(
        host.clientWidth + 1,
      );
      await shot("offered");
    });
    test(`${theme} ${width}: an Undo refused while Google is disconnected keeps its answer and focus on its row`, async () => {
      viewport = { width: innerWidth, height: innerHeight };
      previousTheme = document.documentElement.dataset.theme;
      outer = await commands.formViewport(width, 700);
      await page.viewport(width, 700);
      document.documentElement.dataset.theme = theme;
      const refusal =
        "Google was disconnected on this host, so this call did nothing and nothing from it was kept. Reconnect the account to use Google tools.";
      const live = {
        ...undo("call-41", "inv-41", "gmail.trash"),
        expiresAt: Date.now() + 7 * 86_400_000,
        undo: { available: true, reason: null },
      };
      let connected = true;
      let undos = 0;
      root = createBrainUiRoot({
        storage: null,
        request: async (input) => {
          const path = new URL(String(input), location.href).pathname;
          if (path === "/api/sessions/ithaca/google/inverses")
            return Response.json({
              inverses: connected ? [live] : [],
              truncated: false,
              unknown: { count: 0, changes: [] },
              ...(connected ? {} : { withheld: true }),
            });
          if (path === "/api/sessions/ithaca/google/inverses/undo") {
            undos++;
            return Response.json({
              ok: false,
              inverseId: "inv-41",
              error: { code: "unavailable", reason: "disconnected", message: refusal },
              reads: [
                {
                  tool: "get_message",
                  target: "19a0c3d2e4f50601",
                  answer: "declined",
                  reason: "undo_reads_closed",
                },
              ],
            });
          }
          if (path.endsWith("/journal"))
            return Response.json({
              ...details,
              googleActions: [
                {
                  ...details.googleActions![0]!,
                  id: 41,
                  callId: "call-41",
                  operation: "gmail.trash",
                },
              ],
              outwardActions: [],
            });
          if (path.endsWith("/plan")) return Response.json({ turnId, action: "revert", paths: [] });
          throw new Error(`Unexpected journal request: ${path}`);
        },
      });
      root.stores.chat.getState().setActiveSession("ithaca");
      host = document.createElement("div");
      host.style.cssText = `width:${width}px;background:var(--bk-color-canvas);color:var(--bk-color-ink)`;
      document.body.append(host);
      renderer = createRoot(host);
      flushSync(() =>
        renderer!.render(
          <BrainUiProvider root={root!}>
            <TurnJournal turnId={turnId} summary={summary} />
          </BrainUiProvider>,
        ),
      );
      await userEvent.click(page.getByRole("button", { name: /changed file/ }));
      const press = page.getByRole("button", { name: /^Undo this/ });
      await expect.element(press).toBeVisible();
      // Disconnected elsewhere: this open journal still offers Undo.
      connected = false;
      await userEvent.click(press);
      await expect
        .poll(() => host!.querySelector("[data-google-undo-refusal]")?.textContent)
        .toBe(refusal);
      const state = host.querySelector<HTMLElement>("[data-google-undo-state]")!;
      expect(state.textContent).toBe("No undo.");
      expect(
        host.querySelector("[data-google-undo-reads]"),
        "no read outlives the listing",
      ).toBeNull();
      expect(document.activeElement, "focus stays on the row").toBe(state);
      expect(host.querySelector("[aria-label^='Undo this']"), "no Undo is offered").toBeNull();
      expect(undos, "the undo is posted once").toBe(1);
      const row = state.closest("li")!.getBoundingClientRect();
      for (const line of [state, host.querySelector("[data-google-undo-refusal]")!])
        expect(line.getBoundingClientRect().right, "the answer fits its row").toBeLessThanOrEqual(
          row.right + 1,
        );
      expect(host.scrollWidth, "journal has no horizontal overflow").toBeLessThanOrEqual(
        host.clientWidth + 1,
      );
      await page.screenshot({
        element: host,
        path: `../../.vitest-attachments/turn-journal-google/undo-left-out-${theme}-${width}.png`,
      });
    });
    test(`${theme} ${width}: an earlier refusal does not come back once the change was undone elsewhere and its record purged`, async () => {
      viewport = { width: innerWidth, height: innerHeight };
      previousTheme = document.documentElement.dataset.theme;
      outer = await commands.formViewport(width, 700);
      await page.viewport(width, 700);
      document.documentElement.dataset.theme = theme;
      const refusal = "Nothing was changed.";
      const live = {
        ...undo("call-41", "inv-41", "gmail.trash"),
        expiresAt: Date.now() + 7 * 86_400_000,
        undo: { available: true, reason: null },
      };
      let listed: object = { inverses: [live] };
      let undos = 0;
      root = createBrainUiRoot({
        storage: null,
        request: async (input) => {
          const path = new URL(String(input), location.href).pathname;
          if (path === "/api/sessions/ithaca/google/inverses")
            return Response.json({
              truncated: false,
              unknown: { count: 0, changes: [] },
              ...listed,
            });
          if (path === "/api/sessions/ithaca/google/inverses/undo") {
            undos++;
            return Response.json({
              ok: false,
              inverseId: "inv-41",
              error: { code: "policy_denied", reason: "denied", message: refusal },
              reads: [
                {
                  tool: "get_message",
                  target: "19a0c3d2e4f50601",
                  answer: "declined",
                  reason: "undo_reads_closed",
                },
              ],
            });
          }
          if (path.endsWith("/journal"))
            return Response.json({
              ...details,
              googleActions: [
                {
                  ...details.googleActions![0]!,
                  id: 41,
                  callId: "call-41",
                  operation: "gmail.trash",
                },
              ],
              outwardActions: [],
            });
          if (path.endsWith("/plan")) return Response.json({ turnId, action: "revert", paths: [] });
          throw new Error(`Unexpected journal request: ${path}`);
        },
      });
      root.stores.chat.getState().setActiveSession("ithaca");
      host = document.createElement("div");
      host.style.cssText = `width:${width}px;background:var(--bk-color-canvas);color:var(--bk-color-ink)`;
      document.body.append(host);
      renderer = createRoot(host);
      flushSync(() =>
        renderer!.render(
          <BrainUiProvider root={root!}>
            <TurnJournal turnId={turnId} summary={summary} />
          </BrainUiProvider>,
        ),
      );
      const trigger = page.getByRole("button", { name: /changed file/ });
      const line = (part: string) => host!.querySelector(`[data-google-undo${part}]`)?.textContent;
      const reopen = async (next: object) => {
        await userEvent.click(trigger);
        await expect.poll(() => host!.querySelector("[data-google-row-words]")).toBeNull();
        listed = next;
        await userEvent.click(trigger);
        await expect.poll(() => host!.querySelector("[data-google-row-words]")).not.toBeNull();
      };
      await userEvent.click(trigger);
      await userEvent.click(page.getByRole("button", { name: /^Undo this/ }));
      await expect.poll(() => line("-refusal")).toBe(refusal);
      // Undone in another tab.
      await reopen({ inverses: [{ ...live, undo: { available: false, reason: "undone" } }] });
      await expect.poll(() => line("")).toBe("Undone");
      expect(line("-refusal"), "an undone change was not refused").toBeUndefined();
      // Its account is purged; another account's change is held back.
      await reopen({ inverses: [], withheld: true });
      await expect
        .poll(() => line(""), { message: "a purged change says nothing" })
        .toBeUndefined();
      expect(line("-refusal"), "the earlier refusal stays gone").toBeUndefined();
      expect(line("-reads"), "no read outlives the listing").toBeUndefined();
      expect(undos, "the undo is posted once").toBe(1);
      expect(host.scrollWidth, "journal has no horizontal overflow").toBeLessThanOrEqual(
        host.clientWidth + 1,
      );
      await page.screenshot({
        element: host,
        path: `../../.vitest-attachments/turn-journal-google/undone-then-purged-${theme}-${width}.png`,
      });
    });
    test(`${theme} ${width}: reversible Google calls sit ahead of the outward receipts and fit`, async () => {
      viewport = { width: innerWidth, height: innerHeight };
      previousTheme = document.documentElement.dataset.theme;
      outer = await commands.formViewport(width, 1400);
      await page.viewport(width, 1400);
      document.documentElement.dataset.theme = theme;
      const requests: string[] = [];
      root = createBrainUiRoot({
        storage: null,
        request: async (input, init) => {
          const path = new URL(String(input), location.href).pathname;
          requests.push(`${init?.method ?? "GET"} ${path}`);
          if (path === "/api/status") return Response.json({ healthy: true });
          if (path === "/api/sessions/ithaca/google/inverses") return Response.json(inverses);
          if (path.endsWith("/journal")) return Response.json(details);
          if (path.endsWith("/plan")) return Response.json({ turnId, action: "revert", paths: [] });
          if (path.endsWith("/revert")) return Response.json({ receipt: null });
          throw new Error(`Unexpected journal request: ${path}`);
        },
      });
      root.stores.chat.getState().setActiveSession("ithaca");
      host = document.createElement("div");
      host.style.cssText = `width:${width}px;background:var(--bk-color-canvas);color:var(--bk-color-ink)`;
      document.body.append(host);
      renderer = createRoot(host);
      flushSync(() =>
        renderer!.render(
          <BrainUiProvider root={root!}>
            <div className="px-4 md:px-6">
              <div className="mx-auto max-w-3xl">
                <p>Athena recorded the return.</p>
                <TurnJournal turnId={turnId} summary={summary} />
              </div>
            </div>
          </BrainUiProvider>,
        ),
      );
      expect(requests, "CLOSED_JOURNAL_ASKS_NOTHING").toEqual([]);
      await userEvent.click(page.getByRole("button", { name: /changed file/ }));
      await expect.poll(() => host!.querySelectorAll("[data-google-undo]").length).toBe(2);
      const section = host.querySelector<HTMLElement>("[data-google-journal-calls]")!,
        list = section.querySelector<HTMLElement>("ul")!;
      const outward = [...host.querySelectorAll("h3")]
        .find((h) => h.textContent === "Outward actions")!
        .closest("section")!;
      expect(
        section.compareDocumentPosition(outward) & Node.DOCUMENT_POSITION_FOLLOWING,
        "reversible calls come first",
      ).toBeTruthy();
      expect(
        getComputedStyle(list).rowGap,
        "the kit list keeps the journal's row rhythm under consumer CSS",
      ).toBe(matchMedia("(any-pointer: coarse)").matches ? "16px" : "8px");
      const [first, second] = [...list.children].map((item) => item.getBoundingClientRect());
      expect(second!.top - first!.bottom, "rows are actually spaced by that gap").toBeCloseTo(
        parseFloat(getComputedStyle(list).rowGap),
        0,
      );
      expect(getComputedStyle(list).marginTop).toBe("8px");
      expect(getComputedStyle(list).listStyleType).toBe("none");
      expect(
        [...outward.querySelectorAll("li")].map((li) => li.textContent?.trim()).slice(0, 3),
      ).toEqual([
        `Gmail send · Approved · ${draft}`,
        "Gmail trash · Refused",
        `Gmail draft save · Approved · ${longestDraft}Undo`,
      ]);
      for (const button of host.querySelectorAll<HTMLElement>(
        "[data-google-undo] :is(button, [role='button'])",
      ))
        expect(
          button.getBoundingClientRect().right,
          `${button.getAttribute("aria-label")} fits its row`,
        ).toBeLessThanOrEqual(button.closest("li")!.getBoundingClientRect().right + 1);
      const ids = [...outward.querySelectorAll<HTMLElement>("[data-google-journal-target]")];
      expect(ids.map((id) => id.textContent)).toEqual([draft, longestDraft]);
      for (const id of ids) {
        const style = getComputedStyle(id);
        expect(
          [style.fontFamily.split(",")[0], style.fontSize, style.display],
          "outward draft ids take the reversible list's mono",
        ).toEqual(['"JetBrains Mono"', "11.5px", "inline-block"]);
        const range = document.createRange();
        range.selectNodeContents(id);
        expect(
          new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size,
          `${id.textContent} stays whole on one line`,
        ).toBe(1);
        expect(
          id.getBoundingClientRect().right,
          `${id.textContent} fits its row`,
        ).toBeLessThanOrEqual(id.closest("li")!.getBoundingClientRect().right + 1);
      }
      expect(host.scrollWidth, "journal has no horizontal overflow").toBeLessThanOrEqual(
        host.clientWidth + 1,
      );
      for (const block of [section, outward as HTMLElement])
        expect(block.scrollWidth, "each Google block fits the journal column").toBeLessThanOrEqual(
          block.clientWidth + 1,
        );
      await commands.formViewport(width, Math.ceil(host.scrollHeight) + 32);
      await page.viewport(width, Math.ceil(host.scrollHeight) + 32);
      await page.screenshot({
        element: host,
        path: `../../.vitest-attachments/turn-journal-google/journal-${theme}-${width}.png`,
      });
      // The open journal's Undo notice reads the server's report once. Nothing else is asked.
      expect(
        requests.filter((call) => !/^GET .*\/(journal|plan|revert|google\/inverses)$/.test(call)),
        "OPEN_JOURNAL_READS_STATUS_ONCE",
      ).toEqual(["GET /api/status"]);
    });
  }
