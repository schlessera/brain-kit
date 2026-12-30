/** Reports which maintenance ledger a `captureOffline` probe reserves in (#6387). */
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reserveMaintenanceTemp } from "../../packages/host-runtime/src/server/maintenance-temp-budget.ts";
import { directory } from "../../packages/host-runtime/src/server/maintenance-temp-ledger.ts";

const allowance = 256 * 1024 ** 2;
const reservation = reserveMaintenanceTemp({ allowanceBytes: allowance, budgetBytes: allowance });
const { dev, ino } = statSync(directory());
reservation.release();
writeFileSync(
  join(process.argv[2]!, "requests.json"),
  JSON.stringify({ ledger: [dev, ino], path: reservation.directory }),
);
