/** Real compiler/output/Node consumers in private, byte-owned checkouts. */
import {
  chmodSync,
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BUILD_INPUTS, copyScriptClosure, TEST_RUNNER_INPUTS } from "./script-closure";
import { tsrsInputs } from "../../scripts/build-fingerprint";
const source = resolve(import.meta.dir, "../..");
const NODE_BIN = Bun.which("node");

/** Keep private copies so fixture mutations cannot touch installed or cached bytes. */
export function installFixtureTsrs(sourceRoot: string, destRoot: string): string {
  for (const { name, directory, files } of tsrsInputs(sourceRoot)) {
    if (name === "launcher") continue;
    for (const file of files) {
      const dest = join(destRoot, "node_modules", name, file);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(directory, file), dest, constants.COPYFILE_FICLONE);
    }
  }
  const binPath = join(destRoot, "node_modules/.bin/tsrs");
  mkdirSync(dirname(binPath), { recursive: true });
  const runtime = NODE_BIN ?? process.execPath;
  writeFileSync(
    binPath,
    `#!${process.execPath}\nconst child=Bun.spawn([${JSON.stringify(runtime)},new URL("../tsrs/bin/tsrs",import.meta.url).pathname,...process.argv.slice(2)],{stdout:"inherit",stderr:"inherit"});process.exitCode=await child.exited;\n`,
  );
  chmodSync(binPath, 0o755);
  return fixtureBinary(destRoot);
}

export function fixtureBinary(root: string) {
  const native = tsrsInputs(root).find((tool) => tool.binary)!;
  return join(native.directory, native.binary!);
}

/** Replace just the fixture native executable, keeping the real emitter and package version. */
export function changeFixtureCompiler(root: string) {
  const binary = fixtureBinary(root);
  renameSync(binary, binary + ".original");
  writeFileSync(
    binary,
    `#!${process.execPath}
import {readFileSync,writeFileSync} from "node:fs";
import {dirname,join} from "node:path";
const args=process.argv.slice(2);
const child=Bun.spawn([import.meta.path+".original",...args],{stdout:"inherit",stderr:"inherit"});
process.exitCode=await child.exited;
if (!process.exitCode) {
  const output=join(dirname(args[args.indexOf("-p")+1]),"dist/index.js");
  writeFileSync(output,readFileSync(output,"utf8").replace("cargo = 1","cargo = 2"));
}
`,
    { mode: 0o755 },
  );
  return () => {
    rmSync(binary);
    renameSync(binary + ".original", binary);
  };
}

export function invocationFixture(parent = tmpdir(), _options: { mutableCompiler?: boolean } = {}) {
  const root = mkdtempSync(join(parent, "odysseus-test-invocation-"));
  function write(path: string, bytes: string) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), bytes);
  }
  write(
    "package.json",
    JSON.stringify({
      name: "odysseus-invocation",
      private: true,
      type: "module",
      scripts: { test: "bun scripts/test.ts --timeout 30000" },
    }),
  );
  write("bun.lock", "{}\n");
  write(
    ".gitignore",
    "node_modules/\npackages/*/dist/\npackages/*/tsconfig.build.fingerprint.json\ntmp/\n",
  );
  write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        target: "ES2019",
        module: "ESNext",
        moduleResolution: "Bundler",
        types: [],
        skipLibCheck: true,
      },
    }),
  );
  copyScriptClosure(
    root,
    ["scripts/build.ts", "scripts/clean.ts", "scripts/test.ts"],
    [
      ...BUILD_INPUTS,
      ...TEST_RUNNER_INPUTS,
      {
        file: "scripts/unit-worker-entry.sh",
        reason: "the unit worker entry unit-workers.ts runs by path",
      },
      {
        file: "scripts/unit-queue-worker.ts",
        reason: "the dynamic queue worker unit-workers.ts runs by path",
      },
    ],
    source,
  );
  for (const file of [
    "packages/core/tests/cli-harness.ts",
    "packages/ui-react/tests/fixtures/runtime-package-build.ts",
    "packages/ui-react/tests/fixtures/runtime-hook-phases.ts",
  ])
    write(file, readFileSync(join(source, file), "utf8"));
  installFixtureTsrs(source, root);
  // unit-workers.ts records the TS6 API manifest inode to verify independent installs.
  const manifest = "node_modules/typescript/package.json";
  mkdirSync(dirname(join(root, manifest)), { recursive: true });
  copyFileSync(join(source, manifest), join(root, manifest));
  for (const name of ["ithaca", "troy"]) {
    write(
      `packages/${name}/package.json`,
      JSON.stringify({ name: `@odysseus/${name}`, version: "1.0.0", type: "module" }),
    );
    write(
      `packages/${name}/src/index.ts`,
      'export const cargo = 1; export const port = (value?: { name?: string }) => value?.name ?? "Ithaca";\n',
    );
    write(
      `packages/${name}/tsconfig.build.json`,
      JSON.stringify({
        extends: "../../tsconfig.json",
        compilerOptions: { outDir: "dist", rootDir: "src", declaration: true },
        include: ["src"],
      }),
    );
  }
  // The production coordinator with an actual child, and continuous real flock.
  write(
    "owner.ts",
    `import {ensureWorkspaceLease,inheritWorkspaceLease} from "./scripts/workspace-lease.mjs";
import {clearInvocation,prepareInvocation} from "./scripts/test-invocation";
const code=await ensureWorkspaceLease(import.meta.dir,"write");if(code!==undefined)process.exit(code);
clearInvocation();let active;let cancelled=false;
for(const signal of ["SIGINT","SIGTERM","SIGHUP"])process.on(signal,()=>{cancelled=true;active?.stop ? active.stop(signal) : active?.kill(signal)});
const preparation=await prepareInvocation(import.meta.dir,(process.env.ONLY||"ithaca,troy").split(","),child=>{active=child});
try { if(preparation.code||cancelled)process.exitCode=preparation.code||1;else {
active=Bun.spawn([process.execPath,"probe.ts"],inheritWorkspaceLease({stdio:["inherit","inherit","inherit"]}));process.exitCode=await active.exited;
}}finally{preparation.dispose()}
`,
  );
  return { root, write };
}

export const consumerProbe = `import {expect} from "bun:test";
import {readFileSync,writeFileSync,openSync,closeSync,renameSync,mkdirSync,cpSync,rmSync} from "node:fs";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {runtimePackageBuild} from "./packages/ui-react/tests/fixtures/runtime-package-build";
import {runtimeHookPhases} from "./packages/ui-react/tests/fixtures/runtime-hook-phases";
import {invocationBuild} from "./scripts/test-invocation";
const root=import.meta.dir;
const hook=()=>runtimePackageBuild(root,["ithaca"],runtimeHookPhases("odysseus"));
const source=(marker)=>writeFileSync(join(root,"packages/ithaca/src/index.ts"),"export const cargo = "+marker+";\\n");
const consume=()=>{const child=Bun.spawnSync(["node","--input-type=module","-e",'import {cargo} from '+JSON.stringify(join(root,"packages/ithaca/dist/index.js"))+';console.log(cargo)'],{stdout:"pipe",stderr:"pipe"});expect(child.exitCode,new TextDecoder().decode(child.stderr)).toBe(0);return Number(new TextDecoder().decode(child.stdout).trim());};
const replaceRecord=(edit)=>{const locator=JSON.parse(process.env.BRAIN_TEST_BUILD_AUTHORITY);const path='/proc/'+locator.ownerPid+'/fd/'+locator.fd;const record=JSON.parse(readFileSync(path,'utf8'));edit(record);const bytes=JSON.stringify(record);const fd=openSync(path,'w');try{writeFileSync(fd,bytes)}finally{closeSync(fd)}locator.sha256=createHash('sha256').update(bytes).digest('hex');process.env.BRAIN_TEST_BUILD_AUTHORITY=JSON.stringify(locator);};
`;
