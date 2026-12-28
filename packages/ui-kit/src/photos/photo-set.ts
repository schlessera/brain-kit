/**
 * The photo set's states and words (#6583, design on #6580 §6 and §7). The
 * capture screen, the viewer and the composer item all read this file, so one
 * state cannot be worded in two ways. Counts, numbers, sizes and URLs are the
 * caller's.
 */
import type { StatusIndicatorState } from "../chrome/StatusIndicator.js";
import type { IconName } from "../primitives/Icon.js";

/**
 * Why a taken photo is not on the host. `not-uploaded`: the upload failed.
 * `host-full`: the host refused it for space. `not-stored`: the host refused
 * it for another reason. `not-processed`: the phone could not prepare it, so
 * it never joined the set.
 */
export type PhotoFailureReason = "not-uploaded" | "host-full" | "not-stored" | "not-processed";

export interface PhotoFailure {
  number: number;
  reason: PhotoFailureReason;
}

/** What the status line says after the number of photos. */
export type PhotoSetStatus =
  /** Only after the host confirmed every photo. */
  | { state: "stored" }
  | {
      state: "uploading" | "offline" | "checking" | "not-uploaded" | "not-stored";
      /** How many photos are in this state. */
      photos: number;
    };

/** One photo's own state in the viewer. */
export type PhotoState =
  | "stored"
  | "uploading"
  | "offline"
  | "checking"
  | Exclude<PhotoFailureReason, "not-processed">;

/** `1 photo`, `12 photos`. */
export const photoCount = (count: number): string => (count === 1 ? "1 photo" : `${count} photos`);

/** What is said after a deletion, with the photos that are left. */
export const deletedText = (number: number, left: number): string =>
  `Photo ${number} deleted. ${left ? photoCount(left) : "No photos"} left.`;

export interface StatusText {
  /** The status indicator's glyph and tone; absent draws neither. */
  glyph?: StatusIndicatorState;
  text: string;
}

export function statusLine(count: number, status: PhotoSetStatus | undefined): StatusText {
  if (count === 0) return { text: "No photos yet" };
  const photos = photoCount(count);
  switch (status?.state) {
    case undefined:
      return { text: photos };
    case "stored":
      return { glyph: "success", text: `${photos} · all stored` };
    case "uploading":
      return { glyph: "active", text: `${photos} · ${status.photos} uploading` };
    case "offline":
      return { glyph: "queued", text: `${photos} · ${status.photos} waiting for connection` };
    case "checking":
      return { glyph: "unknown", text: `${photos} · checking ${status.photos}` };
    case "not-uploaded":
      return { glyph: "attention", text: `${photos} · ${status.photos} not uploaded` };
    case "not-stored":
      return { glyph: "attention", text: `${photos} · ${status.photos} not stored` };
  }
}

const PHOTO_STATES: Record<PhotoState, StatusText> = {
  stored: { text: "stored" },
  uploading: { glyph: "active", text: "uploading" },
  offline: { glyph: "queued", text: "waiting for connection" },
  checking: { glyph: "unknown", text: "checking" },
  "not-uploaded": { glyph: "attention", text: "not uploaded" },
  "host-full": { glyph: "attention", text: "not stored" },
  "not-stored": { glyph: "attention", text: "not stored" },
};

export const photoState = (state: PhotoState | undefined): StatusText =>
  PHOTO_STATES[state ?? "stored"];

/** The failure a photo's state names, or null when it is on its way or stored. */
export const failureOf = (
  state: PhotoState | undefined,
): Exclude<PhotoFailureReason, "not-processed"> | null =>
  state === "not-uploaded" || state === "host-full" || state === "not-stored" ? state : null;

export interface PhotoNoticeText {
  icon: IconName;
  tone: "red" | "gold" | "neutral";
  text: string;
  retry?: boolean;
}

/** What happened to several failed photos, when it is the same for all of them. */
const SEVERAL: Record<PhotoFailureReason, string> = {
  "not-uploaded": "didn't upload.",
  "host-full": "weren't stored.",
  "not-stored": "weren't stored.",
  "not-processed": "didn't work. Take them again.",
};

/** One notice for every failed photo; null when none failed. */
export function failureNotice(failures: readonly PhotoFailure[]): PhotoNoticeText | null {
  const first = failures[0];
  if (!first) return null;
  if (failures.length > 1) {
    const [same, other] = new Set(failures.map((f) => SEVERAL[f.reason]));
    return {
      icon: "stopped",
      tone: "red",
      text: `${failures.length} photos ${other ? SEVERAL["not-uploaded"] : same}`,
      // A refused or unprocessed photo cannot be sent again.
      retry: failures.some((f) => f.reason === "not-uploaded" || f.reason === "host-full"),
    };
  }
  const photo = `Photo ${first.number}`;
  switch (first.reason) {
    case "not-uploaded":
      return { icon: "stopped", tone: "red", text: `${photo} didn't upload.`, retry: true };
    case "host-full":
      return {
        icon: "unreachable",
        tone: "red",
        text: `${photo} wasn't stored. This host's attachment space is full.`,
        retry: true,
      };
    case "not-stored":
      return { icon: "unreachable", tone: "red", text: `${photo} wasn't stored.` };
    case "not-processed":
      return { icon: "stopped", tone: "red", text: `${photo} didn't work. Take it again.` };
  }
}

/** `photo 13`, `photos 13 to 15`, `photos 13, 15 and 18`. */
function numbered(numbers: readonly number[]): string {
  const sorted = [...numbers].sort((a, b) => a - b);
  if (sorted.length === 1) return `photo ${sorted[0]}`;
  const last = sorted.at(-1)!;
  if (last - sorted[0]! === sorted.length - 1) return `photos ${sorted[0]} to ${last}`;
  return `photos ${sorted.slice(0, -1).join(", ")} and ${last}`;
}

/** The note after a reload that lost photos on their way to the host. */
export const lostNote = (numbers: readonly number[]): string =>
  numbers.length === 1
    ? `The page closed before ${numbered(numbers)} was stored. Take it again if you need it.`
    : `The page closed before ${numbered(numbers)} were stored. Take them again if you need them.`;
