/** Checks each native member's page-visible effect and each failure path. */
import type { ResponseComputerToolCall } from "openai/resources/responses/responses";
import { launchBrowser } from "./browser.js";
import { CLAUDE_LIMIT, Executor, Sizing, type Step } from "./executor.js";
import { startFixture } from "./fixture.js";
import {
  CLAUDE_MEMBERS,
  HALTED,
  NOT_APPROVED,
  runClaudeTurn,
  runOpenAICall,
  TAKEN_OVER,
} from "./native.js";

const body = `<!doctype html><title>Oar bench</title><style>body{margin:0}#pad{width:600px;height:300px;background:#dde}#t{width:300px}</style><div id=pad>one two three</div><div id=cask draggable=true style="position:absolute;left:700px;top:20px;width:80px;height:80px;background:#a63">Cask</div><div id=hold style="position:absolute;left:900px;top:20px;width:120px;height:120px;background:#6a3">Hold</div><input id=t value="alpha beta"><div style="height:3000px;width:3000px"></div>
<script>globalThis.log=[];globalThis.drags=[];for(const n of ["dragstart","dragover","drop","dragend"])addEventListener(n,e=>{if(n==="dragstart")e.dataTransfer.setData("text/plain","cask");if(n==="dragover"||n==="drop")e.preventDefault();if(drags.at(-1)!==n)drags.push(n)});for(const n of ["mousedown","mouseup","click","dblclick","auxclick","contextmenu","mousemove","wheel","keydown","keyup"])addEventListener(n,e=>{if(n==="contextmenu")e.preventDefault();log.push([n,e.button??null,e.detail??null,e.clientX??null,e.clientY??null,e.key??null,(e.shiftKey?"S":"")+(e.ctrlKey?"C":""),e.buttons??null,e.isTrusted,Math.round(e.deltaY??0),Math.round(performance.now())])},{passive:false})</script>`;
const fixture = startFixture((_r, url) =>
  url.pathname === "/bench"
    ? new Response(body, { headers: { "content-type": "text/html" } })
    : undefined,
);
const owned = await launchBrowser();
const page = await owned.browser.newPage();
await page.setViewport({ width: 1280, height: 800 });
await page.goto(`${fixture.origin}/bench`);
const cdp = await page.createCDPSession();
const executor = new Executor(() => cdp, new Sizing({ width: 1280, height: 800 }, CLAUDE_LIMIT));
let allowed = Infinity;
const step: Step = async (command) => {
  if (allowed-- <= 0) return false;
  await command();
  return true;
};
type Entry = [
  string,
  number | null,
  number | null,
  number | null,
  number | null,
  string | null,
  string,
  number | null,
  boolean,
  number,
  number,
];
const log = async (clear = true) => {
  await Bun.sleep(80);
  return (await page.evaluate(
    `(()=>{const l=log.slice();if(${clear})log.length=0;return l})()`,
  )) as Entry[];
};
let failed = 0;
const covered = new Set<string>();
const expect = (name: string, ok: unknown, seen?: unknown) => {
  if (!ok) failed++;
  console.log(JSON.stringify({ check: name, ok: !!ok, ...(ok ? {} : { seen }) }));
};
let id = 0;
const claude = (...calls: [string, object][]) => {
  calls.forEach(([name]) => covered.add(name));
  return runClaudeTurn(
    calls.map(([name, input]) => ({ id: `t${++id}`, name, input })) as never,
    executor,
    step,
  );
};
const names = (entries: Entry[], ...only: string[]) =>
  entries.filter((e) => only.includes(e[0])).map((e) => e[0]);

await claude(["mouse_move", { coordinate: [50, 60] }]);
let l = await log();
expect(
  "mouse_move",
  l.some((e) => e[0] === "mousemove" && e[3] === 50 && e[4] === 60 && e[8]),
  l,
);
let r = await claude(["cursor_position", {}]);
expect("cursor_position", r[0]?.content === "X=50, Y=60", r);
await claude(["left_click", { text: "shift" }]);
l = await log();
expect(
  "left_click at cursor with modifier",
  l.some((e) => e[0] === "click" && e[3] === 50 && e[6] === "S") && l.at(-1)?.[0] === "keyup",
  l,
);
await claude(["right_click", { coordinate: [70, 60] }]);
l = await log();
expect("right_click", names(l, "contextmenu").length === 1, l);
await claude(["middle_click", { coordinate: [70, 60] }]);
l = await log();
expect(
  "middle_click",
  l.some((e) => e[0] === "auxclick" && e[1] === 1),
  l,
);
await claude(["double_click", { coordinate: [8, 10] }]);
l = await log();
expect(
  "double_click",
  names(l, "dblclick").length === 1 &&
    String(await page.evaluate("getSelection().toString().trim()")) === "one",
  l,
);
await claude(["triple_click", { coordinate: [30, 10] }]);
expect("triple_click", String(await page.evaluate("getSelection().toString()")).includes("three"));
await claude(["left_click", { coordinate: [400, 250] }]);
await log();
await claude(["left_click_drag", { start_coordinate: [100, 100], coordinate: [300, 200] }]);
l = await log();
expect(
  "left_click_drag",
  l.some((e) => e[0] === "mousedown" && e[3] === 100) &&
    l.some((e) => e[0] === "mousemove" && e[3] === 300 && e[7] === 1) &&
    l.some((e) => e[0] === "mouseup" && e[3] === 300),
  l,
);
await claude(
  ["mouse_move", { coordinate: [120, 120] }],
  ["left_mouse_down", {}],
  ["mouse_move", { coordinate: [160, 160] }],
  ["left_mouse_up", {}],
);
l = await log();
expect(
  "left_mouse_down/up",
  names(l, "mousedown", "mouseup").join() === "mousedown,mouseup" &&
    l.some((e) => e[0] === "mousemove" && e[3] === 160 && e[7] === 1),
  l,
);
await claude(["left_click_drag", { start_coordinate: [740, 60], coordinate: [960, 80] }]);
await Bun.sleep(300);
const drags = await page.evaluate("drags.join()");
expect("drag and drop between elements", drags === "dragstart,dragover,drop,dragend", drags);
await claude(["scroll", { coordinate: [300, 200], scroll_direction: "down", scroll_amount: 3 }]);
await Bun.sleep(400);
expect(
  "scroll 3 clicks = 300 px",
  (await page.evaluate("scrollY")) === 300,
  await page.evaluate("scrollY"),
);
await claude(["scroll", { scroll_direction: "up", scroll_amount: 3 }]);
await Bun.sleep(400);
await claude(
  ["left_click", { coordinate: [100, 310] }],
  ["key", { text: "ctrl+a" }],
  ["type", { text: "Ithaca\u00e9" }],
);
expect(
  "key chord and type",
  (await page.evaluate("t.value")) === "Ithaca\u00e9",
  await page.evaluate("t.value"),
);
await claude(["key", { text: "BackSpace", repeat: 3 }]);
expect("key repeat", (await page.evaluate("t.value")) === "Itha", await page.evaluate("t.value"));
await log();
await claude(["hold_key", { text: "shift", duration: 0.4 }]);
l = (await log()).filter((e) => e[5] === "Shift");
expect("hold_key", l.length === 2 && l[1]![10] - l[0]![10] >= 380, l);
const before = performance.now();
await claude(["wait", { duration: 0.3 }]);
expect("wait", performance.now() - before >= 300);
r = await claude(["zoom", { region: [0, 0, 640, 400] }], ["screenshot", {}]);
expect(
  "zoom and screenshot return images",
  r.every(
    (x) =>
      Array.isArray(x.content) && x.content[0]?.type === "image" && x.toolset_name === "computer",
  ),
);
expect(
  "all 17 members exercised",
  CLAUDE_MEMBERS.every((m) => covered.has(m)),
  CLAUDE_MEMBERS.filter((m) => !covered.has(m)),
);

await log();
r = await claude(
  ["left_click", { coordinate: [5000, 5] }],
  ["type", { text: "x" }],
  ["screenshot", {}],
);
expect(
  "batch stops at first failure",
  r.length === 3 &&
    r.every((x) => x.is_error) &&
    r[1]?.content === HALTED &&
    r[2]?.content === HALTED &&
    (await log()).length === 0,
  r,
);
for (const [name, input] of [
  ["fly", {}],
  ["key", { text: "NotAKey" }],
  ["left_mouse_up", {}],
  ["wait", { duration: 301 }],
  ["key", { text: "a", repeat: 101 }],
  ["scroll", { scroll_direction: "sideways", scroll_amount: 1 }],
  ["zoom", { region: [10, 10, 10, 10] }],
] as [string, object][])
  expect(`refuses ${name} ${JSON.stringify(input)}`, (await claude([name, input]))[0]?.is_error);
const asked: string[] = [];
r = await runClaudeTurn(
  [
    { id: "a", name: "mouse_move", input: { coordinate: [9, 9] } },
    { id: "b", name: "left_click", input: {} },
    { id: "c", name: "screenshot", input: {} },
  ],
  executor,
  step,
  async (action) => {
    asked.push(action.kind);
    return action.kind !== "click";
  },
);
expect(
  "approval is asked before each block",
  asked.join() === "move,click" &&
    r[1]?.content === NOT_APPROVED &&
    r[2]?.content === HALTED &&
    names(await log(), "mousedown").length === 0,
  { asked, r },
);
allowed = 2; // The move and the press go out; takeover stops the release.
r = await claude(["left_click", { coordinate: [40, 40] }], ["screenshot", {}]);
allowed = Infinity;
l = await log();
await executor.release();
const after = await log();
expect(
  "takeover stops a click half way and lets go",
  r[0]?.content === TAKEN_OVER &&
    names(l, "mousedown", "mouseup").join() === "mousedown" &&
    names(after, "mouseup").length === 1,
  { r, l, after },
);

const call = (over: Partial<ResponseComputerToolCall>): ResponseComputerToolCall => ({
  id: "i",
  call_id: "c",
  type: "computer_call",
  status: "completed",
  pending_safety_checks: [],
  ...over,
});
const check = { id: "sc", code: "review", message: "Check this page" };
await log();
let o = await runOpenAICall(
  call({
    pending_safety_checks: [check],
    actions: [{ type: "click", button: "left", x: 5, y: 5 }],
  }),
  executor,
  step,
);
expect(
  "safety check runs nothing",
  o.status === "safety-checks" && (await log()).length === 0,
  o.status,
);
o = await runOpenAICall(
  call({
    pending_safety_checks: [check],
    actions: [{ type: "click", button: "left", x: 5, y: 5 }],
  }),
  executor,
  step,
  undefined,
  [check],
);
expect(
  "acknowledged check is echoed",
  o.status === "answered" &&
    JSON.stringify(o.items[0]).includes('"acknowledged_safety_checks":[{"id":"sc"') &&
    names(await log(), "click").length === 1,
);
o = await runOpenAICall(
  call({ action: { type: "double_click", x: 30, y: 10, keys: null } }),
  executor,
  step,
);
expect("single legacy action", names(await log(), "dblclick").length === 1);
o = await runOpenAICall(
  call({
    actions: [
      {
        type: "drag",
        path: [
          { x: 100, y: 100 },
          { x: 150, y: 120 },
          { x: 200, y: 180 },
        ],
      },
      { type: "click", button: "back", x: 5, y: 5 },
      { type: "click", button: "left", x: 5, y: 5 },
    ],
  }),
  executor,
  step,
);
l = await log();
expect(
  "OpenAI batch stops and explains",
  o.status === "answered" &&
    o.items.length === 2 &&
    names(l, "click").length <= 1 &&
    !l.some((e) => e[0] === "mousedown" && e[3] === 5),
  { o: o.status === "answered" && o.items[1], l },
);
console.log(JSON.stringify({ failed }));
await owned.dispose();
await fixture.stop();
process.exit(failed ? 1 : 0);
