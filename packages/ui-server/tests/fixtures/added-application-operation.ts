/**
 * Loads both backends with one operation added to `BRAIN_APPLICATION_TOOLS`
 * and prints what each makes of it (#2491). A process of its own: the table is
 * frozen, so the addition is made to the module's source as it loads.
 */
import { plugin } from "bun";
import { readFileSync } from "node:fs";

const entry = '  staged: "apply_staged_changes",\n';
plugin({
  name: "added-application-operation",
  setup(build) {
    build.onLoad({ filter: /ui-sdk\/src\/server\/brain-application\.ts$/ }, ({ path }) => {
      const source = readFileSync(path, "utf8");
      if (source.split(entry).length !== 2) throw new Error("the operation table moved");
      return { loader: "ts", contents: source.replace(entry, `${entry}  chart: "brain_chart",\n`) };
    });
  },
});

const brainPath = process.argv[2]!;
const { createClaudeBackend } = await import("../../../ui-backend-claude/src/index.js");
const { computeToolRoster } = await import("../../../ui-backend-claude/src/sdk-options.js");
const { LEGACY_APPLICATION_TOOL_NAMES } =
  await import("../../../ui-backend-claude/src/application-tool-names.js");
const { createPermissionContext } =
  await import("../../../ui-backend-claude/src/permission-hooks.js");
const { toolAvailabilityRefusal } =
  await import("../../../ui-backend-claude/src/tool-availability.js");
const { createPiBackend } = await import("../../../ui-backend-pi/src/index.js");

const autonomous = (allowedTools: string[]) =>
  ({ autonomous: { allowedTools, systemPromptAppend: "" } }) as never;
const claude = createClaudeBackend({ brainPath });
const pi = createPiBackend({ brainPath, loadExtensions: false });
const bridge = { applyBrain: async () => ({}), emit() {} };
const context = createPermissionContext(
  {
    req: { prompt: "", signal: new AbortController().signal, bridge } as never,
    allowedTools: [],
    confirmPatterns: [],
    log() {},
  } as never,
  async () => null,
);
const charts = (req: object, allowedTools: string[]) =>
  computeToolRoster(req as never, allowedTools).allowed.filter((name) => name.endsWith("chart"));
console.log(
  JSON.stringify({
    claudeOffered: claude.brainApplicationPolicy!({}).available,
    claudeGrants: ["mcp__brain-ui__brain_chart", "mcp__brain__brain_chart", "brain_chart"].map(
      (name) => claude.brainApplicationPolicy!(autonomous([name])).autoAllowed,
    ),
    claudeRoster: charts({ applicationAuthority: "server", bridge: {} }, [
      "mcp__brain__brain_chart",
    ]),
    claudeCallable: charts({ bridge }, []),
    claudeLegacy: LEGACY_APPLICATION_TOOL_NAMES,
    claudeRouted: context.routed("mcp__brain-ui__brain_chart"),
    claudeWithoutHandler: toolAvailabilityRefusal(
      { bridge: {} } as never,
      "mcp__brain-ui__brain_chart",
    ),
    piOffered: pi.brainApplicationPolicy!({}).available,
    piGrants: pi.brainApplicationPolicy!(autonomous(["brain_chart"])).autoAllowed,
  }),
);
