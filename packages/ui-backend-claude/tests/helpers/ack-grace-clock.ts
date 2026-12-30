/** Test-local ownership of the runner's acknowledgement timer, never the native CLI. */
type Handle = ReturnType<typeof setTimeout>;
type Registration = {
  delay: number;
  due: number;
  fired: boolean;
  cleared: boolean;
  callback: () => void;
};

// Preserve real task/microtask delivery around every logical deadline.
export const nativeTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

export function ackGraceClock() {
  const registrations: Registration[] = [];
  const handles = new Map<Handle, Registration>();
  let now = 0;
  function setTimer(callback: () => void, delay: number): Handle {
    const registration = { delay, due: now + delay, fired: false, cleared: false, callback };
    const handle = {} as Handle;
    registrations.push(registration);
    handles.set(handle, registration);
    return handle;
  }
  return {
    setTimeout: setTimer,
    clearTimeout(handle: Handle | undefined) {
      if (handle === undefined) return;
      const registration = handles.get(handle);
      if (!registration) throw new Error("Unowned acknowledgement timer");
      registration.cleared = true;
    },
    registrations,
    pending: () => registrations.filter((entry) => !entry.fired && !entry.cleared).length,
    async advance(ms: number) {
      await nativeTurn();
      const target = now + ms;
      while (true) {
        const next = registrations
          .filter((entry) => !entry.fired && !entry.cleared && entry.due <= target)
          .sort((a, b) => a.due - b.due)[0];
        if (!next) break;
        now = next.due;
        next.fired = true;
        next.callback();
        await nativeTurn();
      }
      now = target;
      await nativeTurn();
    },
  };
}
