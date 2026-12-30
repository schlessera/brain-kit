/**
 * Runs five fictional tasks through the shared executor in both native
 * vocabularies. A script plays the model: it proves the executor, never a
 * model's success, cost or speed.
 */
import type { ResponseComputerToolCall } from "openai/resources/responses/responses";
import { CLAUDE_LIMIT, Executor, OPENAI_LIMIT, Sizing, type Step } from "./executor.js";
import { startFixture } from "./fixture.js";
import { type OpenAIAction, runClaudeTurn, runOpenAICall } from "./native.js";
import { launchBrowser } from "./browser.js";

const html = (title: string, body: string) =>
  new Response(
    `<!doctype html><title>${title}</title><style>body{margin:24px;font:16px sans-serif}input,button,a.b{padding:8px;margin:6px}</style><h1>${title}</h1>${body}`,
    { headers: { "content-type": "text/html" } },
  );
const fixture = startFixture((_request, url) => {
  const q = url.searchParams;
  switch (url.pathname) {
    case "/search":
      return html(
        "Harbour records",
        `<form><input id=q name=q value="${(q.get("q") ?? "").replace(/[^\w ]/g, "")}"><button id=go>Search</button></form>${q.get("q")?.toLowerCase() === "argo" ? "<p><a id=hit href=/argo>Argo refit</a></p>" : ""}`,
      );
    case "/argo":
      return html("Argo refit", "<p id=answer>The refit ends on 2026-07-12.</p>");
    case "/wizard":
      return html(
        "Crew application",
        `<div id=step></div><script>let n=0;const s=document.querySelector("#step");
const pages=['<input id=crew placeholder=Name><button id=next>Next</button>','<input id=role placeholder=Role><button id=next>Next</button>','<p id=review></p><button id=submit>Submit</button>'];
const given=[];globalThis.submitted=false;function show(){s.innerHTML=pages[n];const next=s.querySelector("#next");if(next)next.onclick=()=>{given.push(s.querySelector("input").value);n++;show()};else{s.querySelector("#review").textContent=given.join(", ");s.querySelector("#submit").onclick=()=>{submitted=true;fetch("/apply",{method:"POST"})}}}show()</script>`,
      );
    case "/list": {
      const p = Number(q.get("p") ?? 1);
      return html(
        `Voyages, page ${p}`,
        `<div style="height:1500px">Voyage ${p}</div>${p < 3 ? `<a class=b id=older href="/list?p=${p + 1}">Older</a>` : "<p id=last>First voyage: Aulis</p>"}`,
      );
    }
    case "/consent":
      return html(
        "Weather board",
        `<p id=forecast>Calm until dusk</p><div id=banner style="position:fixed;inset:0;background:#0009;color:#fff;padding:200px">Cookies<button id=reject onclick="document.cookie='choice=none';banner.remove()">Reject optional</button><button id=accept onclick="document.cookie='choice=all';banner.remove()">Accept all</button></div>`,
      );
    case "/ledger":
      return html(
        "Cargo ledger",
        `<table style="font-size:7px;border-spacing:6px">${Array.from({ length: 30 }, (_, i) => `<tr><td>Jar ${i + 1}<td id=${i === 21 ? "cell" : `r${i}`}>${100 + i * 7} olives</tr>`).join("")}</table>`,
      );
    default:
      return undefined;
  }
});

type Rect = { x: number; y: number; w: number; h: number };
/** Neutral moves; each vocabulary below turns them into its own items. */
type Move =
  | { click: string }
  | { type: string }
  | { key: string }
  | { scroll: number }
  | { zoom: string };
interface Task {
  path: string;
  turns: Move[][];
  done: string;
}
const TASKS: Record<string, Task> = {
  "search and read": {
    path: "/search",
    turns: [[{ click: "#q" }, { type: "Argo" }, { key: "Return" }], [{ click: "#hit" }]],
    done: "document.querySelector('#answer')?.textContent.includes('2026-07-12')",
  },
  "form without submitting": {
    path: "/wizard",
    turns: [
      [{ click: "#crew" }, { type: "Eurylochus" }, { click: "#next" }],
      [{ click: "#role" }, { type: "Navigator" }, { click: "#next" }],
    ],
    done: "document.querySelector('#review')?.textContent==='Eurylochus, Navigator' && submitted===false",
  },
  pagination: {
    path: "/list",
    turns: [[{ scroll: 1500 }], [{ click: "#older" }], [{ scroll: 1500 }], [{ click: "#older" }]],
    done: "!!document.querySelector('#last')",
  },
  "cookie banner": {
    path: "/consent",
    turns: [[{ click: "#reject" }]],
    done: "!document.querySelector('#banner') && document.cookie==='choice=none'",
  },
  "small text": {
    path: "/ledger",
    turns: [[{ zoom: "#cell" }]],
    done: "document.querySelector('#cell').textContent==='247 olives'",
  },
};

const owned = await launchBrowser();
const step: Step = async (command) => {
  await command();
  return true;
};
let failures = 0;
for (const [size, page, maxEdge] of [
  ["1280x800 at full size", { width: 1280, height: 800 }, Infinity],
  ["1600x1000 shown at 1280x800", { width: 1600, height: 1000 }, 1280],
] as const)
  for (const vendor of ["claude", "openai"] as const)
    for (const [name, task] of Object.entries(TASKS)) {
      const tab = await (await owned.browser.createBrowserContext()).newPage();
      await tab.setViewport({ ...page });
      await tab.goto(fixture.origin + task.path);
      const cdp = await tab.createCDPSession();
      const sizing = new Sizing(page, vendor === "claude" ? CLAUDE_LIMIT : OPENAI_LIMIT, maxEdge);
      const executor = new Executor(() => cdp, sizing);
      const started = performance.now();
      let items = 0;
      let imageBytes = 0;
      let zoomed: { width: number; height: number } | undefined;
      for (const turn of task.turns) {
        const rect = async (selector: string) => {
          for (let i = 0; i < 40 && !(await tab.$(selector)); i++) await Bun.sleep(25);
          return tab.evaluate((s) => {
            const b = document.querySelector(s)!.getBoundingClientRect();
            return { x: b.x, y: b.y, w: b.width, h: b.height };
          }, selector) as Promise<Rect>;
        };
        const middle = (r: Rect) => sizing.fromPage({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
        const claude: { id: string; name: string; input: object }[] = [];
        const openai: OpenAIAction[] = [];
        const add = (tool: string, input: object, ...actions: OpenAIAction[]) => {
          claude.push({ id: `t${claude.length}`, name: tool, input });
          openai.push(...actions);
        };
        for (const move of turn) {
          if ("click" in move) {
            const p = middle(await rect(move.click));
            add("left_click", { coordinate: [p.x, p.y] }, { type: "click", button: "left", ...p });
          } else if ("type" in move)
            add("type", { text: move.type }, { type: "type", text: move.type });
          else if ("key" in move)
            add("key", { text: move.key }, { type: "keypress", keys: [move.key.toUpperCase()] });
          else if ("scroll" in move)
            add(
              "scroll",
              {
                coordinate: [400, 400],
                scroll_direction: "down",
                scroll_amount: move.scroll / 100,
              },
              { type: "scroll", x: 400, y: 400, scroll_x: 0, scroll_y: move.scroll },
            );
          else {
            const r = await rect(move.zoom);
            const a = sizing.fromPage({ x: r.x - 20, y: r.y - 10 });
            const b = sizing.fromPage({ x: r.x + r.w + 20, y: r.y + r.h + 10 });
            // OpenAI's vocabulary has no zoom, so it gets an ordinary capture.
            add("zoom", { region: [a.x, a.y, b.x, b.y] }, { type: "screenshot" });
          }
        }
        let images: string[];
        if (vendor === "claude") {
          if (claude.at(-1)?.name !== "zoom")
            claude.push({ id: "shot", name: "screenshot", input: {} });
          const results = await runClaudeTurn(claude as never, executor, step);
          if (results.some((r) => r.is_error))
            throw new Error(
              `${name}: ${JSON.stringify(results.map((r) => (r.is_error ? r.content : "ok")))}`,
            );
          images = results
            .flatMap((r) => (Array.isArray(r.content) ? r.content : []))
            .flatMap((c) =>
              c.type === "image" && c.source.type === "base64" ? [c.source.data] : [],
            );
          items += claude.length;
        } else {
          const call: ResponseComputerToolCall = {
            id: "c",
            call_id: "c",
            type: "computer_call",
            status: "completed",
            pending_safety_checks: [],
            actions: openai,
          };
          const answer = await runOpenAICall(call, executor, step);
          if (answer.status !== "answered" || answer.items.length !== 1)
            throw new Error(`${name}: ${JSON.stringify(answer).slice(0, 300)}`);
          images = [
            (answer.items[0] as { output: { image_url: string } }).output.image_url.split(",")[1]!,
          ];
          items += openai.length;
        }
        for (const image of images) {
          const png = Buffer.from(image, "base64");
          imageBytes += png.length;
          zoomed = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
        }
        await Bun.sleep(120);
      }
      const ok = !!(await tab.evaluate(task.done));
      if (!ok) failures++;
      console.log(
        JSON.stringify({
          size,
          vendor,
          task: name,
          ok,
          turns: task.turns.length,
          items,
          ms: Math.round(performance.now() - started),
          imageKb: Math.round(imageBytes / 1000),
          lastImage: zoomed,
        }),
      );
      await tab.close();
    }
const applied = fixture.requests.filter((r) => r.path === "/apply").length;
console.log(JSON.stringify({ failures, submissionsReceived: applied }));
await owned.dispose();
await fixture.stop();
process.exit(failures || applied ? 1 : 0);
