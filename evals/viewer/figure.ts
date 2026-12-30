import { escape, footer, type Selection } from "./chart";

function ticks(values: number[], axis: Selection["vertical"]) {
  const { metric, log } = axis;
  if (log) {
    const first = Math.floor(Math.log10(Math.min(...values))),
      last = Math.ceil(Math.log10(Math.max(...values)));
    const steps: number[] = [];
    for (let i = first; i <= Math.max(last, first + 1); i++)
      for (const factor of [1, 2, 5]) {
        const value = factor * 10 ** i;
        if (value <= 10 ** Math.max(last, first + 1)) steps.push(value);
      }
    return steps;
  }
  const max = metric?.unit === "fraction" ? 1 : (metric?.denominator ?? Math.max(1, ...values));
  return [
    ...new Set(
      [0, 1, 2, 3, 4].map((t) =>
        metric?.unit === "count" ? Math.round((t * max) / 4) : (t * max) / 4,
      ),
    ),
  ];
}
const words = (s: string, width: number) =>
  s.match(new RegExp(".{1," + width + "}(?:\\s|$)|.{" + width + "}", "g")) ?? [];
export function figure(s: Selection, phone = false, exporting = false) {
  const ink = s.theme === "paper" ? "#231f1a" : "#e8e4df",
    paper = s.theme === "paper" ? "#fffefa" : "#1a1d22";
  const w = phone ? 288 : 920,
    strip = !s.horizontal.metric;
  const left = phone ? 43 : strip ? 245 : 76,
    right = w - (phone ? 18 : strip ? 175 : 55),
    top = phone ? 30 : 58;
  const bottom =
    top + (strip ? Math.max(1, s.points.length) * (phone ? 40 : 48) : phone ? 170 : 310);
  const parts: string[] = [];
  function line(x1: number, y1: number, x2: number, y2: number, opacity = 1, width = 1) {
    parts.push(
      `<line x1="${x1}" x2="${x2}" y1="${y1}" y2="${y2}" stroke="${ink}" stroke-opacity="${opacity}" stroke-width="${width}"/>`,
    );
  }
  function text(x: number, y: number, content: string, anchor = "start", size = phone ? 11 : 13) {
    parts.push(
      `<text x="${x}" y="${y}" text-anchor="${anchor}" font-size="${size}" fill="${ink}">${escape(content)}</text>`,
    );
  }
  function axis(horizontal: boolean, options: Selection["vertical"], values: number[]) {
    const labels = ticks(values, options);
    const map = (n: number) => (options.log ? Math.log10(n) : n);
    const min = map(labels[0]),
      max = map(labels.at(-1)!);
    const position = (v: number) => {
      const fraction = (map(v) - min) / (max - min || 1);
      return horizontal ? left + fraction * (right - left) : bottom - fraction * (bottom - top);
    };
    const stride = Math.ceil(labels.length / (phone ? 5 : 12));
    labels.forEach((v, i) => {
      const p = position(v),
        label = String(Number(v.toPrecision(4)));
      if (horizontal) line(p, top, p, bottom, 0.17);
      else line(left, p, right, p, 0.17);
      if (i % stride === 0)
        text(
          horizontal ? p : left - 8,
          horizontal ? bottom + 19 : p + 4,
          label,
          horizontal ? "middle" : "end",
        );
    });
    return position;
  }
  const values = (key: "x" | "y") => s.points.flatMap((p) => p[key]?.extent ?? [p[key]!.median]);
  const X = strip ? null : axis(true, s.horizontal, values("x"));
  const Y = axis(strip, s.vertical, values("y"));
  line(left, bottom, right, bottom);
  if (!strip) line(left, top, left, bottom);
  function whisker(lo: number, hi: number, at: number, horizontal: boolean) {
    if (horizontal) {
      line(lo, at, hi, at, 1, 2);
      for (const x of [lo, hi]) line(x, at - 5, x, at + 5);
    } else {
      line(at, lo, at, hi, 1, 2);
      for (const y of [lo, hi]) line(at - 5, y, at + 5, y);
    }
  }
  const used: { left: number; right: number; y: number }[] = [];
  const locations = X ? s.points.map((p) => ({ x: X(p.x!.median), y: Y(p.y.median) })) : [];
  // Keep the measurements fixed. Move only labels, including for equal coordinates.
  const free = (lo: number, hi: number, at: number, points: boolean) =>
    !used.some((c) => hi + 4 > c.left && lo - 4 < c.right && Math.abs(at - c.y) < 15) &&
    !(
      points && locations.some((c) => lo - 10 < c.x && hi + 10 > c.x && Math.abs(at - 4 - c.y) < 14)
    );
  function annotate(x: number, y: number, marker: string, label: string) {
    const choices = phone || label.length > 44 ? [marker] : [label, marker];
    for (const content of choices) {
      const width = content.length * (phone ? 6 : 8);
      for (const dy of [-14, 22, 4, -28, 36, -42, 50]) {
        const at = y + dy;
        if (at < top - 16 || at > bottom - 4) continue;
        for (const sign of x > (right + left) / 2 ? [-1, 1] : [1, -1]) {
          const tx = x + sign * (dy === 4 ? 13 : 3);
          const lo = tx - (sign === 1 ? 0 : width),
            hi = lo + width;
          if (lo < left - 10 || hi > w - 5) continue;
          if (!free(lo, hi, at, true)) continue;
          if (Math.abs(dy) > 23) line(x, y + Math.sign(dy) * 9, tx, at + (dy > 0 ? -12 : 3), 0.65);
          used.push({ left: lo, right: hi, y: at });
          text(tx, at, content, sign === 1 ? "start" : "end");
          return;
        }
      }
    }
    // Crowded points take the nearest free slot in the plot and keep a leader line.
    // Covering a point is a last resort. Covering another marker hides a table key.
    const width = marker.length * (phone ? 6 : 8);
    const slots: { lo: number; at: number; far: number }[] = [];
    for (let at = top - 14; at <= bottom - 4; at += 4)
      for (let lo = left - 8; lo + width <= w - 5; lo += 4)
        slots.push({ lo, at, far: Math.hypot(lo + width / 2 - x, at - 4 - y) });
    slots.sort((a, b) => a.far - b.far);
    const slot =
      slots.find((c) => free(c.lo, c.lo + width, c.at, true)) ??
      slots.find((c) => free(c.lo, c.lo + width, c.at, false));
    if (!slot) throw Error("Too many points to label");
    line(x, y, slot.lo + width / 2, slot.at + (slot.at > y ? -12 : 3), 0.65);
    used.push({ left: slot.lo, right: slot.lo + width, y: slot.at });
    text(slot.lo, slot.at, marker);
  }
  s.points.forEach((p, i) => {
    const x = X ? X(p.x!.median) : Y(p.y.median);
    const y = strip ? top + ((i + 0.5) * (bottom - top)) / s.points.length : Y(p.y.median);
    parts.push(`<g data-point="${i + 1}"><title>${escape(p.label + " · " + p.status)}</title>`);
    if (p.y.extent) whisker(Y(p.y.extent[0]), Y(p.y.extent[1]), strip ? y : x, strip);
    if (p.x?.extent) whisker(X!(p.x.extent[0]), X!(p.x.extent[1]), y, true);
    parts.push(
      `<circle class="halo" cx="${x}" cy="${y}" r="12" fill="none" stroke="${ink}" stroke-dasharray="3 2" opacity="0"/>`,
    );
    if (p.shipped)
      parts.push(
        `<circle cx="${x}" cy="${y}" r="8" fill="${paper}" stroke="${ink}" stroke-width="1.5"/>`,
      );
    parts.push(
      `<circle cx="${x}" cy="${y}" r="4.5" fill="${p.pending ? paper : ink}" stroke="${ink}" stroke-width="2"/>`,
    );
    const marker = "[" + (i + 1) + "]";
    if (strip) {
      text(
        left - 10,
        y + 4,
        phone
          ? marker
          : marker + " " + (p.label.length > 26 ? p.label.slice(0, 25) + "…" : p.label),
        "end",
      );
      if (!phone) text(right + 14, y + 4, p.pending ? "▲ pending" : p.runs.length + " run(s)");
    } else {
      annotate(
        x,
        y,
        marker,
        marker + " " + p.label + " · " + p.runs.length + (p.pending ? " ▲ pending" : ""),
      );
    }
    parts.push("</g>");
  });
  if (!s.points.length) text(w / 2, (top + bottom) / 2, "No paired observations", "middle");
  if (!phone) text(left, 21, s.vertical.title);
  if (!strip && !phone) text(right, bottom + 45, s.horizontal.title, "end");
  let height = bottom + (strip || phone ? 35 : 65);
  if (exporting)
    for (const description of footer(s)) {
      for (const chunk of words(description, 113)) {
        text(18, height + 15, chunk, "start", 12);
        height += 17;
      }
      height += 4;
    }
  const title = [
    strip ? "Metric strip" : "Tradeoff plot",
    s.state.view,
    s.points.length + " plotted",
    s.excluded.length + " excluded",
    s.vertical.title,
    s.horizontal.title,
  ].join(" · ");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${height}" viewBox="0 0 ${w} ${height}" role="img" aria-label="${escape(title)}" aria-describedby="data-table" font-family="system-ui,sans-serif"><rect width="100%" height="100%" fill="${paper}"/>${parts.join("")}</svg>`;
}
