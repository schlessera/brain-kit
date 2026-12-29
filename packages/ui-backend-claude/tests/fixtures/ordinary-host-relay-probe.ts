/** Actual ordinary Claude spawn/state path; copied storage fixture, not Btrfs qualification. */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { acquireHostCredentialExclusion } from "@schlessera/brain-ui-sdk/internal";
import { INFERENCE_PLACEHOLDER } from "@schlessera/brain-host-runtime/internal";
import { setupHostRelay } from "./host-relay-setup.js";
import { createWorkerSpawn } from "../../src/worker-spawn.js";
import { createStateLedger } from "@schlessera/brain-host-runtime/internal";
import { createFixtureWorkerStartupView } from "../../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import type { LaunchedWorker, WorkerSandbox } from "@schlessera/brain-host-runtime/internal";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

const profile = process.argv[2] === "strict" ? "strict" : "governed";
const ledger = createStateLedger();
using fixture = await setupHostRelay({ client: "ordinary" });
const { host, worker, brain, directory, access, refresh, save, requests, authorities, stderr,
  nativeEnvironments, accounts, expectedExecutable, refreshState, refreshEntered, refreshEnded,
  closeRefresh, egressRecords, egress, nativePid, files, bounded } = fixture;
let nativeBinaryMatches = true;
const env = { HOME: worker, CLAUDE_CONFIG_DIR: host, PATH: "/usr/bin:/bin", LANG: "C.UTF-8",
  CLAUDE_CODE_OAUTH_TOKEN: INFERENCE_PLACEHOLDER, ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "",
  ANTHROPIC_UNIX_SOCKET: "/run/brain-egress/inference.sock", ANTHROPIC_BASE_URL: "http://localhost",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };
const workers: LaunchedWorker[] = [];
const spawners: ReturnType<typeof createWorkerSpawn>[] = [];
let workerCredentialFile = false;
let session: string | undefined, hostAfterRefresh = false;
let cancellationRetainedHostBytes = false, cancellationReleasedLock = false;
try {
  for (let turn = 0; turn < 4; turn++) {
    if (turn === 1) save(access[1]!);
    if (turn === 2) save(access[1]!, 1);
    if (turn === 3) { save(access[1]!, 1); refreshState.hold = true; }
    const before = readFileSync(join(host, ".credentials.json"));
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 20_000);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let live: LaunchedWorker | undefined;
    const startupView = profile === "strict" ? createFixtureWorkerStartupView(brain) : undefined;
    const sandbox: WorkerSandbox = { brain, restricted: false, profile, areas: [], scratchAliasesRemoved: [],
      ...(profile === "governed" ? { protection: { paths: [], ancestors: [] } } : {}) };
    const spawner = createWorkerSpawn(brain, {}, abort.signal, undefined, sandbox, undefined, undefined,
      { ledger, turnTempLimits: { allowanceBytes: 16 * 1024 * 1024, budgetBytes: 48 * 1024 * 1024 } }, undefined,
      started => {
        live = started as LaunchedWorker; workers.push(live);
        workerCredentialFile ||= existsSync(join(live.state!.root, ".credentials.json"));
      }, startupView, undefined, { proxyDir: egress.dir });
    spawners.push(spawner);
    const runtime = query({ prompt: (async function* () {
      await held;
      if (!abort.signal.aborted) yield { type: "user" as const, parent_tool_use_id: null, session_id: session ?? "", message: { role: "user" as const,
        content: turn ? "Continue the Ithaca plan." : "Plan the return to Ithaca." } };
    })(), options: { cwd: brain, env, model: turn === 1 ? "claude-sonnet-4-6" : "claude-haiku-4-5",
      ...(session ? { resume: session } : {}), settingSources: [], maxTurns: 1, abortController: abort,
      stderr: text => { stderr.push(text); },
      spawnClaudeCodeProcess: spawner.spawn,
      settings: { env: { ANTHROPIC_UNIX_SOCKET: "/run/brain-egress/inference.sock", ANTHROPIC_BASE_URL: "http://localhost",
        CLAUDE_CODE_OAUTH_TOKEN: INFERENCE_PLACEHOLDER } },
    } });
    try {
      accounts.push((await runtime.initializationResult()).account);
      if (!live) throw new Error("The ordinary native worker did not start.");
      const pid = nativePid(live.pid);
      nativeBinaryMatches &&= readlinkSync(`/proc/${pid}/exe`) === expectedExecutable;
      nativeEnvironments.push(readFileSync(`/proc/${pid}/environ`, "utf8"));
      release();
      if (turn === 3) {
        await bounded(refreshEntered);
        abort.abort(); runtime.close();
      }
      for await (const message of runtime) {
        if (message.type === "system" && message.subtype === "init") session = message.session_id;
        if (message.type === "result" && message.is_error) throw new Error("Native fictional inference failed.");
      }
    } catch (error) {
      if (turn !== 3 || !abort.signal.aborted) throw error;
    } finally {
      abort.abort(); release(); runtime.close(); clearTimeout(timer);
      try { await spawner.finish(); } finally { await startupView?.cleanup(); }
    }
    if (turn === 2) hostAfterRefresh = JSON.parse(readFileSync(join(host, ".credentials.json"), "utf8")).claudeAiOauth.accessToken === access[2];
    if (turn === 3) {
      try { await bounded(refreshEnded); }
      catch { closeRefresh(); } // The parent requires refreshCancelled=true.
      cancellationRetainedHostBytes = readFileSync(join(host, ".credentials.json")).equals(before);
      const lock = await acquireHostCredentialExclusion({ domain: { directory }, timeoutMs: 1000 });
      lock.release(); cancellationReleasedLock = true;
    }
  }
  const observed = JSON.stringify({ nativeEnvironments, accounts, stderr, files: files(join(host, "projects")) });
  console.log(JSON.stringify({ namespace: readlinkSync("/proc/self/ns/net"), sessionRetained: Boolean(session),
    profile, ledgerHeld: ledger.held, requests, authorities, refreshes: refreshState.count, accounts, nativeBinaryMatches, egressRecords, egressBytes: egress.usedBytes(), workerCredentialFile,
    hostAfterRefresh, refreshCancelled: refreshState.cancelled, cancellationRetainedHostBytes, cancellationReleasedLock,
    secretsInNativeObservation: [...access, refresh, "odysseus-rotated-refresh"].some(secret => observed.includes(secret)),
    nativePlaceholder: nativeEnvironments.length === 4 && nativeEnvironments.every(value => value.includes(`CLAUDE_CODE_OAUTH_TOKEN=${INFERENCE_PLACEHOLDER}\0`)),
    stderr,
  }));
} finally {
  for (const worker of workers) worker.kill("SIGKILL");
  await Promise.allSettled(spawners.map(spawner => spawner.finish()));
}
