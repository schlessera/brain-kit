import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrainUiProvider } from "../../src/root-context.js";
import { browserRequest } from "../../src/lib/upload-request.js";
import { createBrainUiRoot } from "../../src/root.js";
import { BrainMarkdown } from "../../src/components/chat/brain-markdown.js";
import { FilePanel } from "../../src/components/files/file-panel.js";
import { ConnectionGate } from "../../src/components/connectivity/connection-gate.js";
import { useUIStore } from "../../src/stores/ui-store.js";
import { hasFileEntry } from "../../src/lib/file-entry-focus.js";
import { MobileTabBar } from "../../src/components/layout/mobile-tab-bar.js";
import { SideRail } from "../../src/components/layout/side-rail.js";

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "dark";
type Load = "file" | "source";
let watching: Load | undefined;
const observed = { started: 0, aborted: 0, settled: 0 };
const root = createBrainUiRoot({
  storage: null,
  async request(url, init) {
    if (!watching || (init?.method ?? "GET") !== "GET") return browserRequest(url, init);
    const target = new URL(url, location.href);
    const load = target.searchParams.has("raw") ? "source" : "file";
    if (load !== watching || !target.pathname.endsWith("/files/content") || target.searchParams.get("path") !== initial)
      return browserRequest(url, init);
    // StrictMode can dispose its first effect in the same task.
    await Promise.resolve();
    const signal = init?.signal;
    if (signal?.aborted || !watching) return browserRequest(url, init);
    watching = undefined;
    const id = ++observed.started;
    signal?.addEventListener("abort", () => { observed.aborted = id; }, { once: true });
    // Model a response already in flight that arrives despite cancellation.
    // The real store and SVG effect still own their original abort signals.
    const headers = new Headers(init?.headers);
    headers.set("X-Artifact-Load", String(id));
    const response = await browserRequest(url, { ...init, headers, signal: undefined });
    const read = load === "source" ? "text" : "json";
    const decode = response[read].bind(response);
    response[read] = async () => {
      const body = await decode();
      // The store's catch and the source effect's post-text abort check run
      // in the promise jobs following decode, before the next browser task.
      requestAnimationFrame(() => { observed.settled = id; });
      return body;
    };
    return response;
  },
});
let sourceFailures = 0;
root.stores.connection.subscribe((state, previous) => {
  if (state.lastError !== previous.lastError && state.lastError?.code === "SVG_SOURCE_SERVER_ERROR")
    sourceFailures++;
});
const initial = params.get("path") ?? ".brain/scratch/raft/overview.pdf";
let rewrite: (path: string) => void = () => {};

function Scene() {
  const [path, setPath] = useState(initial);
  rewrite = setPath;
  const open = useUIStore(s => s.filePanelOpen);
  const close = useUIStore(s => s.setFilePanelOpen);
  return <ConnectionGate><main>
    <SideRail />
    <MobileTabBar />
    <h1 data-chat-heading="" tabIndex={-1}>The voyage</h1>
    <article aria-label={params.has("replay") ? "Retained conversation" : "Conversation"}>
      <BrainMarkdown content={`The crossing at Scylla is recorded in [the raft overview](${path}).`} fileLinks />
    </article>
    <textarea data-composer="" aria-label="Message" defaultValue="Ask Penelope about the shroud." />
    <FilePanel open={open} onClose={() => close(false)} />
  </main></ConnectionGate>;
}

createRoot(document.getElementById("app")!).render(<StrictMode><BrainUiProvider root={root}><Scene /></BrainUiProvider></StrictMode>);
Object.assign(window, { __artifactFixture: {
  watch: (load: Load) => { watching = load; return observed.started + 1; },
  observed,
  sourceFailures: () => sourceFailures,
  state: () => ({ mode: root.stores.file.getState().viewMode, path: root.stores.file.getState().currentPath, kind: root.stores.file.getState().currentContent?.kind,
    failure: root.stores.file.getState().contentFailure?.kind, expired: root.stores.file.getState().contentExpired,
    loading: root.stores.file.getState().contentLoading, open: root.stores.ui.getState().filePanelOpen,
    reference: root.stores.file.getState().scratchFiles[initial] ?? null,
    auth: root.authLock.state.getState().phase, entry: hasFileEntry(root), account: root.stores.connection.getState().accountKey }),
  open: (path: string) => { root.stores.ui.getState().setFilePanelOpen(true); return root.stores.file.getState().openFile(path); },
  close: () => root.stores.ui.getState().setFilePanelOpen(false),
  rewrite: (path: string) => rewrite(path),
} });
window.addEventListener("pagehide", () => root.dispose(), { once: true });
