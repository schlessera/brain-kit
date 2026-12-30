/**
 * #6387: a `captureOffline` probe reserves maintenance space in a ledger of its
 * own. The default ledger is shared by every process of this user on the host,
 * so another run could otherwise make a captured turn's scratch read-only.
 */
import { expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { directory } from "../packages/host-runtime/src/server/maintenance-temp-ledger";
import { captureOffline } from "./helpers/provider-history";

const probe = resolve(import.meta.dir, "fixtures/offline-ledger-probe.ts");
const inode = (path: string) => {
  const { dev, ino } = statSync(path);
  return [dev, ino];
};

test("an offline probe reserves in its own ledger, at the path the product uses", async () => {
  const [first, second] = (await Promise.all([
    captureOffline(probe),
    captureOffline(probe),
  ])) as unknown as { ledger: number[]; path: string }[];
  expect(first!.path).toBe(directory());
  expect(existsSync(directory())).toBe(true);
  expect(first!.ledger, "OFFLINE_PROBE_SHARES_THE_HOST_LEDGER").not.toEqual(inode(directory()));
  expect(first!.ledger, "OFFLINE_PROBES_SHARE_ONE_LEDGER").not.toEqual(second!.ledger);
});
