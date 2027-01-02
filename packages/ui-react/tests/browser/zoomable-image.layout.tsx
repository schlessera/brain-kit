import { afterEach, describe, expect, test } from "vitest";
import { userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { BrainMarkdown } from "../../src/components/chat/brain-markdown.js";
import { ZoomableImage } from "../../src/components/images/zoomable-image.js";

const SAMPLE_SRC =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='80'%3E%3Crect width='120' height='80' fill='%23225544'/%3E%3C/svg%3E";

let renderer: Root | undefined;
let root: BrainUiRoot | undefined;
let host: HTMLDivElement | undefined;

function mount(node: React.ReactNode) {
  root = createBrainUiRoot({ storage: null, request: async () => Response.json({}) });
  host = document.createElement("div");
  host.style.cssText = "padding:16px;background:var(--bk-color-canvas);color:var(--bk-color-ink)";
  document.body.append(host);
  renderer = createRoot(host);
  flushSync(() => {
    renderer!.render(<BrainUiProvider root={root!}>{node}</BrainUiProvider>);
  });
  return host;
}

afterEach(() => {
  if (renderer) flushSync(() => renderer!.unmount());
  root?.dispose();
  host?.remove();
  renderer = undefined;
  root = undefined;
  host = undefined;
});

describe("ZoomableImage native button (#2764)", () => {
  test("wraps <img> in a native <button type=button>, removes role from <img>, and activates once on click, Enter and Space", async () => {
    const stage = mount(<ZoomableImage src={SAMPLE_SRC} alt="Ithaca harbour chart" />);

    const img = stage.querySelector<HTMLImageElement>("img");
    expect(img, "image renders").not.toBeNull();
    expect(img!.hasAttribute("role"), "img has no role attribute").toBe(false);
    expect(img!.hasAttribute("tabindex"), "img has no tabIndex attribute").toBe(false);

    const trigger = img!.parentElement as HTMLElement | null;
    expect(trigger?.tagName, "img is wrapped in native <button>").toBe("BUTTON");
    expect(trigger!.getAttribute("type"), 'button has type="button"').toBe("button");
    expect(trigger!.hasAttribute("role"), "button has no redundant role").toBe(false);
    expect(trigger!.hasAttribute("tabindex"), "button has no own tabIndex").toBe(false);
    // Hover expand IconButton stays a sibling outside the image button, never nested.
    expect(trigger!.querySelectorAll("button")).toHaveLength(0);
    expect(stage.querySelectorAll('button[aria-label="Open image"]')).toHaveLength(1);

    let clicks = 0;
    let preventedKeydown = false;
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === "Enter" || e.key === " ") && e.target === trigger && e.defaultPrevented) {
        preventedKeydown = true;
      }
    };
    trigger!.addEventListener("click", () => {
      clicks += 1;
    });
    window.addEventListener("keydown", onKey);

    try {
      // Click opens the viewer once.
      await userEvent.click(trigger!);
      expect(clicks, "click activates once").toBe(1);
      await expect.poll(() => document.querySelector('[role="dialog"]')).not.toBeNull();
      await userEvent.keyboard("{Escape}");
      await expect.poll(() => document.querySelector('[role="dialog"]')).toBeNull();

      // Enter activates once via native button semantics (no manual keydown handler).
      trigger!.focus();
      expect(document.activeElement).toBe(trigger);
      await userEvent.keyboard("{Enter}");
      expect(preventedKeydown, "Enter keydown is not manually intercepted").toBe(false);
      expect(clicks, "Enter activates once (no double activation)").toBe(2);
      await expect.poll(() => document.querySelector('[role="dialog"]')).not.toBeNull();
      await userEvent.keyboard("{Escape}");
      await expect.poll(() => document.querySelector('[role="dialog"]')).toBeNull();

      // Space activates once via native button semantics.
      trigger!.focus();
      await userEvent.keyboard(" ");
      expect(preventedKeydown, "Space keydown is not manually intercepted").toBe(false);
      expect(clicks, "Space activates once (no double activation)").toBe(3);
      await expect.poll(() => document.querySelector('[role="dialog"]')).not.toBeNull();
      await userEvent.keyboard("{Escape}");
      await expect.poll(() => document.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      window.removeEventListener("keydown", onKey);
    }
  });

  test("thumbnail mode (toolbar=false) exposes only the native image button with fallback name when alt is empty", () => {
    const stage = mount(<ZoomableImage src={SAMPLE_SRC} toolbar={false} />);
    const buttons = [...stage.querySelectorAll<HTMLButtonElement>("button")];
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.getAttribute("type")).toBe("button");
    expect(buttons[0]!.getAttribute("aria-label")).toBe("Open image preview");
    const img = buttons[0]!.querySelector("img");
    expect(img).not.toBeNull();
    expect(img!.hasAttribute("role")).toBe(false);
    expect(img!.hasAttribute("tabindex")).toBe(false);
  });

  test("in a live FileLink, zoom contains activation while anchor opens the file", async () => {
    const stage = mount(
      <BrainMarkdown content={`[![Hull](${SAMPLE_SRC}) Plan](notes/plan.md)`} fileLinks />,
    );

    const link = stage.querySelector<HTMLAnchorElement>("a.brain-file-link")!;
    expect(link, "live FileLink renders").not.toBeNull();
    const img = link.querySelector<HTMLImageElement>("img")!;
    const trigger = img.parentElement as HTMLButtonElement;
    expect(trigger.tagName).toBe("BUTTON");
    const expand = link.querySelector<HTMLButtonElement>('button[aria-label="Open image"]')!;

    // Enter, Space and pointer click on the image button open only the zoom viewer.
    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(root!.stores.ui.getState().filePanelOpen, "Enter does not open file panel").toBe(false);
    expect(root!.stores.file.getState().currentPath, "Enter does not open file").toBeNull();

    // Clicking inside the portaled viewer does not bubble to the enclosing FileLink.
    const zoomIn = document.querySelector<HTMLButtonElement>(
      '[role="dialog"] button[aria-label="Zoom in"]',
    )!;
    await userEvent.click(zoomIn);
    expect(root!.stores.ui.getState().filePanelOpen).toBe(false);
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector('[role="dialog"]')).toBeNull();

    trigger.focus();
    await userEvent.keyboard(" ");
    await expect.poll(() => document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(root!.stores.ui.getState().filePanelOpen, "Space does not open file panel").toBe(false);
    expect(root!.stores.file.getState().currentPath, "Space does not open file").toBeNull();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector('[role="dialog"]')).toBeNull();

    await userEvent.click(trigger);
    await expect.poll(() => document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(root!.stores.ui.getState().filePanelOpen, "click does not open file panel").toBe(false);
    expect(root!.stores.file.getState().currentPath, "click does not open file").toBeNull();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector('[role="dialog"]')).toBeNull();

    // Hover expand IconButton opens only the zoom viewer.
    expand.focus();
    await userEvent.click(expand);
    await expect.poll(() => document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(root!.stores.ui.getState().filePanelOpen).toBe(false);
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector('[role="dialog"]')).toBeNull();

    // Activating the FileLink anchor itself opens the file panel and file without zooming.
    link.focus();
    expect(document.activeElement).toBe(link);
    await userEvent.keyboard("{Enter}");
    expect(root!.stores.ui.getState().filePanelOpen, "link Enter opens file panel").toBe(true);
    expect(root!.stores.file.getState().currentPath, "link Enter opens file").toBe("notes/plan.md");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  test("in a live DirLink, zoom contains activation while anchor opens the dir", async () => {
    const stage = mount(
      <BrainMarkdown content={`[![Voyages](${SAMPLE_SRC}) Folder](notes/voyages/)`} fileLinks />,
    );

    const link = stage.querySelector<HTMLAnchorElement>("a.brain-file-link--dir")!;
    expect(link, "live DirLink renders").not.toBeNull();
    const trigger = link.querySelector("img")!.parentElement as HTMLButtonElement;

    trigger.focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(root!.stores.ui.getState().filePanelOpen).toBe(false);
    expect(root!.stores.file.getState().highlightedDir).toBeNull();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector('[role="dialog"]')).toBeNull();

    await userEvent.click(trigger);
    await expect.poll(() => document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(root!.stores.ui.getState().filePanelOpen).toBe(false);
    expect(root!.stores.file.getState().highlightedDir).toBeNull();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector('[role="dialog"]')).toBeNull();

    link.focus();
    await userEvent.keyboard("{Enter}");
    expect(root!.stores.ui.getState().filePanelOpen).toBe(true);
    expect(root!.stores.file.getState().highlightedDir).toBe("notes/voyages");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  test("in an external ProseLink, zoom cancels navigation while suffix follows it", async () => {
    const stage = mount(
      <BrainMarkdown content={`[![Chart](${SAMPLE_SRC})](https://ithaca.example/voyage)`} />,
    );

    const link = stage.querySelector<HTMLAnchorElement>("a.bk-plink")!;
    expect(link, "external ProseLink renders").not.toBeNull();
    const trigger = link.querySelector("img")!.parentElement as HTMLButtonElement;
    const suffix = link.querySelector<HTMLElement>(".bk-plink-host")!;
    expect(suffix.textContent).toContain("ithaca.example");

    const observed: boolean[] = [];
    const onWindowClick = (e: MouseEvent) => {
      observed.push(e.defaultPrevented);
      e.preventDefault();
    };
    window.addEventListener("click", onWindowClick);
    try {
      // Keyboard Enter, Space, and pointer click on image button cancel anchor navigation.
      trigger.focus();
      await userEvent.keyboard("{Enter}");
      await expect.poll(() => document.querySelector('[role="dialog"]')).not.toBeNull();
      expect(observed.at(-1), "Enter on image prevents ProseLink navigation").toBe(true);
      await userEvent.keyboard("{Escape}");
      await expect.poll(() => document.querySelector('[role="dialog"]')).toBeNull();

      trigger.focus();
      await userEvent.keyboard(" ");
      await expect.poll(() => document.querySelector('[role="dialog"]')).not.toBeNull();
      expect(observed.at(-1), "Space on image prevents ProseLink navigation").toBe(true);
      await userEvent.keyboard("{Escape}");
      await expect.poll(() => document.querySelector('[role="dialog"]')).toBeNull();

      await userEvent.click(trigger);
      await expect.poll(() => document.querySelector('[role="dialog"]')).not.toBeNull();
      expect(observed.at(-1), "pointer click on image prevents ProseLink navigation").toBe(true);
      await userEvent.keyboard("{Escape}");
      await expect.poll(() => document.querySelector('[role="dialog"]')).toBeNull();

      // Clicking the host suffix or pressing Enter on the anchor still allows link navigation.
      await userEvent.click(suffix);
      expect(observed.at(-1), "host suffix click leaves link navigation unprevented").toBe(false);
      expect(document.querySelector('[role="dialog"]')).toBeNull();

      link.focus();
      await userEvent.keyboard("{Enter}");
      expect(observed.at(-1), "Enter on anchor leaves link navigation unprevented").toBe(false);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      window.removeEventListener("click", onWindowClick);
    }
  });

  test("in a withheld ProseLink, no anchor renders and the image stays zoomable", async () => {
    const stage = mount(
      <BrainMarkdown content={`[![Chart](${SAMPLE_SRC})](javascript:alert(1))`} />,
    );

    expect(stage.querySelector("a")).toBeNull();
    expect(stage.querySelector(".bk-plink-withheld")?.textContent).toContain("link withheld");
    const trigger = stage.querySelector("img")!.parentElement as HTMLButtonElement;
    expect(trigger.tagName).toBe("BUTTON");

    await userEvent.click(trigger);
    await expect.poll(() => document.querySelector('[role="dialog"]')).not.toBeNull();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector('[role="dialog"]')).toBeNull();

    trigger.focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => document.querySelector('[role="dialog"]')).not.toBeNull();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector('[role="dialog"]')).toBeNull();
  });
});
