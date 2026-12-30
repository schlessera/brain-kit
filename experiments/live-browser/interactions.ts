/** Exercises human input and lock transitions through the real viewer page. */
import { writeFile } from "node:fs/promises";
import type { Page } from "puppeteer-core";
import { launchBrowser } from "./browser.js";
import { startFixture } from "./fixture.js";
import { serveSession } from "./serve.js";
import { LiveSession, type VIEWPORTS } from "./session.js";

type Remote = {
  type: string;
  trusted: boolean;
  at: number;
  target: string;
  data: string | null;
  x: number | null;
};
const script = await Bun.file("viewer.js").text();
const fixture = startFixture();
const viewers = await launchBrowser();
const results: Record<string, unknown> = {};
const until = async (what: string, check: () => Promise<unknown>) => {
  for (let i = 0; i < 60; i++) {
    if (await check()) return;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out: ${what}`);
};

async function setup(viewport: keyof typeof VIEWPORTS) {
  const session = await LiveSession.open(`${fixture.origin}/form`, viewport);
  const served = await serveSession(session, script);
  const page = await viewers.browser.newPage();
  await page.setViewport({
    width: 412,
    height: 800,
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
  });
  await page.goto(`http://127.0.0.1:${served.port}/#${served.token}`);
  await until("viewer attached", () => page.evaluate("viewer.notes().length > 0"));
  await page.evaluate(
    "viewer.view({mode:'live',width:1280,height:800,quality:70,maxFps:60,pacing:'relay',window:2})",
  );
  await until("first frame", () => page.evaluate("viewer.state().width > 300"));
  const scale = 412 / (viewport === "desktop" ? 1280 : 412);
  const remote = <T>(code: string) => session.page.evaluate(code) as Promise<T>;
  /** Taps the canvas where the remote element is. */
  const tap = async (selector: string) => {
    const at = await remote<{ x: number; y: number }>(
      `(()=>{const b=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return{x:b.x+b.width/2,y:b.y+b.height/2}})()`,
    );
    await page.touchscreen.tap(at.x * scale, at.y * scale);
    await Bun.sleep(150);
  };
  const take = async () => {
    await page.evaluate("viewer.take()");
    await until("human owns input", () => page.evaluate("viewer.state().owner === 'human'"));
  };
  const shot = async (name: string) => {
    await Bun.sleep(300);
    const url = (await page.evaluate(
      "document.querySelector('#view').toDataURL('image/png')",
    )) as string;
    if (process.argv[2])
      await writeFile(`${process.argv[2]}/${name}.png`, Buffer.from(url.split(",")[1]!, "base64"));
    return url;
  };
  return {
    session,
    served,
    page,
    remote,
    tap,
    take,
    shot,
    close: async () => {
      if (!page.isClosed()) await page.close();
      await served.stop();
      await session.dispose();
    },
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const only = process.argv.slice(3);
async function check(
  name: string,
  viewport: keyof typeof VIEWPORTS,
  body: (s: Setup) => Promise<unknown>,
) {
  if (only.length && !only.includes(name)) return;
  const s = await setup(viewport);
  results[name] = await body(s).catch((error) => ({ failed: String(error) }));
  console.log(JSON.stringify({ [name]: results[name] }));
  await s.close();
}
const compose = async (page: Page, steps: string[], final: string) => {
  const cdp = await page.createCDPSession();
  for (const text of steps)
    await cdp.send("Input.imeSetComposition", {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  await cdp.send("Input.insertText", { text: final });
  await Bun.sleep(250);
};

await check("text", "desktop", async ({ page, remote, tap, take }) => {
  await take();
  await tap("#name");
  await page.evaluate("document.querySelector('#keys').focus()");
  await page.keyboard.type("Argo é");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.type("X");
  await Bun.sleep(200);
  const name = await remote("document.querySelector('#name').value");
  await tap("#note");
  await page.evaluate("document.querySelector('#keys').focus()");
  await page.keyboard.type("two");
  await page.keyboard.press("Enter");
  await page.keyboard.type("lines");
  await Bun.sleep(200);
  return { name, expected: "ArgoX ", note: await remote("document.querySelector('#note').value") };
});
await check("ime", "desktop", async ({ page, remote, tap, take }) => {
  await take();
  await tap("#name");
  await page.evaluate("document.querySelector('#keys').focus()");
  await compose(page, ["に", "にほ", "にほん"], "日本");
  const value = await remote("document.querySelector('#name').value");
  const events = (await remote<Remote[]>("seen"))
    .filter((e) => e.type.startsWith("composition"))
    .map((e) => `${e.type}:${e.data}`);
  await compose(page, ["fast"], "faster ");
  return { value, afterSecondWord: await remote("document.querySelector('#name').value"), events };
});
for (const [name, selector] of [
  ["select", "#port"],
  ["date", "#date"],
] as const)
  await check(name, "desktop", async ({ page, remote, tap, take, shot }) => {
    await take();
    const before = await shot(`${name}-before`);
    await tap(selector);
    const after = await shot(`${name}-open`);
    await page.evaluate("document.querySelector('#keys').focus()");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await Bun.sleep(200);
    return {
      frameChanged: before !== after,
      valueAfterKeyboard: await remote(`document.querySelector('${selector}').value`),
      focused: await remote("document.activeElement.id"),
    };
  });
await check("date-typed", "desktop", async ({ page, remote, tap, take }) => {
  await take();
  await tap("#date");
  await page.evaluate(
    "for(const d of '07122026')for(const phase of ['down','up'])viewer.raw({type:'input',generation:viewer.state().generation,id:0,input:{type:'key',phase,key:d,code:'Digit'+d,keyCode:48+Number(d),modifiers:0}})",
  );
  await Bun.sleep(250);
  return { value: await remote("document.querySelector('#date').value") };
});
await check("viewer-navigates-away", "desktop", async ({ session, page, take }) => {
  await take();
  await page.goto("about:blank");
  await Bun.sleep(2000);
  return { afterTwoSeconds: session.lock.state };
});
await check("file", "desktop", async ({ page, remote, tap, take }) => {
  await writeFile("/tmp/chart.txt", "Fictional chart of Ithaca");
  await take();
  await tap("#chart");
  await until("file chooser message", () =>
    page.evaluate("viewer.notes().some(n=>n.type==='file-chooser')"),
  );
  await page.evaluate(
    "viewer.raw({type:'files',generation:viewer.state().generation,paths:['/tmp/chart.txt']})",
  );
  await Bun.sleep(200);
  return {
    files: await remote("[...document.querySelector('#chart').files].map(f=>f.name+':'+f.size)"),
  };
});
await check("popup", "desktop", async ({ session, page, remote, tap, take }) => {
  await take();
  const opener = session.page;
  await tap("#popup");
  await until(
    "popup in view",
    async () => session.page !== opener && (await remote("document.title")) === "Crew list",
  );
  await tap("#ok");
  const title = await remote("document.title");
  await session.page.close();
  await until("opener in view", async () => session.page === opener);
  return {
    popupClicked: title,
    returned: await remote("document.title"),
    told: await page.evaluate("viewer.notes().some(n=>n.type==='page')"),
  };
});
await check("dialog", "desktop", async ({ page, remote, tap, take }) => {
  await take();
  await tap("#ask");
  await until("dialog message", () => page.evaluate("viewer.notes().some(n=>n.type==='dialog')"));
  await page.evaluate(
    "viewer.raw({type:'dialog',generation:viewer.state().generation,accept:true})",
  );
  await Bun.sleep(200);
  return {
    title: await remote("document.title"),
    message: await page.evaluate("viewer.notes().find(n=>n.type==='dialog').message"),
  };
});
for (const viewport of ["desktop", "mobile"] as const)
  await check(`scroll-${viewport}`, viewport, async ({ page, remote, take }) => {
    await take();
    await page.touchscreen.touchStart(150, 200);
    for (let y = 190; y >= 60; y -= 10) {
      await page.touchscreen.touchMove(150, y);
      await Bun.sleep(16);
    }
    await page.touchscreen.touchEnd();
    await Bun.sleep(400);
    return {
      scrollY: await remote("scrollY"),
      clicks: (await remote<Remote[]>("seen")).filter((e) => e.type === "click").length,
    };
  });

await check("lock-loop", "desktop", async ({ session, page, remote, take }) => {
  const observed = await session.observe();
  if (typeof observed === "string") return { observed };
  const outcomes: string[] = [];
  let run = true;
  const loop = (async () => {
    while (run) {
      const move = (type: "mousePressed" | "mouseReleased") => () =>
        session.cdp.send("Input.dispatchMouseEvent", {
          type,
          x: 900,
          y: 600,
          button: "left",
          buttons: type === "mousePressed" ? 1 : 0,
          clickCount: 1,
        });
      outcomes.push(
        await session.agent(observed.generation, [move("mousePressed"), move("mouseReleased")]),
      );
      await Bun.sleep(5);
    }
  })();
  await Bun.sleep(300);
  await take();
  const granted = Date.now();
  await page.touchscreen.tap(100, 230);
  await Bun.sleep(300);
  run = false;
  await loop;
  const seen = await remote<Remote[]>("seen");
  const agentAfter = seen.filter(
    (e) => e.type === "pointerdown" && e.x === 900 && e.at > granted,
  ).length;
  const humanAfter = seen.filter(
    (e) => e.type === "pointerdown" && e.x !== 900 && e.at > granted,
  ).length;
  const state = session.lock.state;
  return {
    outcomes:
      Object.groupBy(outcomes, (o) => o) &&
      Object.fromEntries(
        [...new Set(outcomes)].map((o) => [o, outcomes.filter((x) => x === o).length]),
      ),
    agentAfter,
    humanAfter,
    observeWhileHuman: await session.observe(),
    state,
  };
});
await check("lock-stall", "desktop", async ({ session, page, remote, take }) => {
  const observed = await session.observe();
  if (typeof observed === "string") return { observed };
  const at = await remote<{ x: number; y: number }>(
    "(()=>{const b=document.querySelector('#stall').getBoundingClientRect();return{x:b.x+9,y:b.y+9}})()",
  );
  const mouse = (type: "mousePressed" | "mouseReleased") => () =>
    session.cdp.send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
  const action = session.agent(observed.generation, [
    mouse("mousePressed"),
    mouse("mouseReleased"),
    mouse("mousePressed"),
  ]);
  await Bun.sleep(150);
  const started = performance.now();
  await take();
  const interrupted = await page.evaluate(
    "viewer.notes().findLast(n=>n.type==='lock').interrupted",
  );
  return {
    interrupted,
    takeoverMs: Math.round(performance.now() - started),
    agentResult: await action,
  };
});
await check("lock-disconnect", "desktop", async ({ session, served, page, remote, take }) => {
  await take();
  const held = session.lock.state.generation;
  await page.evaluate(
    `viewer.raw({type:'input',generation:${held},id:1,input:{type:'mouse',phase:'move',x:.05,y:.48}})`,
  );
  const at = await remote<{ x: number; y: number }>(
    "(()=>{const b=document.querySelector('#popup').getBoundingClientRect();return{x:(b.x+9)/1280,y:(b.y+9)/800}})()",
  );
  await page.evaluate(
    `viewer.raw({type:'input',generation:${held},id:2,input:{type:'mouse',phase:'down',x:${at.x},y:${at.y}}})`,
  );
  await Bun.sleep(150);
  await page.close();
  await until("viewer gone", async () => !session.lock.state.controllerConnected);
  await Bun.sleep(300);
  const abandoned = session.lock.state;
  const clicks = (await remote<Remote[]>("seen"))
    .filter((e) => e.type === "click")
    .map((e) => e.target || "page");
  const popupsOpened = (await session.owned.browser.pages()).length - 2;
  const agent = await session.agent(abandoned.generation, []);
  const second = await viewers.browser.newPage();
  await second.goto(`http://127.0.0.1:${served.port}/#${served.token}`);
  await until("viewer attached", () => second.evaluate("viewer.notes().length > 0"));
  const afterReconnect = session.lock.state;
  await second.evaluate("viewer.back()");
  await Bun.sleep(100);
  const reconnectHandBack = await second.evaluate("viewer.notes().at(-1).refused");
  await second.evaluate("viewer.take()");
  await until("human owns input", () => second.evaluate("viewer.state().owner === 'human'"));
  await second.evaluate(
    `viewer.raw({type:'input',generation:${held},id:3,input:{type:'text',text:'stale'}})`,
  );
  await Bun.sleep(100);
  const stale = await second.evaluate("viewer.notes().at(-1)");
  await second.evaluate("viewer.back()");
  await until("agent owns input", async () => session.lock.state.owner === "agent");
  const g = session.lock.state.generation;
  const blind = await session.agent(g, []);
  const fresh = await session.observe();
  return {
    ownerAfterDisconnect: abandoned.owner,
    clicksFromHeldButton: clicks,
    popupsOpened,
    agent,
    ownerAfterReconnect: afterReconnect.owner,
    reconnectHandBack,
    stale,
    blind,
    afterObserve: typeof fresh === "string" ? fresh : await session.agent(g, []),
  };
});
await check("access", "desktop", async ({ served }) => {
  const attempt = (origin: string, token: string) =>
    new Promise<string>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${served.port}/live`, {
        headers: { origin },
      } as unknown as string[]);
      socket.onopen = () => socket.send(JSON.stringify({ type: "hello", token }));
      socket.onmessage = () => resolve("attached");
      socket.onclose = (event) => resolve(`closed ${event.code}`);
    });
  return {
    badToken: await attempt(`http://127.0.0.1:${served.port}`, "wrong"),
    otherOrigin: await attempt("http://elsewhere.invalid", served.token),
  };
});
await viewers.dispose();
await fixture.stop();
process.exit(0);
