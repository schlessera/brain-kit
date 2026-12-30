/** Loopback-only fictional pages. Nothing here is a real site or account. */
const style = `<style>
*{box-sizing:border-box}body{margin:0;font:16px/1.5 sans-serif;color:#1c2430;background:#f7f4ec}
#code{display:flex;height:40px}#code i{flex:1}main{padding:16px;max-width:1100px}
input,select,textarea,button{font:inherit;padding:8px;margin:4px 0;display:block;min-width:220px}
.card{display:inline-block;width:240px;height:150px;margin:8px;padding:12px;border-radius:8px;color:#fff}
#beacon{width:120px;height:80px;background:#000}</style>`;

/** Encodes the wall clock in 18 black or white cells a viewer can read back. */
const clock = `<script>{
const code=document.querySelector("#code");for(let i=0;i<20;i++)code.append(document.createElement("i"));
globalThis.stamp=()=>{const t=Math.round(performance.timeOrigin+performance.now())%65536;let parity=0;
[...code.children].forEach((cell,i)=>{let on=i===0;if(i>0&&i<17){on=!!(t>>(i-1)&1);parity^=+on}if(i===17)on=!!parity;if(i===18)on=true;
cell.style.background=on?"#fff":"#000"});return t}}</script>`;

const ships = ["Argo", "Swift Oar", "Grey Heron", "Dawn Tide", "North Star", "Long Wake"];
const cards = Array.from(
  { length: 60 },
  (_, i) =>
    `<div class="card" style="background:hsl(${(i * 47) % 360} 45% 38%)"><b>Berth ${i + 1}</b><br>${ships[i % ships.length]}<br>Checked 2026-07-12<br>Crew list, cargo and repairs</div>`,
).join("");

function page(title: string, body: string): Response {
  return new Response(
    `<!doctype html><meta name=viewport content="width=device-width"><title>${title}</title>${style}${body}`,
    { headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

function stream(scene: string): Response {
  const motion: Record<string, string> = {
    static: "",
    motion: `<script>(function f(){stamp();requestAnimationFrame(f)})()</script>`,
    scroll: `<script>{let y=0,d=9;const code=document.querySelector("#code");code.style.cssText="position:sticky;top:0;z-index:1";
(function f(){stamp();y+=d;if(y>1800||y<0)d=-d;scrollTo(0,y);requestAnimationFrame(f)})()}</script>`,
    burst: `<script>{let n=0;addEventListener("message",()=>{});globalThis.burst=()=>new Promise(done=>{n=0;(function f(){const t=stamp();if(++n<45)requestAnimationFrame(f);else done(t)})()})}</script>`,
    tap: `<div id=beacon></div><script>addEventListener("pointerdown",()=>{const b=document.querySelector("#beacon");b.style.background=b.style.background==="rgb(255, 255, 255)"?"#000":"#fff"})</script>`,
  };
  return page(
    "Ithaca harbour board",
    `<div id=code></div>${clock}${scene === "tap" ? motion.tap : ""}<main><h1>Ithaca harbour board</h1>${cards}</main>${scene === "tap" ? "" : (motion[scene] ?? "")}`,
  );
}

const form = `<main><h1>Voyage plan</h1><form method=post action=/filed>
<input id=name name=name placeholder="Ship name"><textarea id=note name=note></textarea>
<select id=port name=port><option>Ithaca<option>Pylos<option>Sparta</select>
<input id=chart type=file name=chart><input id=date type=date name=date>
<input id=secret type=password name=secret placeholder="Watchword">
<button id=file>File plan</button></form>
<button id=popup onclick="window.open('/popup','_blank')">Open crew list</button>
<button id=ask onclick="document.title=String(confirm('Leave the harbour?'))">Leave</button>
<button id=stall onclick="const end=Date.now()+1500;while(Date.now()<end);document.title='stalled'">Slow gate</button>
<div style="height:1600px"></div><p id=end>End of plan</p></main>
<script>globalThis.seen=[];for(const type of ["pointerdown","click","keydown","keyup","beforeinput","input","compositionstart","compositionupdate","compositionend","change","touchstart","touchend","wheel","mouseup"])
addEventListener(type,e=>seen.push({type,trusted:e.isTrusted,at:Date.now(),target:e.target.id??"",data:e.data??e.key??null,x:e.clientX??null}),{capture:true,passive:true})</script>`;

export interface Fixture {
  origin: string;
  /** Every request received, so a refused effect can be shown not to arrive. */
  requests: { method: string; path: string; body: string }[];
  stop(): Promise<void>;
}

export function startFixture(
  extra?: (request: Request, url: URL) => Response | undefined | Promise<Response | undefined>,
): Fixture {
  const requests: Fixture["requests"] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const body = request.method === "GET" ? "" : await request.clone().text();
      requests.push({ method: request.method, path: url.pathname + url.search, body });
      const answer = await extra?.(request, url);
      if (answer) return answer;
      if (url.pathname === "/stream") return stream(url.searchParams.get("scene") ?? "static");
      if (url.pathname === "/form") return page("Voyage plan", form);
      if (url.pathname === "/popup")
        return page(
          "Crew list",
          "<main><h1>Crew list</h1><button id=ok onclick=\"document.title='crew confirmed'\">Confirm</button></main>",
        );
      if (url.pathname === "/filed") return page("Plan filed", "<main><h1>Plan filed</h1></main>");
      return new Response("Not found", { status: 404 });
    },
  });
  return { origin: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) };
}
