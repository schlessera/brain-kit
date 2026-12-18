/**
 * #6504: the Pi backend lists the original `show_block`, `ask_user_form` and
 * `ask_user_list`, and their source is shared with the Claude backend's
 * compact forms. A Pi session resent changed tool bytes would pay for a new
 * provider prefix, so each tool as Pi registers it is pinned by SHA-256 of
 * its name, description and parameters, measured on `main` before #6504.
 * Moving Pi to the compact forms is #6524; until then this pin must hold.
 */
import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { createPiBridgeTools } from "../src/bridge-tools.js";

const PINNED: Record<string, { sha256: string; bytes: number }> = {
  show_block: {
    sha256: "25b4237b8df4184a1ca7ee9dd1ef8be5cc43a0d8913f034dfda0447c73057638",
    bytes: 18_052,
  },
  ask_user_form: {
    sha256: "1325b6bc11384def1d8eda4a191ab5acee01b83ac9876297ef3892692e7aece9",
    bytes: 6_108,
  },
  ask_user_list: {
    sha256: "92b0d0bbb96a48ca45cd9f0ec2c7583cdf1424cc0bf9a543ae4ce355665b44d0",
    bytes: 2_591,
  },
};

test("Pi lists the original show_block, ask_user_form and ask_user_list bytes (#6504)", () => {
  const tools = createPiBridgeTools({
    brainPath: "/tmp/odysseus-fixture",
    turn: { bridge: {} } as never,
  });
  const listed = Object.fromEntries(
    Object.keys(PINNED).map((name) => {
      const tool = tools.find((candidate) => candidate.name === name);
      expect(tool, `LISTED ${name}`).toBeDefined();
      const text = JSON.stringify({
        name: tool!.name,
        description: tool!.description,
        parameters: tool!.parameters,
      });
      return [
        name,
        {
          sha256: createHash("sha256").update(text).digest("hex"),
          bytes: Buffer.byteLength(text),
        },
      ];
    }),
  );
  expect(listed, "PI_ORIGINAL_BYTES_KEPT").toEqual(PINNED);
});
