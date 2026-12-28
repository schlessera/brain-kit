import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import { createPhotoCamera, type PhotoCamera } from "../src/lib/photo-camera.ts";

// The camera of capture mode (#6585) against a scripted browser: what is asked
// of it, what each refusal means, and that nothing keeps running after a stop.

/** A camera track: it can end, fall silent and be asked for its torch. */
class Track extends EventTarget {
  stopped = 0;
  torch: boolean | undefined;
  constructor(readonly capabilities: { torch?: boolean } = {}) {
    super();
  }
  stop() {
    this.stopped++;
  }
  getCapabilities() {
    return this.capabilities;
  }
  async applyConstraints({ advanced }: { advanced: { torch: boolean }[] }) {
    this.torch = advanced[0]!.torch;
  }
}
class Video extends EventTarget {
  readyState = 0;
  srcObject: unknown = null;
  async play() {}
  load() {
    this.readyState = 2;
    this.dispatchEvent(new Event("loadeddata"));
  }
}

const REPLACED = [
  [navigator, "mediaDevices"],
  [globalThis, "ImageCapture"],
] as const;
let originals: (PropertyDescriptor | undefined)[];
let asked: unknown[];
let answers: { give(track?: Track): void; refuse(name: string): void }[];
let takePhoto: (() => Promise<Blob>) | null;

beforeEach(() => {
  vi.useFakeTimers();
  originals = REPLACED.map(([owner, name]) => Object.getOwnPropertyDescriptor(owner, name));
  asked = [];
  answers = [];
  takePhoto = null;
  const getUserMedia = (constraints: unknown) => {
    asked.push(constraints);
    return new Promise((resolve, reject) => {
      answers.push({
        give: (track) =>
          resolve({
            getTracks: () => (track ? [track] : []),
            getVideoTracks: () => (track ? [track] : []),
          }),
        refuse: (name) => reject(Object.assign(new Error(name), { name })),
      });
    });
  };
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
  Object.defineProperty(globalThis, "ImageCapture", {
    configurable: true,
    value: function (this: object) {
      if (takePhoto) Object.assign(this, { takePhoto });
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  REPLACED.forEach(([owner, name], i) => {
    const original = originals[i];
    if (original) Object.defineProperty(owner, name, original);
    else Reflect.deleteProperty(owner, name);
  });
});

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

function scene() {
  const stopping: unknown[] = [];
  const states: string[] = [];
  const camera: PhotoCamera = createPhotoCamera({
    changed: () => states.push(camera.state),
    stopping: (video) => stopping.push(video),
  });
  const video = new Video();
  camera.show(video as unknown as HTMLVideoElement);
  return { camera, video, stopping, states };
}
async function running(track = new Track()) {
  const s = scene();
  s.camera.start();
  answers[0]!.give(track);
  await turn();
  return { ...s, track };
}

test("opening asks for the rear camera once, and never for the microphone", async () => {
  const { camera, states } = scene();
  expect(asked).toEqual([]);

  camera.start();
  camera.start();

  expect(asked).toEqual([
    {
      audio: false,
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 2576 },
        height: { ideal: 1932 },
      },
    },
  ]);
  expect(states).toEqual(["starting"]);
});

test.each([
  ["NotAllowedError", "blocked"],
  ["SecurityError", "blocked"],
  ["NotFoundError", "missing"],
  ["OverconstrainedError", "missing"],
  ["NotReadableError", "busy"],
  ["AbortError", "busy"],
] as const)("a camera refused with %s is %s, and can be asked for again", async (name, state) => {
  const { camera } = scene();
  camera.start();
  answers[0]!.refuse(name);
  await turn();
  expect(camera.state).toBe(state);

  camera.start();
  answers[1]!.give(new Track());
  await turn();
  expect(camera.state).toBe("ready");
});

test("a browser without camera access has no camera", async () => {
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
  const { camera } = scene();
  camera.start();
  await turn();
  expect(camera.state).toBe("missing");
});

test("a camera granted after the screen was closed is stopped at once", async () => {
  const { camera, stopping } = scene();
  const track = new Track();
  camera.start();
  camera.stop();
  answers[0]!.give(track);
  await turn();
  expect({ state: camera.state, stopped: track.stopped, stopping }).toEqual({
    state: "off",
    stopped: 1,
    stopping: [],
  });
});

test("closing reads the last picture, stops the track and takes the video off it", async () => {
  const { camera, video, stopping, track } = await running();
  expect(video.srcObject).not.toBeNull();
  camera.stop();
  expect(stopping).toEqual([video]);
  expect({ state: camera.state, stopped: track.stopped, shown: video.srcObject }).toEqual({
    state: "off",
    stopped: 1,
    shown: null,
  });
});

test("a video that leaves the page before the camera stops still gives its last picture", async () => {
  const { camera, video, stopping } = await running();
  camera.show(null);
  camera.stop();
  expect(stopping).toEqual([video]);
  expect(video.srcObject).toBeNull();

  const next = new Video();
  camera.show(next as unknown as HTMLVideoElement);
  camera.start();
  answers[1]!.give(new Track());
  await turn();
  expect(next.srcObject).not.toBeNull();
  expect(video.srcObject, "the old view shows nothing any more").toBeNull();
});

test("a track the phone ends reads as stopped until the owner continues", async () => {
  const { camera, track } = await running();
  track.dispatchEvent(new Event("ended"));
  expect({ state: camera.state, stopped: track.stopped }).toEqual({ state: "stopped", stopped: 1 });
  expect(asked).toHaveLength(1);

  camera.start();
  answers[1]!.give(new Track());
  await turn();
  expect(camera.state).toBe("ready");
});

test("a camera that is silent for 1.5 seconds was taken by the phone; a shorter silence was not", async () => {
  const { camera, track } = await running();
  track.dispatchEvent(new Event("mute"));
  vi.advanceTimersByTime(1_499);
  track.dispatchEvent(new Event("unmute"));
  vi.advanceTimersByTime(10_000);
  expect(camera.state).toBe("ready");

  track.dispatchEvent(new Event("mute"));
  vi.advanceTimersByTime(1_500);
  expect({ state: camera.state, stopped: track.stopped }).toEqual({ state: "stopped", stopped: 1 });
});

test("a camera that pauses its picture while it takes a still goes on", async () => {
  let give!: (photo: Blob) => void;
  takePhoto = () => new Promise((resolve) => (give = resolve));
  const { camera, track } = await running();
  const photo = camera.take();
  track.dispatchEvent(new Event("mute"));
  vi.advanceTimersByTime(2_000);
  expect(camera.state).toBe("ready");
  give(new Blob(["still"]));
  expect(await (await (photo as Promise<Blob>)).text()).toBe("still");
});

test("leaving the page stops a camera that runs or starts, and leaves a refusal as it is", async () => {
  const live = await running();
  live.camera.stop("stopped");
  expect({ state: live.camera.state, stopped: live.track.stopped }).toEqual({
    state: "stopped",
    stopped: 1,
  });

  const { camera } = scene();
  camera.start();
  camera.stop("stopped");
  expect(camera.state).toBe("stopped");

  camera.start();
  answers.at(-1)!.refuse("NotAllowedError");
  await turn();
  camera.stop("stopped");
  expect(camera.state).toBe("blocked");
});

test("a photo is the camera's still where it takes one", async () => {
  takePhoto = async () => new Blob(["still"]);
  const { camera } = await running();
  expect(await ((await camera.take()) as Blob).text()).toBe("still");
});

test.each([
  ["refuses", () => Promise.reject(new Error("platform error"))],
  ["is empty", async () => new Blob([])],
  ["never comes", () => new Promise<Blob>(() => {})],
] as const)(
  "a still that %s gives a frame of the live picture, and so do later photos",
  async (_what, still) => {
    let stills = 0;
    takePhoto = () => {
      stills++;
      return still();
    };
    const { camera, video } = await running();
    video.load();
    const first = camera.take();
    await turn();
    vi.advanceTimersByTime(4_000);
    expect(await first).toBe(video as never);
    expect(await camera.take()).toBe(video as never);
    expect(stills).toBe(1);
  },
);

test("a frame waits for the picture to run, and is refused once the camera stopped", async () => {
  const { camera, video } = await running();
  const frame = camera.take();
  let given: unknown = null;
  void frame.then((source) => (given = source));
  await turn();
  expect(given).toBeNull();
  video.load();
  await turn();
  expect(given).toBe(video);

  video.readyState = 0;
  let refusal = "";
  void camera.take().catch((error: Error) => (refusal = error.message));
  await turn();
  camera.stop();
  await turn();
  expect(refusal).toBe("the camera stopped");
});

test("the torch is offered where the camera reports one, and is off again with the camera", async () => {
  const { camera, track } = await running(new Track({ torch: true }));
  expect(camera.torch).toBe(false);
  camera.setTorch(true);
  await turn();
  expect({ torch: camera.torch, asked: track.torch }).toEqual({ torch: true, asked: true });
  camera.stop();
  expect(camera.torch).toBeUndefined();
});

test("a torch the phone reports only with the first picture is offered then", async () => {
  const track = new Track();
  const { camera, video } = await running(track);
  expect(camera.torch).toBeUndefined();
  track.capabilities.torch = true;
  video.load();
  expect(camera.torch).toBe(false);
});
