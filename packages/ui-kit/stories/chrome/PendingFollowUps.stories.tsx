import preview from "#.storybook/preview";
import { useState } from "react";
import { expect, fn, screen, userEvent, waitFor } from "storybook/test";

import { longFollowUp, pendingFollowUps } from "../../fixtures/follow-ups.js";
import { ComposerRow } from "../../src/chrome/ComposerRow.js";
import {
  PendingFollowUps,
  type PendingFollowUpEdit,
  type PendingFollowUpPlace,
  type PendingFollowUpsProps,
} from "../../src/chrome/PendingFollowUps.js";
import { stage } from "../_stage.js";

const meta = preview.meta({
  title: "Chrome/PendingFollowUps",
  component: PendingFollowUps,
  decorators: [stage],
  parameters: { stageWidth: 390 },
  args: { followUps: pendingFollowUps.slice(0, 1) },
  // The right half of the row above the composer: its pills read that half's
  // width, and its popover never grows wider than it, so every story draws it
  // where it lives.
  render: (args) => <ComposerRow right={<PendingFollowUps {...args} />} />,
});

const group = (root: HTMLElement) => root.querySelector<HTMLElement>("[data-pending-follow-ups]")!;
const items = (root: HTMLElement) => [...group(root).children] as HTMLElement[];

/** One follow-up: one 44px pill, its label, `pending`, and its full text as
 * the description. */
export const One = meta.story({
  play: async ({ canvas, canvasElement }) => {
    const pill = canvas.getByRole("button", {
      name: "Pending follow-up 1 of 1: Winds from Aeolus. Not yet received by the agent.",
    });
    await expect(pill.getBoundingClientRect().height).toBe(44);
    await expect(pill).toHaveAccessibleDescription(pendingFollowUps[0]!.text);
    await expect(pill).toHaveTextContent("pending");
    await expect(canvas.getByRole("group", { name: "Pending follow-ups" })).toBeInTheDocument();
    // In the right half, on the composer edge.
    const half = canvasElement
      .querySelector<HTMLElement>('[data-row-half="right"]')!
      .getBoundingClientRect();
    await expect(pill.getBoundingClientRect().right).toBe(half.right);
  },
});

/** Two: both pills, oldest on top, 6px apart: 94px. A pill without a label
 * prints the start of its prompt. */
export const Two = meta.story({
  args: { followUps: pendingFollowUps.slice(0, 2) },
  play: async ({ canvas, canvasElement }) => {
    const [first, second] = items(canvasElement).map((el) => el.getBoundingClientRect());
    await expect(second!.top - first!.bottom).toBe(6);
    await expect(group(canvasElement).getBoundingClientRect().height).toBe(94);
    await expect(canvas.getAllByRole("button")[1]).toHaveAccessibleName(
      "Pending follow-up 2 of 2: Count the timber again once…. Not yet received by the agent.",
    );
  },
});

/** Three: the oldest pill and `+2 pending`, which opens the sheet listing every
 * message in full, in the order they run, numbered. Still 94px. */
export const Three = meta.story({
  args: { followUps: pendingFollowUps.slice(0, 3) },
  play: async ({ canvas, canvasElement }) => {
    await expect(group(canvasElement).getBoundingClientRect().height).toBe(94);
    await expect(canvas.getAllByRole("button")[0]).toHaveAccessibleName(
      /^Pending follow-up 1 of 3: Winds from Aeolus/,
    );
    const summary = canvas.getByRole("button", { name: "2 pending follow-ups. Open list." });
    await expect(summary).toHaveTextContent("+2 pending");
    await userEvent.click(summary);
    const sheet = await screen.findByRole("dialog", { name: "Pending follow-ups" });
    const rows = [...sheet.querySelectorAll<HTMLElement>("[data-pending-row]")];
    await expect(rows.map((row) => row.querySelector(".bk-pending-count")!.textContent)).toEqual([
      "1 of 3",
      "2 of 3",
      "3 of 3",
    ]);
    await expect(rows[2]).toHaveTextContent(pendingFollowUps[2]!.text);
    await waitFor(() => expect(document.activeElement).toBe(rows[0]));
    // Read-only: nothing in the sheet sends, cancels or navigates.
    await expect(sheet.querySelectorAll("button, a, [role=button]")).toHaveLength(0);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await expect(document.activeElement).toBe(summary);
  },
});

/** Many: the summary counts every message but the oldest. */
export const Many = meta.story({
  args: { followUps: [...pendingFollowUps, longFollowUp] },
  play: async ({ canvas, canvasElement }) => {
    await expect(group(canvasElement).getBoundingClientRect().height).toBe(94);
    await expect(
      canvas.getByRole("button", { name: "5 pending follow-ups. Open list." }),
    ).toHaveTextContent("+5 pending");
  },
});

/** A long prompt: the pill truncates its label, and hovering it reveals the
 * whole text, wrapped inside the half, at most 280px. */
export const LongPrompt = meta.story({
  args: { followUps: [longFollowUp] },
  play: async ({ canvas, canvasElement }) => {
    const pill = canvas.getByRole("button", {
      name: /^Pending follow-up 1 of 1: Before we leave Ogygia, compare…/,
    });
    await expect(pill.getBoundingClientRect().height).toBe(44);
    await userEvent.hover(pill);
    const text = canvasElement.querySelector<HTMLElement>("[data-follow-up-text]")!;
    await waitFor(() => expect(text.hidden).toBe(false));
    const half = canvasElement
      .querySelector<HTMLElement>('[data-row-half="right"]')!
      .getBoundingClientRect();
    const box = text.getBoundingClientRect();
    await expect(box.width).toBeLessThanOrEqual(Math.min(280, half.width));
    await expect(box.left).toBeGreaterThanOrEqual(half.left);
    await expect(box.bottom).toBeLessThanOrEqual(pill.getBoundingClientRect().top);
    await expect(text).toHaveTextContent(longFollowUp.text);
    // The pointer can travel onto the popover to select the text.
    await userEvent.hover(text);
    await expect(text.hidden).toBe(false);
    await userEvent.unhover(text);
    await waitFor(() => expect(text.hidden).toBe(true));
  },
});

/** Keyboard focus reveals the full text; Esc and Enter close it; arrows rove
 * between the two items and the group is one tab stop. */
export const Keyboard = meta.story({
  args: { followUps: pendingFollowUps.slice(0, 2) },
  play: async ({ canvas, canvasElement }) => {
    const [first, second] = canvas.getAllByRole("button");
    const texts = [...canvasElement.querySelectorAll<HTMLElement>("[data-follow-up-text]")];
    await expect(texts.map((t) => t.hidden)).toEqual([true, true]);
    await userEvent.tab();
    await expect(document.activeElement).toBe(first);
    await waitFor(() => expect(texts[0]!.hidden).toBe(false));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(texts[0]!.hidden).toBe(true));
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(texts[0]!.hidden).toBe(false));
    await userEvent.keyboard("{ArrowDown}");
    await expect(document.activeElement).toBe(second);
    await waitFor(() => expect(texts[1]!.hidden).toBe(false));
    await expect(texts[0]!.hidden).toBe(true);
    await expect(group(canvasElement).querySelectorAll('[tabindex="0"]')).toHaveLength(1);
  },
});

/** Keyboard up: the half collapses to one 44px summary that opens the sheet. */
export const KeyboardUp = meta.story({
  args: { followUps: pendingFollowUps.slice(0, 2), keyboardOpen: true },
  play: async ({ canvas, canvasElement }) => {
    const summary = canvas.getByRole("button", { name: "2 pending follow-ups. Open list." });
    await expect(summary).toHaveTextContent("2 pending");
    await expect(group(canvasElement).getBoundingClientRect().height).toBe(44);
  },
});

/** A single follow-up with the keyboard up still reads `1 pending`. */
export const KeyboardUpOne = KeyboardUp.extend({
  args: { followUps: pendingFollowUps.slice(0, 1), keyboardOpen: true },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole("button", { name: "1 pending follow-up. Open list." }),
    ).toHaveTextContent("1 pending");
  },
});

/**
 * Keyboard up while the queue waits for an edit, made here or on another
 * device: the summary has the time left, whole, at the narrowest width.
 */
export const KeyboardUpWaiting = KeyboardUp.extend({
  parameters: { stageWidth: 320 },
  args: {
    followUps: Array.from({ length: 12 }, (_, i) => ({
      ...pendingFollowUps[i % pendingFollowUps.length]!,
      id: `fu-${i}`,
    })),
    keyboardOpen: true,
    onEdit: fn(),
    waiting: { id: "fu-0", seconds: 102 },
  },
  play: async ({ canvas }) => {
    const summary = canvas.getByRole("button", {
      name: "12 pending follow-ups. The queue waits for an edit. Open list.",
    });
    await expect(summary).toHaveTextContent("12 pending · 1:42");
    const title = summary.querySelector<HTMLElement>(".bk-pill-title")!;
    await expect(title.scrollWidth, "nothing is cut off").toBeLessThanOrEqual(title.clientWidth);
    await expect(summary.getBoundingClientRect().height).toBe(44);
  },
});

/** An owner that takes a follow-up out as soon as it is asked to. */
function Deleting(args: PendingFollowUpsProps) {
  const [left, setLeft] = useState(args.followUps);
  const [said, setSaid] = useState(0);
  return (
    <ComposerRow
      right={
        <PendingFollowUps
          {...args}
          followUps={left}
          onDelete={(id) => {
            args.onDelete?.(id);
            setLeft((all) => all.filter((f) => f.id !== id));
            setSaid((n) => n + 1);
          }}
          announcement={said ? "Follow-up deleted" : undefined}
          announcementKey={said}
        />
      }
    />
  );
}

const sheetRows = () => [
  ...document.querySelectorAll<HTMLElement>("[data-pending-sheet] [data-pending-row]"),
];

/** Deleting (#6568): with one or two pills there is no summary, so a pill opens
 * the list at its own follow-up. Focus goes to the row that takes a deleted
 * one's place, and back to the pill when the list closes. */
export const Delete = meta.story({
  args: { followUps: pendingFollowUps.slice(0, 2), onDelete: fn() },
  render: (args) => <Deleting {...args} />,
  play: async ({ canvas, args }) => {
    await userEvent.click(
      canvas.getByRole("button", { name: /^Pending follow-up 2 of 2: .* Open list\.$/ }),
    );
    await waitFor(() => expect(sheetRows()).toHaveLength(2));
    await waitFor(() => expect(document.activeElement).toBe(sheetRows()[1]));
    const button = screen.getByRole("button", {
      name: "Delete pending follow-up 2 of 2: Count the timber again once…",
    });
    const box = button.getBoundingClientRect();
    await expect([box.width, box.height]).toEqual([44, 44]);
    await userEvent.keyboard("{Tab}");
    await expect(document.activeElement).toBe(button);
    await userEvent.keyboard("{Enter}");
    await expect(args.onDelete).toHaveBeenCalledTimes(1);
    await expect(args.onDelete).toHaveBeenCalledWith(pendingFollowUps[1]!.id);
    await waitFor(() => expect(sheetRows()).toHaveLength(1));
    await expect(document.activeElement).toBe(sheetRows()[0]);
    // The page is inert under the sheet, so the sheet says it.
    await expect(document.querySelector("[data-pending-sheet-live]")).toHaveTextContent(
      "Follow-up deleted",
    );
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await expect(document.activeElement).toBe(
      canvas.getByRole("button", { name: /^Pending follow-up 1 of 1: Winds from Aeolus/ }),
    );
  },
});

/** Waiting for the host: the row says so, and its control keeps its focus and
 * its name but asks nothing twice. A message the host does not have yet cannot
 * be deleted either. */
export const DeleteInFlight = meta.story({
  args: {
    followUps: pendingFollowUps
      .slice(0, 3)
      .map((f, i) =>
        i === 1 ? { ...f, busy: "deleting" } : i === 2 ? { ...f, busy: "sending" } : f,
      ),
    onDelete: fn(),
  },
  play: async ({ canvas, args }) => {
    await userEvent.click(canvas.getByRole("button", { name: "2 pending follow-ups. Open list." }));
    await waitFor(() => expect(sheetRows()).toHaveLength(3));
    await expect(
      sheetRows().map((row) => row.querySelector(".bk-pending-count")!.textContent),
    ).toEqual(["1 of 3", "2 of 3 · Deleting…", "3 of 3 · Sending…"]);
    const button = screen.getByRole("button", { name: /^Delete pending follow-up 2 of 3/ });
    await expect(button).toHaveAttribute("aria-disabled", "true");
    button.focus();
    await userEvent.keyboard("{Enter}");
    await expect(document.activeElement).toBe(button);
    await expect(args.onDelete).not.toHaveBeenCalled();
  },
});

/** Refused: the host's reason stands above the list until the reader dismisses
 * it, or closes the list. */
export const DeleteRefused = meta.story({
  args: {
    followUps: pendingFollowUps.slice(1, 4),
    onDelete: fn(),
    notice: "“Winds from Aeolus” was not deleted. Its turn has already started.",
    onNoticeDismiss: fn(),
  },
  play: async ({ canvas, args }) => {
    await userEvent.click(canvas.getByRole("button", { name: "2 pending follow-ups. Open list." }));
    await waitFor(() => expect(sheetRows()).toHaveLength(3));
    // The list is what was opened, so focus starts there, not on the notice.
    await waitFor(() => expect(document.activeElement).toBe(sheetRows()[0]));
    const notice = document.querySelector<HTMLElement>("[data-pending-notice]")!;
    await expect(notice).toHaveTextContent("Its turn has already started.");
    await expect(notice.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      sheetRows()[0]!.getBoundingClientRect().top,
    );
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await expect(args.onNoticeDismiss).toHaveBeenCalledOnce();
  },
});

/** An owner that holds one open edit, as the app does (#6571). `answer` is what
 * the host says to a save; without one the save stays under way. */
function Editing(
  args: PendingFollowUpsProps & {
    start?: PendingFollowUpEdit;
    answer?: (draft: string) => Partial<PendingFollowUpEdit> | "saved";
  },
) {
  const { start, answer, ...rest } = args;
  const [all, setAll] = useState(args.followUps);
  const [edit, setEdit] = useState(start);
  const text = (id: string) => all.find((f) => f.id === id)?.text;
  return (
    <ComposerRow
      right={
        <PendingFollowUps
          {...rest}
          followUps={all}
          edit={edit}
          onEdit={(id) => {
            args.onEdit?.(id);
            setEdit({ id, draft: text(id)! });
          }}
          onEditChange={(draft) => {
            args.onEditChange?.(draft);
            setEdit((e) => ({
              id: e!.id,
              draft,
              dirty: draft !== text(e!.id),
              empty: !draft.trim(),
              ...(e!.left ? { left: e!.left } : {}),
            }));
          }}
          onEditSave={() => {
            args.onEditSave?.();
            const said = answer?.(edit!.draft);
            if (said !== "saved") return setEdit((e) => ({ ...e!, busy: "saving", ...said }));
            setAll((now) => now.map((f) => (f.id === edit!.id ? { ...f, text: edit!.draft } : f)));
            setEdit(undefined);
          }}
          onEditCancel={() => {
            args.onEditCancel?.();
            setEdit(undefined);
          }}
          onEditMove={() => {
            args.onEditMove?.();
            setEdit(undefined);
          }}
        />
      }
    />
  );
}

const editable = pendingFollowUps.map((f) => ({ ...f, editable: true }));
const field = () => document.querySelector<HTMLTextAreaElement>("[data-pending-sheet] textarea")!;
const openList = async (canvas: { getAllByRole: typeof screen.getAllByRole }) => {
  await userEvent.click(canvas.getAllByRole("button").at(-1)!);
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeNull());
};

/** Editing (#6571): the text opens in its row with the caret at its end, and
 * Save gives the row its focus back. Meanwhile no other edit can begin. */
export const Edit = meta.story({
  args: {
    followUps: editable.slice(0, 3),
    onDelete: fn(),
    onEdit: fn(),
    onEditSave: fn(),
    onEditCancel: fn(),
    waiting: { id: pendingFollowUps[0]!.id, seconds: 102 },
  },
  render: (args) => <Editing {...args} answer={() => "saved"} />,
  play: async ({ canvas, args }) => {
    await openList(canvas);
    await userEvent.click(
      screen.getByRole("button", { name: "Edit pending follow-up 1 of 3: Winds from Aeolus" }),
    );
    await expect(args.onEdit).toHaveBeenCalledWith(pendingFollowUps[0]!.id);
    await expect(document.activeElement).toBe(field());
    await expect(field()).toHaveAccessibleName("Text of pending follow-up 1 of 3");
    await expect(field().selectionStart).toBe(pendingFollowUps[0]!.text.length);
    await expect(sheetRows()[0]!.querySelector(".bk-pending-count")!).toHaveTextContent(
      "1 of 3 · Editing · sends in 1:42",
    );
    // Its 44px controls, delete among them, in one line under the field.
    const controls = [
      ...sheetRows()[0]!.querySelectorAll<HTMLElement>(
        ".bk-pending-actions [role=button], .bk-pending-actions button",
      ),
    ];
    await expect(controls.map((c) => Math.round(c.getBoundingClientRect().height))).toEqual([
      44, 44, 44,
    ]);
    const other = screen.getByRole("button", { name: /^Edit pending follow-up 2 of 3/ });
    await expect(other).not.toHaveAttribute("aria-disabled");
    await userEvent.keyboard(" Ask twice.");
    await expect(other).toHaveAttribute("aria-disabled", "true");
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await expect(args.onEditSave).toHaveBeenCalledOnce();
    await waitFor(() => expect(field()).toBeNull());
    await expect(document.activeElement).toBe(sheetRows()[0]);
    await expect(sheetRows()[0]).toHaveTextContent(`${pendingFollowUps[0]!.text} Ask twice.`);
    // Cancel gives the row its focus back too, and the text it had.
    await userEvent.click(screen.getByRole("button", { name: /^Edit pending follow-up 2 of 3/ }));
    await userEvent.keyboard(" Never mind.");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await expect(document.activeElement).toBe(sheetRows()[1]);
    await expect(sheetRows()[1]).not.toHaveTextContent("Never mind.");
    // Closing the list gives up an edit with nothing typed.
    await userEvent.click(screen.getByRole("button", { name: /^Edit pending follow-up 2 of 3/ }));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await expect(args.onEditCancel).toHaveBeenCalledTimes(2);
  },
});

/** An edit left with text in it stays: its pill says so, and opens the list at it. */
export const EditLeftOpen = meta.story({
  args: { followUps: editable.slice(0, 2), onDelete: fn(), onEdit: fn(), onEditCancel: fn() },
  render: (args) => <Editing {...args} />,
  play: async ({ canvas, args }) => {
    await openList(canvas);
    await userEvent.click(screen.getByRole("button", { name: /^Edit pending follow-up 2 of 2/ }));
    await userEvent.keyboard(" And the nails.");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await expect(args.onEditCancel).not.toHaveBeenCalled();
    const pill = canvas.getByRole("button", {
      name: "Pending follow-up 2 of 2: Count the timber again once…. Your edit of it is not saved. Open list.",
    });
    await expect(pill).toHaveTextContent("unsaved");
    await userEvent.click(pill);
    await waitFor(() => expect(document.activeElement).toBe(field()));
    await expect(field()).toHaveValue(`${pendingFollowUps[1]!.text} And the nails.`);
  },
});

/** Saving: the field and its buttons keep their places and ask nothing twice. */
export const EditSaving = meta.story({
  args: { followUps: editable.slice(0, 1), onDelete: fn(), onEdit: fn(), onEditSave: fn() },
  render: (args) => <Editing {...args} />,
  play: async ({ canvas, args }) => {
    await openList(canvas);
    await userEvent.click(screen.getByRole("button", { name: /^Edit pending/ }));
    await userEvent.keyboard(" At dawn.");
    const save = screen.getByRole("button", { name: "Save" });
    await userEvent.click(save);
    await expect(save).toHaveTextContent("Saving…");
    await expect(save).toHaveAttribute("aria-disabled", "true");
    await expect(field()).toHaveAttribute("readonly");
    await userEvent.click(save);
    await expect(args.onEditSave).toHaveBeenCalledOnce();
  },
});

/** A refused save: the reason stands under the text, which stays. */
export const EditRefused = meta.story({
  args: { followUps: editable.slice(0, 1), onDelete: fn(), onEdit: fn() },
  render: (args) => (
    <Editing
      {...args}
      answer={() => ({
        busy: undefined,
        problem: "This session's queue has no room for a text this long.",
      })}
    />
  ),
  play: async ({ canvas }) => {
    await openList(canvas);
    await userEvent.click(screen.getByRole("button", { name: /^Edit pending/ }));
    await userEvent.keyboard(" At dawn.");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await expect(field()).toHaveAccessibleDescription(
      "This session's queue has no room for a text this long.",
    );
    await expect(field()).toHaveValue(`${pendingFollowUps[0]!.text} At dawn.`);
    // Emptied, it cannot be saved: the row says what can be done instead.
    await userEvent.clear(field());
    await expect(screen.getByRole("button", { name: "Save" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await expect(document.querySelector("[data-pending-note]")).toHaveTextContent(
      "A message needs some text. Delete it if you no longer want it.",
    );
  },
});

/** Its text was changed somewhere else under this edit: both are shown, and Save still works. */
export const EditChangedElsewhere = meta.story({
  args: { followUps: editable.slice(0, 1), onDelete: fn(), onEdit: fn(), onEditSave: fn() },
  render: (args) => (
    <Editing
      {...args}
      answer={() => ({ busy: undefined, changedTo: "Ask Aeolus about the west wind only." })}
    />
  ),
  play: async ({ canvas, args }) => {
    await openList(canvas);
    await userEvent.click(screen.getByRole("button", { name: /^Edit pending/ }));
    await userEvent.keyboard(" At dawn.");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await expect(field()).toHaveAccessibleDescription(
      "Changed somewhere else. Saving replaces this text: Ask Aeolus about the west wind only.",
    );
    await expect(field()).toHaveValue(`${pendingFollowUps[0]!.text} At dawn.`);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await expect(args.onEditSave).toHaveBeenCalledTimes(2);
  },
});

/** Somebody else's edit: the pill and the row say what the queue waits for, and until when. */
export const WaitingForAnEdit = meta.story({
  args: {
    followUps: editable.slice(0, 2),
    onDelete: fn(),
    onEdit: fn(),
    waiting: { id: pendingFollowUps[0]!.id, seconds: 64.2 },
  },
  play: async ({ canvas }) => {
    const pill = canvas.getByRole("button", {
      name: "Pending follow-up 1 of 2: Winds from Aeolus. The queue waits for an edit of it. Open list.",
    });
    await expect(pill).toHaveTextContent("editing · 1:05");
    await userEvent.click(pill);
    await waitFor(() => expect(sheetRows()).toHaveLength(2));
    await expect(
      sheetRows().map((row) => row.querySelector(".bk-pending-count")!.textContent),
    ).toEqual(["1 of 2 · Waiting for an edit · sends in 1:05", "2 of 2"]);
  },
});

/** The follow-up started before its edit was saved: the text is kept, as a row
 * and a pill of its own, to be moved or discarded. */
export const EditOutlivedItsFollowUp = meta.story({
  args: {
    followUps: editable.slice(1, 2),
    onDelete: fn(),
    onEdit: fn(),
    onEditMove: fn(),
    onEditCancel: fn(),
  },
  render: (args) => (
    <Editing
      {...args}
      start={{
        id: pendingFollowUps[0]!.id,
        draft: `${pendingFollowUps[0]!.text} Ask twice.`,
        dirty: true,
        left: "Your change was not saved. Its turn has already started.",
      }}
    />
  ),
  play: async ({ canvas, args }) => {
    const pill = canvas.getByRole("button", {
      name: "Unsaved edit. Your change was not saved. Its turn has already started. Open list.",
    });
    await expect(pill).toHaveTextContent("not sent");
    await expect(
      canvas.getByRole("button", { name: /^Pending follow-up 1 of 1: Count the timber/ }),
    ).toBeInTheDocument();
    await userEvent.click(pill);
    await waitFor(() => expect(document.activeElement).toBe(field()));
    await expect(field()).toHaveAccessibleDescription(
      "Your change was not saved. Its turn has already started.",
    );
    await expect(
      sheetRows().map((row) => row.querySelector(".bk-pending-count")!.textContent),
    ).toEqual(["Unsaved edit", "1 of 1"]);
    await userEvent.click(screen.getByRole("button", { name: "Move to composer" }));
    await expect(args.onEditMove).toHaveBeenCalledOnce();
    await expect(args.onEditCancel).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  },
});

/** A long prompt at 320px: the field grows to its limit and scrolls inside. */
export const EditLongPrompt = meta.story({
  args: {
    followUps: [{ ...longFollowUp, editable: true }],
    onDelete: fn(),
    onEdit: fn(),
  },
  parameters: { stageWidth: 320 },
  render: (args) => <Editing {...args} />,
  play: async ({ canvas }) => {
    await openList(canvas);
    await userEvent.click(screen.getByRole("button", { name: /^Edit pending/ }));
    await expect(field()).toHaveValue(longFollowUp.text);
    await expect(field().getBoundingClientRect().height).toBeLessThanOrEqual(240);
    const list = document.querySelector<HTMLElement>("[data-pending-sheet] .bk-pending-list")!;
    await expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
  },
});

/** An owner that answers a move as the app does (#6569): the new order at once,
 * and the old one again with `refusal` when the host says no. */
function Reordering({ refusal, ...args }: PendingFollowUpsProps & { refusal?: string }) {
  const [order, setOrder] = useState(args.followUps);
  const [notice, setNotice] = useState<string>();
  const move = (id: string, to: PendingFollowUpPlace) => {
    args.onMove?.(id, to);
    if (refusal) return setNotice(refusal);
    const rest = order.filter((f) => f.id !== id);
    const at =
      to === "first" ? 0 : to === "last" ? rest.length : rest.findIndex((f) => f.id === to.before);
    setOrder(
      rest.toSpliced(
        at,
        0,
        order.find((f) => f.id === id)!,
      ),
    );
  };
  return (
    <ComposerRow
      right={
        <PendingFollowUps
          {...args}
          followUps={order}
          onMove={move}
          notice={notice}
          onNoticeDismiss={() => setNotice(undefined)}
          announcement={notice}
        />
      }
    />
  );
}

const handle = (n: number) => sheetRows()[n - 1]!.querySelector<HTMLElement>(".bk-pending-handle")!;
const counts = () => sheetRows().map((row) => row.querySelector(".bk-pending-count")!.textContent);
const said = () => document.querySelector("[data-pending-move-live]")!.textContent;

/** Reordering (#6569) two: the pill opens the list, a tap on a handle picks
 * its row up, and a tap on the other one gives it that place. */
export const Reorder = meta.story({
  args: { followUps: editable.slice(0, 2), onDelete: fn(), onEdit: fn(), onMove: fn() },
  render: (args) => <Reordering {...args} />,
  play: async ({ canvas, args }) => {
    await openList(canvas);
    const box = handle(2).getBoundingClientRect();
    await expect([box.width, box.height]).toEqual([44, 44]);
    await userEvent.click(
      screen.getByRole("button", {
        name: "Move pending follow-up 2 of 2: Count the timber again once…",
      }),
    );
    await expect(counts()).toEqual(["1 of 2", "2 of 2 · Tap its new place"]);
    await expect(handle(2)).toHaveAttribute("aria-pressed", "true");
    // Nothing else can be hit by a tap meant for a place.
    await expect(screen.queryByRole("button", { name: /^(Delete|Edit) / })).toBeNull();
    await userEvent.click(sheetRows()[0]!);
    await expect(args.onMove).toHaveBeenCalledOnce();
    await expect(args.onMove).toHaveBeenCalledWith(pendingFollowUps[1]!.id, "first");
    await expect(said()).toBe("Count the timber again once… moved to 1 of 2.");
    await expect(sheetRows()[0]).toHaveTextContent("Count the timber again");
    await expect(document.activeElement).toBe(handle(1));
  },
});

/** Many, by keyboard: a row picked up is shown where it would go, and nothing
 * is asked before it is dropped. */
export const ReorderMany = meta.story({
  args: {
    followUps: [...editable, { ...longFollowUp, editable: true }],
    onDelete: fn(),
    onEdit: fn(),
    onMove: fn(),
  },
  render: (args) => <Reordering {...args} />,
  play: async ({ canvas, args }) => {
    await openList(canvas);
    handle(4).focus();
    await userEvent.keyboard("{Enter}{ArrowUp}{ArrowUp}");
    await expect(said()).toBe("Position 2 of 6.");
    await expect(counts()[1]).toBe("2 of 6 · Tap its new place");
    await expect(args.onMove).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    await expect(said()).toBe("Move cancelled. Draft a short note to… stays at 4 of 6.");
    await expect(screen.queryByRole("dialog")).not.toBeNull();
    await userEvent.keyboard("{Enter}{ArrowUp}{ArrowUp}{Enter}");
    await expect(args.onMove).toHaveBeenCalledOnce();
    await expect(args.onMove).toHaveBeenCalledWith(pendingFollowUps[3]!.id, {
      before: pendingFollowUps[1]!.id,
    });
    await expect(sheetRows()[1]).toHaveTextContent("Draft a short note to Penelope");
    await expect(document.activeElement).toBe(handle(2));
    // Left picked up, to be looked at.
    await userEvent.keyboard("{Enter}");
  },
});

/** Refused: the row is where it was, and the host's reason stands above the list. */
export const ReorderRefused = meta.story({
  args: { followUps: editable.slice(0, 3), onDelete: fn(), onEdit: fn(), onMove: fn() },
  render: (args) => (
    <Reordering
      {...args}
      refusal="“Add two more jars of water…” was not moved. Its turn has already started."
    />
  ),
  play: async ({ canvas, args }) => {
    await openList(canvas);
    handle(3).focus();
    await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
    await expect(args.onMove).toHaveBeenCalledWith(pendingFollowUps[2]!.id, {
      before: pendingFollowUps[1]!.id,
    });
    await expect(document.querySelector("[data-pending-notice]")).toHaveTextContent(
      "Its turn has already started.",
    );
    await expect(counts()).toEqual(["1 of 3", "2 of 3", "3 of 3"]);
    await expect(sheetRows()[2]).toHaveTextContent("Add two more jars");
    await expect(document.activeElement).toBe(handle(3));
  },
});

/** What cannot move: a message being deleted, one the host does not have yet,
 * and one open for editing. The others move around them. */
export const ReorderAroundOthers = meta.story({
  args: {
    followUps: [
      editable[0]!,
      { ...editable[1]!, busy: "deleting" },
      editable[2]!,
      { ...pendingFollowUps[3]!, busy: "sending" },
    ],
    edit: { id: pendingFollowUps[2]!.id, draft: pendingFollowUps[2]!.text },
    onDelete: fn(),
    onEdit: fn(),
    onEditCancel: fn(),
    onMove: fn(),
  },
  play: async ({ canvas, args }) => {
    await openList(canvas);
    await expect(
      sheetRows().map((row) => {
        const own = row.querySelector(".bk-pending-handle");
        return own ? own.getAttribute("aria-disabled") !== "true" : null;
      }),
    ).toEqual([true, false, null, false]);
    handle(2).focus();
    await userEvent.keyboard("{Enter}");
    await expect(counts()[1]).toBe("2 of 4 · Deleting…");
    handle(1).focus();
    await userEvent.keyboard("{Enter}{End}{Enter}");
    // Behind all that the host has: what is still being sent comes after it.
    await expect(args.onMove).toHaveBeenCalledWith(pendingFollowUps[0]!.id, "last");
    await expect(said()).toBe("Winds from Aeolus moved to 3 of 4.");
  },
});

/** None: no pill, so the row is absent; the live region still exists. */
export const None = meta.story({
  args: { followUps: [], announcement: "Follow-up sent to the agent", announcementKey: 1 },
  play: async ({ canvasElement }) => {
    await expect(
      canvasElement.querySelector<HTMLElement>("[data-composer-row]")!.getBoundingClientRect()
        .height,
    ).toBe(0);
    await waitFor(() =>
      expect(document.querySelector("[data-pending-live]")).toHaveTextContent(
        "Follow-up sent to the agent",
      ),
    );
  },
});
