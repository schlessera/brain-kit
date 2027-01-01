// Render tests for settings loading performance: persistent module session,
// stale-while-revalidate tab rendering, hover prefetch, Voice request
// deduplication, keyboard focus isolation, and auth-epoch cache clearing.
//
// The DOM module import MUST stay first before component module bodies run.
import { registerSmokeSettingsDom, unregisterSmokeSettingsDom } from "./smoke-settings-dom.js";
registerSmokeSettingsDom();

import { describe, expect, test } from "bun:test";
import { act, fireEvent } from "@testing-library/react";
import type { ConfiguredModule, ModuleSettingsSnapshot } from "@schlessera/brain-ui-sdk";
import type { LocalWork } from "../../src/lib/local-work.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { SettingsPanel } from "../../src/components/settings/settings-panel.js";
import { VoiceTab } from "../../src/components/settings/voice-tab.js";
import { ModelsTab } from "../../src/components/settings/models-tab.js";
import { SkillsTab } from "../../src/components/settings/skills-tab.js";
import { AgentPolicyGroup } from "../../src/components/settings/agent-policy-group.js";
import { PersonaSettings } from "../../src/components/settings/persona-settings.js";
import { PasskeyTab } from "../../src/components/settings/passkey-tab.js";
import { PiAccountsSection } from "../../src/components/settings/pi-accounts.js";
import { ToolPermissionsSection } from "../../src/components/settings/tool-permissions.js";
import {
  settingsCacheScope,
  settingsTabCache,
  writeSettingsTabCache,
} from "../../src/components/settings/settings-cache.js";
import { preloadLazyChunks, registeredLazyChunks } from "../../src/lib/lazy-chunk.js";
import {
  changeControlledInput,
  deferred,
  flushPromises,
  installSmokeHarness,
  render,
} from "./smoke-harness.js";

installSmokeHarness(unregisterSmokeSettingsDom);

const odysseusModules: ConfiguredModule[] = [
  {
    name: "voyages",
    key: "@schlessera/brain-module-voyages",
    description: "Routes, landfalls and crews of Ithaca.",
    state: "active",
    settings: true,
  },
  {
    name: "council",
    key: "@schlessera/brain-module-council",
    description: "Agendas and open questions for the assembly on Ithaca.",
    state: "active",
    settings: true,
  },
];

function voyagesSnapshot(limit = 3, revision = '"rev-1"'): ModuleSettingsSnapshot {
  return {
    module: "voyages",
    key: "@schlessera/brain-module-voyages",
    state: "active",
    canBeDormant: true,
    dormancyReason: null,
    schema: {
      type: "object",
      properties: {
        limit: { type: "number", default: 3 },
      },
    },
    values: { limit },
    inherited: { limit: 3 },
    overrides: limit === 3 ? {} : { limit },
    provenance: { limit: limit === 3 ? "brain-config" : "saved" },
    inheritedProvenance: { limit: "brain-config" },
    revision,
    notes: [],
    ui: {
      fields: [{ key: "limit", label: "Voyage limit", kind: "number" }],
      actions: [],
      migration: null,
    },
  };
}

const MODULES_TAB_CHUNK = /[/"'`]modules-tab\.[cm]?[jt]sx?\b/;
const MODULE_SETTINGS_FIELDS_CHUNK = /[/"'`]module-settings-fields\.[cm]?[jt]sx?\b/;

async function preloadRegisteredChunk(pattern: RegExp): Promise<void> {
  const chunks = registeredLazyChunks().filter((chunk) => pattern.test(String(chunk.loader)));
  expect(chunks.length).toBeGreaterThan(0);
  await preloadLazyChunks((chunk) => !chunks.includes(chunk));
  expect(chunks.every((chunk) => chunk.isLoaded())).toBe(true);
}

/**
 * Resolve `SettingsPanel`'s `ModulesTab` chunk (and optionally `ModulesTab`'s
 * `LazySettingsFields` chunk) before rendering, so immediate assertions test
 * cached settings data rather than dynamic import timing (#6948).
 */
async function preloadModulesTab(options?: { fields?: boolean }): Promise<void> {
  await preloadRegisteredChunk(MODULES_TAB_CHUNK);
  if (options?.fields) {
    await preloadRegisteredChunk(MODULE_SETTINGS_FIELDS_CHUNK);
  }
}

describe("settings loading and modules optimization", () => {
  test("persists modules across panel close/reopen without a skeleton flash and revalidates in background", async () => {
    let listRequests = 0;
    const secondList = deferred<Response>();
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        const path = new URL(url, "https://ithaca.example").pathname;
        if (path === "/api/modules") {
          listRequests++;
          if (listRequests === 1) {
            return Response.json({ enabled: odysseusModules, available: [] });
          }
          return secondList.promise;
        }
        return Response.json({});
      },
    });
    root.stores.ui.getState().setSettingsTab("modules");
    // Pre-resolve lazy chunk so render assertions stay synchronous.
    await preloadModulesTab();

    const view = render(
      <BrainUiProvider root={root}>
        <SettingsPanel open onClose={() => {}} />
      </BrainUiProvider>,
    );
    try {
      await act(flushPromises);
      expect(listRequests).toBe(1);
      expect(view.getByText("Voyages")).toBeTruthy();
      expect(view.getByText("Council")).toBeTruthy();

      // Close and reopen Settings (simulates closing panel or switching pages).
      view.rerender(
        <BrainUiProvider root={root}>
          <SettingsPanel open={false} onClose={() => {}} />
        </BrainUiProvider>,
      );
      view.rerender(
        <BrainUiProvider root={root}>
          <SettingsPanel open onClose={() => {}} />
        </BrainUiProvider>,
      );

      // Modules are visible immediately while the background revalidation is still pending.
      expect(view.getByText("Voyages")).toBeTruthy();
      expect(view.getByText("Council")).toBeTruthy();
      expect(view.queryByLabelText("Loading modules")).toBeNull();
      expect(listRequests).toBe(2);

      // Background revalidation updates the list smoothly when it resolves.
      await act(async () => {
        secondList.resolve(
          Response.json({
            enabled: [
              ...odysseusModules,
              {
                name: "herds",
                key: "@schlessera/brain-module-herds",
                description: "Eumaeus's count on the hills.",
                state: "active",
                settings: true,
              },
            ],
            available: [],
          }),
        );
        await flushPromises();
      });
      expect(view.getByText("Herds")).toBeTruthy();
    } finally {
      view.unmount();
      root.dispose();
    }
  });

  test("pointer hover on Modules tab prefetches list while keyboard focus traversal makes zero API requests", async () => {
    const requestedPaths: string[] = [];
    let statusReads = 0;
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        const path = new URL(url, "https://ithaca.example").pathname;
        // The panel's own LIMITED tag reads this once, whatever has focus (#3139).
        if (path === "/api/status") statusReads++;
        else requestedPaths.push(path);
        if (path === "/api/modules") {
          return Response.json({ enabled: odysseusModules, available: [] });
        }
        return Response.json({});
      },
    });
    root.stores.ui.getState().setSettingsTab("appearance");
    await preloadModulesTab();

    const view = render(
      <BrainUiProvider root={root}>
        <SettingsPanel open onClose={() => {}} />
      </BrainUiProvider>,
    );
    try {
      await act(flushPromises);
      expect(requestedPaths).toEqual([]);

      // Keyboard focus traversal must not fire any API request.
      const appearanceTab = view.getByRole("tab", { name: "Appearance & input" });
      fireEvent.focus(appearanceTab);
      fireEvent.keyDown(appearanceTab, { key: "ArrowDown" });
      const modulesTab = view.getByRole("tab", { name: "Modules" });
      fireEvent.focus(modulesTab);
      await act(flushPromises);
      expect(requestedPaths).toEqual([]);

      // Pointer hover warms /api/modules before click.
      fireEvent.pointerEnter(modulesTab);
      await act(flushPromises);
      expect(requestedPaths).toEqual(["/api/modules"]);
      expect(statusReads).toBe(1);

      // Clicking Modules renders all modules immediately without waiting for another fetch.
      fireEvent.click(modulesTab);
      expect(view.getByText("Voyages")).toBeTruthy();
      expect(view.getByText("Council")).toBeTruthy();
      expect(view.queryByLabelText("Loading modules")).toBeNull();
    } finally {
      view.unmount();
      root.dispose();
    }
  });

  test("hovering a module card prefetches its settings and reopening preserves cached form without clobbering edits", async () => {
    let settingsRequests = 0;
    const secondSettings = deferred<Response>();
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        const path = new URL(url, "https://ithaca.example").pathname;
        if (path === "/api/modules") {
          return Response.json({ enabled: odysseusModules, available: [] });
        }
        if (path === "/api/modules/voyages/settings") {
          settingsRequests++;
          if (settingsRequests === 1) return Response.json(voyagesSnapshot(4, '"rev-1"'));
          return secondSettings.promise;
        }
        return Response.json({});
      },
    });
    root.stores.ui.getState().setSettingsTab("modules");
    await preloadModulesTab({ fields: true });

    const view = render(
      <BrainUiProvider root={root}>
        <SettingsPanel open onClose={() => {}} />
      </BrainUiProvider>,
    );
    try {
      await act(flushPromises);
      expect(settingsRequests).toBe(0);

      // Hovering the Voyages card prefetches its settings snapshot.
      const configureBtn = view.getByRole("button", { name: "Configure Voyages" });
      fireEvent.pointerEnter(configureBtn.closest("li")!);
      await act(flushPromises);
      expect(settingsRequests).toBe(1);

      // Clicking Configure Voyages shows the form immediately with zero skeleton while revalidating.
      fireEvent.click(configureBtn);
      expect(view.queryByLabelText("Loading modules")).toBeNull();
      const input = view.container.querySelector("#module-setting-limit") as HTMLInputElement;
      expect(input).toBeTruthy();
      expect(input.value).toBe("4");
      expect(settingsRequests).toBe(2);

      // User begins editing before the background revalidation resolves: edits must survive!
      changeControlledInput(input, "9");
      await act(async () => {
        secondSettings.resolve(Response.json(voyagesSnapshot(5, '"rev-2"')));
        await flushPromises();
      });
      expect(
        (view.container.querySelector("#module-setting-limit") as HTMLInputElement).value,
      ).toBe("9");
    } finally {
      view.unmount();
      root.dispose();
    }
  });

  test("deduplicates /api/settings/voice across VoiceTab sections and keeps SWR cache on ModelsTab & SkillsTab", async () => {
    const voicePaths: string[] = [];
    let modelRequests = 0;
    let skillRequests = 0;
    const secondModels = deferred<Response>();
    const secondSkills = deferred<Response>();
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        const path = new URL(url, "https://ithaca.example").pathname;
        if (path === "/api/settings/voice") {
          voicePaths.push(path);
          return Response.json({
            defaultProvider: null,
            revision: 1,
            persona: { value: "standard", revision: 1 },
            livePersona: {
              selected: "standard",
              selectedMissing: false,
              selectedInvalid: false,
              persona: {
                id: "standard",
                name: "Standard",
                voices: {},
                instructionBytes: 0,
                revision: "1",
                builtIn: true,
              },
              personaRef: { id: "standard", revision: "1" },
              providers: {},
            },
          });
        }
        if (path === "/api/voice/personas") {
          return Response.json({
            personas: [
              {
                id: "standard",
                name: "Standard",
                voices: {},
                instructionBytes: 0,
                revision: "1",
                builtIn: true,
              },
            ],
          });
        }
        if (path === "/api/voice/providers") return Response.json({ providers: [] });
        if (path === "/api/voice/dictation/settings")
          return Response.json({ defaultProvider: null, smart: false, revision: 1 });
        if (path === "/api/voice/overrides") return Response.json({ overrides: [] });
        if (path === "/api/models") {
          modelRequests++;
          if (modelRequests === 1) {
            return Response.json({
              models: [
                {
                  id: "ithaca/athena",
                  label: "Athena swift",
                  provider: "ithaca",
                  hidden: false,
                  contextWindow: 128_000,
                  source: "declared",
                  billingMode: "api",
                },
              ],
              customModels: [],
              defaultModelId: null,
              resolvedDefaultId: "ithaca/athena",
              refreshedAt: null,
              stale: false,
              discovery: { enabled: false },
            });
          }
          return secondModels.promise;
        }
        if (path === "/api/skills") {
          skillRequests++;
          if (skillRequests === 1) {
            return Response.json({
              skills: [
                {
                  name: "voyage-log",
                  description: "Log each landfall.",
                  source: "custom",
                  enabled: true,
                },
              ],
            });
          }
          return secondSkills.promise;
        }
        return Response.json({});
      },
    });

    // VoiceTab mounts both LiveServiceGroup and PersonaSettings: only 1 GET /api/settings/voice!
    const voiceView = render(
      <BrainUiProvider root={root}>
        <VoiceTab active />
      </BrainUiProvider>,
    );
    try {
      await act(flushPromises);
      expect(voicePaths).toHaveLength(1);
    } finally {
      voiceView.unmount();
    }

    // ModelsTab keeps cached roster across unmount/remount while background revalidation runs.
    const modelsView = render(
      <BrainUiProvider root={root}>
        <ModelsTab active />
      </BrainUiProvider>,
    );
    try {
      await act(flushPromises);
      expect(modelsView.getByRole("switch", { name: "Show Athena swift in picker" })).toBeTruthy();
      modelsView.unmount();

      const modelsRevisit = render(
        <BrainUiProvider root={root}>
          <ModelsTab active />
        </BrainUiProvider>,
      );
      try {
        // Cached model is already rendered before the background revalidation fires.
        expect(
          modelsRevisit.getByRole("switch", { name: "Show Athena swift in picker" }),
        ).toBeTruthy();
        await act(flushPromises);
        expect(modelRequests).toBe(2);
        expect(
          modelsRevisit.getByRole("switch", { name: "Show Athena swift in picker" }),
        ).toBeTruthy();
      } finally {
        secondModels.resolve(
          Response.json({
            models: [],
            customModels: [],
            defaultModelId: null,
            refreshedAt: null,
            stale: false,
            discovery: { enabled: false },
          }),
        );
        modelsRevisit.unmount();
      }
    } finally {
      /* cleaned up above */
    }

    // SkillsTab keeps cached skills across unmount/remount while background revalidation runs.
    const skillsView = render(
      <BrainUiProvider root={root}>
        <SkillsTab active />
      </BrainUiProvider>,
    );
    try {
      await act(flushPromises);
      expect(skillsView.getByText("voyage-log")).toBeTruthy();
      skillsView.unmount();

      const skillsRevisit = render(
        <BrainUiProvider root={root}>
          <SkillsTab active />
        </BrainUiProvider>,
      );
      try {
        expect(skillsRevisit.getByText("voyage-log")).toBeTruthy();
        expect(skillRequests).toBe(2);
      } finally {
        secondSkills.resolve(Response.json({ skills: [] }));
        skillsRevisit.unmount();
      }
    } finally {
      root.dispose();
    }
  });

  test("clears cached module session when auth lock expires or root is replaced", async () => {
    const pendingSecond = deferred<Response>();
    let calls = 0;
    const rootA = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        if (new URL(url, "https://ithaca.example").pathname === "/api/modules") {
          calls++;
          if (calls === 1) return Response.json({ enabled: odysseusModules, available: [] });
          return pendingSecond.promise;
        }
        return Response.json({});
      },
    });
    const rootB = createBrainUiRoot({
      storage: null,
      request: async () => new Promise<Response>(() => {}),
    });
    rootA.stores.connection.getState().setVpnStatus("connected", "odysseus");
    rootA.stores.ui.getState().setSettingsTab("modules");
    rootB.stores.ui.getState().setSettingsTab("modules");
    await preloadModulesTab();

    const view = render(
      <BrainUiProvider root={rootA}>
        <SettingsPanel open onClose={() => {}} />
      </BrainUiProvider>,
    );
    try {
      await act(flushPromises);
      expect(view.getByText("Voyages")).toBeTruthy();

      // Replacing the root must not leak rootA's cached modules.
      view.rerender(
        <BrainUiProvider root={rootB}>
          <SettingsPanel open onClose={() => {}} />
        </BrainUiProvider>,
      );
      expect(view.queryByText("Voyages")).toBeNull();

      // Expiring auth lock on rootA clears rootA's cached modules too.
      await act(async () => {
        await rootA.authLock.expire("signed out", true);
      });
      view.rerender(
        <BrainUiProvider root={rootA}>
          <SettingsPanel open onClose={() => {}} />
        </BrainUiProvider>,
      );
      expect(view.queryByText("Voyages")).toBeNull();
    } finally {
      pendingSecond.resolve(Response.json({ enabled: [], available: [] }));
      view.unmount();
      rootA.dispose();
      rootB.dispose();
    }
  });

  test("AgentPolicyGroup labels cached policy facts as Last read version while refreshing and only Enforcing version after response", async () => {
    const oldHash = "a".repeat(64);
    const newHash = "b".repeat(64);
    const secondRead = deferred<Response>();
    let policyCalls = 0;
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        if (new URL(url, "https://ithaca.example").pathname === "/api/agent-policy") {
          policyCalls++;
          if (policyCalls === 1) {
            return Response.json({
              path: "policy.yaml",
              source: "file",
              hash: oldHash,
              errors: [],
              warnings: [],
              profiles: { interactive: "standard", voice: "standard" },
              protectedPaths: [],
              workerLimits: null,
            });
          }
          return secondRead.promise;
        }
        return Response.json({});
      },
    });
    root.stores.connection.getState().setVpnStatus("connected", "odysseus");

    const view = render(
      <BrainUiProvider root={root}>
        <AgentPolicyGroup active />
      </BrainUiProvider>,
    );
    try {
      await act(flushPromises);
      expect(view.container.textContent).toContain(`Enforcing version: ${oldHash}`);

      // Deactivating and reactivating seeds from cache, but MUST NOT claim Enforcing version
      // while the live /api/agent-policy read is still in flight.
      view.rerender(
        <BrainUiProvider root={root}>
          <AgentPolicyGroup active={false} />
        </BrainUiProvider>,
      );
      view.rerender(
        <BrainUiProvider root={root}>
          <AgentPolicyGroup active />
        </BrainUiProvider>,
      );
      expect(view.container.textContent).toContain(`Last read version: ${oldHash}`);
      expect(view.container.textContent).toContain("Refreshing enforcing policy…");
      expect(view.container.textContent).not.toContain(`Enforcing version: ${oldHash}`);

      secondRead.resolve(
        Response.json({
          path: "policy.yaml",
          source: "file",
          hash: newHash,
          errors: [],
          warnings: [],
          profiles: { interactive: "standard", voice: "standard" },
          protectedPaths: [],
          workerLimits: null,
        }),
      );
      await act(flushPromises);
      expect(view.container.textContent).toContain(`Enforcing version: ${newHash}`);
      expect(view.container.textContent).not.toContain("Refreshing enforcing policy…");
    } finally {
      view.unmount();
      root.dispose();
    }
  });

  test("PersonaSettings clears failed load banner across root switches and reactivation when cache exists", async () => {
    let failRootA = false;
    const pendingRootBRefresh = deferred<Response>();
    let rootBPersonaCalls = 0;

    const voicePayload = {
      defaultProvider: null,
      revision: 1,
      persona: { value: "standard", revision: 1 },
      livePersona: {
        selected: "standard",
        selectedMissing: false,
        selectedInvalid: false,
        persona: {
          id: "standard",
          name: "Standard",
          voices: {},
          instructionBytes: 0,
          revision: "1",
          builtIn: true,
        },
        personaRef: { id: "standard", revision: "1" },
        providers: {},
      },
    };
    const personaListPayload = (name: string) => ({
      personas: [
        {
          id: "standard",
          name,
          voices: {},
          instructionBytes: 0,
          revision: "1",
          builtIn: true,
        },
      ],
    });

    const rootA = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        const path = new URL(url, "https://ithaca.example").pathname;
        if (failRootA) return Response.json({ error: "unavailable" }, { status: 503 });
        if (path === "/api/voice/personas") return Response.json(personaListPayload("Mentor"));
        if (path === "/api/settings/voice") return Response.json(voicePayload);
        return Response.json({});
      },
    });
    const rootB = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        const path = new URL(url, "https://ithaca.example").pathname;
        if (path === "/api/voice/personas") {
          rootBPersonaCalls++;
          if (rootBPersonaCalls === 1) return Response.json(personaListPayload("Telemachus"));
          return pendingRootBRefresh.promise;
        }
        if (path === "/api/settings/voice") return Response.json(voicePayload);
        return Response.json({});
      },
    });

    // Warm rootB cache first, then switch to rootA and cause a refresh failure.
    const view = render(
      <BrainUiProvider root={rootB}>
        <PersonaSettings active />
      </BrainUiProvider>,
    );
    try {
      await act(flushPromises);
      expect(view.getByText("Telemachus")).toBeTruthy();

      // Load rootA successfully once so rootA also has cached personas, then fail a reactivation.
      view.rerender(
        <BrainUiProvider root={rootA}>
          <PersonaSettings active />
        </BrainUiProvider>,
      );
      await act(flushPromises);
      expect(view.getByText("Mentor")).toBeTruthy();

      failRootA = true;
      view.rerender(
        <BrainUiProvider root={rootA}>
          <PersonaSettings active={false} />
        </BrainUiProvider>,
      );
      view.rerender(
        <BrainUiProvider root={rootA}>
          <PersonaSettings active />
        </BrainUiProvider>,
      );
      await act(flushPromises);
      expect(view.container.textContent).toContain("Couldn't check the personas just now.");

      // Switching from failed rootA to cached rootB must clear rootA's failure banner immediately.
      view.rerender(
        <BrainUiProvider root={rootB}>
          <PersonaSettings active />
        </BrainUiProvider>,
      );
      expect(view.getByText("Telemachus")).toBeTruthy();
      expect(view.container.textContent).not.toContain("Couldn't check the personas just now.");
      expect(view.container.textContent).not.toContain("Couldn't load the personas.");

      // Reactivating rootA after a prior refresh failure also clears the stale failure banner while refreshing.
      failRootA = false;
      view.rerender(
        <BrainUiProvider root={rootA}>
          <PersonaSettings active />
        </BrainUiProvider>,
      );
      expect(view.container.textContent).not.toContain("Couldn't check the personas just now.");
      await act(flushPromises);
      expect(view.getByText("Mentor")).toBeTruthy();
    } finally {
      pendingRootBRefresh.resolve(Response.json(personaListPayload("Telemachus")));
      view.unmount();
      rootA.dispose();
      rootB.dispose();
    }
  });

  test("stale pre-save module revalidation cannot overwrite saved form values or snapshot cache", async () => {
    let settingsReads = 0;
    const staleRevalidation = deferred<Response>();
    const root = createBrainUiRoot({
      storage: null,
      request: async (url, init) => {
        const path = new URL(url, "https://ithaca.example").pathname;
        if (path === "/api/modules") {
          return Response.json({ enabled: odysseusModules, available: [] });
        }
        if (path === "/api/modules/voyages/settings" && init?.method === "PUT") {
          return Response.json(voyagesSnapshot(9));
        }
        if (path === "/api/modules/voyages/settings") {
          settingsReads++;
          if (settingsReads === 1) return Response.json(voyagesSnapshot(3));
          if (settingsReads === 2) return staleRevalidation.promise;
          return Response.json(voyagesSnapshot(9));
        }
        return Response.json({});
      },
    });
    root.stores.ui.getState().setSettingsTab("modules");
    await preloadModulesTab({ fields: true });

    const view = render(
      <BrainUiProvider root={root}>
        <SettingsPanel open onClose={() => {}} />
      </BrainUiProvider>,
    );
    try {
      await act(flushPromises);
      // Warm cache via hover so opening Voyages renders cached limit=3 while revalidation is pending.
      fireEvent.pointerEnter(view.getByRole("button", { name: "Configure Voyages" }));
      await act(flushPromises);

      fireEvent.click(view.getByRole("button", { name: "Configure Voyages" }));
      expect(settingsReads).toBe(2);
      const input = view.container.querySelector("#module-setting-limit") as HTMLInputElement;
      expect(input.value).toBe("3");

      // Edit to 9 and Save while the pre-save revalidation is still in flight.
      changeControlledInput(input, "9");
      fireEvent.click(view.getByRole("button", { name: "Save" }));
      await act(flushPromises);
      expect(
        (view.container.querySelector("#module-setting-limit") as HTMLInputElement).value,
      ).toBe("9");

      // Now the stale pre-save revalidation resolves with old limit=3: must NOT clobber
      // either the live form or snapshots["voyages"].
      staleRevalidation.resolve(Response.json(voyagesSnapshot(3)));
      await act(flushPromises);
      expect(
        (view.container.querySelector("#module-setting-limit") as HTMLInputElement).value,
      ).toBe("9");

      // Go back and reopen Voyages; cached snapshot must still be 9, not stale 3.
      fireEvent.click(view.getByRole("button", { name: "Back to modules" }));
      fireEvent.click(view.getByRole("button", { name: "Configure Voyages" }));
      expect(
        (view.container.querySelector("#module-setting-limit") as HTMLInputElement).value,
      ).toBe("9");
    } finally {
      staleRevalidation.resolve(Response.json(voyagesSnapshot(3)));
      view.unmount();
      root.dispose();
    }
  });

  test("PasskeyTab and PiAccountsSection never poison settingsTabCache on 500 or authLock.expire() AbortError", async () => {
    const pendingPasskeys = deferred<Response>();
    const pendingPi = deferred<Response>();
    let passkeyCalls = 0;
    let piCalls = 0;
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        const path = new URL(url, "https://ithaca.example").pathname;
        if (path === "/api/auth/passkey/list") {
          passkeyCalls++;
          if (passkeyCalls === 1) return Response.json({ error: "server error" }, { status: 500 });
          return pendingPasskeys.promise;
        }
        if (path === "/api/pi-auth/providers") {
          piCalls++;
          if (piCalls === 1) return Response.json({ error: "server error" }, { status: 500 });
          return pendingPi.promise;
        }
        if (path === "/api/tool-permissions") return Response.json({ tools: [] });
        return Response.json({});
      },
    });
    root.localWork = {
      snapshotNow: async () => {},
      lock() {},
      resume: async () => true,
      dispose() {},
    } as LocalWork;
    root.stores.connection.getState().setVpnStatus("connected", "odysseus");

    const view = render(
      <BrainUiProvider root={root}>
        <PasskeyTab active />
        <PiAccountsSection active />
      </BrainUiProvider>,
    );
    try {
      await act(flushPromises);
      // Transient 500 must NOT poison SWR cache with passkeyMode=false or piProviders=[].
      expect(settingsTabCache(root).passkeys).toBeNull();
      expect(settingsTabCache(root).piProviders).toBeNull();

      // Trigger a second fetch at epoch 0, expire authLock, then re-sign in so phase === "active"
      // on a new epoch BEFORE the old-epoch requests settle (throwing AbortError("Account context changed")).
      // Reading settingsTabCache(root) while active verifies the real bucket.tabs (not EMPTY_TAB_CACHE).
      const oldScope = settingsCacheScope(root);
      view.rerender(
        <BrainUiProvider root={root}>
          <PasskeyTab active={false} />
          <PiAccountsSection active={false} />
        </BrainUiProvider>,
      );
      view.rerender(
        <BrainUiProvider root={root}>
          <PasskeyTab active />
          <PiAccountsSection active />
        </BrainUiProvider>,
      );
      await act(async () => {
        await root.authLock.expire("signed out", false);
        root.authLock.dropContext();
        expect(await root.authLock.signedIn("odysseus")).toBe(true);
        expect(root.authLock.state.getState().phase).toBe("active");
        pendingPasskeys.resolve(Response.json({ credentials: [] }));
        pendingPi.resolve(Response.json({ providers: [] }));
        await flushPromises();
      });
      // Old-scope writes via writeSettingsTabCache must also be ignored while active on the new epoch.
      writeSettingsTabCache(root, oldScope, "passkeys", { credentials: [], passkeyMode: false });
      writeSettingsTabCache(root, oldScope, "piProviders", []);
      expect(root.authLock.state.getState().phase).toBe("active");
      expect(settingsTabCache(root).passkeys).toBeNull();
      expect(settingsTabCache(root).piProviders).toBeNull();
    } finally {
      pendingPasskeys.resolve(Response.json({ credentials: [] }));
      pendingPi.resolve(Response.json({ providers: [] }));
      view.unmount();
      root.dispose();
    }
  });

  test("api client in-flight coalescers do not cross authLock.expire() or re-sign-in epochs", async () => {
    const firstList = deferred<Response>();
    let transportCalls = 0;
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        const path = new URL(url, "https://ithaca.example").pathname;
        if (path === "/api/modules") {
          transportCalls++;
          if (transportCalls === 1) return firstList.promise;
          return Response.json({ enabled: odysseusModules, available: [] });
        }
        return Response.json({});
      },
    });
    root.localWork = {
      snapshotNow: async () => {},
      lock() {},
      resume: async () => true,
      dispose() {},
    } as LocalWork;
    root.stores.connection.getState().setVpnStatus("connected", "odysseus");

    try {
      const oldCall = root.api.modulesList();
      expect(transportCalls).toBe(1);

      await root.authLock.expire("signed out", false);
      root.authLock.dropContext();

      // While locked, modulesList() must reject with "Sign in again" immediately instead of
      // reusing the pending pre-lock request.
      await expect(root.api.modulesList()).rejects.toThrow("Sign in again");
      expect(transportCalls).toBe(1);

      // After re-signing in on a new epoch, modulesList() must start a fresh fetch and succeed
      // rather than joining the old-epoch flight (which rejects with "Account context changed").
      expect(await root.authLock.signedIn("odysseus")).toBe(true);
      const fresh = await root.api.modulesList();
      expect(transportCalls).toBe(2);
      expect(fresh.enabled).toEqual(odysseusModules);

      firstList.resolve(Response.json({ enabled: [], available: [] }));
      await expect(oldCall).rejects.toThrow("Account context changed");
    } finally {
      firstList.resolve(Response.json({ enabled: [], available: [] }));
      root.dispose();
    }
  });

  test("persona mutations clear in-flight /api/settings/voice coalescing so post-mutation refresh gets fresh state", async () => {
    const staleVoice = deferred<Response>();
    let voiceReads = 0;
    const voicePayload = (selectedMissing: boolean) => ({
      defaultProvider: null,
      revision: selectedMissing ? 2 : 1,
      persona: { value: "mentor", revision: 1 },
      livePersona: {
        selected: "mentor",
        selectedMissing,
        selectedInvalid: false,
        persona: {
          id: "standard",
          name: "Standard",
          voices: {},
          instructionBytes: 0,
          revision: "1",
          builtIn: true,
        },
        personaRef: { id: "standard", revision: "1" },
        providers: {},
      },
    });
    const root = createBrainUiRoot({
      storage: null,
      request: async (url, init) => {
        const path = new URL(url, "https://ithaca.example").pathname;
        if (path === "/api/settings/voice") {
          voiceReads++;
          if (voiceReads === 1) return staleVoice.promise;
          return Response.json(voicePayload(true));
        }
        if (path.startsWith("/api/voice/personas") && init?.method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        return Response.json({});
      },
    });
    try {
      const preDeleteRead = root.api.voiceSettings();
      expect(voiceReads).toBe(1);

      await root.api.deleteLivePersona("mentor", "1");

      // Refresh after delete MUST start a new /api/settings/voice request instead of coalescing
      // onto the stale pre-delete flight.
      const postDeleteRead = await root.api.voiceSettings();
      expect(voiceReads).toBe(2);
      expect(postDeleteRead.livePersona.selectedMissing).toBe(true);

      staleVoice.resolve(Response.json(voicePayload(false)));
      expect((await preDeleteRead).livePersona.selectedMissing).toBe(false);
    } finally {
      staleVoice.resolve(Response.json(voicePayload(false)));
      root.dispose();
    }
  });

  test("stale pre-mutation background revalidation cannot resurrect revoked tool grants in UI or SWR cache", async () => {
    let toolReads = 0;
    const staleRevalidation = deferred<Response>();
    const root = createBrainUiRoot({
      storage: null,
      request: async (url, init) => {
        const path = new URL(url, "https://ithaca.example").pathname;
        if (path === "/api/tool-permissions" && (!init?.method || init.method === "GET")) {
          toolReads++;
          if (toolReads === 1) return Response.json({ tools: ["Bash", "WebFetch"] });
          return staleRevalidation.promise;
        }
        if (path === "/api/tool-permissions/Bash" && init?.method === "DELETE") {
          return Response.json({ tools: ["WebFetch"] });
        }
        return Response.json({});
      },
    });

    const view = render(
      <BrainUiProvider root={root}>
        <ToolPermissionsSection active />
      </BrainUiProvider>,
    );
    try {
      await act(flushPromises);
      expect(view.getByText("Bash")).toBeTruthy();
      expect(view.getByText("WebFetch")).toBeTruthy();

      // Reopen so SWR renders cached grants while a slower revalidation is in flight.
      view.rerender(
        <BrainUiProvider root={root}>
          <ToolPermissionsSection active={false} />
        </BrainUiProvider>,
      );
      view.rerender(
        <BrainUiProvider root={root}>
          <ToolPermissionsSection active />
        </BrainUiProvider>,
      );
      expect(toolReads).toBe(2);

      // Revoke Bash before the pre-revoke revalidation resolves.
      fireEvent.click(view.getByText("Bash"));
      await act(flushPromises);
      expect(view.queryByText("Bash")).toBeNull();
      expect(settingsTabCache(root).toolPermissions).toEqual(["WebFetch"]);

      // Slower pre-revoke revalidation resolves with ["Bash", "WebFetch"]: must NOT resurrect Bash.
      staleRevalidation.resolve(Response.json({ tools: ["Bash", "WebFetch"] }));
      await act(flushPromises);
      expect(view.queryByText("Bash")).toBeNull();
      expect(settingsTabCache(root).toolPermissions).toEqual(["WebFetch"]);
    } finally {
      staleRevalidation.resolve(Response.json({ tools: ["WebFetch"] }));
      view.unmount();
      root.dispose();
    }
  });

  test("brainSync clears all in-flight settings/module coalescers so post-sync reads fetch fresh data", async () => {
    const staleModules = deferred<Response>();
    const staleSettings = deferred<Response>();
    const staleVoice = deferred<Response>();
    let moduleReads = 0;
    let settingsReads = 0;
    let voiceReads = 0;
    const root = createBrainUiRoot({
      storage: null,
      request: async (url, init) => {
        const path = new URL(url, "https://ithaca.example").pathname;
        if (path === "/api/modules") {
          moduleReads++;
          if (moduleReads === 1) return staleModules.promise;
          return Response.json({ enabled: odysseusModules, available: [] });
        }
        if (path === "/api/modules/voyages/settings") {
          settingsReads++;
          if (settingsReads === 1) return staleSettings.promise;
          return Response.json(voyagesSnapshot(9));
        }
        if (path === "/api/settings/voice") {
          voiceReads++;
          if (voiceReads === 1) return staleVoice.promise;
          return Response.json({
            defaultProvider: null,
            revision: 2,
            persona: { value: "standard", revision: 2 },
            livePersona: {
              selected: "standard",
              selectedMissing: false,
              selectedInvalid: false,
              persona: {
                id: "standard",
                name: "Standard",
                voices: {},
                instructionBytes: 0,
                revision: "2",
                builtIn: true,
              },
              personaRef: { id: "standard", revision: "2" },
              providers: {},
            },
          });
        }
        if (path === "/api/brain/sync" && init?.method === "POST") {
          return new Response('data: {"type":"done","success":true,"text":"Sync completed"}\n\n', {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        return Response.json({});
      },
    });
    try {
      const preModules = root.api.modulesList();
      const preSettings = root.api.moduleSettings("voyages");
      const preVoice = root.api.voiceSettings();
      expect(moduleReads).toBe(1);
      expect(settingsReads).toBe(1);
      expect(voiceReads).toBe(1);

      const sync = await root.api.brainSync();
      expect(sync.success).toBe(true);

      // Post-sync reads must NOT coalesce onto stale pre-sync flights.
      const [postModules, postSettings, postVoice] = await Promise.all([
        root.api.modulesList(),
        root.api.moduleSettings("voyages"),
        root.api.voiceSettings(),
      ]);
      expect(moduleReads).toBe(2);
      expect(settingsReads).toBe(2);
      expect(voiceReads).toBe(2);
      expect(postModules.enabled).toEqual(odysseusModules);
      expect((postSettings.values as { limit: number }).limit).toBe(9);
      expect(postVoice.revision).toBe(2);

      staleModules.resolve(Response.json({ enabled: [], available: [] }));
      staleSettings.resolve(Response.json(voyagesSnapshot(3)));
      staleVoice.resolve(Response.json({ defaultProvider: null, revision: 1 }));
      await Promise.all([preModules, preSettings, preVoice]);
    } finally {
      staleModules.resolve(Response.json({ enabled: [], available: [] }));
      staleSettings.resolve(Response.json(voyagesSnapshot(3)));
      staleVoice.resolve(Response.json({ defaultProvider: null, revision: 1 }));
      root.dispose();
    }
  });

  test("PersonaSettings selection during SWR revalidation clears aria-busy and ignores stale revalidation", async () => {
    let personaReads = 0;
    const staleRevalidation = deferred<Response>();
    const personasPayload = {
      personas: [
        {
          id: "standard",
          name: "Standard",
          voices: {},
          instructionBytes: 0,
          revision: "1",
          builtIn: true,
        },
        {
          id: "mentor",
          name: "Mentor",
          voices: {},
          instructionBytes: 42,
          revision: "1",
          builtIn: false,
        },
      ],
    };
    const voiceResponse = (selected: string, revision: number) => ({
      defaultProvider: null,
      revision,
      persona: { value: selected, revision },
      livePersona: {
        selected,
        selectedMissing: false,
        selectedInvalid: false,
        persona: personasPayload.personas.find((p) => p.id === selected)!,
        personaRef: { id: selected, revision: "1" },
        providers: {},
      },
    });
    const root = createBrainUiRoot({
      storage: null,
      request: async (url, init) => {
        const path = new URL(url, "https://ithaca.example").pathname;
        if (path === "/api/voice/personas") {
          personaReads++;
          if (personaReads === 1) return Response.json(personasPayload);
          return staleRevalidation.promise;
        }
        if (path === "/api/settings/voice" && init?.method === "PUT") {
          return Response.json(voiceResponse("mentor", 2));
        }
        if (path === "/api/settings/voice") {
          return Response.json(voiceResponse("standard", 1));
        }
        return Response.json({});
      },
    });

    const view = render(
      <BrainUiProvider root={root}>
        <PersonaSettings active />
      </BrainUiProvider>,
    );
    try {
      await act(flushPromises);
      expect(view.getByText("Mentor")).toBeTruthy();

      // Reopen so SWR shows cached personas while background revalidation is in flight (aria-busy=true).
      view.rerender(
        <BrainUiProvider root={root}>
          <PersonaSettings active={false} />
        </BrainUiProvider>,
      );
      view.rerender(
        <BrainUiProvider root={root}>
          <PersonaSettings active />
        </BrainUiProvider>,
      );
      const section = view.container.querySelector("[data-persona-settings]")!;
      expect(section.getAttribute("aria-busy")).toBe("true");

      // Select Mentor while mount revalidation is still in flight.
      fireEvent.click(view.getByRole("radio", { name: /Mentor/ }));
      await act(flushPromises);
      expect(section.getAttribute("aria-busy")).toBeNull();
      expect((view.getByRole("radio", { name: /Mentor/ }) as HTMLInputElement).checked).toBe(true);

      // Stale pre-select revalidation resolves with "standard": must not revert Mentor or re-set aria-busy.
      staleRevalidation.resolve(Response.json(personasPayload));
      await act(flushPromises);
      expect(section.getAttribute("aria-busy")).toBeNull();
      expect(settingsTabCache(root).personas?.selection.value).toBe("mentor");
    } finally {
      staleRevalidation.resolve(Response.json(personasPayload));
      view.unmount();
      root.dispose();
    }
  });

  test("leaving Modules mid-initial load clears loading so hover prefetch still works afterwards", async () => {
    const firstList = deferred<Response>();
    let listCalls = 0;
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        if (new URL(url, "https://ithaca.example").pathname === "/api/modules") {
          listCalls++;
          if (listCalls === 1) return firstList.promise;
          return Response.json({ enabled: odysseusModules, available: [] });
        }
        return Response.json({});
      },
    });
    root.stores.ui.getState().setSettingsTab("modules");
    await preloadModulesTab();

    const view = render(
      <BrainUiProvider root={root}>
        <SettingsPanel open onClose={() => {}} />
      </BrainUiProvider>,
    );
    try {
      expect(listCalls).toBe(1);
      // Leave Modules before the initial /api/modules load settles.
      fireEvent.click(view.getByRole("tab", { name: "Appearance & input" }));
      firstList.resolve(Response.json({ enabled: odysseusModules, available: [] }));
      await act(flushPromises);

      // Hovering Modules must NOT be blocked by a stuck loading=true flag.
      fireEvent.pointerEnter(view.getByRole("tab", { name: "Modules" }));
      await act(flushPromises);
      expect(listCalls).toBe(2);
      fireEvent.click(view.getByRole("tab", { name: "Modules" }));
      expect(view.getByText("Voyages")).toBeTruthy();
    } finally {
      firstList.resolve(Response.json({ enabled: [], available: [] }));
      view.unmount();
      root.dispose();
    }
  });

  test("changing connection accountKey or vpnStatus forbidden clears settings caches and prevents cross-account coalescing", async () => {
    const firstList = deferred<Response>();
    let listCalls = 0;
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        if (new URL(url, "https://ithaca.example").pathname === "/api/modules") {
          listCalls++;
          if (listCalls === 1) return firstList.promise;
          return Response.json({ enabled: [odysseusModules[1]!], available: [] });
        }
        return Response.json({});
      },
    });
    root.stores.connection.getState().setVpnStatus("connected", "odysseus");
    try {
      // Seed a tab cache entry under odysseus.
      const odysseusScope = settingsCacheScope(root);
      writeSettingsTabCache(root, odysseusScope, "toolPermissions", ["Bash"]);
      expect(settingsTabCache(root).toolPermissions).toEqual(["Bash"]);

      // Start an in-flight modulesList() under odysseus, then switch accountKey to penelope without authLock.expire().
      const odysseusCall = root.api.modulesList();
      expect(listCalls).toBe(1);
      root.stores.connection.getState().setVpnStatus("connected", "penelope");

      // Tab cache cleared and old-account write rejected under penelope.
      expect(settingsTabCache(root).toolPermissions).toBeNull();
      writeSettingsTabCache(root, odysseusScope, "toolPermissions", ["Bash"]);
      expect(settingsTabCache(root).toolPermissions).toBeNull();

      // modulesList() under penelope must NOT coalesce onto odysseus's pending flight.
      const penelopeResult = await root.api.modulesList();
      expect(listCalls).toBe(2);
      expect(penelopeResult.enabled.map((m) => m.name)).toEqual(["council"]);

      // Marking connection forbidden clears penelope's cache too.
      writeSettingsTabCache(root, settingsCacheScope(root), "toolPermissions", ["Read"]);
      expect(settingsTabCache(root).toolPermissions).toEqual(["Read"]);
      root.stores.connection.getState().setVpnStatus("forbidden");
      expect(settingsTabCache(root).toolPermissions).toBeNull();

      firstList.resolve(Response.json({ enabled: [odysseusModules[0]!], available: [] }));
      expect((await odysseusCall).enabled.map((m) => m.name)).toEqual(["voyages"]);
    } finally {
      firstList.resolve(Response.json({ enabled: [], available: [] }));
      root.dispose();
    }
  });

  test("SkillsTab install failure error is not cleared by a slower pre-install SWR skillsList revalidation", async () => {
    let skillReads = 0;
    const staleList = deferred<Response>();
    const root = createBrainUiRoot({
      storage: null,
      request: async (url, init) => {
        const path = new URL(url, "https://ithaca.example").pathname;
        if (path === "/api/skills" && (!init?.method || init.method === "GET")) {
          skillReads++;
          if (skillReads === 1) {
            return Response.json({
              skills: [
                {
                  name: "voyage-log",
                  description: "Log each landfall.",
                  source: "custom",
                  enabled: true,
                },
              ],
            });
          }
          return staleList.promise;
        }
        if (path === "/api/skills/install/github" && init?.method === "POST") {
          return Response.json({ error: "Archive rejected" }, { status: 400 });
        }
        return Response.json({});
      },
    });

    const view = render(
      <BrainUiProvider root={root}>
        <SkillsTab active />
      </BrainUiProvider>,
    );
    try {
      await act(flushPromises);
      expect(view.getByText("voyage-log")).toBeTruthy();

      // Reopen so SWR renders cached skills while a slower skillsList() revalidation is in flight.
      view.rerender(
        <BrainUiProvider root={root}>
          <SkillsTab active={false} />
        </BrainUiProvider>,
      );
      view.rerender(
        <BrainUiProvider root={root}>
          <SkillsTab active />
        </BrainUiProvider>,
      );
      expect(skillReads).toBe(2);

      // Submit a failing GitHub skill install while mount revalidation is still pending.
      const sourceInput = view.getByPlaceholderText(/owner\/repo/i) as HTMLInputElement;
      changeControlledInput(sourceInput, "odysseus/ithaca-skills");
      fireEvent.click(view.getByRole("button", { name: /Install/i }));
      await act(flushPromises);
      expect(view.container.textContent).toContain("Archive rejected");

      // Stale pre-install skillsList() now resolves: must NOT clear the install error banner.
      staleList.resolve(Response.json({ skills: [] }));
      await act(flushPromises);
      expect(view.container.textContent).toContain("Archive rejected");
    } finally {
      staleList.resolve(Response.json({ skills: [] }));
      view.unmount();
      root.dispose();
    }
  });
});
