import { expect, spyOn, test } from "bun:test";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { ATTACHMENT_DIR } from "@schlessera/brain-ui-sdk/protocol";
import * as sweep from "../src/attachments/sweep.js";
import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
import { calendarPolicy, calendarScopes, hostedTurn } from "./helpers/ws-google-fixture.js";

installFixtureNativeStartupViews();

test("the Calendar brain already has its attachment root when boot reconciliation starts", async () => {
  const reconcile = sweep.reconcileAttachments;
  const roots: boolean[] = [];
  const boot = spyOn(sweep, "reconcileAttachments").mockImplementation((brain, ...rest) => {
    const root = lstatSync(join(brain, ATTACHMENT_DIR), { throwIfNoEntry: false });
    roots.push(root?.isDirectory() ?? false);
    return reconcile(brain, ...rest);
  });
  try {
    await hostedTurn("claude", async () => {}, { calendarScopes, policy: calendarPolicy });
    expect(roots, "ATTACHMENT_ROOT_BEFORE_BOOT_RECONCILIATION").toEqual([true]);
  } finally {
    boot.mockRestore();
  }
});

test("a refused Calendar startup reports the exact error and removes the fixture without running the script", async () => {
  let ran = false;
  let brain: string | undefined;
  const turn = hostedTurn(
    "pi",
    async () => {
      ran = true;
    },
    {
      calendarScopes,
      policy: calendarPolicy,
      prepare(app) {
        // After boot, give the real startup copy an input it must refuse.
        brain = app.config.brainPath;
        const fifo = Bun.spawnSync(["mkfifo", join(brain, "harbour")]);
        expect(fifo.exitCode, "CREATED_REFUSED_INPUT").toBe(0);
      },
    },
  );
  await expect(turn).rejects.toMatchObject({
    message: "BACKEND_ERROR: startup view contains a socket, FIFO or device",
  });
  expect(ran, "REFUSED_TURN_HAS_NO_SCRIPT").toBe(false);
  expect(brain, "REFUSED_CHAT_STARTUP_COPY").toBeDefined();
  expect(existsSync(brain!), "REFUSED_FIXTURE_REMOVED").toBe(false);
});
