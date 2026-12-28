/** A change to a follow-up that was refused, or may have been (#6590). */
export interface RefusedChange {
  /** The follow-up. */
  id: string;
  /** What the reader called it. */
  label: string;
  what: "deleted" | "moved" | "changed";
  /** Names a move in the host's answer. */
  moveId?: string;
  /** It was refused. Without it, it may have been: the host can still answer it. */
  certain: boolean;
  reason: string;
}

/**
 * What one chat's list says about its refused changes. Each one that was refused
 * for certain is named. Those that only may have been, for one reason, are one
 * sentence, which names a follow-up when it is about that one alone.
 */
export function noticeText(changes: readonly RefusedChange[] = []): string | undefined {
  const alike = (a: RefusedChange, b: RefusedChange) =>
    a.certain === b.certain && a.reason === b.reason && (!a.certain || a.id === b.id);
  const firsts = changes.filter((change, i) => changes.findIndex((c) => alike(c, change)) === i);
  const said = firsts.map((first) => {
    const { certain, id, label, reason } = first;
    const group = changes.filter((change) => alike(change, first));
    const one = group.every((change) => change.id === id);
    const what = [...new Set(group.map((change) => change.what))].sort().join(" or ");
    return `${one ? `“${label}”` : "Some follow-ups"} ${certain ? "was not" : "may not have been"} ${what}. ${reason}`;
  });
  return said.length ? said.join(" ") : undefined;
}

/** The same request: what is known about it now replaces what was. */
const same = (a: RefusedChange, b: RefusedChange) =>
  a.id === b.id && a.what === b.what && a.moveId === b.moveId;

/** The other changes keep their words until each has its own answer. */
export const withRefused = (
  changes: readonly RefusedChange[] = [],
  more: readonly RefusedChange[],
): RefusedChange[] => [
  ...changes.filter((change) => !more.some((other) => same(change, other))),
  ...more,
];
