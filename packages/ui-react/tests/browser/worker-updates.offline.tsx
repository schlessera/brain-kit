/// <reference types="@vitest/browser-playwright" />
import { commands } from "vitest/browser";
import { expect, test } from "vitest";
import type {} from "./offline/cold-capture/commands.js";

test("online discovers a deploy and reloads an idle app exactly once", async () => {
  expect(
    await commands.coldCapture({
      scenario: "update",
      width: 390,
      theme: "dark",
      pointer: "coarse",
    }),
  ).toContain("passed");
}, 45_000);
