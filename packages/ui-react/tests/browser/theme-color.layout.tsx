/// <reference types="@vitest/browser-playwright" />
import { expect, test } from "vitest";
import { cdp, commands, page } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { createBrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { ThemeToggle, useApplyTheme } from "../../src/components/layout/theme.js";

function Theme() {
  useApplyTheme();
  return <ThemeToggle />;
}

const selector = 'meta[name="theme-color"]';
const tags = () => [...document.head.querySelectorAll<HTMLMetaElement>(selector)];

async function emulate(value?: "light" | "dark") {
  await cdp().send("Emulation.setEmulatedMedia", {
    features: value ? [{ name: "prefers-color-scheme", value }] : [],
  });
}

test("the shell follows Paper, Dark and System and reuses the first host theme tag", async (ctx) => {
  const prior = document.documentElement.dataset.theme;
  const previous = tags();
  const host = document.createElement("div");
  const style = document.createElement("style");
  style.textContent = await commands.formConsumerStyles();
  const ui = createBrainUiRoot({ storage: null });
  let renderer: Root | undefined;
  ctx.onTestFinished(async () => {
    renderer?.unmount();
    ui.dispose();
    host.remove();
    style.remove();
    for (const tag of tags()) tag.remove();
    document.head.append(...previous);
    if (prior === undefined) delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = prior;
    await emulate();
  });
  for (const tag of previous) tag.remove();
  document.body.append(host);
  const primary = document.createElement("meta");
  primary.name = "theme-color";
  primary.content = "#0c0e12";
  primary.media = "(prefers-color-scheme: dark)";
  const secondary = document.createElement("meta");
  secondary.name = "theme-color";
  secondary.content = "#ece7dc";
  secondary.media = "(prefers-color-scheme: light)";
  document.head.append(style, primary, secondary);
  const mount = () => {
    renderer = createRoot(host);
    flushSync(() =>
      renderer!.render(
        <BrainUiProvider root={ui}>
          <Theme />
        </BrainUiProvider>,
      ),
    );
  };
  await emulate("dark");
  mount();
  const choose = (name: string) => page.getByRole("radio", { name, exact: true }).click();
  await choose("Paper");
  await expect.poll(() => primary.content).toBe("#ece7dc");
  expect(primary.hasAttribute("media")).toBe(false);
  await choose("Dark");
  await expect.poll(() => primary.content).toBe("#0c0e12");
  await choose("System");
  await emulate("light");
  await expect.poll(() => primary.content).toBe("#ece7dc");
  await emulate("dark");
  await expect.poll(() => primary.content).toBe("#0c0e12");
  expect(secondary.content).toBe("#ece7dc");
  expect(secondary.media).toBe("(prefers-color-scheme: light)");
  expect(tags()).toHaveLength(2);
  renderer!.unmount();
  primary.remove();
  secondary.remove();
  mount();
  expect(tags().map((tag) => tag.content)).toEqual(["#0c0e12"]);
  const created = tags()[0];
  renderer!.unmount();
  mount();
  expect(tags()).toHaveLength(1);
  expect(tags()[0]).toBe(created);
});
