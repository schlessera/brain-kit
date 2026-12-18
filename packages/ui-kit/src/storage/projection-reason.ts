/**
 * Why a window has no projection. The same names as the history evidence
 * reasons the server reports; the kit keeps its own union so its props never
 * carry a wire type.
 */
export type HistoryEvidenceReason =
  | "no-observation"
  | "stale"
  | "future"
  | "incomplete"
  | "changed-scope"
  | "changed-capacity"
  | "gap"
  | "ordering"
  | "insufficient-count"
  | "insufficient-span"
  | "mixed-direction"
  | "single-burst"
  | "arithmetic";

/**
 * The approved copy after "no projection ·" for each reason (#4543 design
 * brief, Q2). `n` is the window's days, or the measurements a window needs for
 * `insufficient-count`; it comes from the caller, never from the kit.
 */
export function projectionReasonText(reason: HistoryEvidenceReason, n?: number): string {
  switch (reason) {
    case "no-observation":
      return "no measurements yet";
    case "stale":
      return "latest measurement is out of date";
    case "future":
      return "measurement time is ahead of the clock";
    case "incomplete":
      return "latest measurement is incomplete";
    case "changed-scope":
      return "volume changed in the window";
    case "changed-capacity":
      return "volume size changed in the window";
    case "gap":
      return n === undefined ? "gap inside the window" : `gap inside the ${n}-day window`;
    case "ordering":
      return "measurements out of order";
    case "insufficient-count":
      return n === undefined ? "too few measurements" : `too few measurements (needs ${n})`;
    case "insufficient-span":
      return n === undefined ? "too little history" : `under ${n} days of history`;
    case "mixed-direction":
      return "space went up and down; no steady rate";
    case "single-burst":
      return "one burst, not a steady rate";
    case "arithmetic":
      return "couldn't compute a rate";
  }
}
