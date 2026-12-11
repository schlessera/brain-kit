import React from "react";
import { createRoot } from "react-dom/client";
import { FileViewer } from "../../src/components/files/file-viewer.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";

// The file viewer alone, opened on `?path=`: its Share menu is what the
// file-share runtime test drives.
const path = new URLSearchParams(location.search).get("path");
const root = createBrainUiRoot({ storage: null });
const mount = document.getElementById("app");
if (!mount || !path) throw new Error("File share fixture needs a path");
createRoot(mount).render(
  <BrainUiProvider root={root}>
    <main>
      <section aria-label="File viewer"><FileViewer /></section>
    </main>
  </BrainUiProvider>,
);
void root.stores.file.getState().openFile(path);
Object.assign(window, { __fileShareFixture: {
  open: (target: string) => root.stores.file.getState().openFile(target),
  loaded: (target: string) => {
    const state = root.stores.file.getState();
    return state.currentContent?.path === target && !state.contentLoading;
  },
} });
window.addEventListener("pagehide", () => root.dispose(), { once: true });
