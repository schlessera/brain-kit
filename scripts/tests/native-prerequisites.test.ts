import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Execute the Dockerfile's actual shell with offline package-manager doubles.
// Real mirror recovery and package equivalence also need the Docker build receipt.
const dockerfile = readFileSync(new URL("../native-proof/Dockerfile", import.meta.url), "utf8");
const command = dockerfile
  .slice(dockerfile.indexOf("RUN ") + 4, dockerfile.indexOf("\nENTRYPOINT"))
  .replace(/\\\n/g, "");

const archive = "http://archive.ubuntu.com/ubuntu/";
const security = "http://security.ubuntu.com/ubuntu/";
const sources = `Types: deb
URIs: ${archive}
Suites: noble noble-updates noble-backports
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: ${security}
Suites: noble-security
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
`;

type Phase = "update" | "download" | "install";

function run(...failures: Phase[]) {
  const dir = mkdtempSync(join(tmpdir(), "native-prerequisites-"));
  try {
    const list = join(dir, "ubuntu.sources");
    writeFileSync(list, sources);
    const script = `#!/bin/sh
read -r next remaining < "$PROBE_DIR/failures"
case " $* " in
  *" update "*) phase=update ;;
  *" --download-only "*) phase=download ;;
  *" --no-download "*) phase=install ;;
  # A plain install fetches archives first and can hit the same missing package.
  *" install "*) if [ "$next" = download ]; then phase=download; else phase=install; fi ;;
  *) exit 2 ;;
esac
cat "$PROBE_DIR/ubuntu.sources" >> "$PROBE_DIR/snapshots"
echo "$phase $*" >> "$PROBE_DIR/calls"
if [ "$phase" = "$next" ]; then
  echo "$remaining" > "$PROBE_DIR/failures"
  exit 100
fi
`;
    writeFileSync(join(dir, "failures"), failures.join(" ") + "\n");
    writeFileSync(join(dir, "apt-get"), script, { mode: 0o755 });
    writeFileSync(join(dir, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(dir, "rm"), '#!/bin/sh\necho cleanup >> "$PROBE_DIR/calls"\n', {
      mode: 0o755,
    });
    const isolated = command.replaceAll(
      "/etc/apt/sources.list.d/ubuntu.sources",
      '"$PROBE_DIR/ubuntu.sources"',
    );
    const result = Bun.spawnSync(["sh", "-ec", isolated], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, PROBE_DIR: dir },
    });
    const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
    const snapshots = readFileSync(join(dir, "snapshots"), "utf8");
    return {
      code: result.exitCode,
      calls,
      snapshots,
      phases: calls.map((line) => line.split(" ")[0]),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("native prerequisite build retries failed index refreshes before installing", () => {
  const result = run("update", "update");
  expect(result.code).toBe(0);
  expect(result.phases).toEqual(["update", "update", "update", "download", "install", "cleanup"]);
  for (const call of result.calls.filter((line) => line !== "cleanup")) {
    expect(call).toContain("Acquire::Retries=5");
    expect(call).toContain("Acquire::http::Timeout=30");
    expect(call).toContain("Acquire::https::Timeout=30");
    if (call.startsWith("update ")) expect(call).toContain("APT::Update::Error-Mode=any");
  }
});

test("native prerequisite build refuses persistent index failures after three attempts", () => {
  const result = run("update", "update", "update");
  expect(result.code).not.toBe(0);
  expect(result.phases).toEqual(["update", "update", "update"]);
});

test("a missing archive forces a fresh index and download before installing offline", () => {
  const result = run("download");
  expect(result.code).toBe(0);
  expect(result.phases).toEqual(["update", "download", "update", "download", "install", "cleanup"]);
  expect(result.calls[4]).toContain("--no-download");
  const install = result.calls[4]!.split(" install ")[1];
  expect(install).toContain("--no-install-recommends");
  for (const index of [1, 3]) expect(result.calls[index]!.split(" install ")[1]).toBe(install);
});

test("index and archive failures share one budget and never install an incomplete set", () => {
  const result = run("update", "download", "download");
  expect(result.code).not.toBe(0);
  expect(result.phases).toEqual(["update", "update", "download", "update", "download"]);
});

test("native prerequisite build does not hide a failed package install with cleanup", () => {
  const result = run("install");
  expect(result.code).toBe(100);
  expect(result.phases).toEqual(["update", "download", "install"]);
});

test("only failed downloads add the signed Ubuntu archive for the security suite, once", () => {
  const recovered = run("download", "download");
  const mirrored = sources.replace(`URIs: ${security}`, `URIs: ${security} ${archive}`);
  expect(recovered.code).toBe(0);
  expect(recovered.snapshots, "SECURITY_ARCHIVE_FALLBACK").toBe(
    sources.repeat(2) + mirrored.repeat(5),
  );
  expect(run("update").snapshots).toBe(sources.repeat(4));
  expect(run().snapshots).toBe(sources.repeat(3));
});
