import type { BrainUiServices } from "../root.js";
import { apiBaseFor } from "./backend.js";
import type { SharedFileMeta } from "@schlessera/brain-ui-sdk/protocol";
import { createTrackUploads, trackReady } from "./track-uploads.js";

/**
 * Track files staged for a message, per draft view and per root (#951): a
 * session's tracks stay with that session across remounts and never show
 * in another session's composer. A session's view is keyed by its session
 * id, so its tracks survive the draft id changing under it; the new-chat
 * view by its draft id. They are uploads staged on the host for the next
 * message, not draft content, and are not saved with the draft.
 */
type Entry = {
  uploads: ReturnType<typeof createTrackUploads>;
  listeners: Set<() => void>;
  changedAt: number;
};

/**
 * One root's queues, and who watches all of them (#1112): Sessions lists a
 * new chat that holds only tracks, and a reload waits while any queue holds
 * one, whichever view it belongs to. `version` moves on every change, so a
 * snapshot of the queues is stable between changes.
 */
type Registry = {
  entries: Map<string, Entry>;
  /** Queues of an earlier login (`DraftStoreState.parked`): stopped, and in no view. */
  parked: Map<string, Map<string, Entry>>;
  watchers: Set<() => void>;
  version: number;
  snapshot: { version: number; views: StagedTracks[] } | null;
  /** The page's leave guard while a queue holds a track (#1150), or null. */
  leaving: ((event: BeforeUnloadEvent) => void) | null;
};

const registries = new WeakMap<object, Registry>();

function registry(root: BrainUiServices): Registry {
  let reg = registries.get(root.stores);
  if (!reg) {
    reg = {
      entries: new Map(),
      parked: new Map(),
      watchers: new Set(),
      version: 0,
      snapshot: null,
      leaving: null,
    };
    registries.set(root.stores, reg);
  }
  return reg;
}

/** Every queue a reload would lose: the parked ones come back with their login or its account. */
const allQueues = (reg: Registry): Entry[] =>
  [reg.entries, ...reg.parked.values()].flatMap((entries) => [...entries.values()]);

const stagedIn = (reg: Registry): number =>
  allQueues(reg).reduce((count, entry) => count + entry.uploads.files.length, 0);

/**
 * Staged tracks live in this page only, so while any queue of this root
 * holds one, in any view or none and any upload state, leaving the page asks the
 * browser to confirm (#1150): a reload, closing the tab, navigating away.
 * The browser draws its own words, and may skip the prompt on a page the
 * user never interacted with. Owned by the root rather than a mounted
 * component, so a screen that replaces the app (the login gate) or a shell
 * without `AppShell` keeps it.
 */
function guardLeaving(reg: Registry) {
  if (typeof window === "undefined") return;
  const staged = stagedIn(reg) > 0;
  if (staged && !reg.leaving) {
    reg.leaving = (event) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", reg.leaving);
  } else if (!staged && reg.leaving) {
    window.removeEventListener("beforeunload", reg.leaving);
    reg.leaving = null;
  }
}

function changed(reg: Registry) {
  reg.version++;
  // Before the watchers: the update takeover is one, and reloads at once
  // when the last track goes. It must not meet this page's guard.
  guardLeaving(reg);
  for (const watch of [...reg.watchers]) watch();
}

/** The key a composer view's tracks live under. */
export const trackKey = (sessionId: string | null, draftId: string): string =>
  sessionId !== null ? `session:${sessionId}` : `draft:${draftId}`;

export function tracksFor(root: BrainUiServices, key: string): Entry {
  const reg = registry(root);
  let entry = reg.entries.get(key);
  if (!entry) {
    const listeners = new Set<() => void>();
    // The queue's tracks and their states: a notice that changes neither
    // (a composer reopening it reports its connection) is no change.
    let seen = "";
    const created: Entry = {
      uploads: createTrackUploads(root.request, apiBaseFor(root.config), () => {
        const now = created.uploads.files.map((t) => `${t.id}:${t.state}`).join("\n");
        if (now !== seen) {
          seen = now;
          created.changedAt = Date.now();
        }
        for (const l of listeners) l();
        changed(reg);
      }),
      listeners,
      changedAt: Date.now(),
    };
    entry = created;
    reg.entries.set(key, entry);
  }
  return entry;
}

/** A queue that holds at least one track, as Sessions and the reload guard read it. */
export interface StagedTracks {
  /** `draft:<id>` for a new chat, `session:<id>` for a session. */
  key: string;
  count: number;
  failed: number;
  /** Uploading, being read, or waiting for a connection. */
  pending: number;
  /** The last add, removal or state change. */
  changedAt: number;
}

/** Every nonempty queue of this root, as one snapshot that stays the same object until a queue changes. */
export function stagedTrackViews(root: BrainUiServices): StagedTracks[] {
  const reg = registry(root);
  if (reg.snapshot?.version === reg.version) return reg.snapshot.views;
  const views: StagedTracks[] = [];
  for (const [key, entry] of reg.entries) {
    const files = entry.uploads.files;
    if (files.length === 0) continue;
    views.push({
      key,
      count: files.length,
      failed: files.filter((t) => t.state === "failed").length,
      pending: files.filter(
        (t) => t.state === "uploading" || t.state === "parsing" || t.state === "paused",
      ).length,
      changedAt: entry.changedAt,
    });
  }
  reg.snapshot = { version: reg.version, views };
  return views;
}

/**
 * The uploaded tracks a view holds, by reference (#1014): the host paths a
 * message would name, never the files. A snapshot of the work context
 * keeps these; a reload does not bring the queue back (`tracks in this tab
 * only`, #1112).
 */
export function trackRefs(root: BrainUiServices, key: string): SharedFileMeta[] {
  const entry = registry(root).entries.get(key);
  return entry ? entry.uploads.files.filter(trackReady).map((t) => t.meta!) : [];
}

/** How many tracks a reload would lose. Those of an earlier login count, and are in no view. */
export const stagedTrackCount = (root: BrainUiServices): number => stagedIn(registry(root));

/** Any queue of this root holds a track: a reload would lose it. */
export const anyStagedTracks = (root: BrainUiServices): boolean => stagedTrackCount(root) > 0;

/** Called on every change to any of this root's queues, including a queue moving to its session. */
export function subscribeAllTracks(root: BrainUiServices, fn: () => void): () => void {
  const reg = registry(root);
  reg.watchers.add(fn);
  return () => {
    reg.watchers.delete(fn);
  };
}

/** The host accepted a message: the tracks it carried are its now. */
export function removeTracks(root: BrainUiServices, key: string, ids: readonly string[]): void {
  const entry = registry(root).entries.get(key);
  if (!entry) return;
  for (const id of ids) entry.uploads.remove(id);
}

/** The root is going: every staged upload is aborted, and none starts another. */
export function disposeTracks(root: BrainUiServices): void {
  const reg = registries.get(root.stores);
  if (!reg) return;
  for (const entry of allQueues(reg)) entry.uploads.dispose();
  reg.entries.clear();
  reg.parked.clear();
  changed(reg);
}

/** Another login: a new chat's tracks (`all`: every chat's) stop and wait for theirs. */
export function parkTracks(root: BrainUiServices, login: string, all: boolean): void {
  const reg = registries.get(root.stores);
  if (!reg) return;
  const away = new Map([...reg.entries].filter(([key]) => all || key.startsWith("draft:")));
  for (const key of away.keys()) reg.entries.delete(key);
  // Before any of them reports its stop: an update reload waits for all of them.
  reg.parked.set(login, away);
  for (const entry of away.values()) entry.uploads.setOnline(false);
  changed(reg);
}

/** Their login or its account is back: the tracks are in view and upload again. */
export function unparkTracks(root: BrainUiServices, login: string): void {
  const reg = registries.get(root.stores);
  const back = reg?.parked.get(login);
  if (!reg || !back) return;
  reg.parked.delete(login);
  for (const [key, entry] of back) {
    // A view opened meanwhile keeps its queue: its composer adds to that one.
    const shown = reg.entries.get(key);
    if (shown) {
      shown.uploads.adopt(entry.uploads.files);
      entry.uploads.dispose();
    } else reg.entries.set(key, entry);
  }
  // Once all of them are in view: one that starts reports it, and a reload waits for the others.
  for (const key of back.keys()) reg.entries.get(key)?.uploads.setOnline(true);
  changed(reg);
}

/** A new chat's first message named its session: what is staged there is the session's. */
export function moveTracks(root: BrainUiServices, from: string, to: string): void {
  const reg = registry(root);
  const entry = reg.entries.get(from);
  if (!entry || reg.entries.has(to)) return;
  reg.entries.delete(from);
  reg.entries.set(to, entry);
  changed(reg);
}

export function retireTracks(
  root: BrainUiServices,
  sessionId: string,
  drafts: ReadonlySet<string> = new Set(),
) {
  const reg = registries.get(root.stores);
  if (!reg) return;
  const keys = [trackKey(sessionId, ""), ...[...drafts].map((id) => trackKey(null, id))];
  let gone = false;
  for (const entries of [reg.entries, ...reg.parked.values()])
    for (const key of keys) {
      entries.get(key)?.uploads.dispose();
      gone = entries.delete(key) || gone;
    }
  if (gone) changed(reg);
}
