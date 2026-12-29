// The shared row's keyboard evidence (D52 §3, #1002): the composer focused,
// a coarse pointer and a visual viewport a keyboard has shortened, and the
// composer's drawn line count, including changes no event reports. Runs in a
// child process with happy-dom registered, so its DOM globals never reach
// another test file.
import { afterAll, expect, test } from "bun:test";

const CHILD_MARKER = "BRAIN_UI_REACT_SOFT_KEYBOARD_CHILD";

if (!process.env[CHILD_MARKER]) {
  test("soft keyboard evidence passes in an isolated process", async () => {
    const proc = Bun.spawn(["bun", "test", import.meta.path, "--timeout", "30000"], {
      cwd: import.meta.dir,
      env: { ...process.env, [CHILD_MARKER]: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0)
      throw new Error(`Isolated soft keyboard tests failed (${exitCode})\n${stdout}${stderr}`);
    expect(`${stdout}${stderr}`).toMatch(/\b3 pass\b/);
  });
} else {
  const { GlobalRegistrator } = await import("@happy-dom/global-registrator");
  GlobalRegistrator.register();
  const { enterActEnvironment, restoreActEnvironment } = await import("./act-environment.js");
  enterActEnvironment();
  const { act, renderHook } = await import("@testing-library/react");
  // After Testing Library's import: its own `afterAll`, registered as it loads,
  // writes the flag back, and Bun runs `afterAll` hooks in registration order.
  afterAll(restoreActEnvironment);
  const { useSoftKeyboard } = await import("../src/hooks/use-soft-keyboard.js");

  // A phone: a coarse pointer, and a visual viewport the test can shorten.
  const restore: Array<() => void> = [];
  function replace(target: object, key: string, value: unknown) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, value });
    restore.push(() => {
      if (descriptor) Object.defineProperty(target, key, descriptor);
      else Reflect.deleteProperty(target, key);
    });
  }
  afterAll(() => {
    for (const cleanup of restore.reverse()) cleanup();
  });
  replace(window, "matchMedia", (query: string) => ({ matches: query.includes("coarse") }));
  const viewport = Object.assign(new EventTarget(), { height: window.innerHeight });
  replace(window, "visualViewport", viewport);
  const observed = new Map<Element, ResizeObserverCallback>();
  replace(
    globalThis,
    "ResizeObserver",
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(field: Element) {
        observed.set(field, this.callback);
      }
      disconnect() {
        for (const [field, cb] of observed) if (cb === this.callback) observed.delete(field);
      }
    },
  );
  const resize = (field: Element, lines: number) =>
    act(async () => {
      const entry = {
        target: field,
        contentBoxSize: [{ blockSize: lines * 20 }],
        contentRect: { height: lines * 20 },
      };
      observed.get(field)?.([entry as unknown as ResizeObserverEntry], {} as ResizeObserver);
    });
  let reads = 0;
  const style = getComputedStyle;
  replace(globalThis, "getComputedStyle", (field: Element) => {
    reads++;
    return style(field);
  });
  function composer() {
    const field = document.createElement("textarea");
    field.setAttribute("data-composer", "");
    field.style.lineHeight = "20px";
    field.style.padding = "10px";
    for (const key of ["scrollHeight", "offsetHeight"])
      Object.defineProperty(field, key, {
        get() {
          reads++;
          return 40;
        },
      });
    document.body.append(field);
    return field;
  }
  const settle = () => act(() => new Promise((r) => setTimeout(r, 10)));

  test("open needs the composer focused and the viewport shortened by a keyboard", async () => {
    const field = composer();
    const { result, unmount } = renderHook(() => useSoftKeyboard());
    await act(async () => {
      field.focus();
    });
    await settle();
    expect(result.current.open, "focused, but the viewport is whole").toBe(false);
    viewport.height = window.innerHeight - 300;
    await act(async () => {
      viewport.dispatchEvent(new Event("resize"));
    });
    expect(result.current.open).toBe(true);
    await act(async () => {
      field.blur();
    });
    await settle();
    expect(result.current.open, "the composer lost focus").toBe(false);
    unmount();
    expect(observed.has(field)).toBe(false);
    field.remove();
    viewport.height = window.innerHeight;
  });

  test("a composer that grows past three lines is counted as it types", async () => {
    const field = composer();
    const { result, unmount } = renderHook(() => useSoftKeyboard());
    await act(async () => {
      field.focus();
    });
    await settle();
    reads = 0;
    await act(async () => {
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(reads, "synchronous reads on input").toBe(0);
    await resize(field, 4);
    expect(result.current.composerLines).toBe(4);
    unmount();
    expect(observed.has(field)).toBe(false);
    field.remove();
  });

  test("a value cleared with no event, as an accepted send does, is counted again while the keyboard is up", async () => {
    const field = composer();
    viewport.height = window.innerHeight - 300;
    const { result, unmount } = renderHook(() => useSoftKeyboard());
    await act(async () => {
      field.focus();
    });
    await settle();
    await resize(field, 4);
    expect(result.current).toEqual({ open: true, composerLines: 4 });
    await resize(field, 1);
    expect(result.current.composerLines, "re-read while the keyboard is up").toBe(1);
    unmount();
    expect(observed.has(field)).toBe(false);
    field.remove();
    viewport.height = window.innerHeight;
  });
}
