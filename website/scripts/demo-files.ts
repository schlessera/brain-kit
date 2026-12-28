import assert from "node:assert/strict";
import type { Page } from "playwright";

/** What a reader does in the demo's file view: open a file, and download what its share menu offers. */
export function demoFiles(demo: Page) {
  async function openFile(path: string) {
    const reveal = demo.getByRole("button", { name: "Reveal in tree", exact: true });
    if (await reveal.isVisible()) await reveal.click();
    const parts = path.split("/");
    // Rows are flat, and a name can recur at another depth (the library's
    // `ogygia/` beside `voyage/ogygia/`): take the first match after the
    // parent row, waiting for a just-expanded folder's children to load.
    async function rowAfter(name: string, after: number) {
      for (let attempt = 0; attempt < 70; attempt++) {
        for (const row of await demo.getByRole("treeitem", { name, exact: true }).all()) {
          const index = await row.evaluate((element) =>
            [...document.querySelectorAll('[role="treeitem"]')].indexOf(element),
          );
          if (index > after) return { row, index };
        }
        await demo.waitForTimeout(100);
      }
      throw Error(`No tree row named ${name} below row ${after}`);
    }
    let after = -1;
    for (const part of parts.slice(0, -1)) {
      const { row, index } = await rowAfter(part, after);
      if ((await row.getAttribute("aria-expanded")) === "false") await row.click();
      after = index;
    }
    await (await rowAfter(parts.at(-1)!, after)).row.click();
    await demo
      .locator("[title]")
      .filter({ hasText: parts.at(-1)! })
      .first()
      .waitFor();
  }
  async function download(trigger: string, option: string, extension: string) {
    await demo.getByRole("button", { name: trigger, exact: true }).last().click();
    const pending = demo.waitForEvent("download");
    await demo.getByRole("menuitem", { name: new RegExp(`^${option}`) }).click();
    const file = await pending;
    assert(file.suggestedFilename().endsWith(extension));
    assert.equal(await file.failure(), null, "Browser refused the real download");
    return new Uint8Array(await Bun.file((await file.path())!).arrayBuffer());
  }
  return { openFile, download };
}
