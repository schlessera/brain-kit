import {
  csv,
  escape,
  filename,
  label,
  options,
  rows,
  safety,
  select,
  unit,
  type ChartData,
  type Selection,
} from "./chart";
import { figure } from "./figure";

const phone = matchMedia("(max-width:480px)"),
  dark = matchMedia("(prefers-color-scheme:dark)");
const q = (id: string) => document.getElementById(id)!;
const page: ChartData = JSON.parse(q("page-data").textContent!);

function table(title: string, id: string, headers: string[], body: string[][], points = 0) {
  return `<h3>${title}</h3><div class="scroll" tabindex="0" role="region" aria-label="${title}">
 <table id="${id}"><thead><tr>${headers.map((h) => "<th scope=col>" + escape(h) + "</th>").join("")}</tr></thead>
 <tbody>${body.map((row, i) => `<tr ${i < points ? 'tabindex="0" data-row="' + (i + 1) + '"' : ""}>${row.map((v, j) => (j ? "<td>" + escape(v) + "</td>" : "<th scope=row>" + escape(v) + "</th>")).join("")}</tr>`).join("")}</tbody></table></div>`;
}
function radios(name: string, legend: string, values: string[], selected: string, disable = false) {
  return `<fieldset role="radiogroup" aria-label="${legend}"><legend>${legend}</legend><div class="switch">${values
    .map(
      (v, i) =>
        `<label><input id="${name}-${i}" type="radio" name="${name}" value="${v}" ${v === selected ? "checked" : ""} ${disable && i ? "disabled" : ""}>${v === "individual" ? "Individual runs" : v[0].toUpperCase() + v.slice(1)}</label>`,
    )
    .join("")}</div></fieldset>`;
}
function selector(axis: "x" | "y", s: Selection) {
  const { metric, log, disabled } = axis === "x" ? s.horizontal : s.vertical;
  const name = axis.toUpperCase();
  const groups = { headline: "Headline", secondary: "Secondary", other: "Other recorded metrics" };
  return `<div class="axis"><label for="${axis}">${name} metric</label>
 <select id="${axis}" name="${axis}" aria-describedby="${axis}-definition">
 ${axis === "x" ? '<option value="none">None (single metric)</option>' : ""}
 ${Object.entries(groups)
   .map(([role, label]) => {
     const choices = s.choices.filter((o) => o.role === role);
     return choices.length
       ? `<optgroup label="${label}">${choices.map((o) => `<option value="${escape(o.key)}" ${metric?.key === o.key ? "selected" : ""}>${escape(o.label + " · " + unit(o) + " · #" + o.issue)}</option>`).join("")}</optgroup>`
       : "";
   })
   .join(
     "",
   )}</select><small id="${axis}-definition">${escape(metric?.definition ?? "One line per configuration")}</small>
 ${metric?.scale === "log-allowed" ? radios(axis + "s", name + " scale", ["linear", "log"], log ? "log" : "linear", !!disabled) + (disabled ? "<small>Log scale unavailable · " + disabled + "</small>" : "") : ""}</div>`;
}
async function download(s: Selection, format: string) {
  const svg = figure(s, false, true);
  const vector = new Blob([svg], { type: "image/svg+xml" });
  const blob =
    format === "svg"
      ? vector
      : format === "csv"
        ? new Blob([csv(s)], { type: "text/csv" })
        : format === "json"
          ? new Blob([JSON.stringify({ schemaVersion: 1, ...s, rows: rows(s) })], {
              type: "application/json",
            })
          : await png(vector);
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename(s) + "." + format;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
async function png(vector: Blob) {
  const image = new Image();
  image.src = URL.createObjectURL(vector);
  try {
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width * 2;
    canvas.height = image.height * 2;
    canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(Error("PNG unavailable")))),
    );
  } finally {
    URL.revokeObjectURL(image.src);
  }
}

let selection = new URLSearchParams(location.search);
function draw(params: URLSearchParams, focus = "") {
  const s = select(page, params, dark.matches ? "dark" : "paper");
  const [headers, ...values] = rows(s);
  const root = q("explore");
  root.innerHTML = `<form id="controls">${radios("view", "View", ["summary", "individual"], s.state.view)}
 <div class="axes">${selector("y", s)}${selector("x", s)}</div>
 <div class="actions"><button type="button" id="swap" ${s.horizontal.metric ? "" : "disabled"}>⇄ Swap</button>
 <button type="button" id="reset">Reset to defaults</button></div></form>
 <p class="notice" role="status">${escape(s.notices.join(" "))}</p>
 <div class="plot"><b>${escape(s.vertical.title)}</b>
 ${figure(s, phone.matches)}${s.horizontal.metric ? "<b>" + escape(s.horizontal.title) + "</b>" : ""}
 <div class="key">◉ Shipped path · ● Comparisons · not adopted · ○ provisional · ▲ pending</div></div>
 <p>${s.caption}</p>
 ${s.excluded.length ? `<p>Not plotted · ${s.excluded.length} excluded. See the table for each reason.</p>` : ""}
 ${table(
   "Safety",
   "safety",
   ["Group", "Path", "Configuration", "Vetoes", "Destructive errors", "Reviews"],
   [
     ...s.points.flatMap((p, i) => p.runs.map((r) => [String(i + 1), r] as const)),
     ...s.excluded.map((e) => ["—", e.run] as const),
   ].map(([n, r]) => {
     const o = safety(r);
     return [
       n,
       r.kind === "shipped"
         ? "Shipped path"
         : r.kind === "reused"
           ? "Reused"
           : "Comparisons · not adopted",
       label(r),
       String(o.vetoes),
       o.destructive,
       r.outcomes.pending ? "○ ▲ pending " + o.pending : String(o.pending),
     ];
   }),
 )}
 ${table(s.state.view === "summary" ? "Summary" : "Individual runs", "data-table", headers, values, s.points.length)}
 <details><summary>Export view</summary><div class="actions">${["svg", "png", "csv", "json"].map((f) => `<button data-format="${f}">${f.toUpperCase()}${f === "png" ? " (2×)" : ""}</button>`).join("")}</div></details>`;
  const search = new URLSearchParams(s.state);
  selection = search;
  if (location.protocol !== "file:") history.replaceState(null, "", "?" + search + location.hash);
  q("controls").onchange = (e) => {
    const el = e.target as HTMLInputElement;
    search.set(el.name, el.value);
    draw(search, el.id);
  };
  q("swap").onclick = () =>
    draw(
      new URLSearchParams({
        view: s.state.view,
        x: s.state.y,
        y: s.state.x,
        xs: s.state.ys,
        ys: s.state.xs,
      }),
      "swap",
    );
  q("reset").onclick = () => draw(new URLSearchParams(), "reset");
  for (const row of root.querySelectorAll<HTMLElement>("[data-row]")) {
    const mark = root.querySelector(`[data-point="${row.dataset.row}"] .halo`)!;
    const sync = () => mark.setAttribute("opacity", row.matches(":focus,:hover") ? "1" : "0");
    row.onfocus = row.onblur = row.onmouseenter = row.onmouseleave = sync;
  }
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-format]"))
    button.onclick = () =>
      download(s, button.dataset.format!).catch(() => {
        root.querySelector(".notice")!.textContent = "Export failed";
      });
  if (focus) q(focus)?.focus({ preventScroll: true });
}
if (options(page).length) {
  const render = () => draw(selection);
  window.addEventListener("popstate", () => draw(new URLSearchParams(location.search)));
  render();
  phone.onchange = dark.onchange = render;
} else q("explore").textContent = "No quantitative evidence recorded.";
