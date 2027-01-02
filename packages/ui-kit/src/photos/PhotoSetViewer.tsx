/**
 * The photo set viewer (#6583, design on #6580 §2, §5, §6 B1–B3 and D2–D4,
 * §8): one numbered strip and stage for the review of a set that is not sent
 * yet and for a sent set, so a number means the same photo in both.
 *
 * The caller owns the photos, their numbers and the shown number. A number
 * belongs to one photo and is never given to another, so when the shown photo
 * leaves the set the next one takes its place, or the one before the end.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";

import type { OverlayCloseReason, OverlayProps } from "../chrome/Overlay.js";
import { ImageEditorFrame } from "../images/ImageEditorFrame.js";
import { useAnnounceOnce, useAnnouncer, type Announcement } from "../internal/use-announcer.js";
import { useKeepFocusInside } from "../internal/use-keep-focus-inside.js";
import { Button } from "../primitives/Button.js";
import { Icon } from "../primitives/Icon.js";
import { IconButton } from "../primitives/IconButton.js";
import { PhotoNotice, PhotoStageText, PhotoStatusText } from "./PhotoNotice.js";
import { notShown, PhotoStage } from "./PhotoStage.js";
import { PhotoStrip } from "./PhotoStrip.js";
import {
  deletedText,
  failureNotice,
  failureOf,
  photoCount,
  photoState,
  type PhotoFailure,
  type PhotoNoticeText,
  type PhotoState,
} from "./photo-set.js";

interface ViewedPhoto {
  /** The photo's own number. Gaps are deleted photos. */
  number: number;
  /** The stored photo. Read for the shown photo and the two beside it. */
  src: string;
  /** Its thumbnail. Read for the photos in and near the visible strip. */
  thumb: string;
}

/** A photo of a set that is not sent yet. */
export interface ReviewPhoto extends ViewedPhoto {
  /** `stored` when left out. */
  state?: PhotoState;
}

/** A photo of a sent set. */
export interface SentPhoto extends ViewedPhoto {
  /** The host answered that it does not have it any more. */
  missing?: boolean;
  /** It did not load for another reason, such as the connection. `missing` wins over it. */
  failed?: boolean;
}

interface ViewerBase {
  /** An empty set shows nothing: close it when the last photo is deleted. */
  open: boolean;
  /** The number of the photo on screen. */
  selected: number;
  onSelect: (number: number) => void;
  /** X, back or Escape. */
  onClose: (reason: OverlayCloseReason) => void;
  /** Where focus goes on close; the opener by default. */
  returnFocus?: OverlayProps["returnFocus"];
}

export interface PhotoSetReviewProps extends ViewerBase {
  mode: "review";
  /** In ascending order of `number`. */
  photos: readonly ReviewPhoto[];
  /** `camera`: the capture screen runs behind it. `message`: opened from the composer. */
  from: "camera" | "message";
  /** Back to camera, or Take more. Leave it out where there is no camera to go to. */
  onCamera?: () => void;
  /** One press deletes one photo; there is no question and no undo. */
  onDelete: (number: number) => void;
  onRetry: (number: number) => void;
}

export interface PhotoSetSentProps extends ViewerBase {
  mode: "sent";
  /** In ascending order of `number`. */
  photos: readonly SentPhoto[];
  /** The set's size, such as `14.2 MB`. */
  size: string;
  /** A picture did not load: mark the photo as `missing` if the host says so, else as `failed`. */
  onLoadError?: (number: number) => void;
  /** Try again on a missing or failed photo. */
  onReload: (number: number) => void;
}

export type PhotoSetViewerProps = PhotoSetReviewProps | PhotoSetSentProps;

export function PhotoSetViewer(p: PhotoSetViewerProps) {
  const photos: readonly (ReviewPhoto & SentPhoto)[] = p.photos;
  const after = photos.findIndex((photo) => photo.number >= p.selected);
  const index = after === -1 ? photos.length - 1 : after;
  const photo = photos[index];
  // Mounted per opening: a typed number and its notice do not outlive the viewer.
  return p.open && photo ? <Viewer {...p} photos={photos} index={index} photo={photo} /> : null;
}

type ViewerProps = PhotoSetViewerProps & {
  photos: readonly (ReviewPhoto & SentPhoto)[];
  index: number;
  photo: ReviewPhoto & SentPhoto;
};

function Viewer(p: ViewerProps) {
  const { photos, index, photo } = p;
  const { number } = photo;
  const statusId = useId();
  const noticeId = useId();
  const textId = useId();
  const thumb = useRef<HTMLButtonElement>(null);
  const again = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const takeFocus = useRef(false);
  /** What is typed; null shows the photo on screen. */
  const [typed, setTyped] = useState<string | null>(null);
  /** The notice about an asked number that has no photo. */
  const [asked, setAsked] = useState<string | null>(null);
  // Both belong to the photo they were typed on, also when the caller changes it.
  const [on, setOn] = useState(number);
  if (on !== number) {
    setOn(number);
    setTyped(null);
    setAsked(null);
  }
  const [changes, sayChange] = useAnnouncer("status", true);
  const [refusals, sayRefusal] = useAnnouncer("alert", true);

  const review = p.mode === "review";
  const missing = p.mode === "sent" && notShown(photo);
  const failures: PhotoFailure[] = [];
  if (review)
    for (const each of photos) {
      const reason = failureOf(each.state);
      if (reason) failures.push({ number: each.number, reason });
    }
  const failure = failures.find((f) => f.number === number);
  const notice: PhotoNoticeText | null = failure
    ? failureNotice([failure])
    : asked
      ? { icon: "fyi", tone: "neutral", text: asked }
      : null;
  const missingText = photo.missing
    ? {
        title: `Photo ${number} can't be shown`,
        body: "The host doesn't have this photo any more. The other photos are still here.",
      }
    : {
        title: `Photo ${number} couldn't be loaded`,
        body: "Check the connection, then try again. The other photos are still here.",
      };

  // A photo that fails while the review is open is said here: the capture
  // screen behind it is inert.
  const said: Announcement[] = failures.map((f) => ({
    key: `failed ${f.number}`,
    text: failureNotice(failures)!.text,
    assertive: true,
  }));
  if (missing)
    said.push({
      key: `${photo.missing ? "missing" : "failed to load"} ${number}`,
      text: `${missingText.title}. ${missingText.body}`,
      assertive: true,
    });
  const regions = useAnnounceOnce(
    true,
    said.map((a) => a.key),
    said,
  );

  const rest = () => (missing ? again.current : null) ?? thumb.current;
  const shown = useRef<number | null>(null);
  const deleted = useRef(false);
  useLayoutEffect(() => {
    const before = shown.current;
    shown.current = number;
    if (before === number) return;
    // Opening, a typed number, or the shown photo left the set: the photo now
    // on screen takes focus.
    deleted.current = before !== null && !photos.some((each) => each.number === before);
    if (before === null || deleted.current || takeFocus.current) rest()?.focus();
    takeFocus.current = false;
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the shown number is the event; the rest is this commit's.
  }, [number]);
  useLayoutEffect(() => {
    if (missing) again.current?.focus();
  }, [missing, number]);
  useKeepFocusInside(true, rest);

  const announced = useRef<number | null>(null);
  useEffect(() => {
    const before = announced.current;
    announced.current = number;
    if (before === null || before === number) return;
    if (deleted.current) sayChange(deletedText(before, photos.length));
    // A thumbnail that took focus has said its own name.
    else if (document.activeElement !== thumb.current) sayChange(`Photo ${number}`);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- as above.
  }, [number, sayChange]);

  const select = (next: number) => {
    setTyped(null);
    setAsked(null);
    if (next !== number) p.onSelect(next);
  };
  const step = (by: number) => {
    const next = photos[index + by];
    if (next) select(next.number);
  };
  const go = (event: FormEvent) => {
    event.preventDefault();
    const text = (typed ?? "").trim();
    if (!/^\d+$/.test(text)) return;
    const wanted = Number(text);
    if (photos.some((each) => each.number === wanted)) {
      // Leaving the field closes the phone's keyboard over the picture.
      if (wanted === number) thumb.current?.focus();
      else takeFocus.current = true;
      select(wanted);
      return;
    }
    const refusal =
      wanted > 0 && wanted < photos.at(-1)!.number
        ? `Photo ${wanted} was deleted before sending.`
        : `There is no photo ${wanted}.`;
    setAsked(refusal);
    sayRefusal(refusal);
    field.current?.focus();
  };

  const status = review
    ? {
        ...photoState(photo.state),
        text: `${photoCount(photos.length)} · ${photoState(photo.state).text}`,
      }
    : { text: `${photoCount(photos.length)} · ${p.size}` };

  return (
    <ImageEditorFrame
      open={p.open}
      title={`Photo ${number}`}
      closeLabel="Close"
      onClose={p.onClose}
      data-photo-set-viewer={p.mode}
      capture={{
        status: <PhotoStatusText id={statusId} status={status} />,
        describedBy: [statusId, notice && noticeId, missing && textId].filter(Boolean).join(" "),
        returnFocus: p.returnFocus,
        notice: notice ? (
          <PhotoNotice
            id={noticeId}
            notice={notice}
            onRetry={p.mode === "review" ? () => p.onRetry(number) : undefined}
          />
        ) : null,
      }}
      toolbar={
        <div className="bk-photo-viewer-bar">
          <PhotoStrip photos={photos} index={index} onSelect={select} selectedRef={thumb} />
          {p.mode === "review" ? (
            <div className="bk-photo-viewer-acts">
              <Button
                label="Delete"
                ariaLabel={`Delete photo ${number}`}
                icon="trash"
                tone="danger"
                block={false}
                onClick={() => p.onDelete(number)}
                style={{ minHeight: 44 }}
              />
              {p.onCamera ? (
                <Button
                  label={p.from === "camera" ? "Back to camera" : "Take more"}
                  block={false}
                  onClick={p.onCamera}
                  style={{ minHeight: 44 }}
                />
              ) : null}
            </div>
          ) : (
            <form className="bk-photo-viewer-acts" data-goto="" onSubmit={go}>
              {/* `busy` keeps focus on the button at either end of the set. */}
              <IconButton
                name="Previous photo"
                glyph={<Icon icon="back" size={20} />}
                busy={index === 0}
                onClick={() => step(-1)}
              />
              <label className="bk-photo-goto">
                <span>Photo</span>
                <input
                  ref={field}
                  aria-label="Go to photo number"
                  type="text"
                  inputMode="numeric"
                  enterKeyHint="go"
                  autoComplete="off"
                  value={typed ?? String(number)}
                  onChange={(event) => setTyped(event.target.value)}
                  onFocus={(event) => event.target.select()}
                />
              </label>
              <IconButton
                name="Next photo"
                glyph={<Icon icon="next" size={20} />}
                busy={index === photos.length - 1}
                onClick={() => step(1)}
              />
            </form>
          )}
        </div>
      }
    >
      <PhotoStage
        photos={photos}
        index={index}
        onSelect={select}
        onLoadError={p.mode === "sent" ? p.onLoadError : undefined}
        missing={
          <PhotoStageText id={textId} icon="camera-off" {...missingText}>
            <Button
              buttonRef={again}
              label="Try again"
              block={false}
              onClick={() => p.mode === "sent" && p.onReload(number)}
              style={{ minHeight: 44 }}
            />
          </PhotoStageText>
        }
      />
      {regions}
      {changes}
      {refusals}
    </ImageEditorFrame>
  );
}
