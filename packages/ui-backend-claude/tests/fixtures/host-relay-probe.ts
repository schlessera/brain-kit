/** Actual SDK/CLI protocol qualification, inside the caller's private network namespace. */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { acquireHostCredentialExclusion } from "@schlessera/brain-ui-sdk/internal";
import { INFERENCE_PLACEHOLDER } from "@schlessera/brain-host-runtime/internal";
import { setupHostRelay } from "./host-relay-setup.js";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

using fixture = await setupHostRelay({ client: "native" });
const { host, worker, brain, directory, access, refresh, save, requests, authorities, stderr,
  nativeEnvironments, accounts, expectedExecutable, refreshState, refreshEntered, refreshEnded,
  closeRefresh, egressRecords, egress, relay, files, bounded } = fixture;
let nativeBinaryMatches = true;
const env = { HOME: worker, CLAUDE_CONFIG_DIR: worker, PATH: "/usr/bin:/bin", LANG: "C.UTF-8",
  CLAUDE_CODE_OAUTH_TOKEN: INFERENCE_PLACEHOLDER, ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "",
  ANTHROPIC_UNIX_SOCKET: relay.socketPath, ANTHROPIC_BASE_URL: "http://localhost",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };
const children: ChildProcess[] = [];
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
    let nativeChild: ChildProcess | undefined;
    const runtime = query({ prompt: (async function* () {
      await held;
      if (!abort.signal.aborted) yield { type: "user" as const, parent_tool_use_id: null, session_id: session ?? "", message: { role: "user" as const,
        content: turn ? "Continue the Ithaca plan." : "Plan the return to Ithaca." } };
    })(), options: { cwd: brain, env, model: turn === 1 ? "claude-sonnet-4-6" : "claude-haiku-4-5",
      ...(session ? { resume: session } : {}), settingSources: [], maxTurns: 1, abortController: abort,
      stderr: text => { stderr.push(text); },
      spawnClaudeCodeProcess(options) {
        const child = spawn(options.command, options.args, { cwd: options.cwd, env: options.env,
          stdio: ["pipe", "pipe", "pipe"], signal: options.signal });
        children.push(child); nativeChild = child;
        child.stderr.on("data", data => { stderr.push(String(data)); });
        return child;
      },
      settings: { env: { ANTHROPIC_UNIX_SOCKET: relay.socketPath, ANTHROPIC_BASE_URL: "http://localhost",
        CLAUDE_CODE_OAUTH_TOKEN: INFERENCE_PLACEHOLDER } },
    } });
    try {
      accounts.push((await runtime.initializationResult()).account);
      if (!nativeChild?.pid) throw new Error("The native CLI did not start.");
      nativeBinaryMatches &&= readlinkSync(`/proc/${nativeChild.pid}/exe`) === expectedExecutable;
      nativeEnvironments.push(readFileSync(`/proc/${nativeChild.pid}/environ`, "utf8"));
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
    } finally { abort.abort(); release(); runtime.close(); clearTimeout(timer); }
    if (turn === 2) hostAfterRefresh = JSON.parse(readFileSync(join(host, ".credentials.json"), "utf8")).claudeAiOauth.accessToken === access[2];
    if (turn === 3) {
      if (nativeChild && nativeChild.exitCode === null && nativeChild.signalCode === null) {
        await bounded(new Promise<void>(resolve => nativeChild!.once("exit", () => resolve())));
      }
      try { await bounded(refreshEnded); }
      catch { closeRefresh(); } // The parent requires refreshCancelled=true.
      cancellationRetainedHostBytes = readFileSync(join(host, ".credentials.json")).equals(before);
      const lock = await acquireHostCredentialExclusion({ domain: { directory }, timeoutMs: 1000 });
      lock.release(); cancellationReleasedLock = true;
    }
  }
  const observed = JSON.stringify({ nativeEnvironments, accounts, stderr, files: files(worker) });
  console.log(JSON.stringify({ namespace: readlinkSync("/proc/self/ns/net"), sessionRetained: Boolean(session),
    requests, authorities, refreshes: refreshState.count, accounts, nativeBinaryMatches, egressRecords, egressBytes: egress.usedBytes(), workerCredentialFile: existsSync(join(worker, ".credentials.json")),
    hostAfterRefresh, refreshCancelled: refreshState.cancelled, cancellationRetainedHostBytes, cancellationReleasedLock,
    secretsInNativeObservation: [...access, refresh, "odysseus-rotated-refresh"].some(secret => observed.includes(secret)),
    nativePlaceholder: nativeEnvironments.length === 4 && nativeEnvironments.every(value => value.includes(`CLAUDE_CODE_OAUTH_TOKEN=${INFERENCE_PLACEHOLDER}\0`)),
    stderr,
  }));
} finally {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (child.exitCode === null && child.signalCode === null) await new Promise<void>(resolve => child.once("exit", () => resolve()));
  }
}
