/** Explicit offline broker for app contracts; copied test roots never qualify Btrfs behavior. */
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ATTACHMENT_DIR } from "@schlessera/brain-ui-sdk/protocol";
import {
  NATIVE_MANAGER_MAX_DELTA_BYTES,
  NATIVE_MANAGER_OPERATION_TIMEOUT_MS,
} from "@schlessera/brain-host-runtime/internal";
import { createNativeJournalFixture } from "./native-journal-fixture.js";
import { replaceNativeStartupAcquisitionForFixture } from "./fixture-native-startup.js";
import { seedTestUiDb } from "./seed-ui-db.js";
import { withSqliteWriterPoolForTest } from "../../src/db/write-worker.js";

/**
 * For an app that boots over the copied startup view. That view is no atomic
 * snapshot: a boot writer still running when a request copies the brain fails
 * that request (#6044). The app's boot attachment reconciliation runs
 * unawaited, and with no attachments its only write creates the attachment
 * root. Create it first, as an earlier boot of the brain would have, so that
 * reconciliation writes nothing. Hosts that boot no app do not call this.
 */
export function createAppAttachmentRoot(brainPath: string): void {
  if (statSync(brainPath, { throwIfNoEntry: false })?.isDirectory())
    mkdirSync(join(brainPath, ATTACHMENT_DIR), { recursive: true, mode: 0o755 });
}

export function createNativeAppFixture(brainPath: string) {
  const state = mkdtempSync(join(tmpdir(), "odysseus-native-app-")),
    native = createNativeJournalFixture(brainPath, state);
  const broker = native.serve(),
    restore = replaceNativeStartupAcquisitionForFixture();
  const leasePath = join(state, "native-leases.sqlite");
  let closed = false;
  return {
    nativeBrain: {
      socketPath: broker.socketPath,
      leasePath,
      timeoutMs: NATIVE_MANAGER_OPERATION_TIMEOUT_MS,
      maxDeltaBytes: NATIVE_MANAGER_MAX_DELTA_BYTES,
    },
    env: {
      BRAIN_UI_NATIVE_BRAIN_SOCKET: broker.socketPath,
      BRAIN_UI_NATIVE_BRAIN_LEASE_PATH: leasePath,
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        broker.close();
        await native.close();
      } finally {
        restore();
        rmSync(state, { recursive: true, force: true });
      }
    },
  };
}

const generatedNative = new WeakSet<object>();

/** Real app contracts use a named test-only storage fixture, never a product bypass. */
export async function createFixtureApp(options: import("../../src/app.js").CreateAppOptions = {}) {
  const { createApp } = await import("../../src/app.js");
  const { resolveServerConfig } = await import("../../src/config/env.js");
  const config = options.config ?? resolveServerConfig();
  if (config.nativeBrain && !generatedNative.has(config.nativeBrain)) return createApp(options);
  createAppAttachmentRoot(config.brainPath);
  const native = createNativeAppFixture(config.brainPath);
  generatedNative.add(native.nativeBrain);
  try {
    const dbPath = options.dbPath ?? config.dbPath;
    if (dbPath && dbPath !== ":memory:") seedTestUiDb(dbPath);
    const app = await withSqliteWriterPoolForTest(() =>
      createApp({
        ...options,
        config: { ...config, nativeBrain: native.nativeBrain },
      }),
    );
    const close = app.close;
    let closing: Promise<void> | undefined;
    app.close = () =>
      (closing ??= (async () => {
        try {
          await close();
        } finally {
          await native.close();
        }
      })());
    return app;
  } catch (error) {
    await native.close();
    throw error;
  }
}
