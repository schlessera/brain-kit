/**
 * Direct headless loader for Pi 1.8.0 core modules (#6300).
 *
 * Importing the top-level `@earendil-works/pi-coding-agent` barrel pulls in
 * interactive TUI components, themes, syntax highlighters, mermaid, codemode,
 * and MCP extensions that headless per-turn workers never use (~40 ms per cold
 * worker boot). Loading the underlying core modules directly resolves to the
 * exact same ESM module instances as the barrel re-exports while bypassing the
 * interactive surface; falls back to the top-level package entry if the pinned
 * layout ever changes.
 */
import { dirname, join } from "node:path";
import type {
  createAgentSession,
  DefaultPackageManager,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

interface PiCoreModules {
  createAgentSession: typeof createAgentSession;
  DefaultPackageManager: typeof DefaultPackageManager;
  DefaultResourceLoader: typeof DefaultResourceLoader;
  getAgentDir: typeof getAgentDir;
  ModelRuntime: typeof ModelRuntime;
  SessionManager: typeof SessionManager;
  SettingsManager: typeof SettingsManager;
}

let cachedCore: Promise<PiCoreModules> | undefined;

export function loadPiCore(): Promise<PiCoreModules> {
  return (cachedCore ??= (async (): Promise<PiCoreModules> => {
    try {
      const distDir = dirname(Bun.resolveSync("@earendil-works/pi-coding-agent", import.meta.dir));
      const [configMod, sdkMod, sessionMod, loaderMod, settingsMod, runtimeMod, pkgMod] =
        await Promise.all([
          import(join(distDir, "config.js")),
          import(join(distDir, "core", "sdk.js")),
          import(join(distDir, "core", "session-manager.js")),
          import(join(distDir, "core", "resource-loader.js")),
          import(join(distDir, "core", "settings-manager.js")),
          import(join(distDir, "core", "model-runtime.js")),
          import(join(distDir, "core", "package-manager.js")),
        ]);
      return {
        getAgentDir: configMod.getAgentDir,
        createAgentSession: sdkMod.createAgentSession,
        SessionManager: sessionMod.SessionManager,
        DefaultResourceLoader: loaderMod.DefaultResourceLoader,
        SettingsManager: settingsMod.SettingsManager,
        ModelRuntime: runtimeMod.ModelRuntime,
        DefaultPackageManager: pkgMod.DefaultPackageManager,
      };
    } catch {
      const pi = await import("@earendil-works/pi-coding-agent");
      return {
        getAgentDir: pi.getAgentDir,
        createAgentSession: pi.createAgentSession,
        SessionManager: pi.SessionManager,
        DefaultResourceLoader: pi.DefaultResourceLoader,
        SettingsManager: pi.SettingsManager,
        ModelRuntime: pi.ModelRuntime,
        DefaultPackageManager: pi.DefaultPackageManager,
      };
    }
  })().catch((error) => {
    cachedCore = undefined;
    throw error;
  }));
}
