/**
 * The phone's camera while photos are taken (#6585): one video stream, never
 * a microphone. It is opened only on request, and stops all at once: tracks,
 * torch and a request that has no answer yet.
 *
 * Capture mode imports this module on demand. Nothing in the initial bundle may.
 */

/**
 * `off`: not asked for, or stopped by the app. `stopped`: the phone took the
 * camera away, or the page was left; only the owner starts it again.
 */
export type PhotoCameraState =
  | "off"
  | "starting"
  | "ready"
  | "blocked"
  | "missing"
  | "busy"
  | "stopped";

export interface PhotoCamera {
  readonly state: PhotoCameraState;
  /** Whether the torch is on; undefined when the camera reports none. */
  readonly torch: boolean | undefined;
  /** Asks for the camera. Nothing happens while it starts or runs. */
  start(): void;
  /** Stops it for good (`off`), or because the phone or the page did (`stopped`). */
  stop(as?: "off" | "stopped"): void;
  setTorch(on: boolean): void;
  /** The video that shows the live picture: photos without `takePhoto` are its frames. */
  show(video: HTMLVideoElement | null): void;
  /** One photo: an image, or the video whose frame is the photo now. Rejects when the camera went. */
  take(): Promise<Blob | HTMLVideoElement>;
}

export interface PhotoCameraOptions {
  changed: () => void;
  /** The camera is about to stop: the last chance to read its picture. */
  stopping: (video: HTMLVideoElement | null) => void;
}

/** How long a still may take before the live picture's frame is used instead. */
const STILL_LIMIT_MS = 4_000;
/** A camera that sends no picture for this long was taken by the phone. Taking a still pauses it for less. */
const SILENT_MS = 1_500;

/** A 4:3 picture as large as a stored photo's longest side (`PHOTO_PRESET`). */
const VIDEO: MediaTrackConstraints = {
  facingMode: { ideal: "environment" },
  width: { ideal: 2576 },
  height: { ideal: 1932 },
};

type StillCamera = Pick<ImageCapture, "takePhoto">;
function stillCamera(track: MediaStreamTrack): StillCamera | null {
  if (typeof ImageCapture !== "function") return null;
  try {
    const capture = new ImageCapture(track);
    return typeof capture.takePhoto === "function" ? capture : null;
  } catch {
    return null;
  }
}
/** `torch` is not in the DOM types. */
const hasTorch = (track: MediaStreamTrack): boolean =>
  Boolean((track.getCapabilities?.() as { torch?: boolean } | undefined)?.torch);

function problemOf(error: unknown): "blocked" | "missing" | "busy" {
  switch ((error as { name?: string } | null)?.name) {
    case "NotAllowedError":
    case "SecurityError":
      return "blocked";
    case "NotFoundError":
    case "OverconstrainedError":
    case "TypeError":
      return "missing";
    default:
      return "busy";
  }
}

export function createPhotoCamera({ changed, stopping }: PhotoCameraOptions): PhotoCamera {
  let state: PhotoCameraState = "off";
  let torch: boolean | undefined;
  let video: HTMLVideoElement | null = null;
  /** The camera that runs. A new object per start, so nothing late touches the next one. */
  let live: {
    stream: MediaStream;
    track: MediaStreamTrack;
    stills: StillCamera | null;
    taking: boolean;
    unwatch: () => void;
  } | null = null;
  /** The start that may still answer. */
  let asked: object | null = null;

  const become = (next: PhotoCameraState) => {
    state = next;
    changed();
  };

  function stop(as: "off" | "stopped" = "off") {
    asked = null;
    const current = live;
    if (current) {
      stopping(video);
      live = null;
      current.unwatch();
      for (const track of current.stream.getTracks()) track.stop();
      if (video) video.srcObject = null;
      torch = undefined;
      look();
    }
    // Leaving the page ends a camera that runs, not one that never started.
    if (as === "stopped" && !current && state !== "starting") return;
    if (state !== as) become(as);
  }

  /** The picture runs. Some phones report the torch only now. */
  function loaded() {
    look();
    if (!live || torch !== undefined || !hasTorch(live.track)) return;
    torch = false;
    changed();
  }

  /** The phone ends the track, or keeps it and sends no picture any more. */
  function watch(track: MediaStreamTrack): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clear = () => clearTimeout(timer);
    const lost = () => stop("stopped");
    const silent = () => {
      clear();
      timer = setTimeout(() => {
        // Some phones pause the picture while they take a still.
        if (live?.taking) silent();
        else lost();
      }, SILENT_MS);
    };
    track.addEventListener("ended", lost);
    track.addEventListener("mute", silent);
    track.addEventListener("unmute", clear);
    return () => {
      clear();
      track.removeEventListener("ended", lost);
      track.removeEventListener("mute", silent);
      track.removeEventListener("unmute", clear);
    };
  }

  async function open(start: object) {
    let stream: MediaStream;
    try {
      const media = navigator.mediaDevices;
      if (!media?.getUserMedia) throw new TypeError("this browser gives no camera");
      stream = await media.getUserMedia({ audio: false, video: VIDEO });
    } catch (error) {
      if (asked !== start) return;
      asked = null;
      become(problemOf(error));
      return;
    }
    const [track] = stream.getVideoTracks();
    // Closed while the browser was asking: this camera stops before it was ever used.
    if (asked !== start || !track) {
      for (const each of stream.getTracks()) each.stop();
      if (asked === start) {
        asked = null;
        become("missing");
      }
      return;
    }
    asked = null;
    live = { stream, track, stills: stillCamera(track), taking: false, unwatch: watch(track) };
    torch = hasTorch(track) ? false : undefined;
    play();
    become("ready");
  }

  function play() {
    if (!video || !live || video.srcObject === live.stream) return;
    video.srcObject = live.stream;
    // Rejected when the video is taken away before it starts: then it shows nothing anyway.
    video.play().catch(() => {});
  }

  /** Told when the picture may have come, or the camera went. */
  const waiting = new Set<() => void>();
  const look = () => {
    const all = [...waiting];
    waiting.clear();
    for (const again of all) again();
  };
  /** The video once it has a picture. */
  async function picture(current: object): Promise<HTMLVideoElement> {
    for (;;) {
      if (live !== current) throw new Error("the camera stopped");
      if (video && video.readyState >= 2) return video;
      await new Promise<void>((resolve) => waiting.add(resolve));
    }
  }

  return {
    get state() {
      return state;
    },
    get torch() {
      return torch;
    },
    start() {
      if (state === "starting" || state === "ready") return;
      const start = {};
      asked = start;
      become("starting");
      void open(start);
    },
    stop,
    setTorch(on) {
      const current = live;
      if (!current || torch === undefined) return;
      current.track.applyConstraints({ advanced: [{ torch: on } as MediaTrackConstraintSet] }).then(
        () => {
          if (live !== current) return;
          torch = on;
          changed();
        },
        // The phone keeps the torch as it is, and so does the button.
        () => {},
      );
    },
    show(next) {
      if (video === next) return;
      // The view went first: its last picture still serves the presses the camera owes when it stops.
      if (!next && live) return;
      video?.removeEventListener("loadeddata", loaded);
      if (video) video.srcObject = null;
      video = next;
      video?.addEventListener("loadeddata", loaded);
      play();
    },
    async take() {
      const current = live;
      if (!current) throw new Error("the camera stopped");
      if (current.stills) {
        current.taking = true;
        const { stills } = current;
        const still = await new Promise<Blob | null>((resolve) => {
          const timer = setTimeout(() => resolve(null), STILL_LIMIT_MS);
          stills
            .takePhoto()
            .then(resolve, () => resolve(null))
            .finally(() => clearTimeout(timer));
        });
        current.taking = false;
        if (live !== current) throw new Error("the camera stopped");
        if (still?.size) return still;
        // This camera's stills do not work: its other photos are frames of the live picture.
        current.stills = null;
      }
      return picture(current);
    },
  };
}
