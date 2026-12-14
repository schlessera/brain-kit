// A file whose extension a content renderer claims opens in Preview and offers
// the renderer file share set, whatever pack claims it (#6191). Built-in
// Mermaid and a module pack go through the same registry lookup; no path is
// special-cased by name.
import { afterEach, expect, test } from "bun:test";
import {
  defaultContentRendererRegistry,
  type ContentRendererPack,
} from "@schlessera/brain-ui-sdk/client";
import type { FileContentResponse } from "@schlessera/brain-ui-sdk/protocol";

import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import { buildFileShareOptions } from "../src/components/files/file-viewer.js";

const roots: BrainUiRoot[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) root.dispose();
  defaultContentRendererRegistry.reset();
});

const voyage = "title: Voyage home\ntype: flowchart\nnodes: [Troy, Ithaca]\n";
const staticCalls: { source: string; theme: string; path?: string }[] = [];
const VOYAGE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 120" width="320" height="120"><title>Voyage home</title></svg>';

/** A module pack shaped like the diagrams module's: it claims a compound extension. */
const voyagePack: ContentRendererPack = {
  renderers: [
    {
      languages: ["diagram"],
      extensions: [".diagram.yaml"],
      needsBrowser: false,
      Component: () => null,
      async toStatic(source, options) {
        staticCalls.push({ source, ...options });
        return VOYAGE_SVG;
      },
    },
  ],
};

function text(path: string, content: string): FileContentResponse {
  return { path, kind: "text", content, size: content.length, mtime: 0 };
}

function rootServing(files: Record<string, string>, renders: string[] = []) {
  const root = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const parsed = new URL(url, "http://localhost");
      const path = parsed.searchParams.get("path") ?? "";
      if (parsed.pathname.endsWith("/render")) {
        renders.push(String(init?.body ?? ""));
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          headers: { "Content-Type": "image/png" },
        });
      }
      if (parsed.pathname.endsWith("/files/resolve")) return Response.json({ path, ancestors: [] });
      if (parsed.pathname.endsWith("/files/content") && path in files)
        return Response.json(text(path, files[path]!));
      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });
  roots.push(root);
  return root;
}

async function openedMode(root: BrainUiRoot, path: string) {
  root.stores.file.setState({ viewMode: "preview" });
  await root.stores.file.getState().openFile(path);
  expect(root.stores.file.getState().contentError, `OPENED ${path}`).toBeNull();
  return root.stores.file.getState().viewMode;
}

test("a module-rendered file opens in Preview, as a Mermaid file does", async () => {
  defaultContentRendererRegistry.register(voyagePack);
  const root = rootServing({
    "voyages/ithaca.diagram.yaml": voyage,
    "voyages/route.mmd": "flowchart LR\n  Troy --> Ithaca\n",
    "voyages/crew.yaml": "crew: [Eurylochus, Polites]\n",
  });

  expect(await openedMode(root, "voyages/route.mmd"), "MERMAID_FILE_OPENS_IN_PREVIEW").toBe(
    "preview",
  );
  expect(
    await openedMode(root, "voyages/ithaca.diagram.yaml"),
    "MODULE_RENDERED_FILE_OPENS_IN_PREVIEW",
  ).toBe("preview");
  // Coming from Raw, a fresh open of a rendered file still defaults to Preview.
  root.stores.file.setState({ viewMode: "raw" });
  await root.stores.file.getState().openFile("voyages/ithaca.diagram.yaml");
  expect(root.stores.file.getState().viewMode).toBe("preview");
  // A plain YAML file has no renderer and stays raw.
  expect(await openedMode(root, "voyages/crew.yaml"), "UNRENDERED_TEXT_OPENS_RAW").toBe("raw");
});

test("a server-declared renderer extension opens in Preview before its pack is bundled", async () => {
  const root = rootServing({ "voyages/ithaca.diagram.yaml": voyage });
  root.stores.contentRenderers.setState({
    declarations: [
      {
        module: "diagrams",
        version: null,
        name: "diagram",
        fences: ["diagram"],
        extensions: [".diagram.yaml"],
      },
    ],
  });
  expect(
    await openedMode(root, "voyages/ithaca.diagram.yaml"),
    "DECLARED_EXTENSION_OPENS_IN_PREVIEW",
  ).toBe("preview");
});

test("a module-rendered file offers the same file share set as a Mermaid file", () => {
  defaultContentRendererRegistry.register(voyagePack);
  const root = rootServing({});
  const ids = (path: string, source: string) =>
    buildFileShareOptions(root, text(path, source), path.split("/").pop()!, false).map(
      (option) => option.id,
    );
  const mermaid = ids("voyages/route.mmd", "flowchart LR\n  Troy --> Ithaca\n");
  expect(mermaid, "MERMAID_FILE_KEEPS_DIAGRAM_SHARE_SET").toEqual([
    "image",
    "pdf",
    "svg",
    "source",
    "source-file",
  ]);
  expect(ids("voyages/ithaca.diagram.yaml", voyage), "MODULE_FILE_OFFERS_SHARE_SET").toEqual(
    mermaid,
  );
  expect(ids("voyages/crew.yaml", "crew: []\n"), "UNRENDERED_TEXT_HAS_NO_SHARE").toEqual([]);
});

test("a module-rendered file's image share renders its pack's static entry in the print theme", async () => {
  defaultContentRendererRegistry.register(voyagePack);
  staticCalls.length = 0;
  const renders: string[] = [];
  const root = rootServing({}, renders);
  const options = buildFileShareOptions(
    root,
    text("voyages/ithaca.diagram.yaml", voyage),
    "ithaca.diagram.yaml",
    false,
  );
  // Every export that awaits a render is prepared first and shared on a live
  // activation (#5861), so a slow render cannot cost the tap its share sheet.
  for (const id of ["image", "pdf", "svg"]) {
    const option = options.find((candidate) => candidate.id === id)!;
    expect("prepare" in option && !("run" in option), `RENDERED_EXPORT_IS_PREPARED ${id}`).toBe(
      true,
    );
  }
  const image = options.find((option) => option.id === "image")!;
  if (!("prepare" in image)) throw Error("image share is not prepared");
  const prepared = await image.prepare({
    signal: new AbortController().signal,
    onProgress: () => undefined,
  });
  expect(prepared.file.name).toBe("ithaca.png");
  expect(prepared.file.type).toBe("image/png");
  expect(staticCalls, "SHARE_USES_PACK_STATIC_ENTRY").toEqual([
    { source: voyage, theme: "print", path: "voyages/ithaca.diagram.yaml" },
  ]);
  expect(renders).toHaveLength(1);
  const body = JSON.parse(renders[0]!) as { content: string; format: string };
  expect(body.format).toBe("png");
  expect(body.content).toContain("<title>Voyage home</title>");

  const file = options.find((option) => option.id === "source-file")!;
  expect(file.hint, "SOURCE_FILE_NAMES_ITS_EXTENSION").toBe("Original .diagram.yaml source");
});
