import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { copyScriptClosure } from "../../tests/helpers/script-closure";

const repo = resolve(import.meta.dir, "../..");
const entry = "scripts/checks/check-dist-types.ts";
const dependency =
  "node_modules/loom/dist/index.d.ts(3,4): error TS2304: Cannot find name 'Thread'.";

test("dist checks ignore only recognized third-party declaration diagnostics", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-dist-"));
  try {
    copyScriptClosure(root, [entry]);
    for (const dir of ["packages", "api-report"])
      symlinkSync(join(repo, dir), join(root, dir), "dir");
    writeFileSync(join(root, "package.json"), '{"private":true}');
    const bin = join(root, "node_modules/.bin");
    mkdirSync(bin, { recursive: true });
    const check = async (stdout: string, code: number, stderr = "") => {
      const child = Bun.spawn([process.execPath, entry], {
        cwd: root,
        env: {
          ...process.env,
          TSRS_FAST: "1",
          TSRS_BINARY: "missing",
          OUT: stdout,
          ERR: stderr,
          CODE: String(code),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exit, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { exit, output: out + err };
    };
    const tsrs = join(bin, "tsrs");
    for (const name of ["tsc", "tsrs"])
      writeFileSync(
        join(bin, name),
        `#!${process.execPath}
const args = process.argv.slice(2);
if (import.meta.path.endsWith("/tsrs") && (process.env.TSRS_FAST || process.env.TSRS_BINARY || !args.includes("-p") || args[args.indexOf("--fast")+1] !== "false")) process.exit(9);
if (process.env.CODE === "-1") process.kill(process.pid, "SIGTERM");
process.stdout.write(process.env.OUT);
process.stderr.write(process.env.ERR);
process.exitCode = Number(process.env.CODE);
`,
        { mode: 0o755 },
      );
    for (const [label, out, code, err] of [
      ["silent failure", "", 2, ""],
      ["launcher failure", "", 1, "compiler unavailable"],
      ["unexpected exit", dependency, 9, ""],
      ["signal", "", -1, ""],
      ["mixed output", dependency + "\ncompiler terminated", 2, ""],
      ["stderr", dependency, 2, "compiler terminated"],
      ["config", "error TS2688: Cannot find type definition file for 'bun'.", 2, ""],
      [
        "probe",
        "node_modules/.brainkit-dist-type-probes/bun-consumers/core.probe.ts(1,2): error TS2305: Missing export",
        2,
        "",
      ],
      ["workspace", "packages/core/dist/index.d.ts(2,1): error TS2304: Missing type", 2, ""],
      [
        "tarball",
        dependency +
          "\n../consumer (Ithaca)/node_modules/@schlessera/brain/dist/index.d.ts(2,1): error TS2304: Missing type",
        2,
        "",
      ],
    ] as const) {
      const result = await check(out, code, err);
      expect(result.exit, label + "\n" + result.output).not.toBe(0);
      expect(result.output).toContain(err || out || (code === -1 ? "tsrs exited" : "exited 2"));
    }
    const ignored = await check(
      dependency + "\n  Types of property 'thread' are incompatible.\n",
      2,
    );
    expect(ignored.exit, ignored.output).toBe(0);
    expect(ignored.output).toContain("third-party");
    const clean = await check("", 0);
    expect(clean.exit, clean.output).toBe(0);
    expect(clean.output).toContain("node-consumers");
    expect(clean.output).toContain("bun-consumers");
    rmSync(tsrs);
    const missing = await check("", 0);
    expect(missing.exit, missing.output).not.toBe(0);
    expect(missing.output).toContain("tsrs");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
