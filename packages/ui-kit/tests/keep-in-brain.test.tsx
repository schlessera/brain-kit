/**
 * Keep in brain (#5704): the viewer header's temporary notice and the keep
 * dialog's body. Presentational: which actions each state offers, and the
 * path a folder and a name make. The interaction runs in the stories.
 */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import {
  KeepInBrainForm,
  ScratchFileNotice,
  keepInBrainPath,
  type KeepInBrainState,
} from "../src/blocks/KeepInBrain.js";

const noop = () => {};
const form = (state: KeepInBrainState, extra: { onOpen?: () => void; name?: string } = {}) =>
  renderToStaticMarkup(
    <KeepInBrainForm
      source=".brain/scratch/2026-07-12/raft-brief.html"
      folder="deliverables/calypso"
      name={extra.name ?? "raft-brief.html"}
      state={state}
      onFolderChange={noop}
      onNameChange={noop}
      onKeep={noop}
      onReplace={noop}
      onCancel={noop}
      {...(extra.onOpen ? { onOpen: extra.onOpen } : {})}
    />,
  );
const buttons = (html: string) =>
  [...html.matchAll(/role="button"[^>]*>(?:<[^>]+>)*([^<]+)/g)].map((m) => m[1]);

describe("keepInBrainPath", () => {
  test("joins a folder and a name, trimming slashes and spaces", () => {
    expect(keepInBrainPath(" deliverables/calypso/ ", " raft-brief.html ")).toBe(
      "deliverables/calypso/raft-brief.html",
    );
    expect(keepInBrainPath("/deliverables", "raft-brief.html")).toBe(
      "deliverables/raft-brief.html",
    );
  });

  test("an empty folder is the brain's top level", () => {
    expect(keepInBrainPath("", "raft-brief.html")).toBe("raft-brief.html");
  });
});

describe("ScratchFileNotice", () => {
  test("states the file is temporary for the given days, beside Keep in brain", () => {
    const html = renderToStaticMarkup(<ScratchFileNotice onKeep={noop} />);
    expect(html).toContain("Temporary — kept for 7 days");
    expect(html).toContain("Keep in brain…");
    expect(renderToStaticMarkup(<ScratchFileNotice days={3} onKeep={noop} />)).toContain(
      "kept for 3 days",
    );
  });
});

describe("KeepInBrainForm", () => {
  test("editing offers Keep and Cancel and shows the path", () => {
    const html = form({ kind: "editing" });
    expect(buttons(html)).toEqual(["Keep", "Cancel"]);
    expect(html).toContain("deliverables/calypso/raft-brief.html");
  });

  test("without a name, Keep is dimmed and no path is shown", () => {
    const html = form({ kind: "editing" }, { name: " " });
    expect(html).toMatch(/aria-disabled="true"[^>]*>(?:<[^>]+>)*Keep</);
    expect(html).toContain("—");
  });

  test("an existing file offers Replace it, never Keep", () => {
    const html = form({ kind: "exists" });
    expect(buttons(html)).toEqual(["Replace it", "Cancel"]);
    expect(html).toContain("A file already has that name.");
  });

  test("a refusal is an alert in the host's words, and Keep stays available", () => {
    const html = form({ kind: "refused", message: "That path is protected." });
    expect(html).toContain('role="alert"');
    expect(html).toContain("That path is protected.");
    expect(buttons(html)).toEqual(["Keep", "Cancel"]);
  });

  test("saving locks the fields and the button", () => {
    const html = form({ kind: "saving" });
    expect(html).toContain('aria-busy="true"');
    expect(html.match(/<input[^>]*disabled=""/g)).toHaveLength(2);
    expect(buttons(html)).toEqual(["Keeping…", "Cancel"]);
  });

  test("kept says where, offers Open only when the viewer can open it", () => {
    const kept: KeepInBrainState = { kind: "kept", path: "deliverables/calypso/raft-brief.html" };
    expect(buttons(form(kept, { onOpen: noop }))).toEqual(["Open", "Done"]);
    expect(buttons(form(kept))).toEqual(["Done"]);
    expect(form(kept)).toContain("It stays when scratch is cleared.");
  });
});
