import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { executeCaptures } from "../capture.ts";
import { comparableApproval, compareCaptures } from "./compare.ts";
import { outputDirectory } from "./provenance.ts";

export { comparableApproval, compareCaptures };

const representative = [
  "screens-chat-answer--chat-answer",
  "evidence-searchresultcard--result-set",
  "rank-five-reorder",
  "capture-search-keyless",
  "approval-roundtrip",
];

async function run(): Promise<void> {
  const root = resolve(import.meta.dir, "../..");
  const argv = process.argv.slice(2);
  let out = "tmp/feature-capture-verification",
    all = false,
    cache: string | undefined;
  for (let at = 0; at < argv.length; at++) {
    if (argv[at] === "--all") {
      all = true;
      continue;
    }
    if (argv[at] === "--out") {
      out = argv[++at];
      if (!out) throw new Error("Missing verification --out value");
      continue;
    }
    if (argv[at] === "--font-cache") {
      const value = argv[++at];
      if (!value) throw new Error("Missing --font-cache value");
      cache = resolve(root, value);
      continue;
    }
    throw new Error(`Unknown verification argument: ${argv[at]}`);
  }
  const directory = await outputDirectory(root, out);
  const destinations = [resolve(directory, "first"), resolve(directory, "second")] as const;
  const session = await executeCaptures({
    root,
    ids: all ? [] : representative,
    destinations: [
      { out: destinations[0], skipStorybookChecks: false },
      { out: destinations[1], skipStorybookChecks: true },
    ],
    cache,
  });
  const result = await compareCaptures(destinations[0], destinations[1], {
    expectedStorybookBuildSha256: session.storybook_build_sha256,
  });
  const paintCheck = Bun.spawn(
    [
      process.execPath,
      resolve(root, "scripts/captures/check-runtime-raster.ts"),
      resolve(directory, "paint-history"),
      ...(cache ? [cache] : []),
    ],
    { cwd: root, stdout: "inherit", stderr: "inherit", stdin: "ignore" },
  );
  if ((await paintCheck.exited) !== 0) throw new Error("Runtime paint-history verification failed");
  await writeFile(
    resolve(directory, "reproducibility.json"),
    JSON.stringify(result, null, 2) + "\n",
  );
  console.log(JSON.stringify(result));
}
if (import.meta.main)
  run().catch((error) => {
    console.error((error as Error).message);
    process.exitCode = 1;
  });
