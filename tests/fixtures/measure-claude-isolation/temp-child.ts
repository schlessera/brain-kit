// The measured script `temp-launcher.ts` relaunches: it makes a temp directory
// as the measurements do, prints its path, and waits to be stopped.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

console.log(mkdtempSync(join(tmpdir(), "probe-cwd-")));
setInterval(() => {}, 1 << 30);
