/** Profile, crash, capability and typed-secret boundaries (#3123). */
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchBrowser } from "./browser.js";
import { startFixture } from "./fixture.js";
import { HumanInputDriver } from "./human-input.js";
import { HumanEntry } from "./secrets.js";
import { treeUsage } from "./usage.js";

const page = (body: string) =>
  new Response(`<!doctype html><title>Gate</title><link rel=icon href=data:,>${body}`, {
    headers: { "content-type": "text/html" },
  });
let framePort = 0;
const watch = (kind: string, action: string, extra = "") =>
  page(
    `<form method=post action="${action}"><input id=s name=s ${kind}><button id=go>Enter</button></form>${extra}`,
  );
const fixture = startFixture(async (request, url) => {
  switch (url.pathname) {
    case "/login":
      return watch("type=password", "/plain");
    case "/code":
      return watch("type=text", "/plain");
    case "/echo-form":
      return watch("type=text", "/echo");
    case "/spaced-form":
      return watch("type=text", "/spaced");
    case "/encoded-form":
      return watch("type=text", "/encoded");
    case "/get-form":
      return page(`<form action="/plain"><input id=s name=s><button id=go>Enter</button></form>`);
    case "/boxes":
      return page(
        `${"<input maxlength=1 size=1 oninput='this.nextElementSibling?.focus()'>".repeat(6)}<script>document.querySelector("input").id="s"</script>`,
      );
    case "/framed":
      return page(
        `<iframe id=f src="http://localhost:${framePort}/login" width=400 height=200></iframe>`,
      );
    case "/plain":
      return page("<h1>Welcome aboard</h1>");
    case "/echo":
    case "/spaced":
    case "/encoded": {
      const value = new URLSearchParams(await request.text()).get("s") ?? "";
      return page(
        `<p>${url.pathname === "/echo" ? value : url.pathname === "/spaced" ? value.replace(/(...)/, "$1 ") : btoa(value)}</p>`,
      );
    }
    case "/remember":
      return page(
        "<script>document.title=(document.cookie||'none')+'|'+(localStorage.seat??'none');document.cookie='seat=helm;max-age=9999';localStorage.seat='helm'</script>",
      );
    default:
      return undefined;
  }
});
framePort = Number(new URL(fixture.origin).port);
const say = (check: string, value: object) => console.log(JSON.stringify({ check, ...value }));
const remembered = async (owned: Awaited<ReturnType<typeof launchBrowser>>) => {
  const tab = await owned.browser.newPage();
  await tab.goto(`${fixture.origin}/remember`);
  return tab.title();
};

const first = await launchBrowser();
await remembered(first);
const second = await launchBrowser();
say("profile isolation", {
  sameSessionAgain: await remembered(first),
  otherSession: await remembered(second),
});
const one = treeUsage(first.pid);
const context = await first.browser.createBrowserContext();
await (await context.newPage()).goto(`${fixture.origin}/form`);
say("memory", {
  separateBrowserPssMb: Math.round(one.pssMb),
  extraContextPssMb: Math.round(treeUsage(first.pid).pssMb - one.pssMb),
});
await second.dispose();
say("disposal", { profileLeft: existsSync(second.profile) });

const kept = await mkdtemp(join(tmpdir(), "retained-"));
await writeFile(join(kept, "chart.txt"), "kept");
process.kill(first.pid, "SIGKILL");
await Bun.sleep(400);
const crashed = {
  profileLeft: existsSync(first.profile),
  processes: treeUsage(first.pid).processes,
};
const third = await launchBrowser();
const afterCrash = await remembered(third);
await rm(first.profile, { recursive: true, force: true });
say("crash", {
  ...crashed,
  newSessionSees: afterCrash,
  retainedFile: existsSync(join(kept, "chart.txt")),
  profiles: readdirSync(tmpdir()).filter((n) => n.startsWith("live-browser-")).length,
});

const tab = await third.browser.newPage();
const refused: Record<string, string> = {};
await tab.goto(`${fixture.origin}/plain`);
for (const target of ["file:///etc/hostname", "chrome://version", "view-source:http://127.0.0.1"]) {
  const before = tab.url();
  await tab
    .evaluate((to) => {
      location.href = to;
    }, target)
    .catch(() => {});
  await Bun.sleep(200);
  refused[`page to ${target.split(":")[0]}`] = tab.url() === before ? "stayed" : "left";
  refused[`command to ${target.split(":")[0]}`] = await tab.goto(target, { timeout: 2000 }).then(
    () => "opened",
    () => "failed",
  );
  await tab.goto(`${fixture.origin}/plain`);
}
const permissions = await tab.evaluate(
  `(async()=>{const out={};for(const n of ["geolocation","notifications","camera","microphone","clipboard-read"])out[n]=(await navigator.permissions.query({name:n})).state;out.locate=await new Promise(r=>navigator.geolocation.getCurrentPosition(()=>r("given"),e=>r("error "+e.code)));return out})()`,
);
say("capabilities", { refused, permissions: permissions as object });

const SECRET = "482913";
async function secret(name: string, path: string, submit: boolean) {
  const target = await third.browser.newPage();
  await target.setViewport({ width: 800, height: 600 });
  await target.goto(fixture.origin + path);
  const cdp = await target.createCDPSession();
  const driver = new HumanInputDriver(cdp, { width: 800, height: 600 });
  const entry = new HumanEntry(cdp);
  if (path === "/framed") {
    await driver.apply({ type: "mouse", phase: "down", x: 60 / 800, y: 30 / 600 });
    await driver.apply({ type: "mouse", phase: "up", x: 60 / 800, y: 30 / 600 });
  } else await target.focus("#s");
  for (const character of SECRET) {
    await driver.apply({ type: "text", text: character });
    await entry.typed(character);
  }
  if (submit) {
    await Promise.all([target.waitForNavigation(), target.click("#go")]);
    await Bun.sleep(100);
  }
  const shown = (await target.evaluate(
    "document.body.innerText + [...document.querySelectorAll('input')].map(i=>i.type==='password'?'':i.value).join('')",
  )) as string;
  say(`secret: ${name}`, {
    withheld: await entry.withheld(),
    readableOnPage: shown.replace(/\s/g, "").includes(SECRET),
  });
  await target.close();
}
await secret("password left in its field", "/login", false);
await secret("code left in a text field", "/code", false);
await secret("password submitted", "/login", true);
await secret("code echoed by the next page", "/echo-form", true);
await secret("code echoed with a space", "/spaced-form", true);
await secret("code in the next address", "/get-form", true);
await secret("one digit per box", "/boxes", false);
await secret("typed in another site's frame", "/framed", false);
await secret("code echoed as base64", "/encoded-form", true);
await third.dispose();
await fixture.stop();
await rm(kept, { recursive: true, force: true });
process.exit(0);
