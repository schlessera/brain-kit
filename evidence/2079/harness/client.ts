// Evidence-only client for epic #2079: the real AppShell + ChatPage, as a hosting shell composes it, with the diagrams
// pack registered by the build, as a deployment registers it.
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  AppShell,
  BrainUiProvider,
  ChatPage,
  createBrainUiRoot,
  registerContentRendererPack,
} from "@schlessera/brain-ui-react";
import { diagramsContentPack } from "@schlessera/brain-module-diagrams/ui";

registerContentRendererPack(diagramsContentPack, {
  name: "@schlessera/brain-module-diagrams",
  version: "evidence",
});
const root = createBrainUiRoot({
  storagePrefix: "odysseus-evidence",
  config: { appName: "Odysseus’s notebook", assistantName: "Brain" },
});
const mount = document.getElementById("app");
if (!mount) throw new Error("Evidence mount is missing");
createRoot(mount).render(
  createElement(BrainUiProvider, {
    root,
    children: createElement(AppShell, { children: createElement(ChatPage) }),
  }),
);
Object.assign(window, {
  __evidence: { connected: () => root.stores.connection.getState().wsStatus === "connected" },
});
