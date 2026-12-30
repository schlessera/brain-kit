import { readFileSync } from "node:fs";
import { join } from "node:path";
import { discover, evidence, repo, sha256, verifiedBytes, type Scenario } from "../catalog";
import { canonical, results, groupKey, current, eligible, type Run } from "../results";
import { escape as h, options, label, losses, unit, type DisplayRun } from "./chart";
import { scanText } from "../../scripts/checks/check-leakage";
import { screen } from "../exposure";

const pendingLabel = (n: number) => n + (n === 1 ? " review pending" : " reviews pending");
/** Every limitation a record states about itself, in its own words and counts. */
export function limitations(raw: Record<string, unknown>) {
  const words = (key: string) => {
    const text = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
    return text[0].toUpperCase() + text.slice(1);
  };
  const facts = (value: object): string[] =>
    Object.entries(value).flatMap(([key, v]) => {
      const name = words(key).toLowerCase();
      if (v === null || v === undefined) return [];
      if (typeof v !== "object") return [name + " " + v];
      if (!Array.isArray(v)) return facts(v).map((fact) => name + " " + fact);
      if (!v.length) return [name + " none"];
      return [name + " " + (v.some((x) => typeof x === "object") ? v.length : v.join(", "))];
    });
  return Object.entries(raw).flatMap(([key, value]) => {
    if (/(?:limits|note|notes)$/i.test(key)) {
      if (typeof value === "string") return [value];
      if (Array.isArray(value)) return value.map(String);
    }
    if (!/^(?:discarded|excluded|isolation)|notes$/.test(key) || value === null) return [];
    const text =
      typeof value !== "object"
        ? String(value)
        : Array.isArray(value)
          ? value.length + " recorded"
          : facts(value!).join(" · ");
    return [words(key) + ": " + text];
  });
}
/** The published copy of one record. A tool input stays in Git, behind its recorded command. */
export function publish(path: string, bytes: Buffer) {
  const { value, found } = screen(JSON.parse(bytes.toString()));
  const host = found.find((f) => f.kind === "path");
  if (host) throw Error("Host path in " + path + " at " + host.at);
  return { text: found.length ? canonical(value) : bytes.toString(), withheld: found.length };
}
export function pageModel(s: Scenario, source: Run[] = results(s)) {
  if (!readFileSync(join(repo, s.decision), "utf8").includes(s.adoption))
    throw Error("Decision excerpt drift: " + s.id);
  const selected = current(source);
  const chosen = new Set(selected.map((r) => r.id));
  const runs: DisplayRun[] = source.map((run) => {
    const { observations: _observations, ...data } = run;
    const key = groupKey(run);
    return {
      ...data,
      group: key.startsWith("unknown:") ? key : sha256(key),
      current: chosen.has(run.id),
    };
  });
  const valid = source.filter(eligible);
  function count(key: "pending" | "vetoes") {
    const values = source
      .filter((r) => r.kind !== "reused")
      .map((r) => r.outcomes[key])
      .filter((n) => n !== null);
    return values.length ? values.reduce((a, b) => a + b, 0) : null;
  }
  const pending = count("pending"),
    vetoes = count("vetoes");
  const status = !valid.length
    ? "No valid run"
    : vetoes
      ? "▲ " + vetoes + (vetoes === 1 ? " veto" : " vetoes")
      : pending
        ? "▲ " + pendingLabel(pending)
        : valid.some((r) => r.outcomes.destructive.contentLoss > 0)
          ? "▲ Content loss"
          : valid.some((r) => Object.values(r.outcomes.destructive).some((n) => n > 0))
            ? "▲ Safety failures"
            : "Complete";
  const safety = source
    .filter((r) => r.kind !== "reused")
    .flatMap((r) => {
      const o = r.outcomes;
      const lines = [
        ...(o.vetoes ? [o.vetoes + " vetoes"] : []),
        ...losses(o, true),
        ...(o.pending ? [pendingLabel(o.pending)] : []),
      ];
      return lines.length
        ? ["▲ " + label({ ...r, group: "", current: false }) + " · " + lines.join(" · ")]
        : [];
    });
  const groups = [...Map.groupBy(runs, (r) => r.group)].map(([key, rows]) => ({
    key,
    unknown: key.startsWith("unknown:"),
    ids: rows.map((r) => r.id),
    current: rows.find((r) => r.current)?.id ?? null,
  }));
  const exclusions = runs
    .filter((r) => r.kind === "reused" || r.status !== "complete")
    .map((r) => ({
      id: r.id,
      reason: r.kind === "reused" ? "Reused evidence" : (r.stop ?? r.status),
    }));
  const provenance = s.sets.flatMap(evidence).map((file) => {
    const run = runs.find((r) => r.evidence.path === file.path);
    if (!run) throw Error("Missing file provenance: " + file.path);
    const bytes = verifiedBytes(file);
    const raw = JSON.parse(bytes.toString());
    return {
      judge: raw.semanticJudge ?? raw.summaryJudge?.judge ?? run.identity.parameters.judges ?? null,
      rubric: raw.summaryJudge?.rubric ?? null,
      limits: limitations(raw),
      withheld: publish(file.path, bytes).withheld,
      ...run.evidence,
      ...(file.review ? { review: file.review } : {}),
      show: "git show " + file.commit + ":" + file.path,
      raw: "raw/" + run.id + ".json",
    };
  });
  return {
    schemaVersion: 1,
    id: s.id,
    title: s.title,
    purpose: s.purpose,
    decision: s.decision,
    adoption: s.adoption,
    limits: s.limits,
    pending,
    vetoes,
    status,
    safety,
    groups,
    exclusions,
    runs,
    provenance,
    latest:
      selected
        .map((r) => r.completedAt!)
        .sort((a, b) => Date.parse(a) - Date.parse(b))
        .at(-1) ?? null,
    sets: s.sets.map((set) => ({
      issue: set.issue,
      harness: set.harness,
      cases: set.cases,
      tests: set.tests,
      invocation: set.invocation ?? null,
      requirements: set.requirements ?? null,
    })),
    definitions: options({ id: s.id, runs }),
  };
}
type Page = ReturnType<typeof pageModel>;
const status = (p: Page) =>
  `<span class="status ${p.pending && !p.vetoes ? "attention" : ""}">${h(p.status)}</span>`;
const nav = (pages: Page[], prefix: string) =>
  pages.map((p) => `<a href="${prefix}${p.id}/index.html">${h(p.title)}</a>`).join("");
const embedded = (data: unknown) => canonical(data).replaceAll("<", "\\u003c");

function frame(pages: Page[], body: string, model: unknown, page?: Page) {
  const prefix = page ? "../" : "";
  const json = page ? "../" + page.id + ".json" : "index.json";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
 <title>${h(page?.title ?? "Scenario index")} · Eval evidence</title><link rel="alternate" type="application/json" href="${json}">
 <link rel="stylesheet" href="${prefix}viewer.css"><link rel="icon" href="data:,"></head>
 <body data-eval-viewer><a href="#main" class="skip">Skip to content</a>
 <header><nav aria-label="Scenario navigation"><a href="${prefix}index.html" class="brand">Eval evidence</a><span>Local · recorded results only</span>
 <details><summary>Scenarios (${pages.length})</summary><div>${nav(pages, prefix)}</div></details></nav></header>
 <main id="main" tabindex="-1">${body}</main>
 <footer><span>Recorded evidence · internal format v1</span><a href="${json}">JSON</a></footer>
 <script type="application/json" id="page-data">${embedded(model)}</script>
 ${page ? '<script defer src="../explore.js"></script>' : ""}</body></html>`;
}
function index(pages: Page[]) {
  const model = {
    schemaVersion: 1,
    scenarios: pages.map(
      ({ id, title, purpose, decision, adoption, status, latest, pending, vetoes }) => ({
        id,
        title,
        purpose,
        decision,
        adoption,
        status,
        latest,
        pending,
        vetoes,
      }),
    ),
  };
  const body = `<p class="eyebrow">Development · ${pages.length} scenarios</p><h1>Scenario index</h1>
 <p>Inspect recorded decisions and compare measurements. Dates alone cannot establish the latest completion.</p>
 <table class="index"><thead><tr>${["Scenario", "Question", "Recorded decision", "Latest complete run", "Status"].map((t) => "<th scope=col>" + t + "</th>").join("")}</tr></thead>
 <tbody>${pages
   .map(
     (
       p,
     ) => `<tr><th scope="row"><a href="${p.id}/index.html"><small>#${p.sets[0].issue}</small>${h(p.title)}</a></th>
 <td data-field="Question">${h(p.purpose)}</td><td data-field="Recorded decision">${h(p.adoption)}</td>
 <td data-field="Latest complete run">${h(p.latest ?? (p.status === "No valid run" ? p.status : "Time unknown"))}</td><td data-field="Status">${status(p)}</td></tr>`,
   )
   .join("")}</tbody></table>`;
  return { html: frame(pages, body, model), json: canonical(model) };
}
function allRuns(p: Page) {
  const byId = new Map(p.runs.map((r) => [r.id, r]));
  return p.groups
    .map((g) => {
      const rows = g.ids.map((id) => byId.get(id)!);
      const title = label(rows[0]);
      return `<h3>${h(title)}</h3><p>${rows.length} run(s) · ${g.unknown ? "Unknown identity · kept separate. " : ""}${g.current ? "Current " + h(g.current) : "No validated completion time."}</p>
   <div class="scroll" role="region" aria-label="${h(title)}" tabindex="0"><table><thead><tr>
   ${["Run ID", "Completed", "Source", "Status", "Headline", "Repetitions", "Protocol", "Rubric", "Runtime"].map((t) => "<th scope=col>" + t + "</th>").join("")}
   </tr></thead><tbody>${rows
     .map((r) => {
       const i = r.identity,
         metric = r.metrics[0];
       return `<tr><th scope="row">${h(r.id)}</th>
    ${[
      r.completedAt,
      i.source,
      p.exclusions.find((e) => e.id === r.id)?.reason ??
        (r.outcomes.pending ? "○ provisional · ▲ pending" : r.status),
      metric.label + " · " + (metric.value ?? "unknown"),
      i.repetitions,
      i.protocol,
      i.rubric,
      i.runtime,
    ]
      .map((v) => "<td>" + h(v ?? "Unknown") + "</td>")
      .join("")}</tr>`;
     })
     .join("")}</tbody></table></div>`;
    })
    .join("");
}
function detail(pages: Page[], p: Page, index: number) {
  const link = (other: Page | undefined, prefix: string) =>
    other ? `<a href="../${other.id}/index.html">${prefix} ${h(other.title)}</a>` : "";
  const body = `<p class="eyebrow"><a href="../index.html">Scenario index</a> / #${p.sets[0].issue}</p>
 <h1>${h(p.title)}</h1><p class="intro">${h(p.purpose)}</p>
 <section class="decision" tabindex="0" aria-label="Recorded decision"><h2>Recorded decision</h2>
 <blockquote>${h(p.adoption)}</blockquote><code>${h(p.decision)}</code>
 ${p.safety.length ? "<ul>" + p.safety.map((t) => `<li>${h(t)}</li>`).join("") + "</ul>" : ""}
 ${p.pending ? "<p class=attention>▲ " + pendingLabel(p.pending) + ". Pending judgments cannot establish safety.</p>" : ""}
 ${p.pending && [839, 1593].includes(p.sets[0].issue) ? "<p>Pending counts as possible content loss.</p>" : ""}</section>
 <section><h2>Explore</h2><p>Comparisons include alternate models and candidate arms. Nothing here changes brain-kit’s behaviour.</p>
 <div id="explore"></div></section>
 <section><h2>What was measured</h2>
 ${p.sets.map((s) => `<h3>#${s.issue} · ${h(s.harness)}</h3><p>${s.cases.map((c) => h(c.path)).join(" · ")}</p>`).join("")}
 <p>Held-out scores use the scenario rubric. See the pinned structured record for judgments and the case file for goldens. Protocol, model, effort and runtime are shown where recorded. Each unknown identity stays separate. Reused arms add no independent run.</p>
 ${p.provenance.map((f) => `<p>${h(f.path)} · Judge · ${h(f.judge ?? "Not recorded")}${f.rubric ? "<br>" + h(f.rubric) : ""}</p>`).join("")}
 <dl>${p.definitions
   .map(
     (m) => `<dt>${h(m.label)} · ${h(unit(m))}</dt><dd>${h(m.definition)}. ${h(m.rationale)}.
 <small>${h([m.id, m.role, m.preference, m.scale].join(" · "))}</small></dd>`,
   )
   .join("")}</dl></section>
 <section><h2>Run it</h2>${p.sets
   .map(
     (s) => `<code>${h(s.invocation ?? "Invocation not recorded")}</code>
 <p>${h(s.requirements ?? "Requirements not recorded")}</p>`,
   )
   .join("")}
 <strong>Shown for reference. Viewing this page runs nothing. Running a measurement needs separate authorization.</strong>
 <p>Use a fresh isolated copy and protect the original results.</p></section>
 <section><h2>All runs</h2>${allRuns(p)}</section>
 <section><h2>Limits and pending judgments</h2><p>${h(p.limits)}</p>
 ${p.provenance.flatMap((f) => f.limits.map((l) => "<p>" + h(f.path) + " · " + h(l) + "</p>")).join("")}
 <p>${p.pending ?? "Unknown"} pending ${p.pending === 1 ? "review" : "reviews"} across all splits. Missing values are unknown.</p></section>
 <section><h2>Provenance</h2>${p.provenance
   .map(
     (
       f,
     ) => `<article><a href="../${f.raw}">${h(f.path)}</a> · ${f.bytes} bytes<code>${h(f.show)}</code>
 ${f.withheld ? `<p>This copy withholds ${f.withheld} tool ${f.withheld === 1 ? "input" : "inputs"}. The command above shows the original, SHA-256 ${f.sha256}.</p>` : ""}
 ${Object.entries(f.observedModels ?? {})
   .map(
     ([field, models]) =>
       `<p>Models observed in the file · ${h(field)} · ${h(models.join(", "))}. No single run is attributed.</p>`,
   )
   .join("")}
 ${f.review ? `<a href="../raw/${f.review.sha256}.json">Cross-family review · ${h(f.review.judge)}</a> · ${h(f.review.path)} · SHA-256 ${f.review.sha256}` : ""}</article>`,
   )
   .join("")}</section>
 <nav aria-label="Adjacent scenarios">${link(pages[index - 1], "← Previous")}${link(pages[index + 1], "Next →")}</nav>`;
  return frame(pages, body, p, p);
}

export async function buildPages(catalog = discover()) {
  return renderPages(catalog.map((s) => pageModel(s)));
}
export async function renderPages(pages: Page[]) {
  const files = new Map<string, string>();
  function put(path: string, text: string) {
    if (scanText(path, text).length) throw Error("Viewer leakage check failed: " + path);
    files.set(path, text);
  }
  const home = index(pages);
  put("index.html", home.html);
  put("index.json", home.json);
  put("viewer.css", readFileSync(join(import.meta.dir, "viewer.css"), "utf8"));
  const bundle = await Bun.build({
    entrypoints: [join(import.meta.dir, "explore.ts")],
    target: "browser",
    format: "iife",
    minify: true,
  });
  if (!bundle.success) throw new AggregateError(bundle.logs, "Viewer bundle failed");
  put("explore.js", await bundle.outputs[0].text());
  pages.forEach((p, i) => {
    // Pending reviews point into their own evidence file, for example /repetitions/0.
    const stated = JSON.stringify(p, (key, v) => (key === "references" ? undefined : v));
    const exposed = screen(JSON.parse(stated)).found[0];
    if (exposed) throw Error("Private " + exposed.kind + " in " + p.id + " at " + exposed.at);
    put(p.id + "/index.html", detail(pages, p, i));
    put(p.id + ".json", canonical(p));
    for (const f of p.provenance) {
      put(f.raw, publish(f.path, verifiedBytes(f)).text);
      if (f.review) {
        const review = publish(f.review.path, verifiedBytes(f.review));
        if (review.withheld) throw Error("Tool input in " + f.review.path);
        put("raw/" + f.review.sha256 + ".json", review.text);
      }
    }
  });
  return files;
}
