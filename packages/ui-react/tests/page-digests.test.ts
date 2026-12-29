/** The control tests use to decide when the page's digests arrive (`fixtures/page-digests.ts`). */
import { expect, test } from "bun:test";
import { followDigests } from "./fixtures/page-digests.js";

const words = new TextEncoder().encode("Tie me to the mast.");
const own = () => Object.getOwnPropertyDescriptor(crypto.subtle, "digest");

test("a result asked for while held arrives only after the release, and settled covers what it asks for next", async () => {
  const before = own();
  const real = crypto.subtle.digest;
  const expected = await crypto.subtle.digest("SHA-256", words);
  const digests = followDigests();
  const read: ArrayBuffer[] = [];
  try {
    digests.hold();
    void (async () => {
      read.push(await crypto.subtle.digest("SHA-256", words));
      read.push(await crypto.subtle.digest("SHA-256", read[0]!));
    })();
    // Tasks pass, and the result is still held.
    for (let i = 0; i < 3; i++) await new Promise<void>((done) => setImmediate(done));
    expect([digests.pending(), read.length]).toEqual([1, 0]);
    digests.release();
    await digests.settled();
    expect([digests.pending(), read.length]).toEqual([0, 2]);
    expect(read[0]).toEqual(expected);
  } finally {
    await digests.restore();
  }
  expect(own()).toEqual(before);
  expect(crypto.subtle.digest).toBe(real);
});

test("a result at once is the real one, and needs no other task", async () => {
  const expected = await crypto.subtle.digest("SHA-256", words);
  const digests = followDigests();
  try {
    digests.atOnce();
    let read: ArrayBuffer | undefined;
    void crypto.subtle.digest("SHA-256", words).then((hash) => (read = hash));
    await Promise.resolve();
    expect(read).toEqual(expected);
  } finally {
    await digests.restore();
  }
});

test("a restore lets go of what is still held, and puts back a digest of the test's own", async () => {
  const mine = {
    value: crypto.subtle.digest,
    configurable: true,
    writable: true,
    enumerable: false,
  };
  Object.defineProperty(crypto.subtle, "digest", mine);
  try {
    const digests = followDigests();
    digests.hold();
    const held = crypto.subtle.digest("SHA-256", words);
    await digests.restore();
    expect((await held).byteLength).toBe(32);
    expect(own()).toMatchObject(mine);
  } finally {
    delete (crypto.subtle as { digest?: unknown }).digest;
  }
  expect(own()).toBeUndefined();
});
