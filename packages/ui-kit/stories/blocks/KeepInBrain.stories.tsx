import preview from "#.storybook/preview";
import { useState } from "react";
import { expect, fn, userEvent } from "storybook/test";

import {
  KEEP_IN_BRAIN_SHARE_OPTION,
  KeepInBrainForm,
  ScratchFileNotice,
  type KeepInBrainState,
} from "../../src/blocks/KeepInBrain.js";
import { color, font } from "../../src/tokens.js";
import { stage, wide } from "../_stage.js";

/**
 * KEEP IN BRAIN (#5704). The agent built Calypso's raft brief in scratch,
 * which clears it after seven days. The owner keeps it in the brain from the
 * file viewer: the header shows the file is temporary beside Keep in brain…,
 * the Share menu carries the same entry, and the dialog takes a folder and a
 * name, confirms before replacing a file, and says plainly when the host
 * refuses.
 *
 * The header and the menu are drawn here as the viewer draws them around
 * these pieces; the viewer itself lives in ui-react.
 */
const SOURCE = ".brain/scratch/2026-07-12/raft-brief.html";

const meta = preview.meta({
  title: "Blocks/Keep in brain",
  component: KeepInBrainForm,
  decorators: [stage],
  parameters: { stageWidth: 320 },
});

/** The viewer header row for a scratch file, as `ViewerToolbar` lays it out. */
function Header({ onKeep }: { onKeep: () => void }) {
  return (
    <div
      style={{
        width: "100%",
        boxSizing: "border-box",
        display: "flex",
        flexDirection: "column",
        gap: 8,
        padding: "12px 16px",
        borderBottom: `1px solid ${color.edge}`,
        background: color.surface,
      }}
    >
      <div style={{ minWidth: 0 }}>
        <div style={{ font: `500 14px/1.3 ${font.body}`, color: color.ink }}>raft-brief.html</div>
        <div
          style={{
            font: `400 10px/1.4 ${font.mono}`,
            color: color.inkMute,
            overflowWrap: "anywhere",
          }}
        >
          {SOURCE} · 2.1 KB
        </div>
      </div>
      <ScratchFileNotice onKeep={onKeep} />
    </div>
  );
}

const keep = fn();

/** The header of a scratch file: its temporary status beside the Keep action. */
export const ViewerHeader = meta.story({
  render: () => <Header onKeep={keep} />,
  play: async ({ canvas }) => {
    await expect(canvas.getByText("Temporary — kept for 7 days")).toBeVisible();
    const button = canvas.getByRole("button", { name: /Keep in brain/ });
    await userEvent.click(button);
    await expect(keep).toHaveBeenCalled();
  },
});

/** The same header at desktop width: status and action on one line. */
export const ViewerHeaderWide = meta.story({
  render: () => <Header onKeep={fn()} />,
  parameters: wide,
});

/** The Share menu of a scratch file, with Keep in brain… after the share options. */
export const ShareMenuEntry = meta.story({
  render: () => {
    const options = [
      { label: "Share as .html file" },
      { label: "Share as image" },
      { label: "Share as PDF" },
      KEEP_IN_BRAIN_SHARE_OPTION,
    ];
    return (
      <div
        role="menu"
        aria-label="Share"
        style={{
          width: 240,
          padding: "4px 0",
          border: `1px solid ${color.edge}`,
          borderRadius: 10,
          background: color.surface,
        }}
      >
        {options.map((option) => (
          <button
            // raw-button: row — the ui-react Share menu's two-line item, drawn here as it renders
            key={option.label}
            type="button"
            role="menuitem"
            className="bk-row"
            style={{
              display: "block",
              width: "100%",
              padding: "8px 12px",
              border: 0,
              background: "none",
              textAlign: "left",
              color: color.ink,
              font: `500 12px/1.4 ${font.body}`,
            }}
          >
            <div>{option.label}</div>
            {"hint" in option ? (
              <div style={{ font: `400 10px/1.4 ${font.body}`, color: color.inkMute }}>
                {option.hint}
              </div>
            ) : null}
          </button>
        ))}
      </div>
    );
  },
  play: async ({ canvas }) => {
    const entry = canvas.getByRole("menuitem", { name: /Keep in brain/ });
    await expect(entry).toHaveTextContent(KEEP_IN_BRAIN_SHARE_OPTION.hint);
  },
});

function Dialog({
  state,
  folder: initialFolder = "deliverables/calypso",
  name: initialName = "raft-brief.html",
  onKeep = fn(),
  onReplace = fn(),
}: {
  state: KeepInBrainState;
  folder?: string;
  name?: string;
  onKeep?: () => void;
  onReplace?: () => void;
}) {
  const [folder, setFolder] = useState(initialFolder);
  const [name, setName] = useState(initialName);
  return (
    <div
      role="dialog"
      aria-label="Keep in brain"
      style={{
        width: "100%",
        boxSizing: "border-box",
        padding: 16,
        border: `1px solid ${color.edge}`,
        borderRadius: 16,
        background: color.surface,
      }}
    >
      <KeepInBrainForm
        source={SOURCE}
        folder={folder}
        name={name}
        state={state}
        onFolderChange={setFolder}
        onNameChange={setName}
        onKeep={onKeep}
        onReplace={onReplace}
        onCancel={fn()}
        onOpen={fn()}
      />
    </div>
  );
}

const keepFromDialog = fn();

/** The dialog as it opens: the file's own name, a suggested folder, and the path they make. */
export const KeepDialog = meta.story({
  render: () => <Dialog state={{ kind: "editing" }} onKeep={keepFromDialog} />,
  play: async ({ canvas }) => {
    const folder = canvas.getByLabelText("Folder");
    await userEvent.clear(folder);
    await userEvent.type(folder, "deliverables/ogygia/");
    await expect(canvas.getByText("deliverables/ogygia/raft-brief.html")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Keep" }));
    await expect(keepFromDialog).toHaveBeenCalledTimes(1);
  },
});

/** No name, no Keep: the button is dimmed and Enter does nothing. */
export const KeepDialogWithoutName = meta.story({
  render: () => <Dialog state={{ kind: "editing" }} name="" />,
  play: async ({ canvas }) => {
    await expect(canvas.getByRole("button", { name: "Keep" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  },
});

/** While the host copies the file: the fields are locked and the button says so. */
export const KeepDialogSaving = meta.story({
  render: () => <Dialog state={{ kind: "saving" }} />,
  play: async ({ canvas }) => {
    await expect(canvas.getByRole("button", { name: "Keeping…" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await expect(canvas.getByLabelText("Name")).toBeDisabled();
  },
});

const replace = fn();

/** A file already has that path: nothing is replaced until the owner says so. */
export const KeepDialogExists = meta.story({
  render: () => <Dialog state={{ kind: "exists" }} onReplace={replace} />,
  play: async ({ canvas }) => {
    await expect(canvas.getByText(/A file already has that name/)).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "Keep" })).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: "Replace it" }));
    await expect(replace).toHaveBeenCalledTimes(1);
  },
});

/** What the host refuses, each in the owner's words; the owner can change the path and try again. */
export const KeepDialogRefusals = meta.story({
  render: () => (
    <div style={{ display: "flex", flexDirection: "column", gap: 12, width: "100%" }}>
      <Dialog
        folder="context/policies"
        name="raft-brief.html"
        state={{
          kind: "refused",
          message:
            "That path is protected: it holds settings, secrets or the brain's governance. Choose another.",
        }}
      />
      <Dialog
        folder=".brain"
        name="raft-brief.html"
        state={{
          kind: "refused",
          message: "That folder holds the brain's own data. Choose another folder.",
        }}
      />
      <Dialog
        folder="harbour"
        name="raft-brief.html"
        state={{
          kind: "refused",
          message: "A folder on that path is a link. Choose a folder that is not a link.",
        }}
      />
      <Dialog
        state={{
          kind: "refused",
          message: "This file is too large to keep in the brain this way.",
        }}
      />
      <Dialog
        state={{ kind: "refused", message: "This file has expired. Ask again to make a new one." }}
      />
      <Dialog
        state={{
          kind: "refused",
          message: "The brain is busy with a running turn. Try again when it finishes.",
        }}
      />
    </div>
  ),
  play: async ({ canvas }) => {
    const alerts = canvas.getAllByRole("alert");
    await expect(alerts).toHaveLength(6);
    await expect(alerts[0]).toHaveTextContent(/protected/);
    // A refusal leaves the fields editable and Keep available for another try.
    await expect(canvas.getAllByRole("button", { name: "Keep" })[0]).not.toHaveAttribute(
      "aria-disabled",
    );
  },
});

/** Kept: where it is now, and that it outlives scratch. */
export const KeepDialogKept = meta.story({
  render: () => <Dialog state={{ kind: "kept", path: "deliverables/calypso/raft-brief.html" }} />,
  play: async ({ canvas }) => {
    await expect(canvas.getByRole("status")).toHaveTextContent(
      "Kept at deliverables/calypso/raft-brief.html. It stays when scratch is cleared.",
    );
    await expect(canvas.getByRole("button", { name: "Open" })).toBeVisible();
  },
});

/** The dialog at desktop width. */
export const KeepDialogWide = meta.story({
  render: () => <Dialog state={{ kind: "editing" }} />,
  parameters: wide,
});
