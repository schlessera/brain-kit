import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolveBrowserPin } from "../../scripts/captures/provenance.ts";
import { repository } from "./export-recipe.ts";

// The release snapshot is a reviewed output. Use the same immutable browser
// image as editorial captures and expose only a staging directory for writes.
const { image } = await resolveBrowserPin(repository);
const security: string[] = JSON.parse(
  execFileSync("docker", ["info", "--format", "{{json .SecurityOptions}}"], { encoding: "utf8" }),
);
const rootless = security.includes("name=rootless");
const stage = `${repository}/website/.astro`;
execFileSync(
  "docker",
  [
    "run",
    "--rm",
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--tmpfs",
    "/tmp:rw,exec,nosuid,mode=1777",
    "--shm-size=1g",
    "--user",
    rootless ? "0:0" : `${process.getuid!()}:${process.getgid!()}`,
    "-v",
    `${repository}:/repo:ro`,
    "-v",
    `${stage}:/repo/website/.astro`,
    "-v",
    `${realpathSync(process.execPath)}:/usr/local/bin/bun:ro`,
    "-e",
    "HOME=/tmp",
    "-w",
    "/repo",
    image,
    "bun",
    "website/scripts/generate-shares.ts",
    "--stage",
    image,
  ],
  { stdio: "inherit" },
);
