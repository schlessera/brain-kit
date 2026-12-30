/**
 * Run by `settled-cases.test.ts`: capped cases while `runCliInProcess` holds the
 * console and stdio of the process. The capture is the real one; only the
 * command behind it is a stand-in, so that it can be held.
 */
import { afterEach, expect, mock } from "bun:test";
import { runCliInProcess } from "../../packages/core/tests/cli-in-process-runner";
import { installSettledCases } from "../helpers/settled-cases";

let command: () => Promise<void> = async () => {};
mock.module(Bun.resolveSync("../../packages/core/src/cli/main", import.meta.dir), () => ({
  runBrainCli: async () => {
    console.log("CLI_STDOUT");
    console.error("CLI_STDERR");
    await command();
    process.stderr.write("CLI_LAST\n");
    return 0;
  },
}));
const OUTPUT = { stdout: "CLI_STDOUT\n", stderr: "CLI_STDERR\nCLI_LAST\n", code: 0 };
/** The case that gave up last leaves these to the next one. */
let release = () => {};
let call: ReturnType<typeof runCliInProcess>;
let open = false;
const held = () => new Promise<void>((resolve) => (release = resolve));

const test = installSettledCases(1_000);
afterEach(() => {
  open = false;
});

test.each(["Circe"])(
  "row %s holds a command",
  async () => {
    open = true;
    command = held;
    await (call = runCliInProcess("/ithaca", ["sync"]));
  },
  50,
);
test("the held command returns its own output", async () => {
  expect(open).toBe(false);
  release();
  expect(await call).toEqual(OUTPUT);
});
test(
  "throws during the next command",
  async () => {
    await held();
    throw new Error("LATE_UNDER_CAPTURE");
  },
  50,
);
test("a command that ran meanwhile returns its own output", async () => {
  command = async () => {
    release();
    await Bun.sleep(50);
  };
  expect(await runCliInProcess("/ithaca", ["sync"])).toEqual(OUTPUT);
});
test(
  "throws what cannot be printed",
  async () => {
    await Bun.sleep(100);
    throw {
      [Symbol.for("nodejs.util.inspect.custom")]() {
        throw new Error("UNPRINTABLE");
      },
    };
  },
  50,
);
test("a case after an unprintable error starts clean", () => {});
// Last: the capture stays installed for the rest of the process.
test(
  "holds a command for good",
  async () => {
    command = held;
    await runCliInProcess("/ithaca", ["sync"]);
  },
  50,
);
