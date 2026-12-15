// Report the Node environment before typecheck. The runner reports tsrs itself.
const { basename } = require("node:path");
const { totalmem, freemem } = require("node:os");
const { getHeapStatistics } = require("node:v8");
if (process.versions.bun || process.release.name !== "node") process.exit(1);
const typescriptApi = require(
  require.resolve("typescript/package.json", { paths: [process.cwd()] }),
).version;
console.log(
  `BRAIN_COMPILER_RUNTIME ${JSON.stringify({
    scope: "Node before typecheck, excluding native compiler memory",
    executable: basename(process.execPath),
    runtime: process.release.name,
    version: process.version,
    typescriptApi,
    nodeHeapLimitBytes: getHeapStatistics().heap_size_limit,
    capacity: {
      scope: "OS-visible memory; cgroup limit may be lower",
      totalBytes: totalmem(),
      freeBytes: freemem(),
    },
  })}`,
);
