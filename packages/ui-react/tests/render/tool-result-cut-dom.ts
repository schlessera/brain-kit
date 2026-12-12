// happy-dom registration for the cut tool result render tests; a sibling of
// `dom.ts` for the reason `ask-user-dom.ts` states: that module's body runs
// once per process, so each render test file registers its own DOM and
// unregisters it in `afterAll`. Import it FIRST, before any component module.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { enterActEnvironment, restoreActEnvironment } from "../act-environment.js";

export function registerToolResultCutDom(): void {
  if (!GlobalRegistrator.isRegistered) {
    // A real origin, as the app runs on one.
    GlobalRegistrator.register({ url: "http://localhost/" });
  }
  enterActEnvironment();
}

registerToolResultCutDom();

export async function unregisterToolResultCutDom(): Promise<void> {
  try {
    if (GlobalRegistrator.isRegistered) {
      await GlobalRegistrator.unregister();
    }
  } finally {
    restoreActEnvironment();
  }
}
