import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  BRIDGE_MCP_PREFIX,
  SHOW_BLOCK_TOOL_NAME,
  visibleToolName,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import { hostToolHistory } from "../agent/host-tool-names.js";
import type { BackendRegistry } from "../agent/backend.js";
import { openSqlite } from "../db/open.js";
import type { LocalOwnership } from "../local/ownership.js";

const BLOCK_NAMES = new Set([
  SHOW_BLOCK_TOOL_NAME,
  visibleToolName(SHOW_BLOCK_TOOL_NAME, BRIDGE_MCP_PREFIX),
  // Transcripts from before the server was renamed.
  visibleToolName(SHOW_BLOCK_TOOL_NAME, "mcp__brain_ui__"),
]);
/** One session's pins from several readings: a link any of them found stays. */
const union = (...lists: (readonly string[] | undefined)[]): string[] =>
  [...new Set(lists.flatMap((list) => list ?? []))].sort();
const PIN_FILE = ".brain/scratch-pins/pins.json";
type Snapshot = {
  version: 1;
  ready: boolean;
  sessions: Record<string, string[]>;
  local?: SharedPins;
};

/**
 * What local servers with a state directory each (#3138) keep beside the pins
 * they share. `brain` and a hosted server ignore it.
 */
interface SharedPins {
  /** Per session, the state directories whose server found it in its agent. Only they can release it. */
  states: Record<string, string[]>;
  /** The servers that have not read all their sessions yet, and since when: no prune until they have. */
  reading: Record<string, number>;
}
/** A server that can't be told dead looks again every hour, so one silent for longer than this is gone. */
const READING_TTL_MS = 2 * 60 * 60 * 1000;

type PinOwner = Pick<LocalOwnership, "instanceId" | "origin" | "alive">;

/** Conservative: extra pins cost space; a missed link costs retained content. */
export function scratchLinks(messages: SessionHistoryMessage[]): string[] {
  const paths = new Set<string>();
  const add = (raw: string) => {
    const interpretations = [raw];
    try {
      interpretations.push(decodeURIComponent(raw));
    } catch {
      /* Literal percent in a filename. */
    }
    for (const target of interpretations) {
      const normalized = target.replace(/^\.\//, "").replace(/^\/+/, "");
      // Keep encoded filename punctuation and URL fragment interpretations.
      for (let path of [normalized, normalized.split(/[?#]/)[0]!]) {
        if (
          !path.startsWith(".brain/scratch/") ||
          path.includes("\\") ||
          /[\u0000-\u001f\u007f]/.test(path) ||
          path.split("/").some((part) => !part || part === "." || part === "..")
        )
          continue;
        paths.add(path);
        while (/[),.;!\]]$/.test(path)) {
          path = path.slice(0, -1);
          if (path !== ".brain/scratch/") paths.add(path);
        }
      }
    }
  };
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    // Structured inline blocks can also expose artifact links in the answer.
    const surfaces = [
      message.content,
      JSON.stringify(message.blocks ?? []),
      ...message.toolCalls
        .filter((call) => BLOCK_NAMES.has(call.name))
        .map((call) => JSON.stringify(call.input)),
    ];
    const source = surfaces.join("\n");
    let text: string;
    try {
      text = decodeURIComponent(source);
    } catch {
      text = source;
    }
    for (const match of text.matchAll(
      /(?:\.brain(?:\/|%2f)scratch(?:\/|%2f)|%2ebrain%2fscratch%2f)[^\s<>"`'|]+/gi,
    ))
      add(match[0]);
    for (const match of text.matchAll(/"((?:\.\/)?\.brain\/scratch\/[^"\n]+)"/g)) add(match[1]!);
    for (const match of text.matchAll(
      /<((?:\.\/|\/)?\.brain\/scratch\/[^>\n]+)>|\[\[((?:\.\/)?\.brain\/scratch\/[^\]\n|]+)(?:\|[^\]\n]*)?\]\]/g,
    ))
      add(match[1] ?? match[2]!);
    for (const match of message.content.matchAll(/\/api\/files\/content\?([^\s<>"')]+)/g)) {
      const path = new URLSearchParams(match[1]).get("path");
      if (path) add(path);
    }
  }
  return [...paths].sort();
}

/**
 * Concrete server-to-CLI data bridge, not a dependency on core or its index.
 * A local server passes `own` (#3138): the file is then shared with other
 * servers, and it adds to what they wrote and releases only what is its own.
 */
export function createScratchPins(root: string, registry: BackendRegistry, own?: PinOwner) {
  let store: ReturnType<typeof openScratchPins> | undefined;
  let closed = false;
  // Pin storage is maintenance, not a startup prerequisite. Preserve the
  // server's existing ability to start with an unavailable brain; pruning
  // stays suspended and its ordinary warning records the failed setup.
  try {
    store = openScratchPins(root, registry, own);
  } catch {
    /* Retried by refresh/record. */
  }
  const get = () => {
    if (closed) throw new Error("Scratch pin store is closed");
    return (store ??= openScratchPins(root, registry, own));
  };
  return {
    get file(): string {
      return store?.file ?? resolve(root, PIN_FILE);
    },
    close(): void {
      closed = true;
      store?.close();
    },
    record(sessionId: string, backendId: string, messages: SessionHistoryMessage[]): void {
      get().record(sessionId, backendId, messages);
    },
    async refresh(signal: AbortSignal): Promise<void> {
      signal.throwIfAborted();
      await get().refresh(signal);
    },
  };
}

function openScratchPins(root: string, registry: BackendRegistry, own?: PinOwner) {
  const canonical = realpathSync(root);
  const file = join(canonical, PIN_FILE);
  // Same anchored directory technique as the application route: a renamed
  // parent cannot redirect this host-side writer outside the brain.
  const descriptors: number[] = [];
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const openDirectory = (path: string): number => {
    const fd = openSync(path, flags);
    descriptors.push(fd);
    return fd;
  };
  const child = (parent: number, name: string): number => {
    const path = `/proc/self/fd/${parent}/${name}`;
    try {
      mkdirSync(path, { mode: 0o750 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    return openDirectory(path);
  };
  let closed = false;
  const close = () => {
    closed = true;
    for (const fd of descriptors.splice(0).reverse()) closeSync(fd);
  };
  let dir: string;
  try {
    const rootFd = openDirectory(canonical),
      brainFd = child(rootFd, ".brain");
    const pinFd = child(brainFd, "scratch-pins"),
      markerFd = child(brainFd, "scratch-pins-required");
    dir = `/proc/self/fd/${pinFd}`;
    // The independent marker survives losing the entire snapshot directory.
    // Both directories are operational state, never brain content.
    for (const fd of [pinFd, markerFd]) {
      try {
        writeFileSync(`/proc/self/fd/${fd}/.gitignore`, "*\n", { flag: "wx", mode: 0o640 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  } catch (error) {
    close();
    throw error;
  }
  let state: Snapshot = { version: 1, ready: false, sessions: {} };
  const lists = (value: unknown): value is Record<string, string[]> =>
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every(
      (paths) => Array.isArray(paths) && paths.every((path) => typeof path === "string"),
    );
  const load = () => {
    try {
      const fd = openSync(
        `${dir}/pins.json`,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        if (!fstatSync(fd).isFile()) throw new Error("scratch pins are not a regular file");
        const previous = JSON.parse(readFileSync(fd, "utf8")) as Snapshot;
        if (previous.version !== 1 || !lists(previous.sessions)) return;
        state.sessions = previous.sessions;
        const { states, reading } = previous.local ?? {};
        if (own)
          state.local = {
            states: lists(states) ? states : {},
            reading: reading && typeof reading === "object" ? reading : {},
          };
      } finally {
        closeSync(fd);
      }
    } catch {
      /* Backfill is mandatory before any deletion, including on restart. What this process last read stays. */
    }
  };
  load();
  const publish = () => {
    if (closed) throw new Error("Scratch pin store is closed");
    const tmp = join(dir, `.${randomUUID()}.tmp`);
    writeFileSync(tmp, JSON.stringify(state), { flag: "wx", mode: 0o640 });
    try {
      renameSync(tmp, `${dir}/pins.json`);
    } finally {
      try {
        unlinkSync(tmp);
      } catch {
        /* published or already gone */
      }
    }
  };
  /**
   * Change the snapshot and publish it. Local servers share the file, so one
   * changes it only while it holds the lock and starts from what is in it.
   * SQLite holds the lock: the kernel frees it when a process dies.
   */
  const update = (change: () => void) => {
    if (closed) throw new Error("Scratch pin store is closed");
    if (!own) {
      change();
      return publish();
    }
    const path = `${dir}/lock.db`;
    try {
      writeFileSync(path, "", { flag: "wx", mode: 0o640 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (!lstatSync(path).isFile()) throw new Error("scratch pin lock is not a regular file");
    const lock = openSqlite(path, { readwrite: true });
    try {
      lock.exec("PRAGMA busy_timeout = 5000");
      lock.exec("BEGIN IMMEDIATE");
      load();
      change();
      const { reading } = shared();
      for (const [instance, since] of Object.entries(reading)) {
        const alive = own.alive(instance);
        if (alive === false || (alive === null && !(Date.now() - since < READING_TTL_MS)))
          delete reading[instance];
      }
      state.ready = Object.keys(reading).length === 0;
      publish();
    } finally {
      lock.close();
    }
  };
  const shared = (): SharedPins => (state.local ??= { states: {}, reading: {} });
  /** Nothing may be pruned until this server has read every session. */
  const suspend = () =>
    update(() => {
      state.ready = false;
      if (own) shared().reading[own.instanceId] = Date.now();
    });
  /** This server's agent has the session. */
  const found = (key: string) => {
    if (own) shared().states[key] = union(shared().states[key], [own.origin]);
  };
  try {
    suspend();
  } catch (error) {
    close();
    throw error;
  } // Crash or failed backfill leaves pruning suspended for every caller.
  let recordedDuringScan: Record<string, string[]> | null = null;
  // Backends cannot cancel reads. Coalesce a hung read across timer attempts.
  const reads = new Map<string, Promise<unknown>>();
  async function read<T>(key: string, work: () => Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    let pendingRead = reads.get(key);
    if (!pendingRead) {
      pendingRead = Promise.resolve().then(work);
      reads.set(key, pendingRead);
      const clear = () => {
        if (reads.get(key) === pendingRead) reads.delete(key);
      };
      void pendingRead.then(clear, clear);
    }
    let abort!: () => void;
    try {
      return await Promise.race([
        pendingRead as Promise<T>,
        new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason ?? new Error("Scratch pin scan aborted"));
          signal.addEventListener("abort", abort, { once: true });
        }),
      ]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  let pending: Promise<void> = Promise.resolve();
  const serialize = (work: () => Promise<void>): Promise<void> => {
    const next = pending.then(work);
    pending = next.catch(() => {});
    return next;
  };
  return {
    file,
    close,
    record(sessionId: string, backendId: string, messages: SessionHistoryMessage[]): void {
      const key = JSON.stringify([backendId, sessionId]);
      update(() => {
        const paths = union(state.sessions[key], scratchLinks(messages));
        state.sessions[key] = paths;
        if (recordedDuringScan) recordedDuringScan[key] = paths;
        found(key);
      });
    },
    refresh(signal: AbortSignal): Promise<void> {
      return serialize(async () => {
        // Do not trust a stale ready snapshot if enumeration or any read fails.
        suspend();
        const previous = { ...state.sessions };
        // A disabled/unavailable backend is not evidence of session deletion.
        const next: Record<string, string[]> = { ...previous };
        const listedHere = new Set<string>();
        recordedDuringScan = Object.create(null);
        try {
          for (const backend of await read("backends", () => registry.getBackends(), signal)) {
            signal.throwIfAborted();
            const listed = await read(
              JSON.stringify([backend.id, "list"]),
              () => backend.listSessions(),
              signal,
            );
            const ids = new Set(listed.map((session) => session.id));
            for (const session of listed) {
              signal.throwIfAborted();
              const messages = await read(
                JSON.stringify([backend.id, "history", session.id]),
                async () =>
                  hostToolHistory(await backend.getHistory(session.id), backend.bridgeToolPrefix),
                signal,
              );
              signal.throwIfAborted();
              const key = JSON.stringify([backend.id, session.id]);
              next[key] = union(previous[key], scratchLinks(messages));
              listedHere.add(key);
            }
            // First-party listings can degrade to a partial or empty array.
            // Confirm missing sessions through history before releasing pins;
            // an unreadable archive fails the whole scan safely.
            for (const [key, paths] of Object.entries(previous)) {
              let identity: unknown;
              try {
                identity = JSON.parse(key);
              } catch {
                continue;
              }
              if (
                !Array.isArray(identity) ||
                identity.length !== 2 ||
                identity[0] !== backend.id ||
                typeof identity[1] !== "string" ||
                ids.has(identity[1])
              )
                continue;
              // Another server's session: its absence here says nothing.
              if (own && !shared().states[key]?.includes(own.origin)) continue;
              const sessionId = identity[1];
              if (paths.length === 0) {
                delete next[key];
                continue;
              }
              const messages = await read(
                JSON.stringify([backend.id, "history", sessionId]),
                async () =>
                  hostToolHistory(await backend.getHistory(sessionId), backend.bridgeToolPrefix),
                signal,
              );
              signal.throwIfAborted();
              if (messages.length === 0) delete next[key];
              else next[key] = union(paths, scratchLinks(messages));
            }
          }
          signal.throwIfAborted();
          // A turn that ended during the scan adds its links; the scan may have
          // read others of that session after or before it.
          for (const [key, paths] of Object.entries(recordedDuringScan!))
            next[key] = union(next[key], paths);
          // Only complete enumeration releases deleted/out-of-retention sessions.
          update(() => {
            if (!own) {
              state = { version: 1, ready: true, sessions: next };
              return;
            }
            // Other servers may have written since: add to it, and take away only this one's word.
            const { states, reading } = shared();
            for (const key of Object.keys(previous)) {
              if (Object.hasOwn(next, key)) continue;
              states[key] = (states[key] ?? []).filter((origin) => origin !== own.origin);
              if (states[key].length) continue;
              delete states[key];
              delete state.sessions[key];
            }
            // One that its own server released meanwhile stays released.
            for (const [key, paths] of Object.entries(next))
              if (listedHere.has(key) || Object.hasOwn(state.sessions, key))
                state.sessions[key] = union(state.sessions[key], paths);
            for (const key of listedHere) found(key);
            delete reading[own.instanceId];
          });
        } catch (error) {
          suspend();
          throw error;
        } finally {
          recordedDuringScan = null;
        }
      });
    },
  };
}
