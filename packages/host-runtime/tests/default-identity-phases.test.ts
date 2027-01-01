import { expect, test } from "bun:test";
import { join } from "node:path";
import { tempDirs } from "../../../tests/helpers/temp";
import { startIdentityModel } from "./fixtures/identity-ws-fixture.js";
import {
  DEFAULT_IDENTITY_PHASES,
  defaultIdentityPhase,
} from "./fixtures/default-identity-phases.js";
import { ordinaryIdentityPhases } from "./fixtures/ordinary-identity-phases.js";

test("default native proof keeps every control and fresh/warm/strict app phase", () => {
  expect(DEFAULT_IDENTITY_PHASES, "DEFAULT_NATIVE_FULL_PHASE_INVENTORY").toEqual([
    "first-git",
    "controls",
    "fresh",
    "warm",
    "strict",
  ]);
  expect(defaultIdentityPhase([])).toBeUndefined();
  for (const phase of DEFAULT_IDENTITY_PHASES)
    expect(defaultIdentityPhase(["--child", `--default-phase=${phase}`])).toBe(phase);
});
test("default phase requests cannot select foreign, duplicate, parent or shared compositions", () => {
  for (const args of [
    ["--child", "--default-phase=unknown"],
    ["--default-phase=fresh"],
    ["--child", "--default-phase=fresh", "--default-phase=warm"],
    ["--child", "--shared-git", "--default-phase=fresh"],
  ])
    expect(() => defaultIdentityPhase(args)).toThrow("Invalid default identity fixture phase");
});

test("native parent and launcher select the complete existing phase inventory for each composition", () => {
  expect(ordinaryIdentityPhases({})).toEqual(["first-git", "controls", "fresh", "warm", "strict"]);
  expect(ordinaryIdentityPhases({ sharedGit: true })).toEqual(["fresh", "warm", "strict"]);
  expect(ordinaryIdentityPhases({ sharedGit: true, privateGitInputs: true })).toEqual([
    "private",
    "fresh-controls",
    "fresh-app",
    "warm",
    "strict",
  ]);
  expect(ordinaryIdentityPhases({ indexControls: true })).toEqual([undefined]);
  expect(ordinaryIdentityPhases({ sharedGit: true, indexControls: true })).toEqual([undefined]);
  expect(ordinaryIdentityPhases({ sharedGit: true, probeStatePlacement: true })).toEqual([
    "probe-state",
  ]);
  const application = { sharedGit: true, privateGitInputs: true, applicationQualification: true };
  expect(ordinaryIdentityPhases(application)).toEqual([
    "private-positive",
    "fresh-git",
    "fresh-app",
    "warm",
    "strict",
  ]);
  expect(ordinaryIdentityPhases({ ...application, applicationScenario: "governed" })).toEqual([
    "private-positive",
    "fresh-git",
    "fresh-app",
    "warm",
  ]);
  expect(ordinaryIdentityPhases({ ...application, applicationScenario: "strict" })).toEqual([
    "private-positive",
    "fresh-git",
    "strict",
  ]);
  expect(ordinaryIdentityPhases({ ...application, applicationScenario: "db-repeat" })).toEqual([
    "private-positive",
    "fresh-app",
    "warm",
  ]);
});

const temp = tempDirs();

test("identity phases count session titles separately from each turn and the next phase", async () => {
  const brain = temp("odysseus-model-");
  const first = startIdentityModel(brain, join(brain, "fresh"));
  try {
    const next = startIdentityModel(brain, join(brain, "warm"));
    try {
      const send = async (server: typeof first.provider, body: object) => {
        const response = await fetch(server.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": "odysseus-fictional-api-key",
          },
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("event: message_stop");
      };
      const turn = {
        model: "claude-haiku-4-5",
        messages: [{ role: "user", content: "Return to Ithaca." }],
      };
      await send(first.provider, {
        ...turn,
        output_config: { format: { schema: { properties: { title: { type: "string" } } } } },
      });
      await send(first.provider, turn);
      expect(first.titleRequests, "ONE_TITLE_PER_NEW_SESSION").toBe(1);
      expect(first.requests).toEqual([{ model: turn.model, history: 1, apiCredential: true }]);
      expect(next.titleRequests).toBe(0);
      expect(next.requests).toEqual([]);
      await send(next.provider, turn);
      expect(next.requests).toEqual([{ model: turn.model, history: 1, apiCredential: true }]);
      expect(first.requests).toHaveLength(1);
    } finally {
      next.provider.stop(true);
    }
  } finally {
    first.provider.stop(true);
  }
});
