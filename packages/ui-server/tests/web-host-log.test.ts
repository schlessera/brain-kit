/**
 * The host web tools' reports reach the owner's host log (#6480): `createApp`
 * wires the broker's callbacks to the `web` logger. That the broker calls
 * them, and when, is `web-pi-executor.test.ts`.
 */
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createApp } from "../src/app.js";
import { testServerConfig } from "./helpers/test-config.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { createNativeAppFixture } from "./helpers/native-app-fixture.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import * as operationalState from "../src/brain/operational-state.js";
import * as webHost from "../src/web-tools/host.js";

test("a malformed ssrf.allowRanges entry the web executor ignored is a WARN in the web host log (#6480)", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-web-host-log-")),
    brain = join(root, "brain");
  mkdirSync(brain);
  const native = createNativeAppFixture(brain);
  const observability = createRecordingObservability();
  const layout = operationalState.privateStateLayout;
  let journalRoot: string | undefined;
  const journal = spyOn(operationalState, "privateStateLayout").mockImplementation((input) => {
    const result = layout(input);
    journalRoot = result.journalRoot;
    return result;
  });
  const create = webHost.createHostWebTools;
  let options: Parameters<typeof create>[0] | undefined;
  const tools = spyOn(webHost, "createHostWebTools").mockImplementation((given) => {
    options = given;
    return create(given);
  });
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    app = await createApp({
      config: {
        ...testServerConfig({ brain, db: ":memory:" }, { AGENT_BACKEND: "pi" }),
        nativeBrain: native.nativeBrain,
      },
      registry: createStaticBackendRegistry([makeFakeBackend({ id: "fake" })]),
      observability,
    });
    expect(options?.onIgnoredAllowRange, "WEB_HOST_LOG_IGNORED_RANGE_WIRED").toBeDefined();
    options!.onIgnoredAllowRange!("10.0.0.0/99");
    expect(
      observability.logs
        .find({ scope: "web", body: "ssrf.allowRanges" })
        .map(({ severity, body, attributes }) => ({ severity, body, attributes })),
      "WEB_HOST_LOG_IGNORED_RANGE",
    ).toEqual([
      {
        severity: "WARN",
        body: "web executor configuration: ignored a malformed ssrf.allowRanges entry; it allows no range",
        attributes: { "web.ssrf.ignored_range": "10.0.0.0/99" },
      },
    ]);
  } finally {
    tools.mockRestore();
    journal.mockRestore();
    await app?.close().catch(() => {});
    if (journalRoot)
      for (const path of [
        journalRoot,
        `${journalRoot}.storage-cache`,
        `${journalRoot}.web-executor`,
      ])
        rmSync(path, { recursive: true, force: true });
    await native.close();
    rmSync(root, { recursive: true, force: true });
  }
});
