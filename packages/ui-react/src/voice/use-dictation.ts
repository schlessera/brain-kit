import { useBrainUiRoot } from "../root-context.js";
import { registerAsrClients } from "./asr-clients.js";
import { SILENCE_STOP_MS, useDictationCore } from "./use-dictation-core.js";

export { SILENCE_STOP_MS };

export function useDictation() {
  const root = useBrainUiRoot();
  // start() may resolve a client before this hook's effects have run.
  registerAsrClients(root);
  return useDictationCore(false);
}
