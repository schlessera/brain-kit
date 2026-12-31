/**
 * Every store a Google disconnect can name has words in the kit's disconnect flow (#5974): the server's purge steps
 * (`GOOGLE_HOST_STORES`, `googleWritePurgeSteps`) against `purgeWords`. Here, as neither package depends on the other.
 */
import { expect, test } from "bun:test";
import { purgeWords } from "../packages/ui-kit/src/google/google-settings.js";
import { GOOGLE_HOST_STORES } from "../packages/ui-server/src/google/disconnect-store.js";
import { googleWritePurgeSteps } from "../packages/ui-server/src/google/disconnect.js";

test("each store a Google disconnect names is shown in words, each its own (#5974)", () => {
  const steps = googleWritePurgeSteps({
    store: { purgeWrites: async () => 0 },
    ledger: () => {
      throw new Error("The purge does not run here.");
    },
  });
  const stores = [...GOOGLE_HOST_STORES, ...steps.map((step) => step.store)];
  expect(stores, "PURGE_STORES_CONTROL").toEqual(
    expect.arrayContaining(["google_write_receipts", "google_inverses", "google_sent_digests"]),
  );
  expect(
    stores.filter((store) => purgeWords(store) === store),
    "PURGE_STORES_WITHOUT_WORDS",
  ).toEqual([]);
  expect(new Set(stores.map(purgeWords)).size, "PURGE_WORDS_DISTINCT").toBe(stores.length);
  // A store a newer host names stays itself.
  expect(purgeWords("google_loom_threads"), "PURGE_UNKNOWN_STORE_AS_ITSELF").toBe(
    "google_loom_threads",
  );
});
