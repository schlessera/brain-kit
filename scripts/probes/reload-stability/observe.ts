export type Shift = {
  startTime: number;
  value: number;
  hadRecentInput: boolean;
  sources: { node: string; from: number[]; to: number[] }[];
};

// Largest session window. Recent input contributes neither value nor a bridge.
export function cls(entries: Shift[]) {
  let first = 0,
    last = 0,
    score = 0,
    max = 0;
  for (const { startTime: t, value, hadRecentInput } of entries) {
    if (hadRecentInput) continue;
    if (!score || t - last >= 1000 || t - first >= 5000) {
      first = t;
      score = 0;
    }
    last = t;
    score += value;
    max = Math.max(max, score);
  }
  return max;
}

export const selectors = {
  storage: "[data-storage-indicator]",
  worker: "[data-worker-host-notice]",
  rootNotice: "[data-root-server-notice]",
  closeFile: '[aria-label="Close Files"], section[aria-label="Files"] section button',
  shell: "#app > div:has(main)",
  navigation: 'nav[aria-label="Primary"]',
  main: "main",
  composer: "textarea[data-composer]",
  answer: "[data-arrival-key] .brain-prose p",
  author: "[data-transcript-anchor] span.select-none",
  welcome: '[data-welcome] [role="heading"]',
  file: "[data-file-title]",
  note: ".brain-prose.max-w-none p",
  graph: "[data-graph-page]",
  mode: '[data-graph-page] nav button, [aria-label="Graph controls"] [role="tab"]',
  scene: "[data-graph-page] h2",
};

type Frame = {
  t: number;
  theme: string;
  background: string;
  fonts: string;
  scroll: number;
  boxes: Record<string, number[]>;
  text: Record<string, { font: string; width: number; lines: number }>;
  usable: string | null;
};

export type Trace = { shifts: Shift[]; frames: Frame[]; samples: number; errors: string[] };

declare global {
  interface Window {
    reloadTrace: Trace;
  }
}

// Serialized into the new document *before* navigation scripts or font readiness.
export function observe({
  view,
  fault,
  selectors,
  interval,
  mutate,
}: {
  view: string;
  fault: string;
  selectors: Record<string, string>;
  interval: number;
  mutate: boolean;
}) {
  const trace: Trace = (window.reloadTrace = { shifts: [], frames: [], samples: 0, errors: [] });
  const rect = (r: DOMRectReadOnly) => [r.x, r.y, r.width, r.height];
  window.addEventListener("error", (event) =>
    trace.errors.push(event.error?.name + " " + (event.error?.message ?? event.message)),
  );
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const shift = entry as PerformanceEntry & {
        value: number;
        hadRecentInput: boolean;
        sources: {
          node: Node | null;
          previousRect: DOMRectReadOnly;
          currentRect: DOMRectReadOnly;
        }[];
      };
      if (shift.startTime > interval) continue;
      trace.shifts.push({
        startTime: shift.startTime,
        value: shift.value,
        hadRecentInput: shift.hadRecentInput,
        sources: shift.sources.map(({ node, previousRect, currentRect }) => {
          const el = node instanceof Element ? node : node?.parentElement;
          return {
            node: el ? el.localName + "." + [...el.classList].join(".") : "detached",
            from: rect(previousRect),
            to: rect(currentRect),
          };
        }),
      });
    }
  }).observe({ type: "layout-shift", buffered: true });
  if (fault === "denied") {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("Storage denied", "SecurityError");
      },
    });
  }
  let previous = "";
  function sample() {
    const t = performance.now();
    if (t > interval) return;
    const boxes: Frame["boxes"] = {},
      text: Frame["text"] = {};
    let usable: string | null = null;
    for (const [name, selector] of Object.entries(selectors)) {
      const el = [...document.querySelectorAll<HTMLElement>(selector)].find(
        (e) => e.getClientRects().length,
      );
      if (!el) continue;
      const r = el.getBoundingClientRect();
      boxes[name] = rect(r);
      if (["answer", "note", "scene", "welcome", "mode", "file", "author"].includes(name)) {
        const style = getComputedStyle(el);
        const range = document.createRange();
        range.selectNodeContents(el);
        const fragments = [...range.getClientRects()];
        text[name] = {
          font: style.fontWeight + " " + style.fontSize + " " + style.fontFamily,
          width: range.getBoundingClientRect().width,
          // A strong span can split a line into several overlapping fragments.
          lines: fragments.filter(
            (f, i) =>
              !fragments.slice(0, i).some((other) => Math.abs(other.top - f.top) < f.height / 2),
          ).length,
        };
        for (let parent = el.parentElement; parent; parent = parent.parentElement) {
          if (parent.scrollTop) {
            boxes[name].push(parent.scrollTop);
            break;
          }
        }
      }
      const target = view === "graph" ? "mode" : view === "file" ? "closeFile" : "composer";
      if (
        name === target &&
        !el.matches(":disabled, [inert] *") &&
        el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
      )
        usable = name;
    }
    const state = {
      theme: document.documentElement.dataset.theme ?? "default",
      background: document.querySelector("#app .bg-background")
        ? getComputedStyle(document.querySelector("#app .bg-background")!).backgroundColor
        : "",
      fonts: document.fonts.status,
      scroll: scrollY,
      boxes,
      text,
      usable,
    };
    const key = JSON.stringify(state);
    if (key !== previous) trace.frames.push({ t, ...state });
    previous = key;
    trace.samples++;
    if (mutate && t > 900) document.querySelector("main")?.style.setProperty("margin-left", "64px");
    requestAnimationFrame(sample);
  }
  requestAnimationFrame(sample);
}
