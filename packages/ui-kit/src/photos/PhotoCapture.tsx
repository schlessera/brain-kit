/**
 * The photo capture screen (#6583, design on #6580 §1, §3, §6 A1–A17 and §8):
 * a live picture with a shutter, for as many photos as the owner takes.
 *
 * It holds no camera, upload or draft logic. The caller owns the camera, the
 * photos' numbers and counts, their URLs and every outcome; this component
 * draws them, decides which single notice shows, moves focus and speaks.
 */
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import type { OverlayCloseReason, OverlayProps } from "../chrome/Overlay.js";
import { ImageEditorFrame } from "../images/ImageEditorFrame.js";
import { useAnnounceOnce, useAnnouncer, type Announcement } from "../internal/use-announcer.js";
import { useKeepFocusInside } from "../internal/use-keep-focus-inside.js";
import { Button } from "../primitives/Button.js";
import { Icon } from "../primitives/Icon.js";
import { PhotoNotice, PhotoStageText, PhotoStatusText } from "./PhotoNotice.js";
import {
  deletedText,
  failureNotice,
  photoCount,
  statusLine,
  type PhotoFailure,
  type PhotoNoticeText,
  type PhotoSetStatus,
} from "./photo-set.js";

/** How long the picture answers a press, and how long a new photo is ringed. */
const FLASH_MS = 120;
const FRESH_MS = 600;
/** The notice about remaining space appears at this estimate. */
const ROOM_LOW = 20;

/**
 * `starting`: the camera was asked for and has not answered. `ready`: the
 * live picture runs. `blocked`, `missing` and `busy`: it could not start.
 * `stopped`: the phone took it away; only the owner starts it again.
 */
export type PhotoCaptureCamera = "starting" | "ready" | "blocked" | "missing" | "busy" | "stopped";

export interface PhotoCaptureProps {
  open: boolean;
  camera: PhotoCaptureCamera;
  /** The live picture: one `video` or `img`. Mounted only while `ready`. */
  picture: ReactNode;
  /** Photos in the set. From 1 to 0 while the screen is open is announced as a deletion. */
  count: number;
  /** Read when `count` is above 0. */
  status?: PhotoSetStatus;
  /** The newest photo. A higher number than before is a new photo, and is announced. */
  last?: { number: number; src?: string };
  /** Every photo that is not on the host and is not on its way. */
  failures?: readonly PhotoFailure[];
  /** The set reached its size limit: the shutter is off. */
  full?: boolean;
  /** Too many photos wait for processing: the shutter shows it. A press still counts. */
  catchingUp?: boolean;
  /** The estimate of how many more photos fit. Shown from 20 down. */
  roomFor?: number;
  /** Whether the torch is on. Leave it out when the camera reports none. */
  torch?: boolean;
  onTorch?: (on: boolean) => void;
  /** One call per press. The caller queues a press the camera is not ready for. */
  /** One press. False when it took no photo: the press then gives no sign of one. */
  onShutter: () => boolean;
  onFinish: () => void;
  /** X, back or Escape. The caller keeps the photos and stops the camera. */
  onClose: (reason: OverlayCloseReason) => void;
  /** The newest photo was pressed: open the review. */
  onReview: () => void;
  /** Send the failed photos again. */
  onRetry: () => void;
  /** Try again and Continue: ask for the camera again. */
  onStartCamera: () => void;
  onOpenCameraApp: () => void;
  /** Where focus goes on close; the opener by default. */
  returnFocus?: OverlayProps["returnFocus"];
}

const CAMERA: Record<
  Exclude<PhotoCaptureCamera, "ready">,
  { title: string; body: string; actions: readonly ("app" | "again" | "continue")[] }
> = {
  starting: {
    title: "Starting the camera",
    body: "If your phone asks, allow the camera.",
    actions: [],
  },
  blocked: {
    title: "Camera access is blocked",
    body: "Take a photo with your phone's camera app instead. To take many in a row, allow the camera for this app in your browser's settings.",
    actions: ["app", "again"],
  },
  missing: {
    title: "No camera found",
    body: "The browser found no camera on this device.",
    actions: ["app", "again"],
  },
  busy: {
    title: "The camera is in use",
    body: "Another app is using it. Close that app, then try again.",
    actions: ["again", "app"],
  },
  stopped: {
    title: "The camera was paused",
    body: "Your phone stopped it.",
    actions: ["continue"],
  },
};

const ACTION_LABELS = { app: "Open camera app", again: "Try again", continue: "Continue" } as const;

const OFFLINE = "Offline. Photos will upload when the connection is back.";

interface Condition {
  /** The keys of what this notice reports, one per failed photo. */
  keys: string[];
  notice: PhotoNoticeText;
  assertive?: boolean;
}

/** Every condition that has a notice, in the order they take the one place. */
function conditions(
  p: Pick<PhotoCaptureProps, "failures" | "full" | "catchingUp" | "roomFor">,
): Condition[] {
  const failures = p.failures ?? [];
  const refused = failures.find((f) => f.reason === "host-full");
  const failed = failureNotice(failures);
  const room = p.roomFor;
  const all: (Condition | false | null | undefined)[] = [
    p.full && {
      keys: ["full"],
      notice: {
        icon: "attention",
        tone: "gold",
        text: "These photos have reached 150 MB, the most one set can hold.",
      },
      assertive: true,
    },
    // The host's full space is one condition, however many photos it refused.
    refused && { keys: ["host-full"], notice: failureNotice([refused])!, assertive: true },
    failed && { keys: failures.map((f) => `failed ${f.number}`), notice: failed, assertive: true },
    p.catchingUp && {
      keys: ["catching-up"],
      notice: {
        icon: "later",
        tone: "neutral",
        text: "Your phone is catching up. One moment.",
      },
    },
    room !== undefined &&
      room > 0 &&
      room <= ROOM_LOW && {
        keys: ["room"],
        notice: {
          icon: "attention",
          tone: "gold",
          text: `Room for about ${room} more ${room === 1 ? "photo" : "photos"}.`,
        },
      },
  ];
  return all.filter((c): c is Condition => Boolean(c));
}

/** The value of the last call, for `ms` after it. */
function useFor<T>(ms: number): [T | undefined, (value: T) => void] {
  const [last, setLast] = useState<{ value: T } | null>(null);
  useEffect(() => {
    if (!last) return;
    const timer = setTimeout(() => setLast(null), ms);
    return () => clearTimeout(timer);
  }, [last, ms]);
  return [last?.value, (value) => setLast({ value })];
}

export function PhotoCapture(p: PhotoCaptureProps) {
  const noticeId = useId();
  const textId = useId();
  const shutter = useRef<HTMLButtonElement>(null);
  const finish = useRef<HTMLDivElement>(null);
  const primary = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const [flash, startFlash] = useFor<true>(FLASH_MS);
  /** The number of the photo that is ringed. */
  const [fresh, startFresh] = useFor<number>(FRESH_MS);
  const [changes, sayChange] = useAnnouncer("status", p.open);

  const failures = p.failures ?? [];
  const off = Boolean(p.full) || failures.some((f) => f.reason === "host-full");
  const waiting = !off && Boolean(p.catchingUp);
  const live = p.camera === "ready";
  const active = conditions(p);
  const shown = active[0];
  const text = p.camera === "ready" ? undefined : CAMERA[p.camera];
  const body =
    text && p.camera === "stopped" && p.count > 0
      ? `${text.body} Your ${photoCount(p.count)} ${p.count === 1 ? "is" : "are"} still here.`
      : text?.body;
  const offline = p.count > 0 && p.status?.state === "offline";

  const said: Announcement[] = [];
  if (text)
    said.push({
      key: p.camera,
      text: `${text.title}. ${body}`,
      assertive: p.camera !== "starting",
    });
  if (offline) said.push({ key: "offline", text: OFFLINE });
  if (shown)
    for (const key of shown.keys)
      said.push({ key, text: shown.notice.text, assertive: shown.assertive });
  const regions = useAnnounceOnce(
    p.open,
    [...said.map((a) => a.key), ...active.flatMap((c) => c.keys)],
    said,
  );

  // The newest number this opening has seen. Deleting the newest photo brings
  // an older one back, and that is not a new photo.
  const newest = useRef<number | null>(null);
  const number = p.last?.number ?? 0;
  useEffect(() => {
    if (!p.open) {
      newest.current = null;
      return;
    }
    const before = newest.current;
    newest.current = Math.max(before ?? 0, number);
    if (before === null || number <= before) return;
    sayChange(`Photo ${number} taken`);
    startFresh(number);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- `startFresh` only sets state; its identity is not an event.
  }, [p.open, number, sayChange]);

  // The review closes with the only photo, so its deletion is said here. The
  // composer's review opens this screen with the same change.
  const set = useRef({ count: p.count, number });
  useEffect(() => {
    const before = set.current;
    set.current = { count: p.count, number };
    if (p.open && before.count === 1 && p.count === 0 && before.number)
      sayChange(deletedText(before.number, 0));
  }, [p.open, p.count, number, sayChange]);

  const rest = () =>
    !live
      ? (primary.current ?? close.current)
      : off
        ? (finish.current ?? close.current)
        : shutter.current;
  // The state's own control takes focus on opening and when the camera changes.
  useLayoutEffect(() => {
    if (p.open) rest()?.focus();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- `rest` reads the refs of this commit.
  }, [p.open, p.camera]);
  // Going off takes the shutter's focus along; focus elsewhere stays.
  useLayoutEffect(() => {
    if (off && shutter.current && shutter.current.ownerDocument.activeElement === shutter.current)
      rest()?.focus();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- as above.
  }, [off]);
  useKeepFocusInside(p.open, rest);

  const press = () => {
    if (off || !p.onShutter()) return;
    startFlash(true);
    navigator.vibrate?.(15);
  };
  const actions = {
    app: p.onOpenCameraApp,
    again: p.onStartCamera,
    continue: p.onStartCamera,
  };

  return (
    <ImageEditorFrame
      open={p.open}
      title="Take photos"
      closeLabel="Close"
      onClose={p.onClose}
      data-photo-capture=""
      capture={{
        status: <PhotoStatusText status={statusLine(p.count, p.status)} />,
        describedBy: [text && textId, shown && noticeId].filter(Boolean).join(" ") || undefined,
        closeRef: close,
        returnFocus: p.returnFocus,
        actions:
          live && p.torch !== undefined ? (
            // raw-button: kit — The torch is a round toggle in the photograph chrome's ink.
            <button
              type="button"
              className="bk-capture-torch"
              aria-label="Torch"
              aria-pressed={p.torch}
              onClick={() => p.onTorch?.(!p.torch)}
            >
              <Icon icon="torch" size={18} />
            </button>
          ) : null,
        notice: shown ? (
          <PhotoNotice id={noticeId} notice={shown.notice} onRetry={p.onRetry} />
        ) : null,
      }}
      toolbar={
        <div className="bk-capture-controls">
          {live ? (
            // raw-button: kit — A camera's shutter is a ring and a disc, not a labelled button.
            <button
              ref={shutter}
              type="button"
              className="bk-capture-shutter"
              aria-label="Take photo"
              aria-disabled={off || undefined}
              data-state={off ? "off" : waiting ? "waiting" : flash ? "pressed" : undefined}
              onClick={press}
              // Holding Enter repeats the click; one press takes one photo.
              onKeyDown={(event: KeyboardEvent) => {
                if (event.repeat && event.key === "Enter") event.preventDefault();
              }}
            >
              <span className="bk-capture-shutter-disc">
                {waiting ? <Icon icon="loading" size={26} /> : null}
              </span>
            </button>
          ) : null}
          {p.count > 0 ? (
            <span className="bk-capture-finish">
              <Button
                buttonRef={finish}
                label="Finish"
                block={false}
                onClick={p.onFinish}
                style={{ minHeight: 44 }}
              />
            </span>
          ) : null}
          {p.count > 0 && p.last ? (
            // raw-button: kit — The newest photo is its own button: a picture with its number.
            <button
              type="button"
              className="bk-photo-thumb bk-capture-last"
              data-fresh={fresh === p.last.number ? "" : undefined}
              aria-label={`Review photos. Last: photo ${p.last.number}`}
              onClick={p.onReview}
            >
              {p.last.src ? <img src={p.last.src} alt="" /> : null}
              <span className="bk-photo-number">{p.last.number}</span>
            </button>
          ) : null}
        </div>
      }
    >
      {text ? (
        <PhotoStageText
          id={textId}
          icon={p.camera === "starting" ? "camera" : "camera-off"}
          title={text.title}
          body={body!}
        >
          {text.actions.length
            ? text.actions.map((action, i) => (
                <Button
                  key={action}
                  buttonRef={i === 0 ? primary : undefined}
                  label={ACTION_LABELS[action]}
                  tone={i === 0 ? "primary" : "quiet"}
                  block={false}
                  onClick={actions[action]}
                  style={{ minHeight: 44 }}
                />
              ))
            : null}
        </PhotoStageText>
      ) : (
        <div className="bk-capture-picture" data-flash={flash ? "" : undefined}>
          {p.picture}
        </div>
      )}
      {regions}
      {changes}
    </ImageEditorFrame>
  );
}
