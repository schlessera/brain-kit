/**
 * The epic's proof (#1345): a backend that is neither Claude nor pi, written
 * against public entries only, passes the same published conformance suites.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { runBackendContract, runBackendModuleContract } from "@schlessera/brain-ui-sdk/testing";
import { createOdysseyBackend, odysseyModule } from "./fixtures/outside-agent-backend";

test("the outside backend imports the public server entry and nothing else", () => {
  const source = readFileSync(join(import.meta.dir, "fixtures/outside-agent-backend.ts"), "utf8");
  expect(ts.preProcessFile(source).importedFiles.map((file) => file.fileName)).toEqual([
    "@schlessera/brain-ui-sdk/server",
  ]);
});

let sessions = 0;
runBackendContract(
  {
    name: "odyssey, an outside backend",
    unknownProfileId: "trojan-horse",
    scripted: (script) => createOdysseyBackend({ embark: () => script }),
    failing: (script) =>
      createOdysseyBackend({ embark: () => ({ ...script, wreck: "Scylla took the oars." }) }),
    hanging: () =>
      createOdysseyBackend({
        embark: () => ({ sessionId: `voyage-${++sessions}`, drift: true }),
      }),
    permission(scenario) {
      let starts = 0;
      let attempts = 0;
      let effects = 0;
      const name = scenario === "command" ? "shell" : "write";
      const input =
        scenario === "command"
          ? { command: "scuttle the raft" }
          : { path: "log.md", text: "Landfall" };
      return {
        backend: createOdysseyBackend({
          embark: () => {
            starts++;
            attempts++;
            return {
              sessionId: "aeaea",
              tool: { id: "call-1", name, input, run: () => void effects++ },
            };
          },
        }),
        toolName: name,
        toolUseId: "call-1",
        starts: () => starts,
        attempts: () => attempts,
        effects: () => effects,
      };
    },
  },
  { describe, test, expect },
);

runBackendModuleContract(
  {
    name: "odyssey, an outside backend",
    module: odysseyModule,
    validProfilesJson: '[{"id":"black-ship","label":"Black ship"}]',
    profileIds: ["black-ship"],
    context: () => ({ brainPath: "/fixture", config: {}, settings: {}, confirmBashPatterns: null }),
  },
  { describe, test, expect },
);
