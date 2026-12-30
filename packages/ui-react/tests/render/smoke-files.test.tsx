// Render smoke tests for the file tree, frontmatter, supporting files and search results: mount the components in happy-dom and
// assert the DOM they produce. Fixtures are minimal and keyless; nothing here
// touches the network. Shared setup: ./smoke-harness.tsx.
//
// The DOM module import MUST stay first: it registers the happy-dom globals
// before the component module bodies run (./dom.ts explains why, and why
// `screen` must not be used).
import { registerSmokeFilesDom, unregisterSmokeFilesDom } from "./smoke-files-dom.js";
registerSmokeFilesDom();

import {
  installSmokeHarness,
  changeControlledInput,
  deferred,
  render,
  supportingInput,
} from "./smoke-harness.js";
import { describe, expect, mock, test } from "bun:test";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { FileTree } from "../../src/components/files/file-tree.js";
import { FilePanel } from "../../src/components/files/file-panel.js";
import { FileViewer } from "../../src/components/files/file-viewer.js";
import { FileTreeView, TreeRow, fileKind } from "../../src/components/files/file-tree-view.js";
import { FrontmatterChips } from "../../src/components/files/frontmatter-chips.js";
import { FrontmatterPanel } from "../../src/components/files/frontmatter-panel.js";
import {
  ViewerEmpty,
  ViewerToolbar,
  formatSize,
} from "../../src/components/files/file-viewer-frame.js";
import { SearchPanel } from "../../src/components/quick-actions/search-modal.js";
import { registerBuiltinRenderers } from "../../src/components/chat/renderers/index.js";
import { BlockCard as SupportingFilesCard } from "../../src/components/chat/tool-cards/block-card.js";
import { registerBuiltinRenderers as registerSupportingRenderers } from "../../src/components/chat/renderers/index.js";
import type { Block as SupportingBlock } from "@schlessera/brain-ui-sdk/tool-contracts";

installSmokeHarness(unregisterSmokeFilesDom);

/* ── S7 (files): the tree renders from props; the container reads the store ─ */

describe("public HTML links", () => {
  const path = ".brain/scratch/ithaca.html";
  const url = "https://links.example/s/ithaca";
  const createdAt = Date.parse("2026-07-12T09:00:00Z");
  const link = { id: "raft", path, url, createdAt };
  const htmlSha256 = Bun.SHA256.hash("Ithaca", "hex");

  test.each([
    ["invalid_origin", "Public links disabled. Check the sharing origin on the host."],
    ["unsupported_auth", "Public links require password or Tailscale authentication."],
    ["ephemeral_database", "Public links require a persistent database on the host."],
  ])(
    "%s explains why sharing is disabled without offering a link",
    async (configurationError, message) => {
      const root = createBrainUiRoot({
        storage: null,
        request: async (target) =>
          target === "/api/files/links?capability=1"
            ? Response.json({ enabled: false, configurationError })
            : Response.json({ entries: [] }),
      });
      const view = render(
        <BrainUiProvider root={root}>
          <FilePanel open onClose={() => {}} />
        </BrainUiProvider>,
      );
      try {
        expect(await view.findByText(message)).toBeTruthy();
        expect(view.queryByRole("button", { name: "Shared links" })).toBeNull();
      } finally {
        view.unmount();
        root.dispose();
      }
    },
  );

  test("Files only reads shared URLs on demand and can revoke one after its scratch file is gone", async () => {
    const calls: string[] = [];
    const root = createBrainUiRoot({
      storage: null,
      config: { backendUrl: "https://ithaca.example" },
      request: async (target, init) => {
        if (target.includes("/files/tree")) return Response.json({ entries: [] });
        if (target.includes("/files/untrusted"))
          return Response.json({ marks: [], canClear: true });
        if (target.endsWith("/api/status")) return Response.json({});
        const method = init?.method ?? "GET";
        const route = target.replace("https://ithaca.example/api/files/", "");
        calls.push(`${method} ${route}`);
        if (route === "links?capability=1") return Response.json({ enabled: true });
        if (route === "links") return Response.json({ enabled: true, links: [link] });
        if (route === "links/raft" && method === "DELETE")
          return new Response(null, { status: 204 });
        return Response.json({ error: "not_found" }, { status: 404 });
      },
    });
    const view = render(
      <BrainUiProvider root={root}>
        <FilePanel open onClose={() => {}} />
      </BrainUiProvider>,
    );
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const copy = deferred<void>();
    try {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => copy.promise },
      });
      const manage = await view.findByRole("button", { name: "Shared links" });
      expect(calls).toEqual(["GET links?capability=1"]);
      fireEvent.click(manage);
      const field = await view.findByRole("textbox", { name: "Public URL" });
      expect((field as HTMLInputElement).value).toBe(url);
      expect(field.hasAttribute("readonly")).toBe(true);
      expect(view.getByRole("dialog", { name: "Shared links" }).textContent).toContain(path);
      expect(view.getByText(`Shared ${new Date(createdAt).toLocaleString()}`)).toBeTruthy();
      fireEvent.click(view.getByRole("button", { name: "Copy link" }));
      fireEvent.click(view.getByRole("button", { name: "Revoke link" }));
      await view.findByText("Link revoked.");
      await act(async () => {
        copy.resolve();
      });
      expect(view.queryByRole("textbox", { name: "Public URL" })).toBeNull();
      expect(calls).toEqual(["GET links?capability=1", "GET links", "DELETE links/raft"]);
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
      view.unmount();
      root.dispose();
    }
  });

  test.each([
    ["inactive", "Previous share hostname. This link is inactive."],
    ["unavailable", "This shared copy is unavailable. Revoke the link to free up space."],
    ["damaged", "This copy failed its integrity check. Revoke the link and share a new copy."],
  ])("%s links can still be revoked without exposing their URLs", async (flag, message) => {
    const previous = {
      id: "sail",
      path: "voyage/sail.html",
      createdAt,
      ...(flag === "damaged"
        ? { unavailable: true, checksumFailedAt: createdAt }
        : { [flag]: true }),
    };
    const deleted: string[] = [];
    const root = createBrainUiRoot({
      storage: null,
      request: async (target, init) => {
        if (target === "/api/files/links?capability=1") return Response.json({ enabled: true });
        if (target === "/api/files/links")
          return Response.json({ enabled: true, links: [previous, link] });
        if (init?.method === "DELETE") {
          deleted.push(target);
          return new Response(null, { status: 204 });
        }
        return Response.json({ entries: [] });
      },
    });
    const view = render(
      <BrainUiProvider root={root}>
        <FilePanel open onClose={() => {}} />
      </BrainUiProvider>,
    );
    try {
      fireEvent.click(await view.findByRole("button", { name: "Shared links" }));
      const row = within(await view.findByRole("group", { name: previous.path }));
      expect(row.getByText(previous.path)).toBeTruthy();
      expect(row.getByText(`Shared ${new Date(createdAt).toLocaleString()}`)).toBeTruthy();
      expect(row.getByText(message)).toBeTruthy();
      expect(row.queryByRole("textbox")).toBeNull();
      expect(row.queryByRole("button", { name: "Copy link" })).toBeNull();
      fireEvent.click(row.getByRole("button", { name: "Revoke link" }));
      await view.findByText("Link revoked.");
      expect(deleted).toEqual(["/api/files/links/sail"]);
      expect((view.getByRole("textbox", { name: "Public URL" }) as HTMLInputElement).value).toBe(
        url,
      );
    } finally {
      view.unmount();
      root.dispose();
    }
  });

  test("a hostname conflict warns the owner and keeps revocation available without a URL", async () => {
    const disabled = { enabled: false, configurationError: "same_hostname" };
    const deleted: string[] = [];
    const root = createBrainUiRoot({
      storage: null,
      request: async (target, init) => {
        if (target === "/api/files/links?capability=1") return Response.json(disabled);
        if (target === "/api/files/links")
          return Response.json({
            ...disabled,
            links: [{ id: link.id, path, createdAt, revokeOnly: true }],
          });
        if (init?.method === "DELETE") {
          deleted.push(target);
          return new Response(null, { status: 204 });
        }
        return Response.json({ entries: [] });
      },
    });
    const view = render(
      <BrainUiProvider root={root}>
        <FilePanel open onClose={() => {}} />
      </BrainUiProvider>,
    );
    try {
      expect(
        await view.findByText(
          "Use a separate sharing hostname. Existing links may still be public.",
        ),
      ).toBeTruthy();
      fireEvent.click(view.getByRole("button", { name: "Shared links" }));
      const row = within(await view.findByRole("group", { name: path }));
      expect(row.queryByRole("textbox")).toBeNull();
      expect(row.queryByRole("button", { name: "Copy link" })).toBeNull();
      fireEvent.click(row.getByRole("button", { name: "Revoke link" }));
      await view.findByText("Link revoked.");
      expect(deleted).toEqual(["/api/files/links/raft"]);
    } finally {
      view.unmount();
      root.dispose();
    }
  });

  test("a stalled creation can be closed and revoked in Shared links before its late reply", async () => {
    const pending = deferred<Response>();
    const calls: string[] = [];
    let aborted = false;
    const root = createBrainUiRoot({
      storage: null,
      request: async (target, init) => {
        if (target === "/api/files/links?capability=1") return Response.json({ enabled: true });
        if (target === "/api/files/links") {
          calls.push(init?.method ?? "GET");
          if (init?.method === "POST") {
            init.signal?.addEventListener("abort", () => {
              aborted = true;
            });
            return pending.promise;
          }
          return Response.json({ enabled: true, links: [link] });
        }
        if (target === "/api/files/links/raft" && init?.method === "DELETE") {
          calls.push("DELETE");
          return new Response(null, { status: 204 });
        }
        return Response.json({ entries: [] });
      },
    });
    root.stores.file.setState({
      currentPath: path,
      currentContent: {
        kind: "html",
        path,
        content: "Ithaca",
        size: 6,
        mtime: createdAt,
        htmlSha256,
      },
      viewMode: "raw",
    });
    const view = render(
      <BrainUiProvider root={root}>
        <FilePanel open onClose={() => {}} />
      </BrainUiProvider>,
    );
    try {
      fireEvent.click(await view.findByRole("button", { name: "Share" }));
      fireEvent.click(await view.findByRole("menuitem", { name: "Create public link" }));
      const create = await view.findByRole("button", { name: "Create link" });
      act(() => {
        create.click();
        create.click();
      });
      const dialog = within(view.getByRole("dialog", { name: "Create public link" }));
      expect(dialog.getByRole("status").textContent).toContain(
        "The link may still be created if you close now. Check Shared links in Files before trying again.",
      );
      expect(dialog.queryByRole("button", { name: "Create link" })).toBeNull();
      fireEvent.click(dialog.getByRole("button", { name: "Close Create public link" }));
      expect(aborted).toBe(true);
      fireEvent.click(view.getByRole("button", { name: "Shared links" }));
      fireEvent.click(await view.findByRole("button", { name: "Revoke link" }));
      await view.findByText("Link revoked.");
      await act(async () => pending.resolve(Response.json(link, { status: 201 })));
      expect(calls).toEqual(["POST", "GET", "DELETE"]);
      expect(view.queryByRole("dialog", { name: "Create public link" })).toBeNull();
      expect(view.queryByRole("textbox", { name: "Public URL" })).toBeNull();
      expect(view.getByText("Link revoked.")).toBeTruthy();
    } finally {
      view.unmount();
      root.dispose();
    }
  });

  test("the iframe and new tab track replacement HTML with the same path and mtime", async () => {
    const root = createBrainUiRoot({ storage: null, request: async () => Response.json({}) });
    const content = { kind: "html" as const, path, content: "Ithaca", size: 6, mtime: createdAt };
    root.stores.file.setState({ currentPath: path, currentContent: { ...content, htmlSha256 } });
    // Keep the frame detached. The browser suite exercises the actual navigation.
    const container = document.createElement("div");
    const view = render(
      <BrainUiProvider root={root}>
        <FileViewer />
      </BrainUiProvider>,
      { container, baseElement: container },
    );
    const preview = (digest: string) => {
      const src = `/api/files/html?path=${encodeURIComponent(path)}&sha256=${digest}`;
      const frame = view.getByTitle("HTML preview");
      expect(frame.getAttribute("src")).toBe(src);
      expect(view.getByTitle("Open in new tab").getAttribute("href")).toBe(src);
      return frame;
    };
    try {
      const first = preview(htmlSha256);
      const next = Bun.SHA256.hash("Athena", "hex");
      await act(() =>
        root.stores.file.setState({
          currentContent: { ...content, content: "Athena", htmlSha256: next },
        }),
      );
      expect(preview(next).isSameNode(first)).toBe(false);
    } finally {
      view.unmount();
      root.dispose();
    }
  });

  test("confirming a stale dialog cannot publish the replaced HTML", async () => {
    const submitted: string[] = [];
    const root = createBrainUiRoot({
      storage: null,
      request: async (target, init) => {
        if (target === "/api/files/links?capability=1") return Response.json({ enabled: true });
        if (init?.method === "POST") submitted.push(target);
        return Response.json({});
      },
    });
    const currentContent = {
      kind: "html" as const,
      path,
      content: "Ithaca",
      size: 6,
      mtime: createdAt,
      htmlSha256,
    };
    root.stores.file.setState({ currentPath: path, currentContent, viewMode: "raw" });
    const view = render(
      <BrainUiProvider root={root}>
        <FileViewer />
      </BrainUiProvider>,
    );
    try {
      fireEvent.click(view.getByRole("button", { name: "Share" }));
      fireEvent.click(await view.findByRole("menuitem", { name: "Create public link" }));
      const create = await view.findByRole("button", { name: "Create link" });
      // The store changes before React has removed the previous confirmation.
      create.addEventListener(
        "click",
        () =>
          root.stores.file.setState({
            currentContent: {
              ...currentContent,
              content: "Athena",
              htmlSha256: Bun.SHA256.hash("Athena", "hex"),
            },
          }),
        { once: true },
      );
      fireEvent.click(create);
      expect(view.queryByRole("dialog", { name: "Create public link" })).toBeNull();
      expect(submitted).toEqual([]);
    } finally {
      view.unmount();
      root.dispose();
    }
  });

  test("a changed file refuses the confirmed UTF-16 byte digest and never offers a URL", async () => {
    const bytes = Buffer.from("\uFEFF<p>Ithaca — the crossing.</p>", "utf16le");
    const sha256 = Bun.SHA256.hash(bytes, "hex");
    const submitted: unknown[] = [];
    const root = createBrainUiRoot({
      storage: null,
      request: async (target, init) => {
        if (target === "/api/files/links?capability=1") return Response.json({ enabled: true });
        if (target === "/api/files/links" && init?.method === "POST") {
          submitted.push(JSON.parse(String(init.body)));
          return Response.json({ error: "file_changed" }, { status: 409 });
        }
        return Response.json({});
      },
    });
    root.stores.file.setState({
      currentPath: path,
      currentContent: {
        kind: "html",
        path,
        content: bytes.toString("utf8"),
        size: bytes.length,
        htmlSha256: sha256,
        mtime: createdAt,
      },
      viewMode: "raw",
    });
    const view = render(
      <BrainUiProvider root={root}>
        <FileViewer />
      </BrainUiProvider>,
    );
    try {
      fireEvent.click(view.getByRole("button", { name: "Share" }));
      fireEvent.click(await view.findByRole("menuitem", { name: "Create public link" }));
      const confirm = await view.findByRole("dialog", { name: "Create public link" });
      expect(confirm.textContent).toContain(
        "Anyone with the link can open this copy until you revoke it",
      );
      expect(confirm.textContent).toContain("see and copy the entire HTML source");
      expect(submitted).toEqual([]);
      fireEvent.click(view.getByRole("button", { name: "Create link" }));
      expect((await view.findByRole("alert")).textContent).toBe(
        "This file changed. Reopen it before sharing.",
      );
      expect(submitted).toEqual([{ path, sha256 }]);
      expect(view.queryByRole("textbox", { name: "Public URL" })).toBeNull();
    } finally {
      view.unmount();
      root.dispose();
    }
  });

  test("a refused clipboard leaves the address selected until the owner signs out", async () => {
    const root = createBrainUiRoot({
      storage: null,
      request: async (target) => {
        if (target === "/api/files/links?capability=1") return Response.json({ enabled: true });
        if (target === "/api/files/links") return Response.json({ enabled: true, links: [link] });
        return Response.json({ entries: [] });
      },
    });
    root.stores.connection.getState().setVpnStatus("connected", "odysseus");
    const view = render(
      <BrainUiProvider root={root}>
        <FilePanel open onClose={() => {}} />
      </BrainUiProvider>,
    );
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    try {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async () => {
            throw new DOMException("Denied", "NotAllowedError");
          },
        },
      });
      fireEvent.click(await view.findByRole("button", { name: "Shared links" }));
      const field = (await view.findByRole("textbox", { name: "Public URL" })) as HTMLInputElement;
      fireEvent.click(view.getByRole("button", { name: "Copy link" }));
      await view.findByText("Copy the selected URL manually.");
      expect([field.value, field.selectionStart, field.selectionEnd]).toEqual([url, 0, url.length]);
      await act(() => root.authLock.expire());
      expect(view.queryByRole("textbox", { name: "Public URL" })).toBeNull();
      expect(view.queryByRole("button", { name: "Shared links" })).toBeNull();
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
      view.unmount();
      root.dispose();
    }
  });

  test.each(["disabled", "refused", "unsupported", "missing digest"])(
    "the %s host keeps local HTML sharing only",
    async (host) => {
      const root = createBrainUiRoot({
        storage: null,
        request: async (target) => {
          if (!target.includes("/files/links")) return Response.json({});
          if (host === "unsupported") return new Response("<main>Ithaca</main>");
          return Response.json(
            { enabled: host !== "disabled" },
            { status: host === "refused" ? 403 : 200 },
          );
        },
      });
      root.stores.file.setState({
        currentPath: path,
        currentContent: {
          kind: "html",
          path,
          content: "Ithaca",
          size: 6,
          mtime: createdAt,
          ...(host === "missing digest" ? {} : { htmlSha256 }),
        },
        viewMode: "raw",
      });
      const view = render(
        <BrainUiProvider root={root}>
          <FileViewer />
        </BrainUiProvider>,
      );
      try {
        await act(async () => {
          fireEvent.click(view.getByRole("button", { name: "Share" }));
        });
        expect(view.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
          "Share as .html file",
          "Share as image",
          "Share as PDF",
          // A scratch file also offers Keep in brain (#5704); still no public link.
          "Keep in brain…Copy it out of scratch before it is cleared",
        ]);
      } finally {
        view.unmount();
        root.dispose();
      }
    },
  );
});

test.each([
  ["penelopes-log.md", "text/markdown; charset=utf-8"],
  ["ithaca.svg", "image/svg+xml"],
] as const)(
  "an oversized %s opens with Download and offers file sharing where supported",
  async (path, mime) => {
    const size = 26 * 1024 * 1024;
    const rawUrl = `/api/files/content?path=${path}&raw=1`;
    const share = mock(async (_data: ShareData) => {});
    const shareBefore = Object.getOwnPropertyDescriptor(navigator, "share");
    const canShareBefore = Object.getOwnPropertyDescriptor(navigator, "canShare");
    Object.defineProperties(navigator, {
      share: { configurable: true, value: share },
      canShare: {
        configurable: true,
        value: (data: ShareData) => data.files?.[0]?.name === path && data.files[0].type === mime,
      },
    });
    const root = createBrainUiRoot({
      config: { backendUrl: "https://ithaca.example" },
      storage: null,
      request: async (url, init) => {
        if (url.includes("/files/resolve")) return Response.json({ ancestors: [] });
        if (url.includes("/files/tree")) return Response.json({ entries: [] });
        if (url.includes("/files/untrusted")) return Response.json({});
        if (String(url).endsWith(rawUrl)) {
          return new Response(init?.method === "HEAD" ? null : "Ithaca", {
            headers: { "Content-Type": mime, "Content-Length": String(size) },
          });
        }
        return path.endsWith(".md")
          ? Response.json(
              { error: "file_too_large", size, mtime: Date.parse("2026-07-12T00:00:00Z") },
              { status: 413 },
            )
          : Response.json({ path, kind: "binary", mime, size, mtime: 0 });
      },
    });
    const view = render(
      <BrainUiProvider root={root}>
        <FileViewer />
      </BrainUiProvider>,
    );
    try {
      await act(() => root.stores.file.getState().openFile(path));
      expect(view.getByText("This file is too large to preview.")).toBeTruthy();
      expect(view.getByText(`${mime} · 26 MB`)).toBeTruthy();
      expect(view.queryByText("Too large to preview here.")).toBeNull();
      expect(view.container.querySelector("img")).toBeNull();
      const download = view.getByRole("link", { name: "Download" });
      expect(download.getAttribute("href")).toBe(`https://ithaca.example${rawUrl}&download=1`);
      expect(download.getAttribute("download")).toBe(path);
      fireEvent.click(view.getByRole("button", { name: "Share" }));
      await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
      const file = share.mock.calls[0]![0].files![0]!;
      expect([file.name, file.type, await file.text()]).toEqual([path, mime, "Ithaca"]);
      Object.defineProperty(navigator, "canShare", { configurable: true, value: () => false });
      await act(() => root.stores.file.getState().openFile(path));
      expect(view.queryByRole("button", { name: "Share" })).toBeNull();
    } finally {
      view.unmount();
      root.dispose();
      if (shareBefore) Object.defineProperty(navigator, "share", shareBefore);
      else Reflect.deleteProperty(navigator, "share");
      if (canShareBefore) Object.defineProperty(navigator, "canShare", canShareBefore);
      else Reflect.deleteProperty(navigator, "canShare");
    }
  },
);

describe("FileTree on the kit FileRow", () => {
  test("a row is a kit FileRow: kind from the name, folder state from expansion, error with a retry", () => {
    expect(fileKind("notes", true, false)).toBe("folder");
    expect(fileKind("notes", true, true)).toBe("open");
    expect(fileKind("a.md", false, false)).toBe("file");
    expect(fileKind("map.PNG", false, false)).toBe("image");

    const onClick = mock(() => {});
    const onRetry = mock(() => {});
    const view = render(
      <FileTreeView state="ready">
        <TreeRow
          name="notes"
          kind="open"
          depth={0}
          active={false}
          loading={true}
          highlighted={false}
          error="Permission denied"
          onClick={onClick}
          onRetry={onRetry}
        >
          <TreeRow
            name="a.md"
            kind="file"
            depth={1}
            active={true}
            loading={false}
            highlighted={false}
            onClick={onClick}
          />
        </TreeRow>
      </FileTreeView>,
    );
    const folder = view.getByRole("treeitem", { name: /notes/ });
    expect(folder.getAttribute("aria-expanded")).toBe("true");
    expect(view.getByText("loading…")).toBeTruthy();
    const file = view.getByRole("treeitem", { name: /a\.md/ });
    expect(file.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(file);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(view.getByText("Permission denied")).toBeTruthy();
    fireEvent.click(view.getByText("Retry"));
    expect(onRetry).toHaveBeenCalledTimes(1);
    view.unmount();

    const failed = render(<FileTreeView state="error" error="offline" onRetry={onRetry} />);
    expect(failed.getByText("Files unreadable")).toBeTruthy();
    expect(failed.getByText("offline")).toBeTruthy();
    failed.unmount();
    const loading = render(<FileTreeView state="loading" />);
    expect(loading.getByLabelText("Loading files")).toBeTruthy();
    loading.unmount();
  });

  test("the container reads the store: expansion, the active file, and clicks go to the store's actions", () => {
    const root = createBrainUiRoot({
      storage: null,
      config: { backendUrl: "https://alpha.example" },
    });
    const toggled: string[] = [];
    const opened: string[] = [];
    root.stores.file.setState({
      dirCache: {
        "": [
          { name: "notes", path: "notes", type: "dir" },
          { name: "readme.md", path: "readme.md", type: "file" },
        ],
        notes: [{ name: "a.md", path: "notes/a.md", type: "file" }],
      },
      expandedDirs: new Set(["notes"]),
      currentPath: "notes/a.md",
      toggleDir: async (path) => {
        toggled.push(path);
      },
      openFile: async (path) => {
        opened.push(path);
      },
    });
    const view = render(
      <BrainUiProvider root={root}>
        <FileTree />
      </BrainUiProvider>,
    );
    try {
      expect(view.getByRole("treeitem", { name: /notes/ }).getAttribute("aria-expanded")).toBe(
        "true",
      );
      expect(view.getByRole("treeitem", { name: /a\.md/ }).getAttribute("aria-selected")).toBe(
        "true",
      );
      fireEvent.click(view.getByRole("treeitem", { name: /notes/ }));
      expect(toggled).toEqual(["notes"]);
      fireEvent.click(view.getByRole("treeitem", { name: /readme/ }));
      expect(opened).toEqual(["readme.md"]);
      act(() => {
        root.stores.file.setState({ expandedDirs: new Set() });
      });
      expect(view.queryByRole("treeitem", { name: /a\.md/ })).toBeNull();
    } finally {
      view.unmount();
      root.dispose();
    }
  });
});

describe("frontmatter chips and the viewer frame", () => {
  test("frontmatter is one kv chip per value behind a disclosure the store controls", () => {
    const onOpenChange = mock((_o: boolean) => {});
    const fields = [
      { key: "type", value: "talk" },
      { key: "tags", value: "[a, b]", list: ["a", "b"] },
      { key: "status", value: "" },
      { key: "extra", value: "x" },
    ];
    const open = render(<FrontmatterChips fields={fields} open onOpenChange={onOpenChange} />);
    expect(open.getByText("type: talk")).toBeTruthy();
    expect(open.getByText("tags: a")).toBeTruthy();
    expect(open.getByText("tags: b")).toBeTruthy();
    expect(open.getByText("status: —")).toBeTruthy();
    const summary = open.getByRole("button", { name: /frontmatter · 4 fields/ });
    expect(summary.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(summary);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    open.unmount();

    const closed = render(
      <FrontmatterChips fields={fields} open={false} onOpenChange={onOpenChange} />,
    );
    expect(closed.queryByText("type: talk")).toBeNull();
    expect(closed.getByText("type, tags, status…")).toBeTruthy();
    closed.unmount();

    const none = render(<FrontmatterChips fields={[]} open onOpenChange={onOpenChange} />);
    expect(none.container.textContent).toBe("");
    none.unmount();

    const root = createBrainUiRoot({
      storage: null,
      config: { backendUrl: "https://alpha.example" },
    });
    root.stores.file.setState({ frontmatterCollapsed: true });
    const panel = render(
      <BrainUiProvider root={root}>
        <FrontmatterPanel fields={fields.slice(0, 1)} />
      </BrainUiProvider>,
    );
    try {
      expect(panel.queryByText("type: talk")).toBeNull();
      fireEvent.click(panel.getByRole("button", { name: /frontmatter/ }));
      expect(root.stores.file.getState().frontmatterCollapsed).toBe(false);
      expect(panel.getByText("type: talk")).toBeTruthy();
    } finally {
      panel.unmount();
      root.dispose();
    }
  });

  test("the toolbar's mode switch is a kit FilterRow, and the empty frame says what to do", () => {
    const onMode = mock((_m: "preview" | "raw") => {});
    const onCopyPath = mock(() => {});
    const onReveal = mock(() => {});
    const view = render(
      <ViewerToolbar
        fileName="a.md"
        fullPath="notes/a.md"
        size={2048}
        mode="preview"
        previewAvailable
        copied={false}
        share={<span>share-menu</span>}
        onMode={onMode}
        onCopyPath={onCopyPath}
        onReveal={onReveal}
      />,
    );
    expect(view.getByText("notes/a.md")).toBeTruthy();
    expect(view.getByText(/2 KB/)).toBeTruthy();
    expect(view.getByText("share-menu")).toBeTruthy();
    expect(view.getByRole("tab", { name: "Preview" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(view.getByRole("tab", { name: "Raw" }));
    expect(onMode).toHaveBeenCalledWith("raw");
    fireEvent.click(view.getByTitle("Copy path"));
    expect(onCopyPath).toHaveBeenCalledTimes(1);
    fireEvent.click(view.getByTitle("Reveal in tree"));
    expect(onReveal).toHaveBeenCalledTimes(1);
    expect(view.queryByRole("link", { name: "Open in new tab" })).toBeNull();
    view.unmount();

    // An HTML file opens its sandboxed preview route in a new tab, without an opener.
    const html = render(
      <ViewerToolbar
        fileName="beacon.html"
        fullPath="voyage/beacon.html"
        mode="preview"
        previewAvailable
        copied={false}
        share={null}
        openInTab="/api/files/html?path=voyage%2Fbeacon.html"
        onMode={onMode}
        onCopyPath={onCopyPath}
        onReveal={onReveal}
      />,
    );
    const tab = html.getByRole("link", { name: "Open in new tab" });
    expect(tab.getAttribute("href")).toBe("/api/files/html?path=voyage%2Fbeacon.html");
    expect(tab.getAttribute("target")).toBe("_blank");
    expect(tab.getAttribute("rel")).toBe("noopener");
    html.unmount();

    const raw = render(
      <ViewerToolbar
        fileName="x.bin"
        fullPath="x.bin"
        mode="raw"
        previewAvailable={false}
        copied
        share={null}
        onMode={onMode}
        onCopyPath={onCopyPath}
        onReveal={onReveal}
      />,
    );
    expect(raw.queryByRole("tab")).toBeNull();
    raw.unmount();

    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(3 * 1024 * 1024)).toBe("3 MB");
    const empty = render(<ViewerEmpty />);
    expect(empty.getByText("No file open")).toBeTruthy();
    empty.unmount();
  });
});

describe("supporting answer files", () => {
  for (const [backend, name] of [
    ["pi", "show_block"],
    ["claude", "mcp__brain-ui__show_block"],
  ] as const) {
    test(`${backend} renders the echoed nonempty supporting list through RelatedFiles`, () => {
      const root = createBrainUiRoot({ storage: null });
      registerSupportingRenderers(root.renderers);
      const tool = {
        id: "supporting-files",
        name,
        input: supportingInput,
        output: JSON.stringify(supportingInput),
      };
      const Output = root.renderers.resolve(tool, backend)!.Output!;
      const view = render(
        <BrainUiProvider root={root}>
          <Output tool={tool} />
        </BrainUiProvider>,
      );
      expect(supportingInput.block.items).toHaveLength(2);
      expect(
        [...view.container.querySelectorAll('.bk-row[role="button"]')].map(
          (row) => row.textContent,
        ),
      ).toEqual([
        "knowledge/scylla.mdNames the cost in men.",
        "people/circe.mdGives the directions for the crossing.",
      ]);
      expect(view.container.textContent).not.toContain("4,812");
      root.dispose();
    });
  }
  test("static supporting lists retain both complete reasons without controls or requests", () => {
    const requested: string[] = [];
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        requested.push(String(url));
        throw new Error("unexpected request");
      },
    });
    const view = render(
      <BrainUiProvider root={root}>
        <SupportingFilesCard block={supportingInput.block} isStatic />
      </BrainUiProvider>,
    );
    expect(view.container.textContent).toContain("Gives the directions for the crossing.");
    expect(view.queryAllByRole("button")).toHaveLength(0);
    expect(requested).toEqual([]);
    root.dispose();
  });
});

describe("supporting file navigation and fallback", () => {
  test("activation opens only the supplied file in its provider root; missing files keep the existing readable error", async () => {
    const aRequests: string[] = [],
      bRequests: string[] = [];
    const root = createBrainUiRoot({
      storage: null,
      config: { backendUrl: "https://alpha.example" },
      request: async (url) => {
        aRequests.push(String(url));
        const request = new URL(String(url));
        if (
          request.pathname.endsWith("/files/content") &&
          request.searchParams.get("path") === "knowledge/scylla.md"
        )
          return Response.json({
            path: "knowledge/scylla.md",
            kind: "markdown",
            content: "# Scylla",
          });
        return Response.json({ error: "File not found" }, { status: 404 });
      },
    });
    const other = createBrainUiRoot({
      storage: null,
      config: { backendUrl: "https://beta.example" },
      request: async (url) => {
        bRequests.push(String(url));
        throw new Error("wrong root");
      },
    });
    const block = {
      kind: "files",
      items: [{ path: "knowledge/scylla.md" }, { path: "knowledge/missing.md" }],
    } as SupportingBlock;
    try {
      const view = render(
        <BrainUiProvider root={root}>
          <SupportingFilesCard block={block} />
        </BrainUiProvider>,
      );
      fireEvent.click(view.getByRole("button", { name: /knowledge\/scylla.md/ }));
      await waitFor(() =>
        expect(root.stores.file.getState().currentContent).toMatchObject({
          path: "knowledge/scylla.md",
        }),
      );
      expect(root.stores.ui.getState().filePanelOpen).toBe(true);
      expect(aRequests).toHaveLength(2);
      expect(aRequests.every((url) => new URL(url).origin === "https://alpha.example")).toBe(true);
      fireEvent.click(view.getByRole("button", { name: /knowledge\/missing.md/ }));
      await waitFor(() => expect(root.stores.file.getState().contentError).toBe("File not found."));
      expect(aRequests).toHaveLength(4);
      expect(
        aRequests
          .slice(2)
          .every((url) => new URL(url).searchParams.get("path") === "knowledge/missing.md"),
      ).toBe(true);
      expect(bRequests).toEqual([]);
      expect(view.container.textContent).not.toContain("0.98");
      expect(view.container.textContent).not.toContain("the file the question was about");
    } finally {
      root.dispose();
      other.dispose();
    }
  });

  test("unsafe supporting paths stay readable and every activation sends nothing", () => {
    const requested: string[] = [];
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        requested.push(String(url));
        throw new Error("unexpected request");
      },
    });
    const paths = [
      "../people/circe.md",
      "knowledge/../people/circe.md",
      "https://ithaca.example/scylla",
      "//ithaca.example/scylla",
      "/people/circe.md",
      "C:\\scylla.md",
      "knowledge/scylla.md?raw=1",
      "knowledge/./scylla.md",
    ];
    try {
      const block = {
        kind: "files",
        items: paths.map((path) => ({ path, reason: "Supporting claim." })),
      } as SupportingBlock;
      const view = render(
        <BrainUiProvider root={root}>
          <SupportingFilesCard block={block} />
        </BrainUiProvider>,
      );
      expect(paths).toHaveLength(8);
      expect(view.queryAllByRole("button")).toHaveLength(0);
      for (const path of paths) fireEvent.click(view.getByText(path));
      expect(requested).toEqual([]);
      expect(view.container.textContent).toContain("https://ithaca.example/scylla");
    } finally {
      root.dispose();
    }
  });

  for (const [backend, name] of [
    ["pi", "show_block"],
    ["claude", "mcp__brain-ui__show_block"],
  ] as const) {
    test(`${backend} keeps malformed supporting output readable without controls`, () => {
      const root = createBrainUiRoot({ storage: null });
      registerSupportingRenderers(root.renderers);
      try {
        const tool = {
          id: "malformed-files",
          name,
          input: {},
          output: '{"block":{"kind":"files","items":"broken"}}',
        };
        const Output = root.renderers.resolve(tool, backend)!.Output!;
        const view = render(
          <BrainUiProvider root={root}>
            <Output tool={tool} />
          </BrainUiProvider>,
        );
        expect(view.container.textContent).toContain('"items":"broken"');
        expect(view.container.querySelectorAll('.bk-row[role="button"]')).toHaveLength(0);
      } finally {
        root.dispose();
      }
    });
  }
});

describe("SearchResultCard integration", () => {
  const hit = {
    path: "knowledge/scylla.md",
    title: "Scylla crossing",
    type: "note",
    score: 0.75,
    snippet: "Row past >>>Scylla<<< and avoid >>>six heads<<<.",
  };

  test("Search panel renders real score and every highlighted segment through the kit card", async () => {
    const ui = createBrainUiRoot({
      storage: null,
      request: async () => Response.json({ results: [hit], warnings: ["FTS only"] }),
    });
    const mounted = render(
      <BrainUiProvider root={ui}>
        <SearchPanel open onClose={() => {}} />
      </BrainUiProvider>,
    );
    try {
      changeControlledInput(
        mounted.getByPlaceholderText("Search your brain...") as HTMLInputElement,
        "Scylla",
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      expect(
        [...mounted.container.querySelectorAll("mark")].map((mark) => mark.textContent),
      ).toEqual(["Scylla", "six heads"]);
      expect(mounted.getByText("0.75")).toBeTruthy();
      expect(mounted.getByText("FTS only")).toBeTruthy();
      expect(mounted.getByText("Scylla crossing")).toBeTruthy();
    } finally {
      mounted.unmount();
      ui.dispose();
    }
  });

  for (const [backend, name, output] of [
    [
      "claude",
      "mcp__brain__brain_search",
      JSON.stringify({ results: [hit], warnings: ["FTS only"] }),
    ],
    [
      "pi",
      "brain_search",
      "> FTS only\n- knowledge/scylla.md — Scylla crossing [note]\n    Row past >>>Scylla<<< and avoid >>>six heads<<<.",
    ],
  ] as const) {
    test(`${backend}: actual registered search output renders cards and opens only its provider root`, () => {
      const ui = createBrainUiRoot({ storage: null });
      const opened: string[] = [];
      ui.stores.file.setState({
        openFile: async (path) => {
          opened.push(path);
        },
      });
      registerBuiltinRenderers(ui.renderers);
      const tool = { id: "search-proof", name, input: { query: "Scylla" }, output };
      const Output = ui.renderers.resolve(tool, backend)!.Output!;
      const mounted = render(
        <BrainUiProvider root={ui}>
          <Output tool={tool} />
        </BrainUiProvider>,
      );
      try {
        expect(
          [...mounted.container.querySelectorAll("mark")].map((mark) => mark.textContent),
        ).toEqual(["Scylla", "six heads"]);
        expect(mounted.getByText("FTS only")).toBeTruthy();
        if (backend === "claude") expect(mounted.getByText("0.75")).toBeTruthy();
        else expect(mounted.queryByText("0.94")).toBeNull();
        fireEvent.click(mounted.getByTitle("knowledge/scylla.md"));
        expect(opened).toEqual(["knowledge/scylla.md"]);
        expect(ui.stores.ui.getState().filePanelOpen).toBe(true);
      } finally {
        mounted.unmount();
        ui.dispose();
      }
    });
  }
});

describe("SearchResultCard adversarial output", () => {
  function show(output: string, isError = false) {
    const ui = createBrainUiRoot({ storage: null });
    registerBuiltinRenderers(ui.renderers);
    const tool = { id: "hostile-search", name: "brain_search", input: {}, output, isError };
    const Output = ui.renderers.resolve(tool, "pi")!.Output!;
    const view = render(
      <BrainUiProvider root={ui}>
        <Output tool={tool} />
      </BrainUiProvider>,
    );
    return { ui, view };
  }
  test("unsafe results remain visible but cannot open a file", () => {
    const { ui, view } = show(
      JSON.stringify({
        results: [{ path: "../secret.md", title: "Untrusted path", snippet: "visible evidence" }],
        warnings: [],
      }),
    );
    const opened: string[] = [];
    ui.stores.file.setState({
      openFile: async (path) => {
        opened.push(path);
      },
    });
    try {
      expect(view.getByText("Untrusted path")).toBeTruthy();
      expect(view.queryByRole("button")).toBeNull();
      fireEvent.click(view.getByTitle("../secret.md"));
      expect(opened).toEqual([]);
      expect(ui.stores.ui.getState().filePanelOpen).toBe(false);
      expect(view.queryByText("0.94")).toBeNull();
    } finally {
      view.unmount();
      ui.dispose();
    }
  });
  for (const [output, isError] of [
    ["Search refused", true],
    ["old server prose", false],
    ["- knowledge/scylla.md — Scylla [note]\n… [truncated 12 bytes]", false],
  ] as const) {
    test(`fallback retains the original result: ${output}`, () => {
      const { ui, view } = show(output, isError);
      try {
        expect(view.container.querySelector("[data-search-result-card]")).toBeNull();
        expect(view.container.textContent).toContain(output);
      } finally {
        view.unmount();
        ui.dispose();
      }
    });
  }
});
