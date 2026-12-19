import { expect, test } from "bun:test";
import {
  eagerLazyChunk,
  preloadLazyChunks,
  registeredLazyChunks,
  type RegisteredLazyChunk,
} from "../src/lib/lazy-chunk.js";

const View = () => null;
const view = async () => ({ default: View });

/** Other files in the same process register their own surfaces: each test preloads only its own. */
const only =
  (...loaders: Array<() => Promise<unknown>>) =>
  (chunk: RegisteredLazyChunk) =>
    !loaders.includes(chunk.loader);

test("every eagerLazyChunk surface registers itself with its loader", () => {
  const load = view;
  const before = registeredLazyChunks().length;
  const chunk = eagerLazyChunk(load);
  const registered = registeredLazyChunks();
  expect(registered).toHaveLength(before + 1);
  const entry = registered.at(-1)!;
  expect(entry.loader).toBe(load);
  expect(entry.isLoaded()).toBe(false);
  expect(chunk.isLoaded()).toBe(false);
  // The list is a copy: a caller cannot drop a surface from the registry.
  (registered as RegisteredLazyChunk[]).length = 0;
  expect(registeredLazyChunks()).toHaveLength(before + 1);
});

test("preloadLazyChunks also loads the surfaces a loaded module builds, and leaves skipped ones cold", async () => {
  let inner: (() => Promise<{ default: typeof View }>) | undefined;
  let innerChunk: ReturnType<typeof eagerLazyChunk> | undefined;
  // Loading the outer module builds a further surface, as settings-panel builds its tabs.
  const outer = async () => {
    inner = async () => ({ default: View });
    innerChunk = eagerLazyChunk(inner);
    return { default: View };
  };
  const held = async () => ({ default: View });
  const outerChunk = eagerLazyChunk(outer);
  const heldChunk = eagerLazyChunk(held);
  await preloadLazyChunks(
    (chunk) => chunk.loader === held || (chunk.loader !== outer && chunk.loader !== inner),
  );
  expect(outerChunk.isLoaded()).toBe(true);
  expect(innerChunk?.isLoaded(), "the surface the loaded module built").toBe(true);
  expect(heldChunk.isLoaded(), "a skipped surface stays cold").toBe(false);
});

test("a surface that fails to load is tried once per call and left unloaded", async () => {
  let calls = 0;
  const broken = async (): Promise<{ default: typeof View }> => {
    calls++;
    throw new Error("Failed to fetch dynamically imported module");
  };
  const chunk = eagerLazyChunk(broken);
  await preloadLazyChunks(only(broken));
  expect(calls).toBe(1);
  expect(chunk.isLoaded()).toBe(false);
  await preloadLazyChunks(only(broken));
  expect(calls, "a later call tries again").toBe(2);
});
