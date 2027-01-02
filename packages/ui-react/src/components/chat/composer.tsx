import { noteTurnSend } from "../../ws-client/turn-clock.js";
import { useStore } from "zustand";
import { ConversationField } from "../voice/conversation-field.js";
import { Button, Callout, InlineToast, photoCount, VoiceNotice } from "@schlessera/brain-ui-kit";
import { lostNote } from "@schlessera/brain-ui-kit/internal";
import { useBrainUiRoot, useRootStore } from "../../root-context.js";
import {
  memo,
  useMemo,
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  useReducer,
  useCallback,
  useSyncExternalStore,
  type Ref,
  type RefObject,
} from "react";
import { resolveThinkingLevel } from "@schlessera/brain-ui-sdk/internal/client";
import {
  SHARE_MAX_FILES,
  SHARE_MAX_TOTAL_BYTES,
  type ClientMessage,
  type ThinkingLevel,
} from "@schlessera/brain-ui-sdk/protocol";
import { useChatStore, activeChat, hostFinishing, restorationOf } from "../../stores/chat-store.js";
import { useConnectionStore } from "../../stores/connection-store.js";
import { deriveConnectionIssue } from "../../lib/connection-issue.js";
import { useFollowUpStore } from "../../stores/follow-up-store.js";
import { useProviderStore } from "../../stores/provider-store.js";
import {
  fileToAttachment,
  validateAttachments,
  type PendingAttachment,
} from "../../lib/image-attachments.js";
import { watchShareChanges } from "../../lib/share-changes.js";
import { getShareStore } from "@schlessera/brain-ui-sdk/share-target";
import { useShareStore } from "../../stores/share-store.js";
import { accountPartition } from "../../lib/local-partitions-types.js";

const LazyShareIntake = eagerLazyChunk(() =>
  import("./share-card.js").then((m) => ({ default: m.ShareIntake })),
);

function hasShareLaunchSignal(): boolean {
  if (typeof window === "undefined") return false;
  const search = window.location.search;
  if (search.includes("share=") || search.includes("share_error=")) return true;
  try {
    const raw = localStorage.getItem("brain-share-claims");
    if (!raw) return false;
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.some((v) => typeof v === "string");
  } catch {
    return false;
  }
}

/**
 * Signal-driven gate for `ShareIntake`: only loads the share review card and
 * intake hook when a share launch parameter, stored claim, queued share,
 * service-worker IndexedDB stash item, or account-partition review record
 * exists. Use the same announcements and visible safety pass as the mounted
 * intake so idle tabs need neither the review chunk nor a hot stash poll.
 */
function ShareIntakeGate() {
  const root = useBrainUiRoot();
  const active = useShareStore((s) => s.queue.length > 0 || s.error !== null);
  const account = useConnectionStore((s) => s.accountKey);
  const [needed, setNeeded] = useState(() => active || hasShareLaunchSignal());
  const ready = needed || active;
  useEffect(() => {
    if (ready) return;
    if (hasShareLaunchSignal()) {
      const id = setTimeout(() => setNeeded(true), 0);
      return () => clearTimeout(id);
    }
    if (!account) return;
    const partitions = root.partitions;
    const controller = new AbortController();
    watchShareChanges(account, controller.signal, async () => {
      if (hasShareLaunchSignal()) {
        setNeeded(true);
        return;
      }
      const partitionCheck = partitions
        ? partitions
            .open(accountPartition(account))
            .list("share:review:")
            .then(
              (rows) => rows.length > 0,
              () => false,
            )
        : Promise.resolve(false);
      const stashCheck =
        typeof indexedDB !== "undefined"
          ? getShareStore()
              .list()
              .then(
                (items) => items.length > 0,
                () => false,
              )
          : Promise.resolve(false);
      const [hasReview, hasStash] = await Promise.all([partitionCheck, stashCheck]);
      if (!controller.signal.aborted && (hasReview || hasStash)) setNeeded(true);
    });
    return () => controller.abort();
  }, [ready, account, root]);
  const wsOnline = useConnectionStore((s) => s.wsStatus === "connected");
  if (!ready) return null;
  return (
    <LazyChunkBoundary
      label="share-intake"
      message="Couldn’t load shared items for review. Nothing was sent — retry when back online."
      resetKeys={[wsOnline]}
    >
      <LazyShareIntake />
    </LazyChunkBoundary>
  );
}
import { exactCommand, matchCommandEntries } from "./command-registry.js";
import { ComposerView } from "./composer-view.js";
import { ComposerMic } from "./composer-mic.js";
import {
  DictationCapture,
  DictationNotices,
  useDictationCapturing,
} from "../voice/dictation-field.js";
import { useDictationCore } from "../../voice/use-dictation-core.js";
import {
  dictationTarget,
  loadDiscovery,
  providerShortLabel,
} from "../../voice/dictation-providers.js";
import { eagerLazyChunk } from "../../lib/lazy-chunk.js";
import { LazyChunkBoundary } from "../layout/lazy-chunk-boundary.js";
import { ConversationUnassigned } from "../voice/conversation-unassigned.js";
import { LocalRecordingSheet } from "../voice/local-recording-sheet.js";
import { CommandPalette } from "./command-palette.js";
import { useLocalCapture, useLocalCaptureSupport } from "../../voice/use-local-capture.js";
import { useVoiceStore } from "../../voice/voice-store.js";
import {
  cameraOffered,
  detectClientEnvironment,
  primeCameraAccess,
} from "../../lib/client-environment.js";
import { useFinePointer } from "../../hooks/use-fine-pointer.js";
import { useChatCommands } from "./use-chat-commands.js";
import { MAX_ANSWER_CHARS } from "@schlessera/brain-ui-sdk/internal/client";
import { takeComposerTextAsAnswer } from "./ask-user-typed.js";
import { trackPending, trackReady } from "../../lib/track-uploads.js";
import { holdAnswerDraft } from "../../lib/answer-draft.js";
import { trackKey, tracksFor } from "../../lib/draft-tracks.js";
import { filesFor } from "../../lib/draft-files.js";
import {
  cancelOpening,
  holdSend,
  photoSetOf,
  photosFor,
  photosHold,
  showPhotos,
  subscribePhotos,
  takePhotos,
  type PhotoSummary,
} from "../../lib/draft-photos.js";
import {
  createOutgoing,
  draftHold,
  queuedHold,
  type SendChoices,
} from "../../lib/composer-send.js";
import { lostPhotos, takeLostPhotos } from "../../lib/local-work.js";
import {
  ensureFrame,
  frameOf,
  framesFor,
  isFramedImage,
  placeFrames,
  subscribeFrames,
} from "../../lib/image-frames.js";
import { queuedPending } from "../../lib/attachment-queue.js";
import { sendHold } from "../../lib/send-hold.js";
import {
  bindableFiles,
  draftFiles as draftFilesOf,
  draftSnapshots,
  joinTake,
  type DraftFile,
} from "../../stores/draft-state.js";
import { insertSuggestion } from "../../lib/answer-suggestions.js";
import { HANDOFF_ENTRY_LABEL, useHandoffEntry } from "../../hooks/use-handoff-entry.js";
import { DraftIndicator } from "./draft-indicator.js";
import { focusOldestSnapshot } from "./outgoing-snapshots.js";
import { WorkerHostNotice } from "./worker-host-notice.js";
import {
  useCodeChanges,
  withCodeChanges,
  type ChatCodeState,
} from "../../hooks/use-code-changes.js";
import { useSessionProfile } from "../../hooks/use-session-profile.js";
import { useChatProfileSlot } from "./chat-policy-state.js";
import { useLocalWorkStatus, useWorkRestore } from "../../hooks/use-local-work.js";

const EMPTY_QUEUED_FILES: readonly never[] = [];
const EMPTY_FRAME_PLACEMENT = new Map<
  string,
  ReturnType<typeof placeFrames> extends Map<string, infer V> ? V : never
>();

function deepEqualFacts(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqualFacts(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const aKeys = Object.keys(a as Record<string, unknown>);
  const bKeys = Object.keys(b as Record<string, unknown>);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i]!;
    if (
      !Object.hasOwn(b as Record<string, unknown>, k) ||
      !deepEqualFacts((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])
    )
      return false;
  }
  return true;
}

/** The hint when the work context could not be written to this device (#1014). */
const LOCAL_SAVE_FAILED = "Couldn't save your draft on this device.";
/** Open other version opened a version that has no live chat (#4567). */
const UNATTACHED_HINT = "Other version · not in a chat yet";

const LazyRecordingsTray = eagerLazyChunk(() =>
  import("../voice/recordings-tray.js").then((m) => ({ default: m.RecordingsTray })),
);

// Capture mode: the camera, the processing and the uploads of photos (#6585).
const LazyDraftPhotos = eagerLazyChunk(() =>
  import("./draft-photos.js").then((m) => ({ default: m.DraftPhotos })),
);

/** The photos of the message in `draftId`. Taking one re-renders the composer only when its answer changes. */
function usePhotos(draftId: string): PhotoSummary | undefined {
  const root = useBrainUiRoot();
  const read = () => photosFor(root, draftId)?.summary;
  const photos = useSyncExternalStore(
    useCallback((changed) => subscribePhotos(root, changed), [root]),
    read,
    read,
  );
  const key = photos?.key;
  // Once its code is loaded, `DraftPhotos` stops the camera. Until then a tap on Camera waits here.
  useEffect(() => {
    if (key === undefined) return;
    const left = () => void cancelOpening(root, key);
    const hidden = () => {
      if (document.visibilityState === "hidden") left();
    };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", left);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", left);
      left();
    };
  }, [root, key]);
  return photos;
}

function ConversationUnassignedGate({ onReview }: { onReview: () => void }) {
  const root = useBrainUiRoot();
  const active = useStore(
    root.connection.conversation.state,
    (s) => s.unassigned.length > 0 || s.unassignedWork,
  );
  if (!active) return null;
  return <ConversationUnassigned onReview={onReview} />;
}

function RecordingsTrayGate({
  composerRef,
  onAccepted,
}: {
  composerRef: RefObject<HTMLDivElement | null>;
  onAccepted: () => void;
}) {
  const root = useBrainUiRoot();
  const wsOnline = useConnectionStore((s) => s.wsStatus === "connected");
  if (!root.recordings) return null;
  return (
    <LazyChunkBoundary
      label="recordings-tray"
      message="Couldn’t load saved recordings. Retry when back online."
      resetKeys={[wsOnline]}
    >
      <LazyRecordingsTray composerRef={composerRef} onAccepted={onAccepted} />
    </LazyChunkBoundary>
  );
}

/**
 * The composer — everything below the transcript: draft text, attachments,
 * voice review, provider picker, send/cancel.
 *
 * It is its own component for one reason: it owns the draft, and the draft
 * changes on every keystroke. While this lived inside ChatPage, a character
 * typed re-rendered the entire transcript, so typing cost grew with the length
 * of the conversation. Keeping the state here bounds a keystroke to this
 * subtree. Nothing above it re-renders, whatever the transcript holds.
 *
 * The corollary is a rule for future edits: transcript-scale state does not
 * belong in this file, and draft state does not belong above it.
 *
 * This is the container (S7): every store read, the provider choice and the
 * voice review live here; `ComposerView` draws the field.
 *
 * **The draft is the session's, not the composer's (D52 §5, #951).** Text
 * and images live in the root's draft store under the view's draft id: the
 * session's own, or the new-chat view's fresh one. Switching sessions,
 * destinations and panels, and remounting this component, restore it by
 * that id; nothing typed here can appear in another session. The store is
 * not the transcript's, so a keystroke still re-renders only this subtree.
 * A send is a snapshot the store keeps apart from the draft: the field
 * empties at once, and only the host's answer for that request settles it.
 */
type DraftEffort = { key: string | null; level?: ThinkingLevel; requested?: ThinkingLevel };
/** The effort choice a send carried, consumed only once the host accepts it. */
type PendingSend = { requestId: string; key: string | null; effort: DraftEffort };

const NO_ATTACHMENTS: PendingAttachment[] = [];
const NO_FILES: DraftFile[] = [];

/** The reload notice (rev 5 §1): a fact about the binding, never about what the host stored. */
function uploadNoticeCopy(names: readonly string[]): string {
  if (names.length === 1)
    return `${names[0]} was still uploading when the page closed. It isn't attached. Choose it again to attach it.`;
  const list = `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `${list} were still uploading when the page closed. They aren't attached. Choose them again to attach them.`;
}

/**
 * What the chat page may ask of the composer without reaching into its DOM:
 * a press of Chat puts the caret at the end of the draft (D52 N3).
 */
export interface ComposerHandle {
  /** Focuses the field with the caret at the end; false when it cannot take focus. */
  focusEnd: () => boolean;
}

/** The mic control: the kit's own mic, or the caller-supplied mic inside the kit's mic slot. */
const MIC = '[data-composer-mic]:is([role="button"], button), [data-composer-mic] [data-voice-mic]';

/** The button that opens the attach menu. */
const ATTACH = '[role="button"][aria-label^="Attach"]';

/**
 * Memoized: its parent re-renders with the transcript, and its own props are
 * stable (#4750), so a frame reaches it only through what it selects.
 */
export const Composer = memo(function Composer({
  send,
  handle,
  onSendIntent,
}: {
  send: (msg: ClientMessage) => void | boolean;
  handle?: Ref<ComposerHandle>;
  onSendIntent?: () => void;
}) {
  const root = useBrainUiRoot();
  // Two flags of the live-conversation store, never the whole store: its
  // fragments and outputs change continuously during a conversation (#4750).
  const conversationAvailable = useStore(root.connection.conversation.state, (s) => s.available);
  const conversationActive = useStore(root.connection.conversation.state, (s) => s.active);
  const finePointer = useFinePointer();
  const sessionId = useChatStore((s) => s.activeSessionId);
  // The selected session's history has not arrived (#1328): the draft stays
  // editable, and nothing is sent into a conversation the reader cannot see.
  const restorePhase = useChatStore((s) => restorationOf(s)?.phase ?? null);
  // The draft this view shows (D52 §5): its session's, or the new chat's.
  // Subscribe only to coarse/structural draft facts here so ordinary typing
  // re-renders the isolated text input instead of the entire composer tree.
  const draftId = useRootStore("drafts", (s) => s.idFor(sessionId));
  const hasText = useRootStore("drafts", (s) => Boolean((s.drafts[draftId]?.text ?? "").trim()));
  const slashFilter = useRootStore("drafts", (s) => {
    const text = s.drafts[draftId]?.text ?? "";
    return text.startsWith("/") ? text.slice(1) : null;
  });
  const attachments = useRootStore(
    "drafts",
    (s) => s.drafts[draftId]?.attachments ?? NO_ATTACHMENTS,
  );
  const draftFiles = useRootStore("drafts", (s) => s.drafts[draftId]?.files ?? NO_FILES);
  // The draft's content is the revision the host acknowledged, file bindings included.
  const draftClean = useRootStore("drafts", (s) => {
    const d = s.drafts[draftId];
    return !!d && d.host !== null && d.host.edit === d.edit && d.conflict === null;
  });
  const draftFailure = useRootStore("drafts", (s) => s.drafts[draftId]?.failure ?? null);
  const readInput = () => root.stores.drafts.getState().drafts[draftId]?.text ?? "";
  // Typing while a Send's snapshot is unacknowledged goes into the draft as
  // always (#4567): a refusal gives the snapshot's text back ahead of it, on
  // its own line (`snapshotsRefused`), so nothing typed is ever dropped.
  /** Write the view's draft. */
  const setInput = (text: string) => {
    root.stores.drafts.getState().edit(draftId, sessionId, { text });
  };
  // Open other version landed on a version with no live chat (#4567): it is open on its own, and says so.
  const unattachedVersion = useRootStore(
    "drafts",
    (s) =>
      sessionId === null &&
      s.versionSwitch?.outcome === "unattached" &&
      s.versionSwitch.draftId === draftId,
  );
  // The work context kept on this device (#1014): where the caret was goes
  // into each snapshot, and a restore after reload puts it back once the
  // restored text is in the field.
  const localSaveFailed = useLocalWorkStatus((s) => s.failed);
  const restoreSelection = useWorkRestore((s) => s.selection);
  const restoreFocus = useWorkRestore((s) => s.focusId);
  // Files that were still uploading when the page closed (#3155, rev 5 §1).
  // A session's view matches by its session too: its draft id may be new after the reload.
  const closedUploadsFor = (u: { draftId: string; sessionId: string | null }) =>
    u.draftId === draftId || (sessionId !== null && u.sessionId === sessionId);
  const closedUploads = useWorkRestore((s) => s.uploads?.find(closedUploadsFor)?.names ?? null);
  const closedPhotos = useWorkRestore((s) => lostPhotos(s.photos, draftId, sessionId));
  useEffect(
    () =>
      root.localWork?.register(() => {
        const field = frameRef.current?.querySelector("textarea");
        return field
          ? { selectionStart: field.selectionStart, selectionEnd: field.selectionEnd }
          : {};
      }),
    [root],
  );
  const restoreSelectionText = useRootStore("drafts", (s) =>
    restoreSelection && restoreSelection.draftId === draftId
      ? (s.drafts[draftId]?.text ?? "")
      : null,
  );
  const validating = useRootStore("deletions", (s) => !!sessionId && s.validating.has(sessionId));
  // Capture before the browser blurs the inert subtree. Restore only in
  // this same view, and only if focus has not moved to another control.
  const heldFocus = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    heldFocus.current = null;
    if (!sessionId) return;
    return root.stores.deletions.subscribe((s, prev) => {
      if (s.validating.has(sessionId) && !prev.validating.has(sessionId)) {
        const field = frameRef.current?.querySelector("textarea");
        if (field && field === document.activeElement) heldFocus.current = field;
      }
    });
  }, [root, sessionId, draftId]);
  useLayoutEffect(() => {
    if (validating) return;
    const field = heldFocus.current;
    heldFocus.current = null;
    if (field?.isConnected && document.activeElement === document.body)
      field.focus({ preventScroll: true });
  }, [validating]);
  useLayoutEffect(() => {
    const work = root.localWork;
    if (
      !work ||
      validating ||
      !restoreSelection ||
      restoreSelection.draftId !== draftId ||
      restoreSelectionText === null
    )
      return;
    const field = frameRef.current?.querySelector("textarea");
    if (!field || field.value !== restoreSelectionText) return;
    const { start, end } = restoreSelection;
    if (end <= restoreSelectionText.length && start <= end) {
      if (restoreFocus === "composer" && document.activeElement === document.body)
        field.focus({ preventScroll: true });
      field.setSelectionRange(start, end);
    }
    work.restore.setState({
      selection: null,
      ...(restoreFocus === "composer" ? { focusId: null } : {}),
    });
  }, [root, validating, restoreSelection, restoreFocus, draftId, restoreSelectionText]);
  // Prompt recall is local to this draft and this login. The same
  // composer can remain mounted when either of them changes.
  const loginEpoch = useRootStore("deletions", (s) => s.loginEpoch);
  const lastPrompt = useRef<{ text: string; draftId: string } | null>(null);
  useLayoutEffect(() => {
    lastPrompt.current = null;
  }, [root, sessionId, loginEpoch]);
  function remember(text: string) {
    if (text)
      lastPrompt.current = { text, draftId: root.stores.drafts.getState().idFor(sessionId) };
  }
  const [effort, setEffort] = useState<DraftEffort>({ key: null });
  const [pendingSend, setPendingSend] = useState<PendingSend | null>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  /** The kit owns the textarea; the frame finds it when a recall or a voice edit needs focus. */
  const focusField = () => frameRef.current?.querySelector("textarea")?.focus();
  useImperativeHandle(
    handle,
    () => ({
      focusEnd: () => {
        const field = frameRef.current?.querySelector("textarea");
        if (!field || field.disabled || field.getClientRects().length === 0) return false;
        field.focus({ preventScroll: true });
        if (document.activeElement !== field) return false;
        field.setSelectionRange(field.value.length, field.value.length);
        return true;
      },
    }),
    [],
  );

  // Image attachments live in the draft; the store owns their preview URLs.
  // Async add/merge logic reads the draft's current set from the store, for
  // the draft that started it, so a session switch mid-decode cannot carry
  // an image into another session.
  const attachmentsOf = (id: string) => {
    const store = root.stores.drafts.getState();
    return store.drafts[store.resolveId(id)]?.attachments ?? NO_ATTACHMENTS;
  };
  const setAttachmentsOf = (id: string, owner: string | null, next: PendingAttachment[]) =>
    root.stores.drafts.getState().edit(id, owner, { attachments: next });
  const [attachErrors, setAttachErrors] = useState<string[]>([]);
  const libraryInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const trackInputRef = useRef<HTMLInputElement>(null);
  const [, updateTrackView] = useReducer((n: number) => n + 1, 0);
  // A new chat's tracks follow its draft through rotations, by its first id.
  const trackOwner = useRootStore("drafts", (s) => s.originOf(draftId));
  const trackEntry = tracksFor(root, trackKey(sessionId, trackOwner));
  const trackUploads = trackEntry.uploads;
  useEffect(() => {
    trackEntry.listeners.add(updateTrackView);
    return () => {
      trackEntry.listeners.delete(updateTrackView);
    };
  }, [trackEntry]);
  const tracks = trackUploads.files;
  // Composer originals (#3155): offered only when the host keeps them.
  const fileLimits = useRootStore("drafts", (s) => s.fileLimits);
  const filesOn = fileLimits !== null;
  // Many photos in a row (#6585): one photo set, which the host has to know.
  const photosOn = fileLimits?.maxPhotoSetBytes !== undefined;
  const photos = usePhotos(draftId);
  const photoSet = useMemo(() => photoSetOf({ draftId, files: draftFiles }), [draftId, draftFiles]);
  const photosTaken = photos?.count || photoSet?.photoSet?.count || 0;
  useEffect(() => {
    if (photosOn && photoSet) showPhotos(root, draftId, sessionId);
  }, [root, photosOn, photoSet, draftId, sessionId]);
  const [captureOffered, setCaptureOffered] = useState(cameraOffered);
  /** Each tap on Camera loads its code again if that failed. */
  const [cameraTaps, setCameraTaps] = useState(0);
  /** The photos whose camera waited when its code failed: Retry opens it, the connection's return does not. */
  const cameraFailed = useRef<number>(undefined);
  // A photo set is sent from the host's snapshot of its message, which can't hold an
  // older draft's inline images or staged tracks. One picture goes with them.
  const photosFit = photosOn && attachments.length === 0 && tracks.length === 0;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [, updateFileView] = useReducer((n: number) => n + 1, 0);
  const fileEntry = filesFor(root, trackKey(sessionId, trackOwner), sessionId);
  const fileQueue = fileEntry.queue;
  useEffect(() => {
    fileEntry.listeners.add(updateFileView);
    return () => {
      fileEntry.listeners.delete(updateFileView);
    };
  }, [fileEntry]);
  // A held snapshot's uploads are that message's (#3155): the composer neither shows nor waits for them.
  const queuedFiles = useMemo(
    () =>
      fileQueue.files.length === 0
        ? (EMPTY_QUEUED_FILES as typeof fileQueue.files)
        : fileQueue.files.filter((item) => !item.snapshotId),
    [fileQueue.files],
  );
  // The host keeps outgoing snapshots: Send is one durable snapshot (rev 5 §2).
  const snapshotsOn = useRootStore("drafts", (s) => s.snapshotsOn);
  const outgoingFull = useRootStore("drafts", (s) =>
    s.outgoingFull !== null &&
    (s.outgoingFull.draftId === draftId ||
      (sessionId !== null && s.outgoingFull.sessionId === sessionId))
      ? s.outgoingFull
      : null,
  );
  // Terminal transitions only, once each (§8.4): progress is never announced.
  const [fileAnnouncement, setFileAnnouncement] = useState("");
  const lastFileStates = useRef(new Map<string, string>());
  const lastStoredIds = useRef<Set<string> | null>(null);
  useEffect(() => {
    const before = lastFileStates.current;
    for (const item of queuedFiles) {
      if (before.get(item.id) === item.state) continue;
      if (item.state === "failed" || item.state === "refused")
        setFileAnnouncement(`${item.name}: ${item.status ?? "upload failed"}.`);
    }
    lastFileStates.current = new Map(queuedFiles.map((item) => [item.id, item.state] as const));
  }, [queuedFiles]);
  useEffect(() => {
    lastStoredIds.current = null;
    setFileAnnouncement("");
  }, [draftId]);
  useEffect(() => {
    const ids = new Set(draftFiles.map((f) => f.file.fileId));
    // The first look at a draft (a switch, a restore) announces nothing.
    const before = lastStoredIds.current;
    lastStoredIds.current = ids;
    if (!before) return;
    // A photo set's item tells of its photos itself.
    const added = draftFiles.filter(
      (f) => !before.has(f.file.fileId) && f.lineage === draftId && !f.file.photoSet,
    );
    if (added.length)
      setFileAnnouncement(
        `${added.map((f) => f.file.incomingName || f.file.name).join(", ")} uploaded.`,
      );
  }, [draftFiles, draftId]);
  // A send pressed while tracks upload is held for the draft it was pressed
  // in, by id: another draft opened meanwhile is never sent for it (#951).
  const [heldFor, setHeldFor] = useState<string | null>(null);
  const heldSendOrigin = useRef<{ draftId: string; at: number } | null>(null);
  const heldSend = heldFor !== null && heldFor === draftId;
  const setHeldSend = (held: boolean) => setHeldFor(held ? draftId : null);

  // Provider picker
  const [providerMenuOpen, setProviderMenuOpen] = useState(false);
  const providerMenuRef = useRef<HTMLDivElement>(null);

  const isStreaming = useChatStore((s) => activeChat(s).isStreaming);
  // No turn runs, and still the host queues: an open edit of a follow-up holds
  // the ones behind it (#6571).
  const queueHeld = useFollowUpStore(
    (s) => sessionId !== null && s.waiting[sessionId] !== undefined,
  );
  // The answer is complete and the host still works on its turn (#4311).
  const finishing = useChatStore((s) => hostFinishing(activeChat(s)));
  // A conversation with a settled reply can be continued on another backend (#61).
  const hasSettledTurn = useChatStore((s) => {
    const msgs = activeChat(s).messages;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!;
      if (m.role === "assistant" && !m.isStreaming) return true;
    }
    return false;
  });
  const handoffEntry = useHandoffEntry(sessionId, hasSettledTurn);
  const wsStatus = useConnectionStore((s) => s.wsStatus);
  const awaitingFirstFrame = useConnectionStore((s) => s.awaitingFirstFrame);
  // Image originals' frames (#3155): page state the chips and Send read.
  const [frameVersion, updateFrames] = useReducer((n: number) => n + 1, 0);
  useEffect(() => subscribeFrames(root, updateFrames), [root]);
  // A restored image original has no frame in this page yet: it is made from
  // the original the host keeps, again after a failed read once reconnected.
  useEffect(() => {
    if (wsStatus !== "connected") return;
    for (const f of draftFiles) if (f.lineage === draftId) ensureFrame(root, f.file);
  }, [root, draftFiles, draftId, wsStatus]);
  const framePlacement = useMemo(() => {
    void frameVersion;
    if (draftFiles.length === 0 && attachments.length === 0) return EMPTY_FRAME_PLACEMENT;
    return placeFrames(
      draftFiles.filter((f) => f.lineage === draftId).map((f) => f.file),
      (file) => frameOf(root, file),
      attachments,
    );
  }, [draftFiles, draftId, root, attachments, frameVersion]);
  // The browser's own word on the network, for the draft indicator's offline state (#3155).
  const [browserOnline, setBrowserOnline] = useState(
    () => typeof navigator === "undefined" || navigator.onLine !== false,
  );
  useEffect(() => {
    const changed = () => {
      setBrowserOnline(navigator.onLine !== false);
      const online = wsStatus === "connected" && navigator.onLine !== false;
      trackUploads.setOnline(online);
      fileQueue.setOnline(online);
    };
    changed();
    window.addEventListener("online", changed);
    window.addEventListener("offline", changed);
    return () => {
      window.removeEventListener("online", changed);
      window.removeEventListener("offline", changed);
    };
  }, [wsStatus, trackUploads, fileQueue]);
  const profilesSupported = useConnectionStore((s) => s.sessionProfiles);
  const profileEpoch = useConnectionStore((s) => s.profileEpoch);
  const profileFacts = useSessionProfile(
    sessionId,
    draftId,
    wsStatus === "connected",
    isStreaming,
    profilesSupported,
    profileEpoch,
  );
  // Whether this chat may change repositories (#4296): saved apart from the
  // profile, and fixed under the same conditions.
  const codeChanges = useCodeChanges(
    sessionId,
    draftId,
    wsStatus === "connected",
    profilesSupported,
    profileEpoch,
    // Without profile facts the host is only not known to forbid it.
    profileFacts.chat.profile === null && wsStatus === "connected"
      ? undefined
      : profileFacts.chat.disabledReason,
  );
  const sessionProfile = withCodeChanges(profileFacts, codeChanges);
  // The chat policy panel draws these facts (D59 P5) from this one instance:
  // no second read and no second save path.
  const profileSlot = useChatProfileSlot();
  const publishProfile = profileSlot?.publish;
  const profileActions = useRef(sessionProfile);
  const lastPublishedFacts = useRef<Omit<typeof sessionProfile.chat, "onProfile"> | null>(null);
  const lastPublishFn = useRef(publishProfile);
  useEffect(() => {
    profileActions.current = sessionProfile;
    if (!publishProfile) {
      lastPublishedFacts.current = null;
      lastPublishFn.current = publishProfile;
      return;
    }
    const { onProfile: _onProfile, code, ...rest } = sessionProfile.chat;
    const { onMode: _onMode, ...codeFacts } = code ?? {};
    const facts = { ...rest, ...(code ? { code: codeFacts as ChatCodeState } : {}) };
    if (
      lastPublishFn.current === publishProfile &&
      lastPublishedFacts.current !== null &&
      deepEqualFacts(lastPublishedFacts.current, facts)
    ) {
      return;
    }
    lastPublishedFacts.current = facts;
    lastPublishFn.current = publishProfile;
    publishProfile({
      chat: {
        ...facts,
        onProfile: (preference) => profileActions.current.chat.onProfile?.(preference),
        ...(facts.code
          ? {
              code: {
                ...facts.code,
                onMode: (mode) => profileActions.current.chat.code?.onMode?.(mode),
              },
            }
          : {}),
      },
      refresh: () => profileActions.current.refresh(),
    });
  }, [publishProfile, sessionProfile]);
  useEffect(
    () => () => {
      lastPublishedFacts.current = null;
      lastPublishFn.current = undefined;
      publishProfile?.(null);
    },
    [publishProfile],
  );
  const chatRequestAck = useConnectionStore((s) => s.chatRequestAck);
  const followUpQueue = useConnectionStore((s) => s.followUpQueue);
  // While the host finishes, a send waits in its queue, or waits here.
  const queuesFinishing = finishing && followUpQueue && chatRequestAck && sessionId !== null;
  const finishingHolds = finishing && !isStreaming && !queuesFinishing;
  const queues = isStreaming || queueHeld || queuesFinishing;
  const vpnStatus = useConnectionStore((s) => s.vpnStatus);
  const handshakeFailures = useConnectionStore((s) => s.handshakeFailures);
  const lastCloseCode = useConnectionStore((s) => s.lastCloseCode);
  const connectionIssue = deriveConnectionIssue({
    vpnStatus,
    handshakeFailures,
    lastCloseCode,
  });

  const providers = useProviderStore((s) => s.available);
  const selectedProviderId = useProviderStore((s) => s.selectedId);
  const pinnedProviderId = useProviderStore((s) => s.pinnedId);
  const setSelectedProvider = useProviderStore((s) => s.setSelected);
  const loadProviders = useProviderStore((s) => s.loadProviders);
  const backends = useProviderStore((s) => s.backends);
  // Followed by the id it was first sent under: Send again re-keys it.
  const sendState = useRootStore("drafts", (s) =>
    pendingSend
      ? Object.values(s.sends).find((x) => (x.origin ?? x.requestId) === pendingSend.requestId)
      : undefined,
  );
  // A send of this view still unanswered: another would start a second
  // conversation, or repeat this one, so it waits (#942).
  // A new chat's first message held for review waits too: another send
  // from the same new chat could start a second conversation beside it.
  const waiting = useRootStore("drafts", (s) => {
    for (const k in s.sends) {
      const x = s.sends[k]!;
      if (
        x.sessionId === sessionId &&
        (x.state === "pending" || (sessionId === null && x.state === "unconfirmed")) &&
        (sessionId !== null || s.sendDraftId(x.requestId) === draftId)
      ) {
        return true;
      }
    }
    return false;
  });
  useEffect(() => {
    // Naming our accepted new conversation is not a conversation switch.
    // Carry a newer choice to its identity; consume only the sent choice.
    const namedDraft =
      pendingSend?.key === null &&
      sendState?.state === "accepted" &&
      sendState.acceptedSessionId === sessionId;
    setEffort((current) =>
      namedDraft && current !== pendingSend.effort
        ? { ...current, key: sessionId }
        : { key: sessionId },
    );
    setEffortNotice("");
    setHeldSend(false);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- reset effort state only when sessionId changes; settled sends consume pendingSend in the effect below.
  }, [sessionId]);
  // Another draft in view (a Draft entry, or a send's content moved to a new
  // id): its errors are not this one's. Effort follows the session, not the id.
  // A send held for its tracks belongs to the draft it was pressed in.
  useEffect(() => {
    setAttachErrors([]);
  }, [draftId]);
  const draftStore = root.stores.drafts;
  useEffect(() => {
    if (!pendingSend) return;
    // A snapshot still held, or not yet sent: the choice waits with it.
    if (
      !sendState &&
      Object.values(draftStore.getState().drafts).some((d) =>
        draftSnapshots(d).some(
          (x) => x.requestId === pendingSend.requestId && x.state !== "returned",
        ),
      )
    )
      return;
    // Taken back by Edit: nothing was sent, so nothing is consumed.
    if (!sendState) {
      setPendingSend(null);
      return;
    }
    // Still waiting, or held for review: the choice stays until the host answers.
    if (sendState.state === "pending" || sendState.state === "unconfirmed") return;
    const visible =
      sessionId === pendingSend.key ||
      (pendingSend.key === null && sessionId === sendState.acceptedSessionId);
    if (sendState.state === "accepted" && visible) {
      setEffortNotice("");
      setEffort((current) => (current === pendingSend.effort ? { key: sessionId } : current));
    }
    setPendingSend(null);
  }, [sendState, pendingSend, sessionId, draftStore]);

  const voiceDraft = useStore(root.connection.conversation.state, (s) => s.voiceDraft);
  const knownVoiceDraft = useStore(root.stores.drafts, (s) => {
    if (!voiceDraft) return false;
    const id = s.resolveId(voiceDraft.id);
    const draft = s.drafts[id];
    return id === draftId && !!draft?.text && draft.edit === voiceDraft.edit;
  });

  // Voice dictation state
  const voiceMode = useVoiceStore((s) => s.mode);
  const reviewText = useVoiceStore((s) => s.reviewText);
  const clearReview = useVoiceStore((s) => s.clearReview);
  const dictation = useDictationCore(true);
  // Dc, D2 and D3–D5: the voice field stands in for the composer (#3694).
  const capturing = useDictationCapturing();
  // D6 (#3694): what a take heard joins the draft as plain editable text,
  // caret at the end. The draft this happened to is remembered, so its send
  // still reads as dictated and its mic says "Dictate more".
  const [dictatedDraft, setDictatedDraft] = useState<string | null>(null);
  const dictated = dictatedDraft === draftId && hasText;
  useLayoutEffect(() => {
    if (!reviewText) return;
    const heard = reviewText.trim();
    root.stores.voice.getState().setReviewText("");
    if (!heard) return;
    const drafts = root.stores.drafts.getState();
    const current = drafts.drafts[draftId]?.text ?? "";
    drafts.edit(draftId, sessionId, {
      text: joinTake(current, heard),
    });
    setDictatedDraft(draftId);
    heardTake.current = true;
  }, [root, reviewText, draftId, sessionId]);
  /** The dictated draft was sent: its review, and any notice about its take, are over. */
  const endReview = () => {
    clearReview();
    setDictatedDraft(null);
  };
  // The mic names the service the next take goes to (D4), from the read-only
  // discovery snapshot. Reading it mints nothing and opens no microphone.
  // A stale snapshot may no longer be the server's, so it names nothing.
  const discovery = useVoiceStore((s) =>
    s.discovery && !s.discovery.stale ? s.discovery.snapshot : null,
  );
  const discoveryStale = useVoiceStore((s) => s.discovery?.stale === true);
  // Before the microphone opens (the acknowledgement or a blocked take), nothing is being dictated yet.
  const gated = useVoiceStore((s) => s.dictationGate !== null);
  const nextTarget = discovery ? dictationTarget(discovery) : null;
  const dictateLabel =
    nextTarget?.kind === "ready"
      ? `Dictate · ${providerShortLabel(nextTarget.provider)}`
      : undefined;
  const localCapture = useLocalCapture();
  const localSupported = useLocalCaptureSupport();
  const localPhase = useVoiceStore((s) => s.local);
  const localNotice = useVoiceStore((s) => s.localNotice);
  // What the mic does (#1012). It is decided at the tap and kept for the
  // capture's life: a recording on the device stays one when the host comes
  // back, and a dictation never turns into one when the host goes away.
  // Without local recording on this root, the mic dictates as it always has.
  const micMode: "dictate" | "local" | "unsupported" | "pending" =
    voiceMode === "dictate"
      ? "dictate"
      : localPhase !== "idle"
        ? "local"
        : wsStatus === "connected" || root.localCapture === null
          ? "dictate"
          : localSupported === null
            ? "pending"
            : localSupported
              ? "local"
              : "unsupported";

  useEffect(() => {
    if (micMode === "dictate") void loadDiscovery(root).catch(() => {});
  }, [root, micMode, discoveryStale]);
  // Plan §7: with no dictation service registered, the mic is disabled and
  // says why. Recording on the device does not depend on one.
  const dictationUnavailable =
    micMode === "dictate" && voiceMode !== "dictate" && discovery?.providers.length === 0
      ? "Dictation isn\u0027t set up on this host."
      : undefined;

  // D6's mic is "Dictate more" (#3694); like the resting mic it names the
  // next take's service when one is known (D4, #3709).
  const dictateMore = dictateLabel
    ? dictateLabel.replace(/^Dictate/, "Dictate more")
    : "Dictate more";
  const micLabel =
    micMode !== "local"
      ? dictated
        ? dictateMore
        : voiceMode === "dictate" && !gated
          ? undefined
          : dictateLabel
      : localPhase === "idle" || localPhase === "opening"
        ? "Record on this device"
        : "Stop and save";
  // The hold-to-talk mic at rest (#3693, drawn as signed off on #3727): it
  // dictates, or records on the device with no hold (M1). Dictating, a
  // recording in progress and a mic still deciding keep the kit's own mic.
  // With neither dictation nor live conversation here, the kit's disabled
  // mic still says why, since a hold would have nothing to offer.
  // D0 and Dx keep it drawn beside them: the take has not started (#3694).
  const restingMic =
    (micMode === "dictate" &&
      (voiceMode !== "dictate" || gated) &&
      !(dictationUnavailable && !conversationAvailable)) ||
    (micMode === "local" && (localPhase === "idle" || localPhase === "opening"));
  // A capture that ends hands focus to the mic, found by its data hook
  // whichever mic is drawn (#4828), but not to the stop of a recording still
  // in progress: the field takes it then.
  const recordingRef = useRef(false);
  recordingRef.current = micMode === "local" && localPhase !== "idle" && localPhase !== "opening";
  const micUnlessRecording = () =>
    recordingRef.current ? null : (frameRef.current?.querySelector<HTMLElement>(MIC) ?? null);
  const [dismissedLocalNotice, setDismissedLocalNotice] = useState<string | null>(null);
  const captureNotice =
    micMode === "unsupported"
      ? "This browser can't save recordings on the device. You can type a note and send it when you're back online."
      : localNotice === "denied" && micMode === "local"
        ? "Brain can't use the microphone. Allow it in your browser's site settings, then tap Record again."
        : undefined;
  useEffect(() => {
    setDismissedLocalNotice(null);
  }, [captureNotice]);
  function dismissLocalNotice() {
    const frame = frameRef.current;
    const heldFocus =
      frame?.querySelector("[data-capture-dismiss] [data-bk-button]") === document.activeElement;
    setDismissedLocalNotice(captureNotice ?? null);
    root.stores.voice.getState().setLocalNotice(null);
    if (heldFocus) {
      const mic = micUnlessRecording();
      if (mic) mic.focus();
      else focusField();
    }
  }

  const runCommand = useChatCommands();

  // Derived during render, not synchronised through an effect: an effect would
  // cost a second render pass on every single keystroke. Escape dismisses the
  // palette without clearing the draft; typing brings it back.
  const [paletteDismissed, setPaletteDismissed] = useState(false);
  const showCommandPalette = slashFilter !== null && !paletteDismissed;
  // The palette's active row (#1504): Enter runs it, the arrows move it, and
  // it returns to the first row whenever the filter changes.
  const [paletteIndex, setPaletteIndex] = useState(0);
  const paletteMatches = showCommandPalette ? matchCommandEntries(slashFilter) : [];
  const paletteActive = Math.min(paletteIndex, Math.max(paletteMatches.length - 1, 0));
  /** What Enter runs instead of sending: the active row, or a command typed in full. */
  const commandForEnter = (): string | null =>
    paletteMatches[paletteActive]?.name ?? exactCommand(readInput());

  // An answer suggestion the reader took (#40, D50): merged into the draft,
  // never sent. The draft is kept byte for byte, the suggestion lands on its
  // own line, and the caret goes to the end so the reader can edit straight
  // away. A draft that is a command keeps its text but closes the palette:
  // the reader is writing a message now, not picking a command.
  const composerInsert = useChatStore((s) => s.composerInsert);
  const [insertNotice, setInsertNotice] = useState("");
  const [effortNotice, setEffortNotice] = useState("");
  /** Bumped when Send is pressed in a full chat: the notice is spoken again. */
  const [fullNotice, setFullNotice] = useState(0);
  useEffect(() => {
    if (!composerInsert || root.stores.chat.getState().composerInsert !== composerInsert) return;
    root.stores.chat.getState().clearComposerInsert(composerInsert.seq);
    const currentText = readInput();
    const hadDraft = Boolean(currentText.trim());
    const next = insertSuggestion(currentText, composerInsert.text);
    setInput(next);
    if (next.startsWith("/")) setPaletteDismissed(true);
    setInsertNotice(hadDraft ? "Added below your draft" : "Added to the composer");
    setTimeout(() => {
      if (
        root.stores.chat.getState().activeSessionId !== sessionId ||
        root.stores.drafts.getState().idFor(sessionId) !== draftId ||
        root.stores.deletions.getState().loginEpoch !== loginEpoch
      )
        return;
      const field = frameRef.current?.querySelector("textarea");
      if (!field) return;
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
    }, 0);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- only a new composerInsert runs this; `input`, `root`, and `setInput` are read at that moment without re-firing on typing.
  }, [composerInsert]);

  // Load the available provider combos once on mount.
  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  // The provider and desktop attach popovers keep their outside-click dismissal.
  // Phone Attach owns Escape and scrim dismissal through Overlay.
  useEffect(() => {
    if (!providerMenuOpen && !attachMenuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (
        !providerMenuRef.current?.contains(e.target as Node) &&
        !(e.target as HTMLElement).closest?.("[data-model-trigger]")
      )
        setProviderMenuOpen(false);
      if (
        window.matchMedia("(min-width: 900px)").matches &&
        !(e.target as HTMLElement).closest?.('[role="menu"][aria-label="Attach"]')
      )
        setAttachMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setProviderMenuOpen(false);
        if (window.matchMedia("(min-width: 900px)").matches) setAttachMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [providerMenuOpen, attachMenuOpen]);

  /**
   * Decode, downscale and validate incoming image files, merging them with any
   * already-pending attachments. Rejected files (bad type / oversize / over the
   * per-message caps) surface as inline error lines; their object URLs are
   * revoked so nothing leaks.
   */
  async function addFiles(files: FileList | File[]) {
    // The draft that asked: decoding is async, and the view may move on.
    let target = draftId;
    const owner = sessionId;
    const incoming = Array.from(files);
    const heldFiles = root.stores.drafts.getState().drafts[target]?.files ?? NO_FILES;
    // With composer files every file, images included, is uploaded unfiltered
    // as its exact original, and the host decides what it is (#3155). An image
    // gets its inline frame once the host has stored it as one. Legacy inline
    // images of a saved draft still count toward the envelope.
    if (filesOn) {
      // A photo set is one of the files, and its size has a limit of its own.
      const others = heldFiles.filter((f) => !f.file.photoSet);
      const sets = heldFiles.length - others.length || (photos?.count ? 1 : 0);
      setAttachErrors(
        fileQueue.add(
          incoming,
          target,
          {
            count: attachmentsOf(target).length + others.length + sets,
            bytes:
              attachmentsOf(target).reduce((sum, image) => sum + image.bytes, 0) +
              others.reduce((sum, f) => sum + f.file.bytes, 0),
          },
          fileLimits,
        ),
      );
      return;
    }
    // An older host: images become inline frames only, and the rest the tab-only track queue.
    const list = incoming.filter((file) => file.type.startsWith("image/"));
    const others = incoming.filter((file) => !file.type.startsWith("image/"));
    const trackErrors = trackUploads.add(
      others,
      attachmentsOf(target).length + list.length,
      attachmentsOf(target).reduce((sum, image) => sum + image.bytes, 0),
    );
    if (list.length === 0) {
      setAttachErrors(trackErrors);
      return;
    }

    const authEpoch = root.authLock.epoch();
    // Keep the operation's ownership when opening the other version removes
    // a navigation redirect. The subscription sees each committed fork first.
    const unwatch = root.stores.drafts.subscribe((state) => {
      target = state.resolveId(target);
    });
    try {
      const results = await Promise.all(list.map((f) => fileToAttachment(f)));
      if (
        authEpoch !== root.authLock.epoch() ||
        root.authLock.state.getState().phase !== "active"
      ) {
        for (const result of results)
          if (!("error" in result)) URL.revokeObjectURL(result.previewUrl);
        return;
      }
      const fresh: PendingAttachment[] = [];
      const errors: string[] = [...trackErrors];
      results.forEach((r, i) => {
        if ("error" in r) {
          errors.push(r.error);
        } else {
          fresh.push({ ...r, name: list[i].name });
        }
      });

      const current = attachmentsOf(target);
      const { accepted: imageAccepted } = validateAttachments([...current, ...fresh]);
      // Only an older host reaches here: no composer files, so the tab's tracks are the rest of the envelope.
      const otherCount = trackUploads.files.length;
      let combinedBytes = trackUploads.files.reduce(
        (sum, track) => sum + (track.meta?.bytes ?? track.file.size),
        0,
      );
      const maxFiles = SHARE_MAX_FILES;
      const accepted = imageAccepted.filter((image, index) => {
        combinedBytes += image.bytes;
        return index + otherCount < maxFiles && combinedBytes <= SHARE_MAX_TOTAL_BYTES;
      });
      // Revoke URLs of freshly-decoded images that didn't make the cut.
      for (const f of fresh) {
        if (!accepted.includes(f)) {
          URL.revokeObjectURL(f.previewUrl);
          errors.push(`${f.name}: not added (message limit reached)`);
        }
      }
      setAttachmentsOf(target, owner, accepted);
      if (target === draftIdRef.current) setAttachErrors(errors);
    } finally {
      unwatch();
    }
  }

  /** One chip removes only that image, in the draft's next revision (D52 §5). */
  function removeAttachment(index: number) {
    setAttachmentsOf(
      draftId,
      sessionId,
      attachmentsOf(draftId).filter((_, i) => i !== index),
    );
  }

  async function onFilePick(e: React.ChangeEvent<HTMLInputElement>) {
    const files = e.target.files;
    if (files && files.length > 0) await addFiles(files);
    // Reset so picking the same file again still fires onChange.
    e.target.value = "";
  }

  /** Camera: many photos in a row, or the phone's camera app where that can't work. */
  function onCamera() {
    setAttachMenuOpen(false);
    if (!photosFit || !cameraOffered()) {
      cameraInputRef.current?.click();
      return;
    }
    const files = attachments.length + queuedFiles.length + draftFiles.length;
    const maxFiles = fileLimits?.maxFiles ?? SHARE_MAX_FILES;
    if (!photosTaken && files >= maxFiles) {
      setAttachErrors([`Up to ${maxFiles} files per message. Remove one to take photos.`]);
      return;
    }
    setCameraTaps((n) => n + 1);
    takePhotos(root, draftId, sessionId);
  }

  const draftIdRef = useRef(draftId);
  draftIdRef.current = draftId;

  function handleSubmit() {
    const sentAt =
      heldSend && heldSendOrigin.current?.draftId === draftId
        ? heldSendOrigin.current.at
        : performance.now();
    // Dictated words are in the field by now (D6), so the field is the draft.
    const rawInput = readInput();
    const text = rawInput.trim();
    const currentTracks = trackUploads.files;
    const currentDraft = root.stores.drafts.getState().drafts[draftId];
    const currentFiles = currentDraft ? bindableFiles(currentDraft) : [];
    const hasAttachments =
      attachments.length > 0 ||
      currentTracks.length > 0 ||
      fileQueue.files.some((item) => !item.snapshotId) ||
      draftFilesOf(currentDraft).length > 0 ||
      photosTaken > 0;
    if (
      (!text && !hasAttachments) ||
      root.stores.connection.getState().awaitingFirstFrame ||
      wsStatus !== "connected" ||
      waiting ||
      finishingHolds ||
      sessionProfile.saving ||
      sessionProfile.awaitingDraftFacts
    )
      return;
    if (restorationOf(root.stores.chat.getState())) return;
    // The press belongs to this view, even when uploads delay the send.
    onSendIntent?.();

    // A host that keeps outgoing snapshots (#3155): Send writes one, durably,
    // in the save that clears the composer. A draft with legacy inline
    // images keeps the tab-local path below: a snapshot cannot hold them.
    if (snapshotsOn && chatRequestAck && attachments.length === 0 && currentTracks.length === 0) {
      submitSnapshot(text, hasAttachments, sentAt);
      return;
    }

    const hold = sendHold({
      path: "direct",
      tracks: {
        failed: currentTracks.some((track) => track.state === "failed"),
        pending: currentTracks.some(trackPending),
      },
      queued: queuedHold(root, draftId, sessionId),
      photos: photosHold(root, draftId),
      draft: draftHold(root, currentDraft),
      answer: answersQuestion(text, hasAttachments),
    });
    if (hold.kind === "pending") {
      heldSendOrigin.current = { draftId, at: sentAt };
      photosFor(root, draftId)?.capture?.prepare();
      setHeldSend(true);
      return;
    }
    // The direct path too (#4567): its message must not reach the chat ahead of one still being saved.
    if (hold.kind === "blocked") {
      setHeldSend(false);
      setEffortNotice(hold.sentence);
      return;
    }
    const readyFiles = currentTracks.filter(trackReady).map((track) => track.meta!);

    // A send while a question is pending is the ANSWER to it, not a new
    // message (D38 §1): the text binds to the question, the card quotes it,
    // and nothing goes out as `chat_message`. Attachments are not an answer
    // to a question, so a send that carries one stays a message.
    if (hold.kind === "answer") return submitTypedAnswer(text);
    // Image originals travel with their frames, after any legacy inline image (#3155).
    const frames = framesFor(
      root,
      currentFiles.map((f) => f.file),
      attachments,
    ) ?? { attachments: [], previews: [] };
    const messageAttachments = [
      ...attachments.map((a) => ({
        previewUrl: a.previewUrl,
        mediaType: a.attachment.mediaType,
      })),
      ...frames.previews,
    ];
    const chat = root.stores.chat.getState();
    const source = dictated ? "voice-dictate" : "typed";
    const requestId = chatRequestAck ? crypto.randomUUID() : undefined;
    if (requestId) noteTurnSend(root.stores, requestId, sentAt);
    // A send while the session is busy is a follow-up the host queues. On a
    // host that reports its queue it waits as a pending pill, not in the
    // chat, and enters the transcript when its own turn starts (#1002).
    const pendingFollowUp =
      queues && sessionId !== null && requestId !== undefined && followUpQueue;
    if (pendingFollowUp) {
      root.stores.followUp.getState().addLocal(sessionId, {
        requestId,
        text,
        source,
        ...(messageAttachments.length > 0 ? { attachments: messageAttachments } : {}),
        ...(readyFiles.length ? { files: readyFiles } : {}),
        ...(selectedEffort !== undefined ? { thinkingLevel: selectedEffort } : {}),
        queuedAt: Date.now(),
      });
    } else {
      chat.addUserMessage(
        sessionId,
        text,
        source,
        messageAttachments.length > 0 ? messageAttachments : undefined,
        requestId ? { requestId, thinkingLevel: selectedEffort } : undefined,
        readyFiles.length ? readyFiles : undefined,
        currentFiles.length ? currentFiles.map((f) => f.file) : undefined,
      );
    }
    // A send while the session is already streaming is a follow-up — the server
    // queues it or delivers it live; don't pre-start a second assistant bubble
    // (the backend's next frames start it).
    if (!queues) chat.startAssistantMessage(sessionId, undefined, requestId);
    // Correlate this turn when it is starting a NEW conversation, so its
    // session_info can be told apart from a background turn's.
    const correlation = sessionId ? undefined : chat.startDraftTurn();
    const message: Extract<ClientMessage, { type: "chat_message" }> = {
      type: "chat_message",
      text,
      sessionId: sessionId ?? undefined,
      ...(correlation ? { draftId: correlation } : {}),
      ...(sessionProfile.profileDraftId ? { profileDraftId: sessionProfile.profileDraftId } : {}),
      ...(requestId ? { requestId } : {}),
      ...(selectedEffort !== undefined ? { thinkingLevel: selectedEffort } : {}),
      // Provider only applies to new conversations; resumed sessions are
      // pinned server-side to their original combo.
      // Only send a provider the server actually offers — a stale persisted
      // id (e.g. key removed server-side) falls back to the server default
      // instead of erroring with PROVIDER_UNAVAILABLE.
      providerId:
        sessionId || !providers.some((p) => p.id === selectedProviderId)
          ? undefined
          : selectedProviderId,
      ...(readyFiles.length
        ? { files: readyFiles.map((file) => ({ kind: "file" as const, path: file.path })) }
        : {}),
      // The originals the saved revision binds; the host resolves each against
      // that revision (`draftRef`), so they are sent only with one (#3153).
      ...(currentFiles.length
        ? {
            attachmentRefs: currentFiles.map((f) => ({
              kind: "attachment" as const,
              fileId: f.file.fileId,
            })),
          }
        : {}),
      attachments:
        attachments.length + frames.attachments.length > 0
          ? [...attachments.map((a) => a.attachment), ...frames.attachments]
          : undefined,
      // Measured per send, not once per session: the same tab can rotate,
      // move to an external display, or be installed as a PWA mid-conversation.
      client: detectClientEnvironment(),
      // Kept by the host and returned on replay, so the message still reads
      // as dictated after a reload or on another device.
      source,
    };
    const drafts = root.stores.drafts.getState();
    if (requestId) {
      // The snapshot the host's answer settles (D52 §5). The field empties
      // now; the host keeps the revision the message names until it accepts
      // the message, and edits made from here on are the next revision.
      const { draftId: _correlation, ...snapshot } = message;
      const draftRef = drafts.beginSend(
        {
          requestId,
          draftId,
          sessionId,
          text,
          attachments: [...attachments],
          ...(readyFiles.length ? { files: readyFiles } : {}),
          ...(currentFiles.length ? { attachmentFiles: currentFiles } : {}),
          // Staged tracks stay in the field until the host accepts the message.
          ...(currentTracks.length
            ? {
                tracks: {
                  key: trackKey(sessionId, trackOwner),
                  ids: currentTracks.map((t) => t.id),
                },
              }
            : {}),
          message: snapshot,
        },
        rawInput,
      );
      if (draftRef) message.draftRef = draftRef;
      setPendingSend({ requestId, key: sessionId, effort });
    }
    const sent = send(message);
    if (requestId) {
      if (sent === false) {
        setPendingSend(null);
        // Nothing left: the snapshot goes back into the draft, whole,
        // dictated words included, so it still reads as dictated.
        drafts.sendFailed(requestId);
        chat.withdrawSend(sessionId, requestId);
        if (pendingFollowUp) root.stores.followUp.getState().dropLocal(requestId);
        root.stores.connection
          .getState()
          .reportError("CHAT_NOT_SENT", "The message could not be sent. Your draft is kept.");
        return;
      }
      remember(text);
      endReview();
      setAttachErrors([]);
      return;
    }
    // A host without request receipts: the message is gone the moment it is
    // sent, so is the draft. Ownership of the preview URLs transfers to the
    // rendered user message (revoked later by the chat store) — not revoked here.
    drafts.transfer(attachments);
    drafts.edit(draftId, sessionId, { text: "", attachments: [] });
    remember(text);
    endReview();
    for (const track of currentTracks) trackUploads.remove(track.id);
    setAttachErrors([]);
  }

  /**
   * Send on a host that keeps snapshots (rev 5 §1–§2): one outgoing snapshot (`createOutgoing`), at
   * once, or as soon as the message's photos allow it.
   */
  function submitSnapshot(text: string, hasAttachments: boolean, sentAt: number) {
    if (outgoingFull) {
      setEffortNotice("");
      setFullNotice((n) => n + 1);
      return;
    }
    // One snapshot is created at a time (#4567): text typed while the last
    // one's save is out stays here until the host has it, then sends.
    // Whatever the last save's answer, a second snapshot never goes out beside it (#4567).
    // A Send again replacement counts too, and so does a delete of the draft still out.
    const hold = sendHold({
      path: "snapshot",
      tracks: { failed: false, pending: false },
      queued: queuedHold(root, draftId, sessionId),
      photos: photosHold(root, draftId),
      draft: draftHold(root, root.stores.drafts.getState().drafts[draftId]),
      answer: answersQuestion(text, hasAttachments),
    });
    if (hold.kind === "blocked") {
      setEffortNotice(hold.sentence);
      return;
    }
    // A typed answer to a pending question is still an answer, never a message (D38 §1).
    if (hold.kind === "answer") return submitTypedAnswer(text);
    const choices: SendChoices = {
      at: sentAt,
      source: dictated ? "voice-dictate" : "typed",
      ...(sessionProfile.profileDraftId ? { profileDraftId: sessionProfile.profileDraftId } : {}),
      ...(selectedEffort !== undefined ? { thinkingLevel: selectedEffort } : {}),
      ...(!sessionId && providers.some((p) => p.id === selectedProviderId)
        ? { providerId: selectedProviderId! }
        : {}),
    };
    const sent = ({ requestId, text: said }: { requestId: string; text: string }) => {
      setPendingSend({ requestId, key: sessionId, effort });
      // A send that waited may go out while another draft is on screen: that one's review is not over.
      if (!onScreen()) return;
      remember(said);
      endReview();
      setAttachErrors([]);
      setEffortNotice("");
    };
    const onScreen = () => root.stores.drafts.getState().resolveId(draftId) === draftIdRef.current;
    if (hold.kind === "pending") {
      setEffortNotice("");
      holdSend(root, draftId, sessionId, {
        choices,
        sent,
        refused: (sentence) => {
          if (onScreen()) setEffortNotice(sentence);
        },
      });
      return;
    }
    sent(createOutgoing(root, draftId, sessionId, choices));
  }

  function submitTypedAnswer(text: string) {
    // Keep an oversized paste in place, including its original whitespace.
    // Avoid a temporary empty draft or inserting it into a different chat.
    const keep = text.length > MAX_ANSWER_CHARS;
    // As written: only the answer itself is trimmed.
    const written = readInput();
    takeComposerTextAsAnswer(root.stores.chat.getState(), sessionId, text, (answer) => {
      const giveBack = holdAnswerDraft(root, draftId, answer);
      void root.answers.submit(answer).then((result) => {
        // The queue may already have the request by the time admission
        // runs. Keep unsent text in the draft that supplied it, ahead of
        // anything written there since.
        giveBack(
          result === "admitted" || keep
            ? undefined
            : (current) => [written, current].filter(Boolean).join("\n\n"),
        );
      });
    });
    if (keep) frameRef.current?.querySelector("textarea")?.focus();
    else setInput("");
    endReview();
  }

  /** Whether the text alone answers a waiting question; a dry run of `takeComposerTextAsAnswer`, which submits nothing here. */
  function answersQuestion(text: string, hasAttachments: boolean): boolean {
    return (
      !!text &&
      !hasAttachments &&
      takeComposerTextAsAnswer(root.stores.chat.getState(), sessionId, text, () => {})
    );
  }

  const submitHeldDraft = useRef(handleSubmit);
  useEffect(() => {
    submitHeldDraft.current = handleSubmit;
  });

  // The visible draft remains editable while waiting. Submit its current text,
  // once, only after every remaining file has a validated ready result.
  useEffect(() => {
    if (!heldSend) return;
    const hold = sendHold({
      path: "held",
      tracks: {
        failed: tracks.some((track) => track.state === "failed"),
        pending: tracks.some(trackPending),
      },
      queued: queuedHold(root, draftIdRef.current, sessionId),
      photos: photosHold(root, draftIdRef.current, true),
      draft: draftHold(root, root.stores.drafts.getState().drafts[draftIdRef.current]),
      answer: false,
    });
    if (hold.kind === "pending") photosFor(root, draftIdRef.current)?.capture?.prepare();
    if (hold.kind === "blocked") {
      setHeldSend(false);
      setEffortNotice(hold.sentence);
    } else if (
      hold.kind === "send" &&
      wsStatus === "connected" &&
      !finishingHolds &&
      !awaitingFirstFrame
    ) {
      setHeldSend(false);
      submitHeldDraft.current();
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- re-evaluate held send only when readiness signals change; `queuedHold` and `root` reflect those same signals.
  }, [
    heldSend,
    tracks,
    queuedFiles,
    photos,
    draftClean,
    draftFailure,
    draftFiles,
    wsStatus,
    finishingHolds,
    awaitingFirstFrame,
    frameVersion,
  ]);

  /** What a held send waits for, in the hint row. */
  function heldHint(): string {
    const files = tracks.filter(trackPending).length + queuedFiles.filter(queuedPending).length;
    if (files > 0) return `sends when ${files} file${files === 1 ? " finishes" : "s finish"}`;
    if (photos?.waiting)
      return `sends when ${photoCount(photos.waiting)} ${photos.waiting === 1 ? "is" : "are"} stored`;
    if (photos && photos.send !== "ready") return "sends when the overview of its photos is ready";
    if ([...framePlacement.values()].includes("pending"))
      return "sends when its image previews are ready";
    return "sends when the draft with its files is saved";
  }

  function stopDictation() {
    // Read synchronously: another stop may arrive before React paints the
    // busy Finish button. The driver owns the drain and review handoff.
    if (root.stores.voice.getState().draining) return;
    void dictation.stop(true);
  }

  const [recordingNotice, setRecordingNotice] = useState("");
  useEffect(
    () =>
      root.recordings?.onEvent((event) => {
        if (event.message) setRecordingNotice(event.message);
      }),
    [root],
  );
  const focusMic = () =>
    setTimeout(
      () => frameRef.current?.querySelector<HTMLElement>(MIC)?.focus({ preventScroll: true }),
      0,
    );
  // A live conversation that ends hands focus back to the mic that started it (#3701).
  const focusMicOrField = () =>
    setTimeout(() => {
      const mic = micUnlessRecording();
      if (mic) mic.focus({ preventScroll: true });
      else focusField();
    }, 0);
  // A take that ends while focus is in the voice field (Finish, V3's
  // silence stop, a provider end) hands focus back to the composer: the
  // field with the caret after the dictated words (D6), or the mic (D1).
  const refocusTake = useRef(false);
  const heardTake = useRef(false);
  useEffect(
    () =>
      root.stores.voice.subscribe((state, previous) => {
        // Observe the end before React removes the sheet's focused control.
        // Automatic limits and track interruptions share this idle transition.
        if (
          state.local === "idle" &&
          previous.local !== "idle" &&
          frameRef.current
            ?.querySelector("[data-local-recording-sheet]")
            ?.contains(document.activeElement)
        )
          focusMic();
        if (state.mode === "idle" && previous.mode === "dictate") {
          const active = document.activeElement;
          refocusTake.current =
            !active ||
            active === document.body ||
            Boolean(frameRef.current?.querySelector("[data-dictation-field]")?.contains(active));
        }
      }),
    [root],
  );
  useEffect(() => {
    if (voiceMode !== "idle" || !refocusTake.current) return;
    refocusTake.current = false;
    const heard = heardTake.current;
    heardTake.current = false;
    setTimeout(() => {
      const field = frameRef.current?.querySelector("textarea");
      if (!heard || !field) {
        focusMic();
        return;
      }
      field.focus({ preventScroll: true });
      field.setSelectionRange(field.value.length, field.value.length);
    }, 0);
  }, [voiceMode]);
  const stopLocal = async () => {
    await localCapture.stop("user");
    focusMic();
  };
  const discardLocal = async () => {
    const active = localCapture.recording();
    try {
      await localCapture.stop("user");
      if (!active || !root.recordings) throw new Error("The recording identity is unavailable");
      await root.recordings.discard(active.partition, active.id);
      setRecordingNotice("Recording discarded from this device.");
    } catch (error) {
      setRecordingNotice(
        "Couldn\u0027t discard this recording on this device. The recording is kept.",
      );
      throw error;
    } finally {
      focusMic();
    }
  };

  function handleMicTap() {
    const voice = root.stores.voice.getState();
    if (voice.mode === "dictate" && voice.dictationGate) {
      // The mic beside D0 or Dx: the take it asks about is not wanted.
      cancelDictation();
    } else if (voice.mode === "dictate") {
      stopDictation();
    } else if (micMode === "local") {
      setAttachMenuOpen(false);
      setProviderMenuOpen(false);
      setPaletteDismissed(true);
      // A recording on the device leaves the draft editable, and focus where
      // the tap put it: on the mic, which is also the stop.
      // A tap while the microphone is still opening cancels it.
      const phase = root.stores.voice.getState().local;
      if (phase === "recording" || phase === "opening") void stopLocal();
      else if (phase === "idle") void localCapture.start();
    } else if (micMode === "dictate") {
      setAttachMenuOpen(false);
      setProviderMenuOpen(false);
      setPaletteDismissed(true);
      // Defensive: blur composer so the keyboard never fights the voice field on Android
      frameRef.current?.querySelector("textarea")?.blur();
      // The draft stays put — what the new take hears is added after it.
      void dictation.start();
    }
  }

  /** Cancel, Esc or the mic on a take that has not started listening: focus returns to the mic. */
  function cancelDictation() {
    dictation.cancel();
    focusMic();
  }

  /** D8's Try again: a new take, whose words join the kept ones in the draft. */
  function retryDictation() {
    root.stores.voice.getState().dismissDictationNotice();
    if (root.stores.voice.getState().local !== "idle") return;
    void dictation.start();
  }

  /** D7's OK, D8's Dismiss: the words stay in the draft; focus goes to the mic, or the field without one. */
  function dismissDictationNotice() {
    root.stores.voice.getState().dismissDictationNotice();
    setTimeout(() => {
      const mic = micUnlessRecording();
      if (mic) mic.focus({ preventScroll: true });
      else focusField();
    }, 0);
  }

  // The mic's hold (#3693): Start when live conversation is offered here,
  // otherwise the S4 notice (V4). A hold itself captures nothing.
  const [liveNotice, setLiveNotice] = useState(false);
  function handleTalkLive() {
    setAttachMenuOpen(false);
    setProviderMenuOpen(false);
    const voice = root.stores.voice.getState();
    if (voice.mode !== "idle" || voice.local !== "idle") return;
    if (root.connection.conversation.state.getState().available) {
      setLiveNotice(false);
      root.connection.conversation.enter();
    } else setLiveNotice(true);
  }
  function dismissLiveNotice() {
    setLiveNotice(false);
    focusMic();
  }
  // The notice answers one hold; it goes once the mic does something else.
  useEffect(() => {
    if (voiceMode !== "idle" || conversationActive) setLiveNotice(false);
  }, [voiceMode, conversationActive]);
  useEffect(() => {
    if (!liveNotice) return;
    const ok = frameRef.current?.querySelector<HTMLElement>(
      "[data-live-notice] [data-voice-action]",
    );
    ok?.focus({ preventScroll: true });
  }, [liveNotice]);

  function handleRecall() {
    if (lastPrompt.current?.draftId === draftId && !readInput().trim()) {
      setInput(lastPrompt.current.text);
      setTimeout(focusField, 50);
    }
  }

  function handleCancel() {
    // Scope the cancel to the session in view so it is unambiguous when several
    // sessions are running.
    send({ type: "cancel", sessionId: sessionId ?? undefined });
  }

  function handleCommand(command: string) {
    setInput("");
    runCommand(command);
  }

  const hasDraft = Boolean(
    hasText ||
    attachments.length > 0 ||
    tracks.length > 0 ||
    queuedFiles.length > 0 ||
    draftFiles.length > 0 ||
    photosTaken > 0,
  );
  // A send while a session is running is a follow-up (not blocked by streaming).
  const canSend =
    hasDraft &&
    !awaitingFirstFrame &&
    wsStatus === "connected" &&
    !waiting &&
    !finishingHolds &&
    restorePhase === null &&
    !sessionProfile.saving &&
    !sessionProfile.awaitingDraftFacts &&
    !outgoingFull;

  // Provider picker: locked to the pinned combo once a session is live.
  // Lock while streaming too: the first send of a new conversation pins the
  // provider server-side before session_info delivers the sessionId.
  const providerLocked = sessionId != null || isStreaming || waiting;
  const displayProviderId = providerLocked
    ? (pinnedProviderId ?? selectedProviderId)
    : selectedProviderId;
  const displayProvider = providers.find((p) => p.id === displayProviderId);
  const effortLevels = chatRequestAck ? displayProvider?.supportedThinkingLevels : undefined;
  const selectedEffort =
    effort.key === sessionId && effort.level !== undefined && effortLevels?.includes(effort.level)
      ? effort.level
      : undefined;
  // A session can be pinned to a profile the user has since hidden — it is gone
  // from the picker but still running the turn. Show its id rather than
  // claiming "Default model", which would name a different model than the one
  // actually answering.
  const displayProviderLabel = displayProvider?.label ?? displayProviderId ?? "Default model";
  // A pinned conversation's way to another backend lives in the locked
  // picker (#61), so the chip stays even with one profile: the entry is then
  // disabled with its reason, never hidden.
  const showProviderPicker = true;
  // What happens if the user sends into the currently-running session.
  const displayBackendId = displayProvider?.backendId;
  const followUpLive =
    !chatRequestAck &&
    (displayBackendId ? (backends[displayBackendId]?.capabilities.followUp ?? false) : false);
  const followUpHint =
    queues && sessionId ? (followUpLive ? "Follows up live" : "Will queue") : null;

  return (
    <>
      {conversationActive ? (
        <div className="px-2 md:px-6">
          <ConversationField
            backend={[displayProviderLabel, displayProvider?.backendId, displayProvider?.vendor]
              .filter(Boolean)
              .join(" · ")}
            onLeave={focusMicOrField}
          />
        </div>
      ) : (
        <div className="px-4 pt-2 pb-4 md:px-6 md:pb-6">
          {/* Says where a taken suggestion went, since focus moves with it. */}
          <div className="sr-only" aria-live="polite" data-composer-notice="">
            {insertNotice}
          </div>
          <div className="mx-auto max-w-3xl">
            {/* While the host cannot run agent turns (#1632): says so before a
              send, without blocking one. */}
            <WorkerHostNotice />
            {effortNotice && (
              <div className="mb-2">
                <InlineToast text={effortNotice} target="" effect="" undoLabel="" tone="amber" />
              </div>
            )}
            {/* The chat holds its limit of outgoing snapshots (rev 5 §2): drafting
              and every bubble action stay available; only Send waits. */}
            {outgoingFull && (
              <div className="mb-2 flex items-start gap-2" data-outgoing-full="">
                <div className="min-w-0 flex-1" role="status" key={fullNotice}>
                  <Callout
                    tone="amber"
                    variant="boxed"
                    icon="attention"
                    text={`${outgoingFull.limit} messages in this chat are waiting or need recovery. Send, cancel or delete one, then send this. Your text stays here.`}
                  />
                </div>
                <Button
                  label="Show"
                  tone="ghost"
                  size="md"
                  block={false}
                  reach
                  onClick={() => {
                    focusOldestSnapshot();
                  }}
                />
              </div>
            )}
            {/* Anything shared from the OS waits here for a tap. Above the
              composer, so it reads as something to act on rather than a
              notification that has already happened. */}
            <ShareIntakeGate />

            <RecordingsTrayGate
              composerRef={frameRef}
              onAccepted={() => setPaletteDismissed(true)}
            />
            {recordingNotice && (
              <p role="status" className="mb-2 text-xs text-muted-foreground">
                {recordingNotice}
              </p>
            )}
          </div>

          {/* Hidden file inputs for the paperclip / camera buttons */}
          <input
            ref={libraryInputRef}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={onFilePick}
          />
          <input
            ref={trackInputRef}
            type="file"
            accept=".gpx,application/gpx+xml,.kml,application/vnd.google-earth.kml+xml,.geojson,application/geo+json,.json,application/json"
            multiple
            hidden
            onChange={onFilePick}
          />
          <input
            ref={cameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            hidden
            onChange={onFilePick}
          />
          {/* Files: no accept filter. The host decides what each file is (#3155). */}
          {filesOn && (
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={onFilePick}
              data-files-input=""
            />
          )}

          <ComposerView
            // D6 is the review (#3694, M2 on #3727): the mic is "Dictate more", with no hold.
            micControl={
              restingMic ? (
                <ComposerMic
                  name={micLabel}
                  onTap={handleMicTap}
                  onTalkLive={micMode === "dictate" && !dictated ? handleTalkLive : undefined}
                />
              ) : undefined
            }
            voiceField={
              capturing ? (
                <DictationCapture onFinish={stopDictation} onCancel={cancelDictation} />
              ) : undefined
            }
            dictation={
              <>
                {liveNotice && (
                  <div className="mb-2" data-live-notice="">
                    <VoiceNotice
                      tone="idle"
                      icon="fyi"
                      title="Live conversation isn’t set up here"
                      body="Whoever runs this brain can add a live service. Dictation still works."
                      actions={[{ label: "OK", onClick: dismissLiveNotice }]}
                    />
                  </div>
                )}
                <DictationNotices
                  onConfirm={dictation.confirm}
                  onCancel={cancelDictation}
                  onRetry={retryDictation}
                  onDismiss={dismissDictationNotice}
                  onOpenSettings={() => {
                    dictation.cancel();
                    root.stores.ui.getState().openSettings("voice");
                  }}
                />
                {root.localCapture?.durable &&
                  (localPhase === "recording" || localPhase === "stopping") && (
                    <LocalRecordingSheet open onStop={stopLocal} onDiscard={discardLocal} />
                  )}
              </>
            }
            captureNotice={captureNotice !== dismissedLocalNotice ? captureNotice : undefined}
            onDismissCaptureNotice={dismissLocalNotice}
            mic={micMode !== "unsupported"}
            micLabel={micLabel}
            micTip={micMode === "dictate" && voiceMode !== "dictate" && dictateLabel !== undefined}
            micUnavailable={dictationUnavailable}
            draftId={draftId}
            // The kit's `state` drives placeholder, hint and the trailing control
            // together (D37): streaming shows the stop, reconnecting keeps send
            // live, offline disables it and keeps the draft. While dictation
            // captures, the voice field stands in for all of it.
            state={
              awaitingFirstFrame ||
              (wsStatus === "connected" &&
                (restorePhase !== null ||
                  sessionProfile.saving ||
                  sessionProfile.awaitingDraftFacts ||
                  finishingHolds ||
                  (outgoingFull !== null && !isStreaming)))
                ? // The kit's disabled send, with its own reason (#1328).
                  "offline"
                : wsStatus === "connected"
                  ? isStreaming
                    ? "streaming"
                    : "ready"
                  : wsStatus === "connecting" && connectionIssue === null
                    ? "reconnecting"
                    : "offline"
            }
            placeholder={
              wsStatus === "connected" && restorePhase !== null
                ? "Sending waits until this conversation is restored"
                : wsStatus !== "connected"
                  ? connectionIssue === "capacity"
                    ? "Server connection limit reached"
                    : connectionIssue === "refused"
                      ? "Server refused the connection"
                      : "Connecting..."
                  : root.config.composerPlaceholder
            }
            hint={
              localPhase === "recording"
                ? "Recording on this device"
                : heldSend || photos?.held
                  ? heldHint()
                  : localSaveFailed
                    ? LOCAL_SAVE_FAILED
                    : unattachedVersion
                      ? UNATTACHED_HINT
                      : !followUpHint
                        ? undefined
                        : isStreaming
                          ? `${followUpHint} · ${finePointer ? "esc or " : ""}the stop button ends the run`
                          : queueHeld
                            ? `${followUpHint} · a follow-up is being edited`
                            : followUpHint
            }
            blockedWhy={
              awaitingFirstFrame
                ? "waiting for the host to be ready · your draft is kept"
                : wsStatus === "connected" &&
                    outgoingFull !== null &&
                    restorePhase === null &&
                    !sessionProfile.saving &&
                    !sessionProfile.awaitingDraftFacts
                  ? `${outgoingFull.limit} messages waiting · your text stays here`
                  : wsStatus === "connected" && sessionProfile.saving
                    ? profileFacts.saving
                      ? "saving this chat profile · your draft is kept"
                      : "saving repository access · your draft is kept"
                    : wsStatus === "connected" && sessionProfile.awaitingDraftFacts
                      ? "waiting for this chat profile · open chat policy to retry"
                      : wsStatus === "connected" && restorePhase !== null
                        ? `${restorePhase === "failed" ? "this conversation could not be restored" : "restoring this conversation"} · your draft is kept`
                        : wsStatus === "connected"
                          ? finishingHolds
                            ? `Sends when ${root.config.assistantName} has finished the last message.`
                            : undefined
                          : `${connectionIssue === "capacity" ? "the host is full" : connectionIssue === "refused" ? "the host refused the connection" : "needs the host"} · your draft is kept`
            }
            paletteOpen={showCommandPalette}
            palette={
              showCommandPalette ? (
                <CommandPalette
                  filter={slashFilter}
                  activeIndex={paletteActive}
                  onSelect={handleCommand}
                />
              ) : null
            }
            onPaletteMove={
              paletteMatches.length
                ? (step) =>
                    setPaletteIndex(
                      (paletteActive + step + paletteMatches.length) % paletteMatches.length,
                    )
                : undefined
            }
            attachMenuOpen={attachMenuOpen}
            attachments={attachments.map((a) => ({ previewUrl: a.previewUrl, name: a.name }))}
            tracks={tracks}
            onRemoveTrack={(id) => {
              trackUploads.remove(id);
              // The last of the view's content (#1112): it is an empty chat now,
              // out of Drafts, and the field is where the reader goes on.
              const current = root.stores.drafts.getState().drafts[draftId];
              if (trackUploads.files.length === 0 && !current?.text && !current?.attachments.length)
                focusField();
            }}
            onRetryTrack={(id) => trackUploads.retry(id)}
            files={
              filesOn
                ? {
                    queued: queuedFiles,
                    stored: draftFiles.flatMap((f) => {
                      if (f.file === photoSet) return [];
                      const frame = frameOf(root, f.file);
                      const placement =
                        f.lineage === draftId && isFramedImage(f.file)
                          ? framePlacement.get(f.file.fileId)
                          : undefined;
                      return {
                        file: f.file,
                        detached: f.lineage !== draftId,
                        ...(placement
                          ? {
                              image: {
                                placement,
                                ...(frame?.state === "ready"
                                  ? { previewUrl: frame.previewUrl }
                                  : {}),
                              },
                            }
                          : {}),
                      };
                    }),
                  }
                : undefined
            }
            onRemoveQueuedFile={(id) => fileQueue.remove(id)}
            onRetryQueuedFile={(id) => fileQueue.retry(id)}
            onRemoveStoredFile={(fileId) => {
              const current = root.stores.drafts.getState().drafts[draftId];
              if (current)
                root.stores.drafts.getState().edit(draftId, sessionId, {
                  files: draftFilesOf(current).filter((f) => f.file.fileId !== fileId),
                });
            }}
            fileAnnouncement={fileAnnouncement}
            status={
              <DraftIndicator
                draftId={draftId}
                queued={queuedFiles}
                photosWaiting={photos?.waiting ?? 0}
                photosFailed={photos?.send === "failed"}
                online={browserOnline && wsStatus === "connected"}
              />
            }
            uploadNotice={
              closedUploads?.length
                ? uploadNoticeCopy(closedUploads)
                : // With a photo set, its item says so.
                  closedPhotos && !photoSet && !photos
                  ? lostNote(closedPhotos)
                  : undefined
            }
            onDismissUploadNotice={() => {
              if (closedUploads?.length)
                root.localWork?.restore.setState((s) => ({
                  uploads: (s.uploads ?? []).filter((u) => !closedUploadsFor(u)),
                }));
              else takeLostPhotos(root.localWork, draftId, sessionId);
            }}
            attachErrors={attachErrors}
            provider={
              showProviderPicker
                ? {
                    label: displayProviderLabel,
                    locked: providerLocked,
                    menuOpen: providerMenuOpen,
                    options: providers.map((p) => ({ id: p.id, label: p.label })),
                    selectedId: displayProviderId,
                    defaultEffort: displayProvider?.thinkingLevel,
                    effortLevels,
                    selectedEffort,
                    suffix: codeChanges.code?.mode === "change" ? "changes code" : undefined,
                    effortExplanation:
                      selectedEffort &&
                      effort.requested &&
                      !effortLevels?.includes(effort.requested)
                        ? `${effort.requested} not supported`
                        : undefined,
                    ...(providerLocked && handoffEntry.shown
                      ? {
                          lockedAction: {
                            label: HANDOFF_ENTRY_LABEL,
                            detail: "starts a new linked chat; this one stays",
                            ...(handoffEntry.why ? { why: handoffEntry.why } : {}),
                            onSelect: () => {
                              setProviderMenuOpen(false);
                              handoffEntry.open();
                            },
                          },
                        }
                      : {}),
                  }
                : null
            }
            frameRef={frameRef}
            providerMenuRef={providerMenuRef}
            onChange={(value) => {
              if (capturing) return;
              setInput(value);
              setPaletteDismissed(false);
              setPaletteIndex(0);
            }}
            onSend={() => {
              if (capturing) return;
              // A slash command runs as clicking its row does; it is never sent.
              const command = commandForEnter();
              if (command) handleCommand(command);
              else if (canSend) handleSubmit();
            }}
            onStop={handleCancel}
            onMic={micMode === "pending" ? undefined : handleMicTap}
            onAttachToggle={() => {
              setAttachMenuOpen((v) => !v);
              if (photosOn) void primeCameraAccess().then(() => setCaptureOffered(cameraOffered()));
            }}
            onPickLibrary={() => {
              setAttachMenuOpen(false);
              libraryInputRef.current?.click();
            }}
            onPickTracks={() => {
              setAttachMenuOpen(false);
              trackInputRef.current?.click();
            }}
            onPickFiles={
              filesOn
                ? () => {
                    setAttachMenuOpen(false);
                    fileInputRef.current?.click();
                  }
                : undefined
            }
            onPickCamera={onCamera}
            cameraSubtitle={
              !photosFit || !captureOffered
                ? undefined
                : photosTaken
                  ? `Add to your ${photoCount(photosTaken)}`
                  : "Take one or more photos"
            }
            photos={
              photosOn && photos ? (
                <LazyChunkBoundary
                  label="photo-capture"
                  message="Couldn’t load the camera. Retry when back online."
                  resetKeys={[wsStatus === "connected", cameraTaps]}
                  onError={() => {
                    if (cancelOpening(root, photos.key)) cameraFailed.current = photos.key;
                  }}
                  onRetry={() => {
                    if (cameraFailed.current === photos.key) takePhotos(root, draftId, sessionId);
                  }}
                >
                  <LazyDraftPhotos
                    key={photos.key}
                    draftId={draftId}
                    sessionId={sessionId}
                    field={() => frameRef.current?.querySelector("textarea") ?? null}
                    attach={() => frameRef.current?.querySelector<HTMLElement>(ATTACH) ?? null}
                    onFailed={(sentence) => setAttachErrors([sentence])}
                  />
                </LazyChunkBoundary>
              ) : undefined
            }
            onPasteFiles={(files) => void addFiles(files)}
            onRecall={handleRecall}
            onEscape={() => setPaletteDismissed(true)}
            onRemoveAttachment={removeAttachment}
            onDismissErrors={() => setAttachErrors([])}
            onProviderToggle={() => setProviderMenuOpen((v) => !v)}
            onProviderSelect={(id) => {
              if (providerLocked) return;
              setSelectedProvider(id);
              const next = providers.find((profile) => profile.id === id);
              if (selectedEffort !== undefined) {
                const resolved = resolveThinkingLevel(
                  selectedEffort,
                  next?.supportedThinkingLevels ?? [],
                );
                setEffort({
                  key: sessionId,
                  level: resolved,
                  requested: resolved ? (effort.requested ?? selectedEffort) : undefined,
                });
                if (resolved !== selectedEffort) {
                  setEffortNotice(
                    resolved
                      ? `Effort changed from ${selectedEffort} to ${resolved} for this model`
                      : "This model has no effort setting; the next message uses its default",
                  );
                }
              }
            }}
            onProviderDismiss={() => {
              setProviderMenuOpen(false);
              setTimeout(
                () => frameRef.current?.querySelector<HTMLElement>("[data-model-trigger]")?.focus(),
                0,
              );
            }}
            onEffortSelect={(level) => {
              setEffortNotice("");
              setEffort({ key: sessionId, level: level ?? undefined });
              setInsertNotice(
                level
                  ? `Effort ${level} for the next message`
                  : `Default effort${displayProvider?.thinkingLevel ? ` ${displayProvider.thinkingLevel}` : ""} for the next message`,
              );
              setProviderMenuOpen(false);
              setTimeout(focusField, 0);
            }}
          />
          {knownVoiceDraft && (
            <p className="px-2 text-xs text-muted-foreground" data-voice-draft-explanation="">
              Voice draft · not submitted as a Brain task. The voice service already received audio.
              These words remain a draft for a separate Brain task. A voice reply does not submit
              this draft.
            </p>
          )}
        </div>
      )}
      <ConversationUnassignedGate onReview={() => queueMicrotask(focusField)} />
    </>
  );
});
