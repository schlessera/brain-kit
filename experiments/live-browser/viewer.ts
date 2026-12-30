/** Browser side of the prototype: draws frames and forwards human input. */
import type { HumanInput } from "./human-input.js";
import type { ViewerMessage } from "./session.js";
import type { ViewSettings } from "./stream.js";

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = element<HTMLCanvasElement>("view");
const keys = element<HTMLTextAreaElement>("keys");
const status = element<HTMLPreElement>("status");
const context = canvas.getContext("2d", { willReadFrequently: true })!;
const full: ViewSettings = {
  mode: "live",
  width: 1280,
  height: 800,
  quality: 70,
  maxFps: 60,
  pacing: "relay",
  window: 2,
};
const presets: Record<string, ViewSettings> = {
  full,
  thumb: { ...full, width: 320, height: 200, quality: 50, maxFps: 2, window: 1 },
  stills: { ...full, mode: "stills", maxFps: 4, window: 1 },
};

const sample = {
  frames: 0,
  bytes: 0,
  stale: 0,
  ages: [] as number[],
  gaps: [] as number[],
  lastDraw: 0,
};
let settings = full;
let clockOffset = 0;
let bestRoundTrip = Infinity;
let generation = 0;
let owner = "agent";
let notes: Record<string, unknown>[] = [];
let inputId = 0;
let waiting: { from: number; at: number; done(ms: number): void } | null = null;

const socket = new WebSocket(
  `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/live`,
);
socket.binaryType = "arraybuffer";
const send = (
  message: ViewerMessage | { type: "hello"; token: string } | { type: "report"; value: unknown },
) => socket.send(JSON.stringify(message));

/** Reads the fixture's clock strip; null when the page has none in view. */
function readStamp(): number | null {
  const cell = canvas.width / 20;
  const y = Math.max(1, Math.round((canvas.width / innerRemoteWidth()) * 20));
  const row = context.getImageData(0, y, canvas.width, 1).data;
  const bits = Array.from({ length: 20 }, (_, i) => row[Math.floor((i + 0.5) * cell) * 4]! > 127);
  if (!bits[0] || !bits[18] || bits[19]) return null;
  let value = 0;
  let parity = 0;
  for (let i = 0; i < 16; i++)
    if (bits[i + 1]) {
      value |= 1 << i;
      parity ^= 1;
    }
  return !!parity === bits[17] ? value : null;
}
const innerRemoteWidth = () => (canvas.width > canvas.height ? 1280 : 412);
const now = () => performance.timeOrigin + performance.now() + clockOffset;
const beacon = () => {
  const scale = canvas.width / innerRemoteWidth();
  return context.getImageData(Math.round(60 * scale), Math.round(80 * scale), 1, 1).data[0]!;
};

let drawing = Promise.resolve();
async function draw(data: ArrayBuffer): Promise<void> {
  const mode = new DataView(data).getUint8(4) ? "live" : "stills";
  const bitmap = await createImageBitmap(
    new Blob([new Uint8Array(data, 13)], { type: "image/jpeg" }),
  );
  if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
  }
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  send({ type: "drawn" });
  const at = now();
  sample.frames++;
  sample.bytes += data.byteLength;
  if (sample.lastDraw) sample.gaps.push(at - sample.lastDraw);
  sample.lastDraw = at;
  const stamp = readStamp();
  if (stamp !== null) sample.ages.push((((Math.round(at) - stamp) % 65536) + 65536) % 65536);
  if (waiting && Math.abs(beacon() - waiting.from) > 120) {
    waiting.done(performance.now() - waiting.at);
    waiting = null;
  }
  const age = Math.round(at - new DataView(data).getFloat64(5));
  status.textContent = `${mode === "live" ? "Live" : "Still images"} · frame ${age} ms old · ${owner} controls`;
}

socket.onopen = () => {
  send({ type: "hello", token: location.hash.slice(1) });
  history.replaceState(null, "", "/");
};
socket.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
  if (typeof event.data !== "string") {
    const data = event.data;
    drawing = drawing.then(() => draw(data));
    return;
  }
  const message = JSON.parse(event.data);
  if (message.type === "clock") {
    const round = Date.now() - message.sent;
    if (round < bestRoundTrip) {
      bestRoundTrip = round;
      clockOffset = message.server - (message.sent + round / 2);
    }
    return;
  }
  notes.push(message);
  if (message.type === "lock") {
    ({ generation, owner } = message);
    if (settings) status.textContent = `${owner} controls`;
  }
};
socket.onclose = () =>
  (status.textContent = "Disconnected. Input stays paused until someone hands it back.");

const input = (value: HumanInput) => {
  if (owner === "human") send({ type: "input", generation, id: ++inputId, input: value });
};
const place = (event: PointerEvent | WheelEvent) => {
  const box = canvas.getBoundingClientRect();
  return { x: (event.clientX - box.left) / box.width, y: (event.clientY - box.top) / box.height };
};

// A finger on a desktop-sized page means tap or scroll; on a mobile page the
// touch itself is forwarded.
let finger: { x: number; y: number; moved: boolean } | null = null;
canvas.addEventListener("pointerdown", (event) => {
  canvas.setPointerCapture(event.pointerId);
  const at = place(event);
  if (innerRemoteWidth() === 412) input({ type: "touch", phase: "start", ...at });
  else if (event.pointerType === "touch")
    finger = { x: event.clientX, y: event.clientY, moved: false };
  else input({ type: "mouse", phase: "down", ...at });
});
canvas.addEventListener("pointermove", (event) => {
  const at = place(event);
  if (innerRemoteWidth() === 412) {
    if (event.buttons) input({ type: "touch", phase: "move", ...at });
  } else if (finger) {
    const dx = finger.x - event.clientX;
    const dy = finger.y - event.clientY;
    if (!finger.moved && Math.hypot(dx, dy) < 8) return;
    const scale = innerRemoteWidth() / canvas.getBoundingClientRect().width;
    input({ type: "wheel", ...at, dx: dx * scale, dy: dy * scale });
    finger = { x: event.clientX, y: event.clientY, moved: true };
  } else input({ type: "mouse", phase: "move", ...at });
});
canvas.addEventListener("pointerup", (event) => {
  const at = place(event);
  if (innerRemoteWidth() === 412) input({ type: "touch", phase: "end", ...at });
  else if (finger) {
    if (!finger.moved) {
      input({ type: "mouse", phase: "move", ...at });
      input({ type: "mouse", phase: "down", ...at });
      input({ type: "mouse", phase: "up", ...at });
    }
    finger = null;
  } else input({ type: "mouse", phase: "up", ...at });
});
canvas.addEventListener(
  "wheel",
  (event) => {
    event.preventDefault();
    input({ type: "wheel", ...place(event), dx: event.deltaX, dy: event.deltaY });
  },
  { passive: false },
);

// Text comes from input events, because soft keyboards send no usable keys.
let composing = false;
keys.addEventListener("compositionstart", () => (composing = true));
keys.addEventListener("compositionupdate", (event) =>
  input({ type: "compose", text: event.data, cursor: event.data.length }),
);
keys.addEventListener("compositionend", (event) => {
  composing = false;
  input({ type: "text", text: event.data });
  keys.value = "";
});
keys.addEventListener("beforeinput", (event) => {
  if (composing || event.isComposing) return;
  const press = (key: string, keyCode: number) => {
    input({ type: "key", phase: "down", key, code: key, keyCode, modifiers: 0 });
    input({ type: "key", phase: "up", key, code: key, keyCode, modifiers: 0 });
  };
  if (event.inputType === "insertText" && event.data) input({ type: "text", text: event.data });
  else if (event.inputType === "deleteContentBackward") press("Backspace", 8);
  else if (event.inputType === "insertLineBreak") press("Enter", 13);
  event.preventDefault();
});
const named = new Set([
  "Tab",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Delete",
]);
for (const phase of ["down", "up"] as const)
  keys.addEventListener(`key${phase}`, (event) => {
    // An empty field fires no beforeinput for Backspace, so send that key here.
    const emptyDelete = event.key === "Backspace" && !composing && keys.value === "";
    if (!named.has(event.key) && !emptyDelete) return;
    event.preventDefault();
    input({
      type: "key",
      phase,
      key: event.key,
      code: event.code || event.key,
      keyCode: event.keyCode,
      modifiers: +event.altKey + 2 * +event.ctrlKey + 4 * +event.metaKey + 8 * +event.shiftKey,
    });
  });

const quantile = (values: number[], q: number) =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))] ??
  null;
const viewer = {
  notes: () => notes,
  state: () => ({ owner, generation, width: canvas.width, height: canvas.height }),
  stamp: readStamp,
  async sync() {
    bestRoundTrip = Infinity;
    for (let i = 0; i < 10; i++) {
      send({ type: "clock", sent: Date.now() });
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
    return { bestRoundTrip, clockOffset };
  },
  view(next: ViewSettings) {
    settings = next;
    send({ type: "view", settings: next });
  },
  take: () => send({ type: "take-over" }),
  back: (from = generation) => send({ type: "hand-back", generation: from }),
  raw: (message: ViewerMessage) => send(message),
  reset() {
    Object.assign(sample, { frames: 0, bytes: 0, ages: [], gaps: [], lastDraw: 0 });
    notes = [];
  },
  summary: (seconds: number) => ({
    fps: sample.frames / seconds,
    kbPerSecond: sample.bytes / seconds / 1000,
    kbPerFrame: sample.frames ? sample.bytes / sample.frames / 1000 : null,
    ageP50: quantile(sample.ages, 0.5),
    ageP95: quantile(sample.ages, 0.95),
    gapP95: quantile(sample.gaps, 0.95),
    stamped: sample.ages.length,
  }),
  /** Resolves with the delay from a press on the canvas to its drawn effect. */
  watchTap: () =>
    new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No visible change within 10 s")), 10_000);
      canvas.addEventListener(
        "pointerdown",
        () =>
          (waiting = {
            from: beacon(),
            at: performance.now(),
            done: (ms) => {
              clearTimeout(timer);
              resolve(ms);
            },
          }),
        { once: true },
      );
    }),
};
export type ViewerHandle = typeof viewer;
Object.assign(globalThis, { viewer });

element("take").onclick = viewer.take;
element("back").onclick = () => viewer.back();
element("type").onclick = () => keys.focus();
for (const [id, preset] of Object.entries(presets)) element(id).onclick = () => viewer.view(preset);
element("measure").onclick = async () => {
  const link = await viewer.sync();
  viewer.reset();
  await new Promise((resolve) => setTimeout(resolve, 10_000));
  const value = {
    settings,
    link,
    screen: { width: innerWidth, height: innerHeight, ratio: devicePixelRatio },
    touch: navigator.maxTouchPoints,
    ...viewer.summary(10),
  };
  send({ type: "report", value });
  status.textContent = JSON.stringify(value, null, 1);
};
