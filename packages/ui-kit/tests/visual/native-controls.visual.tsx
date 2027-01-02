/// <reference types="@vitest/browser-playwright" />
/**
 * Real-browser native button and single-activation proof for the #2586
 * migration. Every migrated control must render a native `<button type="button">`
 * with no explicit `role="button"`, no own `tabIndex` (unless roving), and no
 * hand-written Enter/Space handler: click, Enter and Space each fire once.
 */
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, test, vi } from "vitest";
import { userEvent } from "vitest/browser";

import { LinkPreviewCard } from "../../src/blocks/LinkPreviewCard.js";
import { Composer } from "../../src/chrome/Composer.js";
import { AttachmentRow } from "../../src/conversation/AttachmentRow.js";
import { InlineToast } from "../../src/conversation/InlineToast.js";
import { RelatedFiles } from "../../src/conversation/RelatedFiles.js";
import { StreamingAnswer } from "../../src/conversation/StreamingAnswer.js";
import { SuggestionChips } from "../../src/conversation/SuggestionChips.js";
import { ActionCard } from "../../src/decisions/ActionCard.js";
import { SearchResultCard } from "../../src/evidence/SearchResultCard.js";
import { Icon } from "../../src/primitives/Icon.js";
import { IconButton } from "../../src/primitives/IconButton.js";
import { Meter } from "../../src/primitives/Meter.js";
import { Surface } from "../../src/primitives/Surface.js";
import { ListRow } from "../../src/rows/ListRow.js";
import { QueueItemRow } from "../../src/rows/QueueItemRow.js";
import { Placeholder } from "../../src/states/Placeholder.js";
import "../../src/styles.css";

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

function mount(node: React.ReactElement) {
  host = document.createElement("div");
  host.style.cssText = "padding:16px;max-width:420px;background:var(--bk-color-canvas)";
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root!.render(node));
  return host;
}

function expectNativeButton(el: HTMLElement | null, label: string, opts?: { roving?: boolean }) {
  expect(el, `${label}: control exists`).not.toBeNull();
  expect(el!.tagName, `${label}: renders native <button>`).toBe("BUTTON");
  expect(el!.getAttribute("type"), `${label}: type="button"`).toBe("button");
  expect(el!.hasAttribute("role"), `${label}: no redundant role="button"`).toBe(false);
  if (!opts?.roving) {
    expect(el!.hasAttribute("tabindex"), `${label}: no own tabIndex`).toBe(false);
  }
}

async function expectSingleActivation(
  el: HTMLElement,
  spy: ReturnType<typeof vi.fn>,
  label: string,
) {
  spy.mockClear();
  await userEvent.click(el);
  expect(spy, `${label}: click fires once`).toHaveBeenCalledTimes(1);

  el.focus();
  await userEvent.keyboard("{Enter}");
  expect(spy, `${label}: Enter fires once (no manual keydown double-fire)`).toHaveBeenCalledTimes(
    2,
  );

  el.focus();
  await userEvent.keyboard(" ");
  expect(spy, `${label}: Space fires once`).toHaveBeenCalledTimes(3);
}

describe("Composer native buttons (#2759)", () => {
  test("send, attach, mic, provider and recall-remove render native buttons with single activation", async () => {
    const onSend = vi.fn();
    const onAttach = vi.fn();
    const onMic = vi.fn();
    const onProvider = vi.fn();
    const onRecallRemove = vi.fn();

    const stage = mount(
      <Composer
        value="Check the raft"
        onChange={() => {}}
        onSend={onSend}
        onAttach={onAttach}
        onMic={onMic}
        provider="local · 8b"
        onProvider={onProvider}
        recall={[{ label: "circe.md", icon: "file", tone: "teal" }]}
        onRecallRemove={onRecallRemove}
      />,
    );

    const attach = stage.querySelector<HTMLElement>('[aria-label="Attach — photo, camera, files"]');
    const mic = stage.querySelector<HTMLElement>('[aria-label="Dictate"]');
    const send = stage.querySelector<HTMLElement>('[aria-label="Send"]');
    const provider = stage.querySelector<HTMLElement>("[data-model-trigger]");
    const remove = stage.querySelector<HTMLElement>('[aria-label="Remove circe.md"]');

    expectNativeButton(attach, "attach");
    expectNativeButton(mic, "mic");
    expectNativeButton(send, "send");
    expectNativeButton(provider, "provider");
    expectNativeButton(remove, "recall remove");

    await expectSingleActivation(attach!, onAttach, "attach");
    await expectSingleActivation(mic!, onMic, "mic");
    await expectSingleActivation(send!, onSend, "send");
    await expectSingleActivation(provider!, onProvider, "provider");
    await expectSingleActivation(remove!, onRecallRemove, "recall remove");
  });

  test("stop and voice hold-to-talk mic render native buttons with single activation", async () => {
    const onStop = vi.fn();
    const stageStop = mount(<Composer state="streaming" onStop={onStop} />);
    const stop = stageStop.querySelector<HTMLElement>('[aria-label="Stop generating"]');
    expectNativeButton(stop, "stop");
    await expectSingleActivation(stop!, onStop, "stop");

    flushSync(() => root!.unmount());
    host!.remove();

    const onMic = vi.fn();
    const stageVoice = mount(<Composer variant="voice" onMic={onMic} />);
    const voiceMic = stageVoice.querySelector<HTMLElement>('[aria-label="Hold to talk"]');
    expectNativeButton(voiceMic, "voice hold-to-talk mic");
    await expectSingleActivation(voiceMic!, onMic, "voice hold-to-talk mic");
  });

  test("unavailable send (offline and dictating) is Tab-focusable, announces its reason and ignores activation", async () => {
    for (const [state, expectedReason] of [
      ["offline", "needs the host · your draft is kept"],
      ["dictating", "Stop to review your words"],
    ] as const) {
      const onSend = vi.fn();
      const stage = mount(
        <Composer
          state={state}
          value="kept draft"
          onChange={() => {}}
          onSend={onSend}
          mic={false}
          attach={false}
        />,
      );
      const send = stage.querySelector<HTMLElement>('[aria-label="Send — unavailable"]');
      expectNativeButton(send, `send (${state})`);
      expect(send!.getAttribute("aria-disabled"), `${state}: aria-disabled`).toBe("true");
      expect(send!.hasAttribute("disabled"), `${state}: not natively disabled`).toBe(false);

      const describedBy = send!.getAttribute("aria-describedby");
      expect(describedBy, `${state}: aria-describedby set`).toBeTruthy();
      expect(
        document.getElementById(describedBy!)?.textContent,
        `${state}: announces reason`,
      ).toContain(expectedReason);

      // Reachable by Tab from the textarea.
      const field = stage.querySelector<HTMLTextAreaElement>("textarea")!;
      field.focus();
      await userEvent.tab();
      expect(document.activeElement, `${state}: Tab reaches unavailable Send`).toBe(send);

      // Click, Enter and Space all ignore activation.
      send!.click();
      await userEvent.keyboard("{Enter}");
      await userEvent.keyboard(" ");
      expect(onSend, `${state}: ignores activation`).not.toHaveBeenCalled();

      flushSync(() => root!.unmount());
      host!.remove();
      root = undefined;
      host = undefined;
    }
  });

  test("unavailable mic (send and voice) stays focusable, announces reason and ignores activation", async () => {
    const reason = "Dictation is not configured on this host.";
    for (const variant of ["send", "voice"] as const) {
      const onMic = vi.fn();
      const stage = mount(<Composer variant={variant} onMic={onMic} micUnavailable={reason} />);
      const mic = stage.querySelector<HTMLElement>('[aria-disabled="true"]');
      expectNativeButton(mic, `unavailable mic (${variant})`);
      expect(mic!.hasAttribute("disabled")).toBe(false);
      const describedBy = mic!.getAttribute("aria-describedby");
      expect(describedBy).toBeTruthy();
      expect(document.getElementById(describedBy!)?.textContent).toBe(reason);

      await userEvent.click(mic!, { force: true });
      mic!.click();
      mic!.focus();
      await userEvent.keyboard("{Enter}");
      await userEvent.keyboard(" ");
      expect(onMic, `${variant}: unavailable mic ignores activation`).not.toHaveBeenCalled();

      flushSync(() => root!.unmount());
      host!.remove();
      root = undefined;
      host = undefined;
    }
  });

  test("static composer with no handlers renders no buttons or roles", () => {
    const stage = mount(<Composer provider="local · 8b" recall={[{ label: "circe.md" }]} />);
    expect(stage.querySelectorAll("button")).toHaveLength(0);
    expect(stage.querySelectorAll('[role="button"]')).toHaveLength(0);
    expect(stage.querySelectorAll("[tabindex]")).toHaveLength(0);
  });
});

describe("Conversation native buttons (#2760)", () => {
  test("SuggestionChips enabled and disabled chips are native buttons with single activation and inert disabled", async () => {
    const onRun = vi.fn();
    const onBlocked = vi.fn();
    const stage = mount(
      <SuggestionChips
        label="Next"
        items={[
          { label: "Check the harbour", onClick: onRun },
          { label: "Call the fleet", disabled: true, why: "needs the host", onClick: onBlocked },
        ]}
      />,
    );

    const chips = [...stage.querySelectorAll<HTMLElement>(".bk-suggestion")];
    expect(chips).toHaveLength(2);
    expectNativeButton(chips[0]!, "SuggestionChips enabled");
    await expectSingleActivation(chips[0]!, onRun, "SuggestionChips enabled");

    const disabledChip = chips[1]!;
    expectNativeButton(disabledChip, "SuggestionChips disabled");
    expect(disabledChip.getAttribute("aria-disabled")).toBe("true");
    expect(disabledChip.hasAttribute("disabled")).toBe(false);
    expect(disabledChip.textContent).toContain("needs the host");

    chips[0]!.focus();
    await userEvent.tab();
    expect(document.activeElement, "Tab reaches disabled SuggestionChip").toBe(disabledChip);
    await userEvent.click(disabledChip, { force: true });
    disabledChip.click();
    disabledChip.focus();
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    expect(onBlocked, "disabled SuggestionChip ignores activation").not.toHaveBeenCalled();
  });

  test("StreamingAnswer Stop renders a native button with single activation", async () => {
    const onStop = vi.fn();
    const stage = mount(<StreamingAnswer text="Sailing past Scylla" stoppable onStop={onStop} />);
    const stop = [...stage.querySelectorAll<HTMLElement>(".bk-control")].find(
      (el) => el.textContent?.trim() === "Stop",
    );
    expectNativeButton(stop ?? null, "StreamingAnswer Stop");
    await expectSingleActivation(stop!, onStop, "StreamingAnswer Stop");
  });

  test("RelatedFiles rows render native buttons with single activation", async () => {
    const onOpen = vi.fn();
    const stage = mount(
      <RelatedFiles
        items={[
          { path: "voyage/ithaca.md", score: "0.92", reason: "Matches the route", onClick: onOpen },
        ]}
      />,
    );
    const row = stage.querySelector<HTMLElement>(".bk-row");
    expectNativeButton(row, "RelatedFiles row");
    expect(row!.querySelectorAll("div")).toHaveLength(0);
    await expectSingleActivation(row!, onOpen, "RelatedFiles row");
  });

  test("InlineToast Undo renders a native button with single activation", async () => {
    const onUndo = vi.fn();
    const stage = mount(<InlineToast text="Filed" target="voyage/log.md" onUndo={onUndo} />);
    const undo = stage.querySelector<HTMLElement>(".bk-undo");
    expectNativeButton(undo, "InlineToast Undo");
    await expectSingleActivation(undo!, onUndo, "InlineToast Undo");
  });

  test("AttachmentRow renders a native button with single activation and phrasing descendants", async () => {
    const onOpen = vi.fn();
    const stage = mount(
      <AttachmentRow
        kind="doc"
        label="route-plan.md"
        meta={["12 KB", "sent"]}
        extract="Steer north of the strait"
        trust="Relayed from outside"
        onClick={onOpen}
      />,
    );
    const row = stage.querySelector<HTMLElement>("[data-kit-attachment-row]");
    expectNativeButton(row, "AttachmentRow");
    expect(row!.querySelectorAll("div")).toHaveLength(0);
    await expectSingleActivation(row!, onOpen, "AttachmentRow");
  });

  test("static conversation components render no buttons or roles", () => {
    const stage = mount(
      <div>
        <SuggestionChips items={[{ label: "Static chip" }]} />
        <StreamingAnswer text="Done" stoppable />
        <RelatedFiles items={[{ path: "voyage/ithaca.md" }]} />
        <InlineToast text="Filed" target="voyage/log.md" />
        <AttachmentRow kind="doc" label="route-plan.md" />
      </div>,
    );
    expect(stage.querySelectorAll("button")).toHaveLength(0);
    expect(stage.querySelectorAll('[role="button"]')).toHaveLength(0);
    expect(stage.querySelectorAll("[tabindex]")).toHaveLength(0);
  });
});

describe("Rows and Placeholder native buttons (#2761)", () => {
  test("ListRow standard row and pill render native buttons with single activation and roving tabStop", async () => {
    const onRow = vi.fn();
    const onPill = vi.fn();
    const stage = mount(
      <div>
        <ListRow title="First light tomorrow" value="05:30" onClick={onRow} />
        <ListRow density="pill" title="Ithaca harbour" value="working" onClick={onPill} />
        <ListRow title="Roving off" tabStop={false} onClick={() => {}} />
        <ListRow title="Roving on" tabStop={true} onClick={() => {}} />
      </div>,
    );

    const rows = [...stage.querySelectorAll<HTMLElement>(".bk-row")];
    expect(rows).toHaveLength(4);
    expectNativeButton(rows[0]!, "ListRow standard");
    await expectSingleActivation(rows[0]!, onRow, "ListRow standard");

    expectNativeButton(rows[1]!, "ListRow pill");
    await expectSingleActivation(rows[1]!, onPill, "ListRow pill");

    expectNativeButton(rows[2]!, "ListRow roving off", { roving: true });
    expect(rows[2]!.getAttribute("tabindex")).toBe("-1");
    expectNativeButton(rows[3]!, "ListRow roving on", { roving: true });
    expect(rows[3]!.getAttribute("tabindex")).toBe("0");
  });

  test("ListRow decorative trailing Toggle/actionLabel stay noninteractive and sibling trailing action works independently", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const onToggleRow = vi.fn();
      const onActionRow = vi.fn();
      const onMainRow = vi.fn();
      const onSiblingAction = vi.fn();
      const stage = mount(
        <div>
          <ListRow title="Push alerts" toggle={true} onClick={onToggleRow} />
          <ListRow title="Filed note" actionLabel="Undo" onClick={onActionRow} />
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <ListRow title="Ithaca voyage" onClick={onMainRow} />
            <IconButton name="More actions" icon="more" onClick={onSiblingAction} />
          </div>
        </div>,
      );

      const rows = [...stage.querySelectorAll<HTMLElement>("button.bk-row")];
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(
          row.querySelectorAll('button, input, [role="button"], [role="switch"], [tabindex]'),
          "no nested interactive controls inside ListRow button",
        ).toHaveLength(0);
      }

      await expectSingleActivation(rows[0]!, onToggleRow, "ListRow decorative toggle");
      await expectSingleActivation(rows[1]!, onActionRow, "ListRow decorative actionLabel");
      await expectSingleActivation(rows[2]!, onMainRow, "ListRow with sibling action");

      const sibling = stage.querySelector<HTMLElement>('button[aria-label="More actions"]')!;
      await expectSingleActivation(sibling, onSiblingAction, "independent sibling action");
      expect(onMainRow, "sibling action does not trigger row").toHaveBeenCalledTimes(3);
      expect(
        warn,
        "no diagnostic for decorative trailing or sibling action",
      ).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("ListRow development diagnostic warns for interactive trailing content in an actionable row and not otherwise", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const stage = mount(
        <ListRow
          title="Bad row"
          onClick={() => {}}
          {...({ trailing: <button type="button">Nested</button> } as Record<string, unknown>)}
        />,
      );
      expect(stage.querySelector("button.bk-row")).not.toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("ListRow");
    } finally {
      warn.mockRestore();
    }
  });

  test("QueueItemRow renders a native button with single activation and phrasing descendants", async () => {
    const onOpen = vi.fn();
    const stage = mount(
      <QueueItemRow
        state="blocked"
        subject="edit · voyage/_index.md"
        meta="4m"
        note="Waiting for approval"
        link="Open approval"
        onClick={onOpen}
      />,
    );
    const row = stage.querySelector<HTMLElement>(".bk-row");
    expectNativeButton(row, "QueueItemRow");
    expect(row!.querySelectorAll("div")).toHaveLength(0);
    await expectSingleActivation(row!, onOpen, "QueueItemRow");
  });

  test("Placeholder retry renders a native button with single activation", async () => {
    const onAction = vi.fn();
    const stage = mount(
      <Placeholder
        variant="error"
        message="Could not reach the oracle"
        actionLabel="Retry"
        onAction={onAction}
      />,
    );
    const retry = stage.querySelector<HTMLElement>(".bk-control");
    expectNativeButton(retry, "Placeholder Retry");
    await expectSingleActivation(retry!, onAction, "Placeholder Retry");
  });

  test("static rows and Placeholder render no buttons or roles", () => {
    const stage = mount(
      <div>
        <ListRow title="Static row" toggle={true} actionLabel="Undo" />
        <ListRow density="pill" title="Static pill" value="working" />
        <QueueItemRow state="ready" subject="index · omens/" />
        <Placeholder variant="error" message="Offline" actionLabel="Retry" />
      </div>,
    );
    expect(stage.querySelectorAll("button")).toHaveLength(0);
    expect(stage.querySelectorAll('[role="button"]')).toHaveLength(0);
    expect(stage.querySelectorAll("[tabindex]")).toHaveLength(0);
  });
});

describe("Card native buttons (#2762)", () => {
  test("labelled Surface uses a stretched title button with inner link and button above the overlay", async () => {
    const onCard = vi.fn();
    const onInnerBtn = vi.fn();
    const onInnerLink = vi.fn((e: React.MouseEvent) => e.preventDefault());

    const stage = mount(
      <Surface label="Route home" meta="3 legs" emphasis="strong" onClick={onCard}>
        <div data-body-target="">
          <Meter label="supplies" value={38} valueText="9 days / 20" tone="teal" />
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <button type="button" onClick={onInnerBtn}>
              Inner action
            </button>
            <a href="#chart" onClick={onInnerLink}>
              Inner chart link
            </a>
          </div>
        </div>
      </Surface>,
    );

    const card = stage.firstElementChild as HTMLElement;
    expect(card.tagName, "labelled Surface root is div").toBe("DIV");
    expect(card.hasAttribute("role"), "card root has no role").toBe(false);
    expect(card.hasAttribute("tabindex"), "card root has no tabIndex").toBe(false);

    const trigger = card.querySelector<HTMLElement>("button.bk-stretched-trigger");
    expectNativeButton(trigger, "labelled Surface title button");
    expect(trigger!.textContent).toBe("Route home");

    // Clicking the body (outside the title) hits the stretched ::after overlay and fires once.
    const bodyTarget = stage.querySelector<HTMLElement>("[data-body-target]")!;
    const bodyRect = bodyTarget.getBoundingClientRect();
    expect(
      document.elementFromPoint(bodyRect.left + 8, bodyRect.top + 8),
      "body point is covered by stretched trigger",
    ).toBe(trigger);
    await userEvent.click(bodyTarget, {
      position: { x: 8, y: 8 },
      force: true,
    });
    expect(onCard, "body click activates stretched Surface once").toHaveBeenCalledTimes(1);

    await expectSingleActivation(trigger!, onCard, "labelled Surface title button");

    // Inner button and inner link sit above the overlay and do not activate the card.
    onCard.mockClear();
    const innerBtn = [...stage.querySelectorAll<HTMLElement>("button")].find(
      (b) => b.textContent === "Inner action",
    )!;
    const innerLink = stage.querySelector<HTMLElement>("a")!;
    innerBtn.focus();
    expect(document.activeElement).toBe(innerBtn);
    await userEvent.click(innerBtn);
    expect(onInnerBtn).toHaveBeenCalledTimes(1);
    expect(onCard, "inner button click does not activate card").not.toHaveBeenCalled();

    innerLink.focus();
    expect(document.activeElement).toBe(innerLink);
    await userEvent.click(innerLink);
    expect(onInnerLink).toHaveBeenCalledTimes(1);
    expect(onCard, "inner link click does not activate card").not.toHaveBeenCalled();
  });

  test("unlabelled actionable Surface is a whole native button with single activation and dev diagnostics", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const onCard = vi.fn();
      const stage = mount(
        <Surface radius={12} onClick={onCard}>
          <span>Inspect the </span>
          <strong>voyage</strong>
          <Icon icon="next" size={12} />
        </Surface>,
      );

      const card = stage.firstElementChild as HTMLElement;
      expectNativeButton(card, "unlabelled Surface");
      expect(card.textContent).toBe("Inspect the voyage");
      expect(card.querySelectorAll("div")).toHaveLength(0);
      expect(warn, "phrasing children do not warn").not.toHaveBeenCalled();
      await expectSingleActivation(card, onCard, "unlabelled Surface");

      // Inert Surface with flow children does not warn.
      flushSync(() => root!.unmount());
      host!.remove();
      mount(
        <Surface>
          <div>Inert block</div>
        </Surface>,
      );
      expect(warn, "inert Surface with div does not warn").not.toHaveBeenCalled();

      // Unlabelled actionable Surface with flow child warns in dev.
      flushSync(() => root!.unmount());
      host!.remove();
      mount(
        <Surface onClick={() => {}}>
          <div>Flow child</div>
        </Surface>,
      );
      expect(
        warn.mock.calls.some((args) => String(args[0]).includes("phrasing content")),
        "flow child warns",
      ).toBe(true);

      // Unlabelled actionable Surface with empty accessible name warns in dev.
      warn.mockClear();
      flushSync(() => root!.unmount());
      host!.remove();
      mount(
        <Surface onClick={() => {}}>
          <Icon icon="file" size={12} />
        </Surface>,
      );
      expect(
        warn.mock.calls.some((args) =>
          String(args[0]).includes("without a label needs text content"),
        ),
        "empty accessible name warns",
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test("ActionCard uses a stretched title button with inner controls above the overlay", async () => {
    const onCard = vi.fn();
    const onFoot = vi.fn();
    const onInnerLink = vi.fn((e: React.MouseEvent) => e.preventDefault());

    const stage = mount(
      <ActionCard
        kind="approval"
        title="Write the seat count into voyage/log.md?"
        body="Updates the manifest before departure."
        footMeta="parked 2h"
        footLink={{
          label: "blocks queue item ▸",
          name: "Open blocked queue item",
          onClick: onFoot,
        }}
        onClick={onCard}
      >
        <a href="#evidence" onClick={onInnerLink}>
          Inspect evidence
        </a>
      </ActionCard>,
    );

    const card = stage.firstElementChild as HTMLElement;
    expect(card.tagName, "ActionCard root is div").toBe("DIV");
    expect(card.hasAttribute("role"), "ActionCard root has no role").toBe(false);
    expect(card.hasAttribute("tabindex"), "ActionCard root has no tabIndex").toBe(false);

    const trigger = card.querySelector<HTMLElement>("button.bk-stretched-trigger");
    expectNativeButton(trigger, "ActionCard title button");
    expect(trigger!.textContent).toBe("Write the seat count into voyage/log.md?");

    // Clicking the body (outside the title) hits the stretched ::after overlay and fires once.
    const bodyEl = [...card.querySelectorAll<HTMLElement>("div")].find((el) =>
      el.textContent?.includes("Updates the manifest before departure."),
    )!;
    const bodyRect = bodyEl.getBoundingClientRect();
    expect(
      document.elementFromPoint(bodyRect.left + 8, bodyRect.top + 8),
      "ActionCard body point is covered by stretched trigger",
    ).toBe(trigger);
    await userEvent.click(bodyEl, {
      position: { x: 8, y: 8 },
      force: true,
    });
    expect(onCard, "ActionCard body click activates stretched card once").toHaveBeenCalledTimes(1);

    await expectSingleActivation(trigger!, onCard, "ActionCard title button");

    onCard.mockClear();
    const footBtn = card.querySelector<HTMLElement>(
      'button[aria-label="Open blocked queue item"]',
    )!;
    await userEvent.click(footBtn);
    expect(onFoot).toHaveBeenCalledTimes(1);
    expect(onCard, "footLink click does not activate card").not.toHaveBeenCalled();

    const innerLink = card.querySelector<HTMLElement>("a")!;
    await userEvent.click(innerLink);
    expect(onInnerLink).toHaveBeenCalledTimes(1);
    expect(onCard, "inner link click does not activate card").not.toHaveBeenCalled();
  });

  test("ActionCard keeps full-card stretched overlay during loading->ready arrival", async () => {
    const onCard = vi.fn();
    const stage = mount(
      <ActionCard
        state="loading"
        title="Sail past the sirens?"
        body="Wax for the crew."
        footMeta="run 7f2"
        onClick={onCard}
      />,
    );

    flushSync(() =>
      root!.render(
        <ActionCard
          state="ready"
          title="Sail past the sirens?"
          body="Wax for the crew."
          footMeta="run 7f2"
          onClick={onCard}
        />,
      ),
    );

    const card = stage.firstElementChild as HTMLElement;
    const trigger = card.querySelector<HTMLElement>("button.bk-stretched-trigger");
    expectNativeButton(trigger, "arriving ActionCard title button");
    expect(
      trigger!.querySelector(".bk-ghost-out"),
      "title ghost crossfade stays mounted during arrival",
    ).not.toBeNull();
    expect(
      getComputedStyle(trigger!.parentElement!).position,
      "title container does not trap stretched ::after while arriving",
    ).toBe("static");

    const bodyEl = [...card.querySelectorAll<HTMLElement>("div")].find((el) =>
      el.textContent?.includes("Wax for the crew."),
    )!;
    const bodyRect = bodyEl.getBoundingClientRect();
    expect(
      document.elementFromPoint(bodyRect.left + 8, bodyRect.top + 8),
      "arriving ActionCard body is covered by stretched trigger",
    ).toBe(trigger);
    await userEvent.click(bodyEl, {
      position: { x: 8, y: 8 },
      force: true,
    });
    expect(onCard, "arriving ActionCard body click fires once").toHaveBeenCalledTimes(1);
  });

  test("stretched cards raise non-button interactive controls and <pre>", async () => {
    const onCard = vi.fn();
    const onCheckbox = vi.fn();
    const onRadio = vi.fn();
    const onTab = vi.fn();
    const onTabbable = vi.fn();

    const stage = mount(
      <Surface label="Harbour inspection" onClick={onCard}>
        <div data-plain-body="" style={{ padding: "4px 0" }}>
          Plain summary line
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>
          <label data-inner-label="">
            <input type="checkbox" data-inner-checkbox="" /> Confirm manifest
          </label>
          <details data-inner-details="">
            <summary data-inner-summary="">Cargo breakdown</summary>
            <span>Twelve jars of oil</span>
          </details>
          <span
            role="checkbox"
            aria-checked="false"
            tabIndex={0}
            data-role-checkbox=""
            onClick={onCheckbox}
          >
            Role checkbox
          </span>
          <span
            role="radio"
            aria-checked="false"
            tabIndex={0}
            data-role-radio=""
            onClick={onRadio}
          >
            Role radio
          </span>
          <span role="tab" aria-selected="false" tabIndex={0} data-role-tab="" onClick={onTab}>
            Role tab
          </span>
          <div contentEditable suppressContentEditableWarning data-inner-editable="">
            Editable note
          </div>
          <span tabIndex={0} data-inner-tabbable="" onClick={onTabbable}>
            Focusable span
          </span>
          <pre
            data-inner-pre=""
            style={{ maxHeight: 48, overflowY: "auto", margin: 0, fontSize: 11, lineHeight: 1.4 }}
          >
            {Array.from({ length: 12 }, (_, i) => `error line ${i + 1}: timeout`).join("\n")}
          </pre>
        </div>
      </Surface>,
    );

    const trigger = stage.querySelector<HTMLElement>("button.bk-stretched-trigger")!;
    const hitCenter = (el: HTMLElement) => {
      const r = el.getBoundingClientRect();
      return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    };

    const label = stage.querySelector<HTMLLabelElement>("[data-inner-label]")!;
    const checkbox = stage.querySelector<HTMLInputElement>("[data-inner-checkbox]")!;
    await userEvent.click(label);
    expect(checkbox.checked, "clicking label toggles checkbox").toBe(true);
    expect(onCard, "label click does not activate card").not.toHaveBeenCalled();

    const details = stage.querySelector<HTMLDetailsElement>("[data-inner-details]")!;
    const summary = stage.querySelector<HTMLElement>("[data-inner-summary]")!;
    await userEvent.click(summary);
    expect(details.open, "clicking summary opens details").toBe(true);
    expect(onCard, "summary click does not activate card").not.toHaveBeenCalled();

    await userEvent.click(stage.querySelector<HTMLElement>("[data-role-checkbox]")!);
    expect(onCheckbox).toHaveBeenCalledTimes(1);
    await userEvent.click(stage.querySelector<HTMLElement>("[data-role-radio]")!);
    expect(onRadio).toHaveBeenCalledTimes(1);
    await userEvent.click(stage.querySelector<HTMLElement>("[data-role-tab]")!);
    expect(onTab).toHaveBeenCalledTimes(1);
    await userEvent.click(stage.querySelector<HTMLElement>("[data-inner-tabbable]")!);
    expect(onTabbable).toHaveBeenCalledTimes(1);

    const editable = stage.querySelector<HTMLElement>("[data-inner-editable]")!;
    expect(hitCenter(editable), "contenteditable sits above overlay").toBe(editable);
    await userEvent.click(editable);

    const pre = stage.querySelector<HTMLPreElement>("[data-inner-pre]")!;
    expect(pre.scrollHeight, "pre overflows vertically").toBeGreaterThan(pre.clientHeight);
    expect(hitCenter(pre), "<pre> sits above overlay").toBe(pre);
    await userEvent.click(pre);
    pre.scrollTop = 24;
    expect(pre.scrollTop, "<pre> scrolls above overlay").toBeGreaterThan(0);
    expect(onCard, "raised controls and <pre> never activate card").not.toHaveBeenCalled();

    // Plain body text still hits the stretched trigger and opens the card once.
    const plain = stage.querySelector<HTMLElement>("[data-plain-body]")!;
    const plainRect = plain.getBoundingClientRect();
    expect(document.elementFromPoint(plainRect.left + 8, plainRect.top + 8)).toBe(trigger);
    await userEvent.click(plain, { position: { x: 8, y: 8 }, force: true });
    expect(onCard, "plain body click activates stretched card once").toHaveBeenCalledTimes(1);
  });

  test(".bk-focus-clip rounds edge rows across mixed div/button stacks", async () => {
    const stage = mount(
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        <button type="button" data-tab-start="">
          Start
        </button>
        <div data-mixed-top="">
          <Surface pad={0} radius={12}>
            <ListRow title="Busy first row" />
            <ListRow title="Middle action" onClick={() => {}} />
            <ListRow title="Last action" onClick={() => {}} last />
          </Surface>
        </div>
        <div data-mixed-bottom="">
          <Surface pad={0} radius={12}>
            <ListRow title="First action" onClick={() => {}} />
            <ListRow title="Middle action" onClick={() => {}} />
            <ListRow title="Busy last row" last />
          </Surface>
        </div>
        <div
          data-status-first=""
          className="bk-focus-clip"
          style={{ borderRadius: 12, overflow: "hidden" }}
        >
          <span role="status" className="bk-sr">
            1 of 2
          </span>
          <button type="button" className="bk-row" style={{ display: "block", width: "100%" }}>
            Command one
          </button>
          <button type="button" className="bk-row" style={{ display: "block", width: "100%" }}>
            Command two
          </button>
        </div>
      </div>,
    );

    const mixedTopButtons = [
      ...stage.querySelectorAll<HTMLButtonElement>("[data-mixed-top] button.bk-row"),
    ];
    const mixedBottomButtons = [
      ...stage.querySelectorAll<HTMLButtonElement>("[data-mixed-bottom] button.bk-row"),
    ];
    const statusButtons = [
      ...stage.querySelectorAll<HTMLButtonElement>("[data-status-first] button.bk-row"),
    ];

    // Tab through from an explicit start control so :focus-visible applies in Chromium.
    stage.querySelector<HTMLButtonElement>("[data-tab-start]")!.focus();
    await userEvent.tab();
    expect(document.activeElement).toBe(mixedTopButtons[0]);
    expect(
      getComputedStyle(mixedTopButtons[0]!).borderTopLeftRadius,
      "middle button after inert div does not inherit top-left radius",
    ).toBe("0px");
    expect(getComputedStyle(mixedTopButtons[0]!).borderTopRightRadius).toBe("0px");

    await userEvent.tab();
    expect(document.activeElement).toBe(mixedTopButtons[1]);
    expect(
      getComputedStyle(mixedTopButtons[1]!).borderBottomLeftRadius,
      "true last button inherits bottom-left radius",
    ).toBe("12px");

    await userEvent.tab();
    expect(document.activeElement).toBe(mixedBottomButtons[0]);
    expect(getComputedStyle(mixedBottomButtons[0]!).borderTopLeftRadius).toBe("12px");

    await userEvent.tab();
    expect(document.activeElement).toBe(mixedBottomButtons[1]);
    expect(
      getComputedStyle(mixedBottomButtons[1]!).borderBottomLeftRadius,
      "middle button before inert div does not inherit bottom-left radius",
    ).toBe("0px");
    expect(getComputedStyle(mixedBottomButtons[1]!).borderBottomRightRadius).toBe("0px");

    await userEvent.tab();
    expect(document.activeElement).toBe(statusButtons[0]);
    expect(
      getComputedStyle(statusButtons[0]!).borderTopLeftRadius,
      "first button after role=status still inherits top-left radius",
    ).toBe("12px");
  });

  test("LinkPreviewCard and SearchResultCard render whole-button cards with single activation and diagnostics", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const onLink = vi.fn();
      const stageLink = mount(
        <LinkPreviewCard
          title="Harbour notes"
          meta="relayed · 2 min"
          trust="From outside the corpus"
          onClick={onLink}
        />,
      );
      const linkCard = stageLink.firstElementChild as HTMLElement;
      expectNativeButton(linkCard, "LinkPreviewCard");
      expect(linkCard.querySelectorAll("div")).toHaveLength(0);
      expect(warn, "phrasing LinkPreviewCard does not warn").not.toHaveBeenCalled();
      await expectSingleActivation(linkCard, onLink, "LinkPreviewCard");

      flushSync(() => root!.unmount());
      host!.remove();

      const onSearch = vi.fn();
      const stageSearch = mount(
        <SearchResultCard
          path="knowledge/scylla.md"
          score="0.94"
          title="Scylla crossing"
          type="note"
          before="Before "
          highlight="six heads"
          after=" after"
          onClick={onSearch}
        />,
      );
      const searchCard = stageSearch.firstElementChild as HTMLElement;
      expectNativeButton(searchCard, "SearchResultCard");
      expect(searchCard.querySelectorAll("div")).toHaveLength(0);
      expect(warn, "phrasing SearchResultCard does not warn").not.toHaveBeenCalled();
      await expectSingleActivation(searchCard, onSearch, "SearchResultCard");

      // Flow child passed into LinkPreviewCard/SearchResultCard triggers dev diagnostic.
      flushSync(() => root!.unmount());
      host!.remove();
      mount(
        <LinkPreviewCard title={(<div>Bad block</div>) as unknown as string} onClick={() => {}} />,
      );
      expect(
        warn.mock.calls.some((args) => String(args[0]).includes("LinkPreviewCard")),
        "LinkPreviewCard warns on flow descendant",
      ).toBe(true);

      warn.mockClear();
      flushSync(() => root!.unmount());
      host!.remove();
      mount(
        <SearchResultCard
          title={(<button type="button">Bad button</button>) as unknown as string}
          onClick={() => {}}
        />,
      );
      expect(
        warn.mock.calls.some((args) => String(args[0]).includes("SearchResultCard")),
        "SearchResultCard warns on interactive descendant",
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});
