import { strict as assert } from "node:assert";
import type { Page } from "playwright";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { mobile } from "./mobile";

// Real PWA, WS and bounded history. The caller has already booted the app.
export async function measureHistory(
  page: Page,
  link: Awaited<ReturnType<typeof mobile>>,
  variant: string,
  rows: SessionHistoryMessage[],
) {
  const size = rows.length;
  const paged = variant === "after" && size >= 300;
  const initial = paged ? 100 : size;
  const wait = (expression: string) =>
    page.waitForFunction(expression, undefined, { timeout: 60_000 });
  const now = () => Math.round(performance.now());
  const bytes = () => link.bytes().wsDown + link.bytes().wsUp;
  const latest = `document.querySelector('[data-transcript-anchor="${size - 1}"]')?.innerText.includes('Log ${size - 1}.')`;
  const start = now(),
    base = bytes();
  await page.evaluate("resume()");
  await wait(
    `readTranscript("ithaca").count===${initial} && readTranscript("ithaca").settles && ${latest}`,
  );
  const cold = now() - start,
    coldBytes = bytes() - base;
  const first = now();
  // The same target immediately before the newest hundred. Step through
  // the local window in both arms. Only the paged arm needs a round trip.
  if (size >= 300) await revealThrough(page, size - 101);
  const older = size >= 300 ? now() - first : null,
    olderBytes = size >= 300 ? bytes() - base - coldBytes : null;
  for (let n = 200; paged && n < size; n += 100) {
    assert.equal(await page.evaluate('earlier("ithaca")'), true);
    await wait(`readTranscript("ithaca").count===${n + 100}`);
  }
  const all = now() - start,
    allBytes = bytes() - base;
  const expected = rows.map((m) => [m.content, m.toolCalls.map((t) => [t.id, t.output])]);
  assert.deepEqual(await page.evaluate('contents("ithaca")'), expected);

  // Disconnect over an independent, newly opened tail. The current host
  // has no incremental history, so a reconnect must recover the entire log.
  // Return to the tail before switching sessions. Offscreen Markdown is
  // intentionally deferred while the reader is scrolled up.
  await page.evaluate(`new Promise(resolve=>{
    const scroller=document.querySelector("[data-reading-column]").parentElement;
    scroller.scrollTop=scroller.scrollHeight;
    requestAnimationFrame(()=>requestAnimationFrame(resolve));
  })`);
  await page.evaluate('resume("ship-1")');
  await wait(
    `readTranscript("ship-1").count===${initial} && readTranscript("ship-1").settles && ${latest}`,
  );
  const drop = now(),
    before = bytes();
  link.drop();
  await wait("!state().connected");
  await wait(
    `state().connected && readTranscript("ship-1").settles>1 && readTranscript("ship-1").count===${size} && ${latest}`,
  );
  const reconnect = now() - drop,
    reconnectBytes = bytes() - before;
  assert.deepEqual(await page.evaluate('contents("ship-1")'), expected);
  if (paged && size === 300) await navigation(page, wait);
  console.log(
    JSON.stringify({
      variant,
      size,
      cold,
      coldBytes,
      older,
      olderBytes,
      all,
      allBytes,
      reconnect,
      reconnectBytes,
    }),
  );
}

// Each row in the fixture has its own anchor. Wait for the next older
// row on every tap, regardless of how many rows the client first rendered.
async function revealThrough(page: Page, target: number) {
  const first = page.locator("[data-transcript-anchor]").first();
  const earlier = page.getByRole("button", { name: /^Show .*earlier message/ });
  const row = (index: number) => page.locator(`[data-transcript-anchor="${index}"]`);
  while (true) {
    const value = await first.getAttribute("data-transcript-anchor");
    assert.ok(value && /^\d+$/.test(value));
    const start = Number(value);
    if (start <= target) break;
    await page.evaluate(
      'document.querySelector("[data-reading-column]").parentElement.scrollTop=0',
    );
    await earlier.click();
    await row(start - 1).waitFor({ state: "attached" });
  }
  await row(target).waitFor({ state: "attached" });
}

async function navigation(page: Page, wait: (expression: string) => Promise<unknown>) {
  await page.evaluate('resume("ship-2")');
  await wait('readTranscript("ship-2").settles && readTranscript("ship-2").start===200');
  const scroller = 'document.querySelector("[data-reading-column]").parentElement';
  await revealThrough(page, 200);
  const y = `document.querySelector('[data-transcript-anchor="200"]').getBoundingClientRect().top`;
  await page.evaluate(`${scroller}.scrollTop=0`);
  await page.evaluate("new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok)))");
  const before = await page.evaluate<number>(y);
  await page.getByRole("button", { name: "Show earlier messages", exact: true }).click();
  await wait(
    'readTranscript("ship-2").start===100 && document.querySelector(\'[data-transcript-anchor="160"]\')',
  );
  await page.evaluate("new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok)))");
  assert.ok(
    Math.abs((await page.evaluate<number>(y)) - before) < 2,
    "the first visible row stays in place",
  );
  await page.evaluate('restore("ship-2","19")');
  await wait(
    `Math.abs((document.querySelector('[data-transcript-anchor="19"]')?.getBoundingClientRect().top??0)-${scroller}.getBoundingClientRect().top-60)<2`,
  );
  await page.evaluate('linkChats("ship-2")');
  const marker = page.locator("[data-handoff-marker]");
  await marker.waitFor();
  assert.equal(
    await marker.evaluate((node) =>
      node.parentElement
        ?.querySelector("[data-transcript-anchor]")
        ?.getAttribute("data-transcript-anchor"),
    ),
    "19",
  );
  await marker.getByRole("button").click();
  await wait('readTranscript("ship-3").settles && readTranscript("ship-3").start===200');
  await page.evaluate(`${scroller}.scrollTop=0`);
  await page.getByRole("button", { name: "Show all for Find", exact: true }).click();
  await wait("document.querySelector('[data-transcript-anchor=\"0\"]')");
  assert.equal(await page.evaluate('window.find("Log 9. Check")'), false);
  assert.equal(await page.evaluate('window.find("Log 8. Check")'), true);
  assert.equal(
    await page.evaluate(
      'getSelection()?.anchorNode?.parentElement?.closest("[data-transcript-anchor]")?.getAttribute("data-transcript-anchor")',
    ),
    "8",
  );
}
