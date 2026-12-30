import { lstatSync, mkdirSync, statSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createClaudeBackend } from "../../../ui-backend-claude/src/backend.js";
import {
  isSessionTitleRequest,
  nativeModelReply,
} from "../../../ui-backend-claude/tests/helpers/native-model-reply.js";

/** Each phase has its own server, title count and observed turn requests. */
export function startIdentityModel(brain: string, root: string) {
  const home = join(root, "home"),
    config = join(home, ".claude");
  mkdirSync(root, { mode: 0o700, recursive: true });
  mkdirSync(config, { recursive: true, mode: 0o700 });
  const requests: Array<{ model: string; history: number; apiCredential: boolean }> = [];
  let titleRequests = 0;
  // Native worker calls this loopback provider directly. The outer Docker network
  // namespace has no external route; no fetch implementation or native SDK is mocked.
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { model: string; messages: unknown[] };
      // A new session's title request (#5694) is not one of the turn's own requests.
      if (isSessionTitleRequest(body)) {
        titleRequests++;
        return nativeModelReply();
      }
      requests.push({
        model: body.model,
        history: body.messages.length,
        apiCredential: request.headers.get("x-api-key") === "odysseus-fictional-api-key",
      });
      return nativeModelReply();
    },
  });
  try {
    const backend = createClaudeBackend({
      brainPath: brain,
      profiles: [
        {
          id: "odysseus-haiku",
          label: "Odysseus Haiku",
          billing: "api",
          requiredEnvKeys: [],
          model: "claude-haiku-4-5",
          buildEnv: () => ({
            ANTHROPIC_BASE_URL: provider.url.origin,
            ANTHROPIC_API_KEY: "odysseus-fictional-api-key",
            HOME: home,
            CLAUDE_CONFIG_DIR: config,
            PATH: "/usr/local/bin:/usr/bin:/bin",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_AUTOUPDATER: "1",
          }),
        },
      ],
      log() {},
    });
    return {
      provider,
      backend,
      requests,
      get titleRequests() {
        return titleRequests;
      },
    };
  } catch (error) {
    provider.stop(true);
    throw error;
  }
}

/** Forward the unmodified launch and expose observations only to this phase. */
export function observeIdentityLaunch(onLaunch: (launch: unknown) => void) {
  const spawnDescriptor = Object.getOwnPropertyDescriptor(Bun, "spawn")!,
    spawn = Bun.spawn,
    observedAdapters = new Set<string>();
  Object.defineProperty(Bun, "spawn", {
    ...spawnDescriptor,
    value: (...args: any[]) => {
      const options = Array.isArray(args[0]) ? args[1] : args[0];
      const launch = options?.env?.BRAIN_WORKER_LAUNCH;
      if (launch) {
        const outer = JSON.parse(launch);
        onLaunch(outer);
        const source = outer.maintenance?.git?.source;
        if (source && !observedAdapters.has(source)) {
          observedAdapters.add(source);
          const nodes = [dirname(source), source, `${source}/config.json`].map((path, index) => {
            try {
              const info = index === 0 ? statSync(path) : lstatSync(path);
              return {
                uid: info.uid,
                gid: info.gid,
                mode: (info.mode & 0o7777).toString(8),
                directory: info.isDirectory(),
              };
            } catch (error) {
              return { error: (error as NodeJS.ErrnoException).code };
            }
          });
          console.log(
            JSON.stringify({
              actualFrozenGitAdapterOwnership: {
                serverUid: process.getuid?.(),
                serverGid: process.getgid?.(),
                classes: ["attested-stage-container", "git-adapter", "frozen-config"],
                nodes,
              },
            }),
          );
        }
      }
      return Reflect.apply(spawn, Bun, args);
    },
  });
  return () => Object.defineProperty(Bun, "spawn", spawnDescriptor);
}

// Local diagnostic artifact only: fixed disposable fixture root, no contents or recursion.
export function recordFixtureRootMetadata(sharedGit: boolean, phase: "before-app" | "after-app") {
  if (!sharedGit) return;
  const names = readdirSync("/brain-fixture/brain");
  if (names.length > 512) throw Error("FIXTURE_ROOT_METADATA_ENTRY_BOUND");
  const entries = names.sort().map((name) => {
    const info = lstatSync(join("/brain-fixture/brain", name));
    return {
      name,
      uid: info.uid,
      gid: info.gid,
      mode: info.mode & 0o7777,
      dev: String(info.dev),
      ino: String(info.ino),
      type: info.isDirectory()
        ? "directory"
        : info.isFile()
          ? "file"
          : info.isSymbolicLink()
            ? "symlink"
            : "other",
    };
  });
  const receipt = JSON.stringify({ localFixtureRootMetadata: { phase, entries } });
  if (Buffer.byteLength(receipt) > 65536) throw Error("FIXTURE_ROOT_METADATA_BYTE_BOUND");
  console.log(receipt);
}
