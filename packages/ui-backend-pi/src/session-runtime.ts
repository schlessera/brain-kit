import { NativeFileVersions } from "@schlessera/brain-host-runtime/internal";
import type { CreatePiBackendOptions, PiSessionLike, SessionEnv } from "./backend-options.js";
import type { TurnContext } from "./turn-context.js";
import { openPiWorkerSession, type InitializationTimers } from "./worker-session.js";
import { resolveModelSpec } from "./profiles.js";

export interface SessionRuntime {
  newSession(
    profileId: string | undefined,
    env: SessionEnv,
  ): Promise<{ session: PiSessionLike; turnContext: TurnContext }>;
  openSession(
    sessionId: string,
    env: SessionEnv,
  ): Promise<{ session: PiSessionLike; turnContext: TurnContext }>;
  /** Drop a retired session's in-memory observation cache once its turns drained (#3229). */
  forget?(sessionId: string): void;
}

export function createSessionRuntime(options: {
  backend: CreatePiBackendOptions;
  sessionDir: string;
  initTimers?: InitializationTimers;
}): SessionRuntime {
  const nativeFileVersions = new Map<string, NativeFileVersions>();
  async function acquire(env: SessionEnv, profileId?: string, sessionId?: string) {
    if (!sessionId) resolveModelSpec(options.backend, profileId);
    return openPiWorkerSession(
      options.backend,
      options.sessionDir,
      env,
      profileId,
      sessionId,
      nativeFileVersions,
      options.initTimers,
    );
  }
  return {
    newSession: (profileId, env) => acquire(env, profileId),
    openSession: (sessionId, env) => acquire(env, undefined, sessionId),
    forget: (sessionId) => {
      nativeFileVersions.delete(sessionId);
    },
  };
}
