import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { BrainUiProvider, ChatPage, createBrainUiRoot } from "../../src/index.ts";

// The public chat page on one origin, its host on another (`backendUrl`).
const root = createBrainUiRoot({
  storagePrefix: "odysseus-split-origin",
  config: {
    appName: "Odysseus’s notebook",
    assistantName: "Brain",
    backendUrl: new URL(location.href).searchParams.get("host")!,
  },
});
createRoot(document.getElementById("app")!).render(
  createElement(BrainUiProvider, { root, children: createElement(ChatPage) }),
);
Object.assign(window, {
  splitOrigin: {
    status: () => root.stores.connection.getState().wsStatus,
    capable: () => root.stores.deletions.getState().principal !== null,
  },
});
window.addEventListener("pagehide", () => root.dispose(), { once: true });
