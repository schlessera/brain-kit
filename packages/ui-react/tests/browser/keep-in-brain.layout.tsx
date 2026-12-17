/**
 * Keep in brain (#5704), in a real browser at phone (320px) and desktop
 * width: the owner opens a scratch HTML, PNG or Markdown file in the viewer,
 * sees it is temporary, keeps it at a folder and name of their choice, and
 * opens the kept copy after scratch has been cleared. The host is a stub at
 * the root's transport boundary holding an in-memory brain; the route's own
 * refusals, journaling and indexing are proven against real files in
 * `packages/ui-server/tests/scratch-keep.test.ts`.
 *
 * Every step asserts what the owner sees and what was sent, and nothing may
 * overflow the viewport. Review captures go to `.vitest-attachments/keep-in-brain/`.
 */
import { afterEach, expect, test } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { FileViewer } from "../../src/components/files/file-viewer.js";

let renderer: Root | undefined, root: BrainUiRoot | undefined;
let host: HTMLDivElement | undefined, style: HTMLStyleElement | undefined;
let viewport: { width: number; height: number } | undefined;
let outer: { width: number; height: number } | undefined;
const themeBefore = document.documentElement.dataset.theme;
const storedFolder = (() => {
  try {
    return localStorage.getItem("brain-ui:keep-in-brain:folder");
  } catch {
    return null;
  }
})();

afterEach(async () => {
  if (renderer) flushSync(() => renderer!.unmount());
  root?.dispose();
  host?.remove();
  style?.remove();
  renderer = undefined;
  root = undefined;
  host = undefined;
  style = undefined;
  if (themeBefore === undefined) delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = themeBefore;
  try {
    if (storedFolder === null) localStorage.removeItem("brain-ui:keep-in-brain:folder");
    else localStorage.setItem("brain-ui:keep-in-brain:folder", storedFolder);
  } catch {
    /* storage unavailable in this browser */
  }
  if (viewport) await page.viewport(viewport.width, viewport.height);
  if (outer) await commands.formViewport(outer.width - 100, outer.height - 120);
  viewport = outer = undefined;
});

type Stored = { bytes: Uint8Array; kind: "markdown" | "html" | "binary"; mime: string };
const text = (s: string) => new TextEncoder().encode(s);
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const FILES: Record<string, Stored> = {
  ".brain/scratch/2026-07-12/raft-brief.html": {
    bytes: text("<!doctype html><title>Raft for Calypso</title><h1>The raft</h1>\n"),
    kind: "html",
    mime: "text/html",
  },
  ".brain/scratch/2026-07-12/raft-plan.png": { bytes: PNG, kind: "binary", mime: "image/png" },
  ".brain/scratch/2026-07-12/raft-notes.md": {
    bytes: text("# Raft notes\n\nOgygia cedar, lashed with rope Calypso brought.\n"),
    kind: "markdown",
    mime: "text/markdown",
  },
};

/** An in-memory brain behind the root's transport, answering the routes the viewer reads and the keep route. */
function stubHost(initial: Record<string, Stored>) {
  const brain = new Map(Object.entries(initial));
  const keeps: Array<Record<string, unknown>> = [];
  const request = async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url, location.origin);
    const path = u.searchParams.get("path") ?? "";
    const method = init?.method ?? "GET";
    if (u.pathname.endsWith("/files/keep") && method === "POST") {
      const body = JSON.parse(String(init?.body)) as {
        source: string;
        destination: string;
        replace?: boolean;
      };
      keeps.push(body);
      const file = brain.get(body.source);
      if (!file)
        return Response.json(
          {
            error: "source_missing",
            message: "This file has expired. Ask again to make a new one.",
          },
          { status: 404 },
        );
      const replaced = brain.has(body.destination);
      if (replaced && body.replace !== true)
        return Response.json(
          { error: "destination_exists", message: "A file already has that name." },
          { status: 409 },
        );
      brain.set(body.destination, file);
      return Response.json(
        {
          path: body.destination,
          bytes: file.bytes.length,
          sha256: "0".repeat(64),
          replaced,
          journal: "recorded",
          indexed: body.destination.endsWith(".md") ? true : null,
        },
        { status: 201 },
      );
    }
    if (u.pathname.endsWith("/files/content")) {
      const file = brain.get(path);
      if (!file) return Response.json({ error: "not_found" }, { status: 404 });
      if (u.searchParams.get("raw") === "1")
        return new Response(method === "HEAD" ? null : (file.bytes as BlobPart), {
          headers: { "content-type": file.mime, "content-length": String(file.bytes.length) },
        });
      return Response.json({
        path,
        kind: file.kind,
        size: file.bytes.length,
        mtime: 1_783_814_400_000,
        mime: file.mime,
        ...(file.kind === "binary" ? {} : { content: new TextDecoder().decode(file.bytes) }),
      });
    }
    if (u.pathname.endsWith("/files/untrusted"))
      return Response.json({ path, marked: false, canClear: false });
    if (u.pathname.endsWith("/files/links")) return Response.json({ enabled: false });
    if (u.pathname.endsWith("/files/resolve"))
      return Response.json({ path, ancestors: [], exists: brain.has(path), type: "file" });
    if (u.pathname.endsWith("/files/tree")) return Response.json({ path, entries: [] });
    return Response.json({ error: "not_found" }, { status: 404 });
  };
  return { brain, keeps, request };
}

async function mount(width: number, files: Record<string, Stored>, theme: "dark" | "light") {
  viewport = { width: innerWidth, height: innerHeight };
  outer = await commands.formViewport(width, 900);
  await page.viewport(width, 900);
  document.documentElement.dataset.theme = theme;
  style = document.createElement("style");
  style.textContent = await commands.formConsumerStyles();
  document.head.append(style);
  const stub = stubHost(files);
  root = createBrainUiRoot({ storage: null, request: stub.request });
  root.stores.ui.setState({ theme });
  host = document.createElement("div");
  host.style.cssText = `width:${width}px;height:900px;box-sizing:border-box;background:var(--bk-color-canvas);color:var(--bk-color-ink)`;
  document.body.append(host);
  renderer = createRoot(host);
  flushSync(() =>
    renderer!.render(
      <BrainUiProvider root={root!}>
        <FileViewer />
      </BrainUiProvider>,
    ),
  );
  return stub;
}

/**
 * Open a file in the viewer, in its raw view. The HTML preview's iframe would
 * load `/api/files/html` from the test page's own server, which this stub
 * cannot answer and which serves a second test frame; the raw view shows the
 * same file under the same toolbar.
 */
async function open(path: string) {
  await root!.stores.file.getState().openFile(path);
  root!.stores.file.getState().setViewMode("raw");
  await expect.poll(() => document.querySelectorAll("iframe[data-html-preview]").length).toBe(0);
}

/** Nothing is wider than the viewport: the header, the dialog and its buttons all fit. */
function assertFits(width: number, label: string) {
  expect(
    document.documentElement.scrollWidth,
    `${label}: page fits ${width}px`,
  ).toBeLessThanOrEqual(width);
  for (const element of document.querySelectorAll<HTMLElement>(
    "[data-keep-in-brain] [role='button'], [data-scratch-notice] [role='button'], [data-keep-in-brain] input",
  )) {
    const rect = element.getBoundingClientRect();
    expect(
      rect.left,
      `${label}: ${element.textContent || "input"} starts on screen`,
    ).toBeGreaterThanOrEqual(0);
    expect(
      rect.right,
      `${label}: ${element.textContent || "input"} ends on screen`,
    ).toBeLessThanOrEqual(width);
  }
}

const kinds = [
  ["HTML", ".brain/scratch/2026-07-12/raft-brief.html", "raft-brief.html"],
  ["PNG", ".brain/scratch/2026-07-12/raft-plan.png", "raft-plan.png"],
  ["Markdown", ".brain/scratch/2026-07-12/raft-notes.md", "raft-notes.md"],
] as const;

for (const width of [320, 1280])
  for (const [kind, source, name] of kinds)
    test(`${width}: the owner keeps a scratch ${kind} file from the viewer header and opens it after scratch is cleared`, async () => {
      const theme = width === 320 ? "dark" : "light";
      const stub = await mount(width, FILES, theme);
      await open(source);

      await expect.element(page.getByText("Temporary — kept for 7 days")).toBeVisible();
      assertFits(width, "header");
      await userEvent.click(page.getByRole("button", { name: "Keep in brain…" }));

      const dialog = page.getByRole("dialog", { name: "Keep in brain" });
      await expect.element(dialog).toBeVisible();
      await expect.element(dialog.getByLabelText("Name")).toHaveValue(name);
      await userEvent.fill(dialog.getByLabelText("Folder"), "deliverables/calypso");
      await expect.element(dialog.getByText(`deliverables/calypso/${name}`)).toBeVisible();
      assertFits(width, "dialog");
      await page.screenshot({
        path: `../../.vitest-attachments/keep-in-brain/${kind.toLowerCase()}-${width}-dialog.png`,
      });
      await userEvent.click(dialog.getByRole("button", { name: "Keep", exact: true }));

      await expect
        .element(dialog.getByRole("status"))
        .toHaveTextContent(
          `Kept at deliverables/calypso/${name}. It stays when scratch is cleared.`,
        );
      expect(stub.keeps, "KEEP_UI_SENT").toEqual([
        { source, destination: `deliverables/calypso/${name}` },
      ]);
      expect(stub.brain.get(`deliverables/calypso/${name}`)?.bytes, "KEEP_UI_BYTES").toEqual(
        FILES[source]!.bytes,
      );
      assertFits(width, "kept");

      // Scratch is pruned; the kept copy is what Open shows, and it is no longer temporary.
      stub.brain.delete(source);
      await userEvent.click(dialog.getByRole("button", { name: "Open" }));
      await expect.element(dialog).not.toBeInTheDocument();
      await expect
        .poll(() => root!.stores.file.getState().currentContent?.path)
        .toBe(`deliverables/calypso/${name}`);
      await expect.element(page.getByRole("heading", { name, exact: true })).toBeVisible();
      expect(host!.textContent, "KEEP_UI_KEPT_NOT_TEMPORARY").not.toContain("Temporary —");
      await page.screenshot({
        path: `../../.vitest-attachments/keep-in-brain/${kind.toLowerCase()}-${width}-kept.png`,
      });
    });

for (const width of [320, 1280])
  test(`${width}: Keep in brain from the Share menu confirms before replacing an existing file`, async () => {
    const source = ".brain/scratch/2026-07-12/raft-brief.html";
    const stub = await mount(
      width,
      {
        ...FILES,
        "deliverables/raft-brief.html": {
          bytes: text("<p>the first raft</p>"),
          kind: "html",
          mime: "text/html",
        },
      },
      "dark",
    );
    await open(source);
    await userEvent.click(page.getByRole("button", { name: /share/i }).first());
    await userEvent.click(page.getByRole("menuitem", { name: /Keep in brain/ }));

    const dialog = page.getByRole("dialog", { name: "Keep in brain" });
    await userEvent.fill(dialog.getByLabelText("Folder"), "deliverables");
    await userEvent.click(dialog.getByRole("button", { name: "Keep", exact: true }));
    await expect.element(dialog.getByText(/A file already has that name/)).toBeVisible();
    expect(new TextDecoder().decode(stub.brain.get("deliverables/raft-brief.html")!.bytes)).toBe(
      "<p>the first raft</p>",
    );
    assertFits(width, "exists");
    await page.screenshot({
      path: `../../.vitest-attachments/keep-in-brain/share-exists-${width}.png`,
    });

    await userEvent.click(dialog.getByRole("button", { name: "Replace it" }));
    await expect
      .element(dialog.getByRole("status"))
      .toHaveTextContent("Kept at deliverables/raft-brief.html.");
    expect(stub.keeps, "KEEP_UI_REPLACE_CONFIRMED").toEqual([
      { source, destination: "deliverables/raft-brief.html" },
      { source, destination: "deliverables/raft-brief.html", replace: true },
    ]);
  });

test("320: a refusal is shown in the host's words and the owner can change the path", async () => {
  const stub = await mount(320, FILES, "dark");
  const source = ".brain/scratch/2026-07-12/raft-notes.md";
  const refusing = async (url: string, init?: RequestInit) =>
    new URL(url, location.origin).pathname.endsWith("/files/keep")
      ? Response.json(
          {
            error: "destination_protected",
            message:
              "That path is protected: it holds settings, secrets or the brain's governance. Choose another.",
          },
          { status: 422 },
        )
      : stub.request(url, init);
  root!.dispose();
  root = createBrainUiRoot({ storage: null, request: refusing });
  flushSync(() =>
    renderer!.render(
      <BrainUiProvider root={root!}>
        <FileViewer />
      </BrainUiProvider>,
    ),
  );
  await open(source);
  await userEvent.click(page.getByRole("button", { name: "Keep in brain…" }));
  const dialog = page.getByRole("dialog", { name: "Keep in brain" });
  await userEvent.fill(dialog.getByLabelText("Folder"), "context/policies");
  await userEvent.click(dialog.getByRole("button", { name: "Keep", exact: true }));
  await expect.element(dialog.getByRole("alert")).toHaveTextContent(/That path is protected/);
  // Changing the path is a new question: the refusal goes and Keep is offered again.
  await userEvent.fill(dialog.getByLabelText("Folder"), "deliverables");
  await expect.element(dialog.getByRole("alert")).not.toBeInTheDocument();
  await expect
    .element(dialog.getByRole("button", { name: "Keep", exact: true }))
    .not.toHaveAttribute("aria-disabled");
  assertFits(320, "refused");
});

test("320: a scratch file that is not kept still expires, with no Keep offered", async () => {
  await mount(320, {}, "dark");
  await root!.stores.file.getState().openFile(".brain/scratch/2026-07-12/raft-brief.html");
  await expect.element(page.getByRole("heading", { name: "This file has expired" })).toBeVisible();
  expect(host!.textContent).not.toContain("Keep in brain");
  expect(host!.textContent).not.toContain("Temporary —");
});
