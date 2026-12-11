/**
 * Settings words every place a Google disconnect names as unreachable (#5604
 * item 26): the host's list grows additively, and a value Settings has no words
 * for shows as its bare identifier.
 *
 * Keyless and offline.
 */
import { expect, test } from "bun:test";
import { GOOGLE_DISCONNECT_UNREACHABLE } from "../packages/ui-server/src/google/disconnect";
import { unreachableWords } from "../packages/ui-kit/src/google/google-settings";

test("Settings has words for every place disconnect names as unreachable (#5604 item 26)", () => {
  for (const place of GOOGLE_DISCONNECT_UNREACHABLE)
    expect(unreachableWords(place), `UNREACHABLE_WORDED ${place}`).not.toBe(place);
});
