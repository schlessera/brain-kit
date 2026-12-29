/** Shared by the three offline Claude probes. Only the child owns the scratch and loopback hosts. */
import type { AccountInfo } from "@anthropic-ai/claude-agent-sdk";
import {
  startInferenceRelay,
  ANTHROPIC_INFERENCE_ROUTES,
  startEgressProxy,
  type EgressRecord,
} from "@schlessera/brain-host-runtime/internal";
import { resolveClaudeHostOAuth } from "../../src/host-oauth.js";
import { nativeModelReply } from "../helpers/native-model-reply.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
  linkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sdkRequire } from "./host-relay-sdk.js";

type Probe =
  | { client: "native" | "ordinary" }
  | { client: "sdk"; permissionProof: boolean; cancellationTimeoutMs: number };

export async function setupHostRelay(probe: Probe) {
  using setup = new DisposableStack();
  const root = mkdtempSync(join(tmpdir(), "odysseus-native-host-relay-"));
  setup.defer(() => rmSync(root, { recursive: true, force: true }));
  const host = join(root, "host"),
    worker = join(root, "worker"),
    brain = join(worker, "brain"),
    directory = join(root, "lock");
  for (const path of [host, worker, brain, directory]) mkdirSync(path, { mode: 0o700 });
  const access = ["odysseus-host-first", "odysseus-host-changed", "odysseus-host-refreshed"];
  const refresh = "odysseus-host-refresh";
  function save(token: string, expiresAt = Date.now() + 3_600_000) {
    writeFileSync(
      join(host, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: token,
          refreshToken: refresh,
          expiresAt,
          scopes: ["user:inference", "user:profile"],
          subscriptionType: "max",
          rateLimitTier: "default_claude_max_5x",
        },
      }),
      { mode: 0o600 },
    );
  }
  save(access[0]!);
  const requests: Array<{
    credentialIndex: number;
    apiKey: string | null;
    model: string;
    priorMessages: number;
    toolNames?: string[];
    contextPreparedProxy?: boolean;
    systemPresent?: boolean;
  }> = [];
  const authorities: string[] = [],
    stderr: string[] = [],
    nativeEnvironments: string[] = [];
  const accounts: Array<AccountInfo | undefined> = [];
  const expectedExecutable = sdkRequire.resolve("@anthropic-ai/claude-agent-sdk-linux-x64/claude");
  const entered = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  const refreshState = { count: 0, hold: false, cancelled: false };
  let closeRefresh: (() => void) | undefined;
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const target = new URL(request.url);
      if (target.pathname === "/v1/oauth/token") {
        refreshState.count++;
        const body = (await request.json()) as { refresh_token?: string };
        if (body.refresh_token !== refresh)
          throw new Error("The fictional refresh token did not reach its authority.");
        if (refreshState.hold) {
          entered.resolve();
          await new Promise<void>((resolve) => {
            const finish = () => {
              refreshState.cancelled = true;
              ended.resolve();
              resolve();
            };
            // A broken cancellation guard must yield a false result and release
            // its owned fixture, rather than leave a live request after failure.
            closeRefresh = resolve;
            request.signal.addEventListener("abort", finish, { once: true });
            if (request.signal.aborted) finish();
          });
          return new Response(null, { status: 499 });
        }
        return Response.json({
          access_token: access[2],
          refresh_token: "odysseus-rotated-refresh",
          expires_in: 3600,
          scope: "user:inference user:profile",
        });
      }
      const body = (await request.json()) as {
        model: string;
        messages: unknown[];
        tools?: Array<{ name: string }>;
        system?: unknown;
      };
      requests.push({
        credentialIndex: access.indexOf(
          request.headers.get("authorization")?.replace("Bearer ", "") ?? "",
        ),
        apiKey: request.headers.get("x-api-key"),
        model: body.model,
        priorMessages: body.messages.length,
        ...(probe.client === "sdk"
          ? {
              toolNames: (body.tools ?? []).map((tool) => tool.name),
              contextPreparedProxy: JSON.stringify(body.messages).includes(
                "host-prepared egress proxy",
              ),
              systemPresent: Array.isArray(body.system) && body.system.length > 0,
            }
          : {}),
      });
      return nativeModelReply(
        probe.client === "sdk" && probe.permissionProof && requests.length === 1
          ? {
              name: "Bash",
              id: "tool_ithaca_denied",
              input: { command: `printf odysseus > ${join(brain, "should-not-exist")}` },
            }
          : undefined,
      );
    },
  });
  setup.defer(() => {
    void provider.stop(true);
  });
  setup.defer(() => closeRefresh?.());
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch")!;
  setup.defer(() => Object.defineProperty(globalThis, "fetch", descriptor));
  const originalFetch = globalThis.fetch;
  // Only the host's lowest fetch method is replaced. The native CLI makes real
  // HTTP requests over the real Unix socket. Both upstream exchanges reach a
  // real loopback server; the surrounding private namespace denies external I/O.
  globalThis.fetch = (async (input, init) => {
    const target = new URL(
      typeof input === "string" || input instanceof URL ? String(input) : input.url,
    );
    authorities.push(target.origin + target.pathname);
    if (!(
      (target.origin === "https://api.anthropic.com" && target.pathname === "/v1/messages") ||
      (target.origin === "https://platform.claude.com" && target.pathname === "/v1/oauth/token")
    )) {
      throw new Error("Unexpected host credential destination.");
    }
    const local = new URL(provider.url);
    local.pathname = target.pathname;
    local.search = target.search;
    return originalFetch(local, init);
  }) as typeof fetch;
  const egressRecords: EgressRecord[] = [];
  const egress = await startEgressProxy({
    mode: "allowlist",
    allow: ["api.anthropic.com"],
    deny: [],
    outwardHosts: [],
    maxBytes: 2 * 1024 * 1024,
    observe: (record) => egressRecords.push(record),
    approveOutward: async () => true,
  });
  setup.defer(() => egress.stop());
  const relay = startInferenceRelay({
    egress,
    upstream: "https://api.anthropic.com",
    routes: ANTHROPIC_INFERENCE_ROUTES,
    credentials: async (signal, target) => ({
      authorization: (
        await resolveClaudeHostOAuth(host, {}, { origin: target.origin }, signal, { directory })
      ).authorization,
    }),
  });
  setup.defer(() => relay.stop());
  if (probe.client !== "native") linkSync(relay.socketPath, join(egress.dir, "inference.sock"));
  function nativePid(root: number): number {
    const pending = [root];
    for (let count = 0; pending.length && count < 100; count++) {
      const pid = pending.shift()!;
      try {
        if (readlinkSync(`/proc/${pid}/exe`) === expectedExecutable) return pid;
      } catch {
        /* An exited wrapper is not a native process. */
      }
      try {
        pending.push(
          ...readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8")
            .trim()
            .split(/\s+/)
            .filter(Boolean)
            .map(Number),
        );
      } catch {
        /* An exited process has no children. */
      }
    }
    throw new Error("The ordinary worker did not contain the selected native executable.");
  }
  function files(path: string): string {
    if (probe.client !== "native" && !existsSync(path)) return "";
    return readdirSync(path, { withFileTypes: true })
      .map((entry) => {
        const child = join(path, entry.name);
        return entry.isDirectory()
          ? files(child)
          : entry.isFile()
            ? readFileSync(child, "utf8")
            : "";
      })
      .join("\n");
  }
  async function bounded<T>(promise: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Native cancellation did not reach its owned boundary.")),
            probe.client === "sdk" ? probe.cancellationTimeoutMs : 5000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Transfer ownership only once all startup steps have succeeded.
  const resources = setup.move();
  const dispose = () => resources.dispose();
  return {
    root,
    host,
    worker,
    brain,
    directory,
    access,
    refresh,
    save,
    requests,
    authorities,
    stderr,
    nativeEnvironments,
    accounts,
    expectedExecutable,
    refreshState,
    refreshEntered: entered.promise,
    refreshEnded: ended.promise,
    closeRefresh: () => closeRefresh?.(),
    egressRecords,
    egress,
    relay,
    nativePid,
    files,
    bounded,
    dispose,
    [Symbol.dispose]: dispose,
  };
}
