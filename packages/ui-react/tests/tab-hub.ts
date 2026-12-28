import type { TabCoordinator, TabMessage } from "../src/lib/answer-delivery/tabs.js";

/**
 * Tabs in one process, for tests: every coordinator from one hub shares the
 * locks and hears the others' broadcasts (never its own, as with a real
 * BroadcastChannel). A lone coordinator is a single tab.
 */
export function createTabHub() {
  const members = new Set<{ deliver: (m: TabMessage) => void }>();
  const locks = new Map<string, Array<{ grant: () => void }>>();
  function grantNext(key: string) {
    const queue = locks.get(key);
    if (!queue || queue.length === 0) {
      locks.delete(key);
      return;
    }
    queue[0]!.grant();
  }
  const exclusives = new Map<string, Promise<unknown>>();
  return {
    tab(): TabCoordinator {
      const listeners = new Set<(message: TabMessage) => void>();
      const member = {
        deliver: (m: TabMessage) => {
          for (const listener of listeners) listener(structuredClone(m));
        },
      };
      members.add(member);
      const held = new Set<() => void>();
      return {
        post(message) {
          for (const other of members) if (other !== member) other.deliver(message);
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        claim(submissionId, onOwned) {
          const queue = locks.get(submissionId) ?? [];
          locks.set(submissionId, queue);
          let granted = false;
          let done = false;
          const entry = {
            grant: () => {
              if (done || granted) return;
              granted = true;
              onOwned();
            },
          };
          queue.push(entry);
          if (queue.length === 1) queueMicrotask(() => entry.grant());
          const letGo = () => {
            if (done) return;
            done = true;
            held.delete(letGo);
            const q = locks.get(submissionId) ?? [];
            const wasHead = q[0] === entry;
            q.splice(q.indexOf(entry), 1);
            if (wasHead) queueMicrotask(() => grantNext(submissionId));
          };
          held.add(letGo);
          return letGo;
        },
        exclusive(name, fn) {
          const before = exclusives.get(name) ?? Promise.resolve();
          const run = before.then(fn, fn);
          exclusives.set(
            name,
            run.catch(() => {}),
          );
          return run;
        },
        dispose() {
          for (const letGo of [...held]) letGo();
          listeners.clear();
          members.delete(member);
        },
      };
    },
  };
}
