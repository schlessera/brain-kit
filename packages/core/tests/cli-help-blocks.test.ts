/**
 * `brain --help` and `brain <cmd> --help` for every core command, byte for
 * byte. The snapshot was generated on the tree before core commands loaded
 * lazily (#4793) and committed unchanged, so any change to what help prints
 * or how it exits is a reviewed snapshot diff. #4208 adds the Google command
 * and its OAuth connect and Gmail read help.
 */
import { expect, test } from "bun:test";
import { cleanup, makeTempBrain, runCli } from "./cli-harness";
import { runCliInProcess } from "./cli-in-process-runner";
import { CORE_COMMAND_WORDS } from "./helpers/core-command-words";

// Keep cold processes for global help, each early dispatch in main.ts, MCP
// startup and a large lazily loaded help block. The other registry commands
// share the same entry point and read one unchanged fixture configuration.
const spawned = new Set(["--help", "storage", "policy", "apify", "google", "mcp", "hygiene"]);

test.serial(
  "brain --help and every core command's --help print the snapshotted output and exit code",
  async () => {
    const root = makeTempBrain();
    try {
      const invocations = [["--help"], ...CORE_COMMAND_WORDS.map((word) => [word, "--help"])];
      const outputs: Record<string, { code: number; stdout: string }> = {};
      const cold = invocations.filter(([word]) => spawned.has(word));
      const results = new Map(
        await Promise.all(
          cold.map(
            async (args) => [args[0], await runCli(root, args, { NODE_DEBUG: "" })] as const,
          ),
        ),
      );
      for (const args of invocations) {
        const result = results.get(args[0]) ?? (await runCliInProcess(root, args));
        const name = args.join(" ");
        expect(result.stderr, name).toBe("");
        outputs[name] = { code: result.code, stdout: result.stdout };
      }
      expect(Object.keys(outputs)).toHaveLength(41);
      expect(outputs).toMatchSnapshot();

      for (const [args, key] of [
        [[], "--help"],
        [["-h"], "--help"],
        [["search", "--json", "-h"], "search --help"],
      ] satisfies [string[], string][]) {
        expect(await runCliInProcess(root, args), args.join(" ")).toEqual({
          ...outputs[key],
          stderr: "",
        });
      }
    } finally {
      cleanup(root);
    }
  },
  120_000,
);
