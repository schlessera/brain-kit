// Who owns a root's dictation, and the one store update that ends it.
// Shared by `useDictation` (Done, cancel, teardown) and the built-in ASR
// registrations (the provider ending a dictation on its own, #1189), which
// cannot import the hook without a cycle.

import type { AsrClient } from "@schlessera/brain-ui-sdk/client";
import type { BrainUiRoot } from "../root.js";
import { endedNotice, type DictationFailure } from "./dictation-failure.js";
import type { ScreenWakeLock } from "./screen-wake-lock.js";
import type { VoiceState } from "./voice-state.js";
import { joinTake } from "../stores/draft-state.js";

type VoiceStore = BrainUiRoot["stores"]["voice"];

/**
 * One dictation a `useDictation` hook started, on the root it started it
 * on, with the client capturing it once one exists.
 */
export type Capture = {
  root: object;
  sessionId: string | null;
  abort: AbortController;
  client: AsrClient | null;
  wakeLock?: ScreenWakeLock;
  failure?: DictationFailure;
  /** A failure the client reported while a Done drained it: that Done ends with a notice. */
  drainFailure?: DictationFailure;
};

/**
 * The dictation each root's voice store is showing, by the capture that
 * started it. A hook torn down while it owns its root's dictation ends it in
 * the store (#1015); one that a newer start, another hook, or a pending
 * stop() has taken over leaves it alone.
 */
export const owners = new WeakMap<object, Capture>();
/** Captures a stop() has taken over: it ends them, not a teardown. */
const drains = new WeakMap<object, Set<Capture>>();
export function stopping(capture: Capture) {
  return drains.get(capture.root)?.has(capture) ?? false;
}
export function beginDrain(capture: Capture) {
  const set = drains.get(capture.root) ?? new Set<Capture>();
  set.add(capture);
  drains.set(capture.root, set);
}

export function release(capture: Capture) {
  drains.get(capture.root)?.delete(capture);
  capture.wakeLock?.release();
  capture.wakeLock = undefined;
  if (owners.get(capture.root) === capture) owners.delete(capture.root);
}

/** The capture is still its root's dictation, or a stop() is draining it. */
export function live(capture: Capture): boolean {
  return owners.get(capture.root) === capture || stopping(capture);
}

/**
 * End the dictation in one update. With `commitToReview`, what was heard,
 * final and interim, joins any text already under review, so a prompt can be
 * built up across several takes. One update: the transcript reaches review
 * in the same change that ends the dictation, so no listener (the update
 * reload guard, #1015) sees a moment in which it is in neither.
 *
 * `draining` belongs to whoever drains; only the drainer passes
 * `{ draining: false }`. While another hook's Done is still draining into
 * the root's one transcript buffer, this leaves the buffer to that drain,
 * which hands everything in it to review once (#1223), and returns false:
 * the caller must not clear the buffer either.
 */
export function endDictation(
  voice: VoiceStore,
  commitToReview: boolean,
  also: Partial<
    Pick<VoiceState, "draining" | "dictationNotice" | "reviewText" | "providerId" | "error">
  > = {},
): boolean {
  const { finalText, partial, reviewText, draining } = voice.getState();
  if (draining && also.draining !== false) {
    voice.setState({
      connecting: false,
      micPrompt: false,
      quiet: false,
      mode: "idle",
      dictationGate: null,
    });
    return false;
  }
  const merged = [finalText, partial].filter(Boolean).join(" ").trim();
  voice.setState({
    ...also,
    connecting: false,
    micPrompt: false,
    quiet: false,
    mode: "idle",
    dictationGate: null,
    dictationTarget: null,
    finalText: "",
    partial: "",
    audioLevel: 0,
    ...(commitToReview && merged
      ? { reviewText: reviewText ? `${reviewText} ${merged}` : merged }
      : {}),
  });
  return true;
}

/** Another login: takes end, and what they heard waits in the draft they were for. */
export function parkDictation(stores: BrainUiRoot["stores"]) {
  const owner = owners.get(stores);
  const { finalText, partial, reviewText } = stores.voice.getState();
  const heard = [reviewText, finalText, partial].filter(Boolean).join(" ").trim();
  const captures = new Set(drains.get(stores));
  if (owner) captures.add(owner);
  if (!heard && !captures.size) return;
  const drafts = stores.drafts.getState();
  const sessionId = owner?.sessionId ?? stores.chat.getState().activeSessionId;
  if (heard && sessionId !== null) drafts.recoverTake(sessionId, heard);
  else if (heard) {
    const written = drafts.drafts[drafts.fresh]?.text ?? "";
    drafts.edit(drafts.fresh, null, { text: joinTake(written, heard) });
  }
  for (const capture of captures) release(capture);
  discardTake(stores);
  stopTakes(captures);
}

/** Invalidate every matching take before stopping a client. Even a synchronous
 * close or a Done from a hook that unmounted must not publish the old buffer.
 * While the deletion is unanswered, what was heard waits in the chat's draft. */
export function retireDictation(stores: BrainUiRoot["stores"], key: string, confirmed: boolean) {
  const owner = owners.get(stores);
  const captures = new Set(drains.get(stores));
  if (owner) captures.add(owner);
  const active = stores.chat.getState().activeSessionId === key;
  for (const capture of captures) {
    if (capture.sessionId === key || (active && capture.sessionId === null)) release(capture);
    else captures.delete(capture);
  }
  if (owner ? captures.has(owner) : active || captures.size > 0) {
    const { finalText, partial, reviewText } = stores.voice.getState();
    if (!confirmed)
      stores.drafts
        .getState()
        .recoverTake(key, [reviewText, finalText, partial].filter(Boolean).join(" ").trim());
    discardTake(stores);
  } else if (captures.size && !drains.get(stores)?.size) {
    stores.voice.getState().setDraining(false);
  }
  stopTakes(captures);
}

/** Ends what the voice store shows, words and all. */
const discardTake = (stores: BrainUiRoot["stores"]) =>
  endDictation(stores.voice, false, {
    draining: false,
    reviewText: "",
    dictationNotice: null,
    providerId: null,
    error: null,
  });

function stopTakes(captures: Iterable<Capture>) {
  for (const capture of captures) {
    capture.abort.abort();
    try {
      capture.client?.stop();
    } catch {
      // A broken provider cannot veto the rest of the retirement.
    }
  }
}

/**
 * The provider ended `client`'s capture on its own: its socket closed or
 * the recognizer stopped without a stop() (#1189). What was heard goes to
 * review, as Done would hand it. A client whose dictation a stop(), a
 * teardown or a newer start has already taken over ends nothing.
 */
export function providerEnded(stores: BrainUiRoot["stores"], client: AsrClient): void {
  const capture = owners.get(stores);
  if (!capture || capture.client !== client || stopping(capture)) return;
  release(capture);
  const { finalText, partial } = stores.voice.getState();
  endDictation(
    stores.voice,
    true,
    capture.failure
      ? {
          dictationNotice: endedNotice(
            capture.failure,
            [finalText, partial].filter(Boolean).join(" "),
          ),
        }
      : {},
  );
}
