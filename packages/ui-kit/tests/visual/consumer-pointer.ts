/**
 * What the kit's rail and keyboard-hints projects take from ui-react. They run
 * ui-react's `.pointer.tsx` specs beside the kit's own, under the same three
 * emulated pointers, so they need that package's Node-side commands.
 */
export { keyboardHintsLive } from "../../../ui-react/tests/browser/keyboard-hints-live-command.ts";
export { fakeMicrophoneFile } from "../../../ui-react/tests/browser/offline/fake-microphone-file.ts";
