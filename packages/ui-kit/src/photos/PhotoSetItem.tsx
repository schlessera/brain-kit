/**
 * A photo set in the message (#6583, design on #6580 §4 and §6 C1–C6): one
 * item of one height for any number of photos. The caller owns the count, the
 * size, the preview URL and every outcome; removing a set of several photos
 * asks inside the item first, because most of them are not on screen.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";

import { useAnnounceOnce, useAnnouncer } from "../internal/use-announcer.js";
import { PreviewThumb } from "../internal/PreviewThumb.js";
import { Button } from "../primitives/Button.js";
import { Icon } from "../primitives/Icon.js";
import { IconButton } from "../primitives/IconButton.js";
import { PhotoStatusText } from "./PhotoNotice.js";
import { failureNotice, lostNote, photoCount, type PhotoFailure } from "./photo-set.js";

/** What the set still waits for. Leave it out when every photo is stored. */
export type PhotoSetItemStatus =
  | { state: "uploading" | "offline" | "checking"; photos: number }
  /** The overview for the agent is being made. */
  | { state: "preparing" };

export interface PhotoSetItemProps {
  /** Photos in the set, at least 1. */
  count: number;
  /** The first photo's thumbnail. */
  preview?: string;
  /** The set's size, such as `5.0 MB`. */
  size: string;
  status?: PhotoSetItemStatus;
  /** Photos that did not upload or were refused. */
  failures?: readonly PhotoFailure[];
  /** Numbers of photos a reload lost. Clear it when the set is opened, continued or sent. */
  lost?: readonly number[];
  /**
   * How many photos the capture screen that just closed has added. The item
   * says so once when this becomes a number. Clear it before the next capture.
   */
  added?: number;
  /** Open the review. */
  onOpen: () => void;
  /** The owner confirmed, or the set has one photo. The caller moves focus to the attach button. */
  onRemove: () => void;
  onRetry: () => void;
  /** Continue the set in the camera; offered beside the note about lost photos. Leave it out where there is no camera to go to. */
  onTakeMore?: () => void;
}

function waitingFor(status: PhotoSetItemStatus | undefined): string {
  switch (status?.state) {
    case undefined:
      return "";
    case "uploading":
      return ` · ${status.photos} uploading…`;
    case "offline":
      return ` · ${status.photos} waiting for connection`;
    case "checking":
      return ` · checking ${status.photos}`;
    case "preparing":
      return " · preparing overview…";
  }
}

/** What follows `12 photos added.`: the same states as the line above, in a sentence. */
function stillWaiting(status: PhotoSetItemStatus | undefined): string {
  if (!status || status.state === "preparing" || !status.photos) return "";
  switch (status.state) {
    case "uploading":
      return ` ${status.photos} still uploading.`;
    case "offline":
      return ` ${status.photos} waiting for connection.`;
    case "checking":
      return ` Checking ${status.photos}.`;
  }
}

export function PhotoSetItem(p: PhotoSetItemProps) {
  const lineId = useId();
  const noteId = useId();
  const questionId = useId();
  const [asking, setAsking] = useState(false);
  const keep = useRef<HTMLButtonElement>(null);
  const remove = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  const photos = photoCount(p.count);
  const failures = p.failures ?? [];
  const failure = failureNotice(failures);
  const lost = p.lost?.length ? lostNote(p.lost) : null;

  const said = failure
    ? failures.map((f) => ({ key: `failed ${f.number}`, text: failure.text, assertive: true }))
    : [];
  const alerts = useAnnounceOnce(
    true,
    said.map((a) => a.key),
    said,
  );
  const [arrival, sayArrival] = useAnnouncer("status", true);
  const rest = stillWaiting(p.status);
  const waiting = useRef(rest);
  useLayoutEffect(() => {
    waiting.current = rest;
  }, [rest]);
  useEffect(() => {
    if (p.added) sayArrival(`${photoCount(p.added)} added.${waiting.current}`);
  }, [p.added, sayArrival]);

  // Focus enters the question on Keep and goes back to ✕ after it.
  useLayoutEffect(() => {
    if (asking) keep.current?.focus();
    else if (asked.current) remove.current?.focus();
    asked.current = asking;
  }, [asking]);

  const ask = () => {
    if (p.count > 1) setAsking(true);
    else p.onRemove();
  };
  const picture = (
    <PreviewThumb
      src={p.preview}
      stack={p.count > 1}
      placeholder={<Icon icon="image" size={18} />}
    />
  );

  return (
    <div className="bk-photo-set" role="group" aria-label={photos} data-photo-set-item="">
      {asking ? (
        <div
          className="bk-photo-set-ask"
          role="alertdialog"
          aria-labelledby={questionId}
          aria-describedby={lineId}
          onKeyDown={(event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            setAsking(false);
          }}
        >
          <span className="bk-photo-set-open">
            {picture}
            <span className="bk-photo-set-text">
              <b id={questionId}>{`Remove ${photos}?`}</b>
              <span id={lineId} className="bk-photo-set-line">
                This can't be undone.
              </span>
            </span>
          </span>
          <span className="bk-photo-set-confirm">
            <Button
              buttonRef={keep}
              label="Keep"
              tone="ghost"
              size="sm"
              block={false}
              reach
              onClick={() => setAsking(false)}
            />
            <Button
              label="Remove"
              tone="danger"
              size="sm"
              block={false}
              reach
              onClick={() => {
                setAsking(false);
                p.onRemove();
              }}
            />
          </span>
        </div>
      ) : (
        <>
          {/* raw-button: kit — The item's own surface opens the review; a Button would restyle it. */}
          <button
            type="button"
            className="bk-photo-set-open bk-row"
            aria-label={`Open ${photos}`}
            aria-describedby={lost ? `${lineId} ${noteId}` : lineId}
            onClick={p.onOpen}
          >
            {picture}
            <span className="bk-photo-set-text">
              <b>{photos}</b>
              <span id={lineId} className="bk-photo-set-line">
                {failure ? (
                  // Its first sentence: the item keeps one height.
                  <PhotoStatusText
                    status={{ glyph: "attention", text: failure.text.split(".")[0]! }}
                  />
                ) : (
                  `${p.size}${waitingFor(p.status)}`
                )}
              </span>
            </span>
          </button>
          {(() => {
            const action = failure?.retry
              ? { label: "Retry", onClick: p.onRetry }
              : lost && p.onTakeMore
                ? { label: "Take more", onClick: p.onTakeMore }
                : null;
            return action ? (
              <span className="bk-photo-set-action">
                <Button
                  label={action.label}
                  tone="quiet"
                  size="sm"
                  block={false}
                  reach
                  onClick={action.onClick}
                />
              </span>
            ) : null;
          })()}
          <IconButton ref={remove} name={`Remove ${photos}`} icon="dismiss" onClick={ask} />
          {lost ? (
            <p id={noteId} className="bk-photo-set-note">
              {lost}
            </p>
          ) : null}
        </>
      )}
      {alerts}
      {arrival}
    </div>
  );
}
