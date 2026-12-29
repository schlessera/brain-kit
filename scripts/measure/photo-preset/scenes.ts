/**
 * The five test photos of `../measure-photo-preset.ts` (#6582), and the four of
 * `../measure-contact-sheet.ts` (#6584), drawn by code.
 *
 * Runs in the browser. Each scene is a 4032×3024 (12-megapixel) picture with
 * details at known places, from comfortable sizes down to ones no setting can
 * keep, so a score never sits at 0 or 100 % for every setting. The drawing then
 * passes through a simple camera: lens blur, sensor noise and a JPEG at
 * quality 0.95. All randomness is seeded.
 */

export const SCENE_WIDTH = 4032;
export const SCENE_HEIGHT = 3024;

/** What a detail would look like, with mean 0 and length 1, so a product with it is a correlation. */
export interface Template {
  width: number;
  height: number;
  ink: Float32Array;
}

function template(width: number, height: number, ink: Float32Array): Template {
  const mean = ink.reduce((sum, value) => sum + value, 0) / ink.length;
  const length = Math.hypot(...ink.map((value) => value - mean)) || 1;
  return { width, height, ink: ink.map((value) => (value - mean) / length) };
}

/** One detail with a known answer: which of `candidates` is drawn in this box. */
export interface Mark {
  x: number;
  y: number;
  /** Letter height or thread spacing in source pixels, for the report by size. */
  size: number;
  truth: number;
  candidates: readonly Template[];
  /** Thread patterns have no fixed phase: each candidate is a sine and a cosine. */
  quadrature?: readonly Template[];
}

export interface Scene {
  name: string;
  photo: Blob;
  marks: Mark[];
}

interface Camera {
  blur: number;
  noise: number;
}

type Context = OffscreenCanvasRenderingContext2D;

/** A 32-bit linear congruential generator, 0 ≤ value < 1. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function sheet(width: number, height: number): [OffscreenCanvas, Context] {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("no 2D canvas");
  return [canvas, context];
}

const WORDS =
  "ithaca helm mast oar sail rudder grain salt honey olive bread sand tide north hold stern knot line goat milk cave island harbour loom thread shroud tree bed arrow bow string stone wall gate hall guest list debt count total owed due".split(
    " ",
  );

/** Draws the letter with its top-left at the origin of the context, in the current fill and stroke. */
interface Lettering {
  alphabet: string;
  advance(letter: string, size: number): number;
  height(size: number): number;
  draw(context: Context, letter: string, size: number, wobble?: () => number): void;
}

function printed(weight: number, alphabet: string): Lettering {
  const [, ruler] = sheet(8, 8);
  const font = (size: number) => `${weight} ${size}px "Plex"`;
  return {
    alphabet,
    advance(letter, size) {
      ruler.font = font(size);
      return Math.ceil(ruler.measureText(letter).width);
    },
    height: (size) => Math.ceil(size * 1.25),
    draw(context, letter, size) {
      context.font = font(size);
      context.textBaseline = "alphabetic";
      context.fillText(letter, 0, Math.round(size));
    },
  };
}

/** Pen strokes on a unit box: y 0 is the top of a tall letter, 1 the line it stands on. */
const PEN: Record<string, number[][][]> = {
  a: [
    [
      [0.55, 0.5],
      [0.3, 0.45],
      [0.08, 0.6],
      [0.05, 0.85],
      [0.25, 1],
      [0.5, 0.85],
      [0.55, 0.5],
      [0.55, 0.85],
      [0.68, 1],
    ],
  ],
  b: [
    [
      [0.1, 0],
      [0.08, 0.5],
      [0.08, 1],
    ],
    [
      [0.08, 0.65],
      [0.3, 0.45],
      [0.55, 0.6],
      [0.55, 0.85],
      [0.3, 1],
      [0.08, 0.9],
    ],
  ],
  c: [
    [
      [0.55, 0.55],
      [0.35, 0.45],
      [0.1, 0.6],
      [0.08, 0.85],
      [0.3, 1],
      [0.58, 0.9],
    ],
  ],
  d: [
    [
      [0.55, 0.55],
      [0.3, 0.45],
      [0.06, 0.65],
      [0.08, 0.92],
      [0.3, 1],
      [0.55, 0.85],
    ],
    [
      [0.58, 0],
      [0.55, 0.5],
      [0.6, 1],
    ],
  ],
  e: [
    [
      [0.08, 0.72],
      [0.35, 0.72],
      [0.55, 0.65],
      [0.45, 0.48],
      [0.25, 0.46],
      [0.07, 0.65],
      [0.1, 0.92],
      [0.3, 1],
      [0.58, 0.9],
    ],
  ],
  g: [
    [
      [0.55, 0.55],
      [0.3, 0.45],
      [0.06, 0.65],
      [0.1, 0.9],
      [0.35, 0.95],
      [0.55, 0.75],
    ],
    [
      [0.57, 0.48],
      [0.57, 1],
      [0.5, 1.3],
      [0.25, 1.35],
      [0.08, 1.2],
    ],
  ],
  h: [
    [
      [0.1, 0],
      [0.1, 1],
    ],
    [
      [0.1, 0.7],
      [0.3, 0.47],
      [0.5, 0.55],
      [0.53, 1],
    ],
  ],
  i: [
    [
      [0.1, 0.48],
      [0.1, 0.85],
      [0.2, 1],
    ],
    [
      [0.1, 0.22],
      [0.13, 0.25],
    ],
  ],
  k: [
    [
      [0.1, 0],
      [0.1, 1],
    ],
    [
      [0.5, 0.48],
      [0.12, 0.75],
      [0.55, 1],
    ],
  ],
  l: [
    [
      [0.12, 0],
      [0.1, 0.8],
      [0.22, 1],
    ],
  ],
  m: [
    [
      [0.06, 0.48],
      [0.06, 1],
    ],
    [
      [0.06, 0.68],
      [0.22, 0.47],
      [0.36, 0.55],
      [0.37, 1],
    ],
    [
      [0.37, 0.68],
      [0.55, 0.47],
      [0.7, 0.55],
      [0.72, 1],
    ],
  ],
  n: [
    [
      [0.08, 0.48],
      [0.08, 1],
    ],
    [
      [0.08, 0.68],
      [0.3, 0.47],
      [0.5, 0.56],
      [0.52, 1],
    ],
  ],
  o: [
    [
      [0.3, 0.46],
      [0.08, 0.62],
      [0.1, 0.9],
      [0.32, 1],
      [0.55, 0.85],
      [0.54, 0.6],
      [0.3, 0.46],
    ],
  ],
  r: [
    [
      [0.1, 0.48],
      [0.1, 1],
    ],
    [
      [0.1, 0.7],
      [0.28, 0.48],
      [0.48, 0.5],
    ],
  ],
  s: [
    [
      [0.5, 0.52],
      [0.3, 0.45],
      [0.12, 0.55],
      [0.25, 0.7],
      [0.48, 0.8],
      [0.45, 0.96],
      [0.25, 1],
      [0.06, 0.92],
    ],
  ],
  t: [
    [
      [0.25, 0.15],
      [0.22, 0.8],
      [0.4, 1],
    ],
    [
      [0.05, 0.45],
      [0.48, 0.43],
    ],
  ],
  u: [
    [
      [0.08, 0.48],
      [0.08, 0.85],
      [0.25, 1],
      [0.5, 0.85],
    ],
    [
      [0.53, 0.48],
      [0.53, 1],
    ],
  ],
  v: [
    [
      [0.05, 0.48],
      [0.28, 1],
      [0.52, 0.48],
    ],
  ],
  w: [
    [
      [0.04, 0.48],
      [0.2, 1],
      [0.36, 0.55],
      [0.52, 1],
      [0.7, 0.48],
    ],
  ],
  y: [
    [
      [0.06, 0.48],
      [0.28, 0.9],
    ],
    [
      [0.54, 0.48],
      [0.28, 1.1],
      [0.08, 1.35],
    ],
  ],
};

/** Handwriting: the same letter never lands twice in quite the same shape. */
const handwritten: Lettering = {
  alphabet: Object.keys(PEN).join(""),
  advance: (letter, size) =>
    Math.ceil(size * (0.12 + Math.max(...PEN[letter]!.flat().map(([x]) => x!)))),
  height: (size) => Math.ceil(size * 1.45),
  draw(context, letter, size, wobble) {
    const shift = () => (wobble ? (wobble() - 0.5) * 0.09 : 0);
    context.lineWidth = Math.max(1.4, size * 0.075);
    context.lineCap = "round";
    context.lineJoin = "round";
    for (const stroke of PEN[letter]!) {
      const points = stroke.map(([x, y]) => [(x! + shift()) * size, (y! + shift()) * size]);
      context.beginPath();
      context.moveTo(points[0]![0]!, points[0]![1]!);
      for (let i = 1; i < points.length - 1; i++) {
        const [x, y] = points[i]!;
        const [nextX, nextY] = points[i + 1]!;
        context.quadraticCurveTo(x!, y!, (x! + nextX!) / 2, (y! + nextY!) / 2);
      }
      context.lineTo(points.at(-1)![0]!, points.at(-1)![1]!);
      context.stroke();
    }
  },
};

/** Every letter of the alphabet as it would sit in a box of this width. */
function letterTemplates(
  lettering: Lettering,
  size: number,
  width: number,
  camera: Camera,
): Template[] {
  const height = lettering.height(size);
  return [...lettering.alphabet].map((letter) => {
    const [, context] = sheet(width, height);
    context.fillStyle = context.strokeStyle = "#fff";
    context.filter = `blur(${camera.blur}px)`;
    lettering.draw(context, letter, size);
    const { data } = context.getImageData(0, 0, width, height);
    const ink = new Float32Array(width * height);
    for (let i = 0; i < ink.length; i++) ink[i] = data[i * 4 + 3]! / 255;
    return template(width, height, ink);
  });
}

/** Lines of words in each size, filling `box`, each letter recorded as a mark. */
function writeLines(options: {
  context: Context;
  marks: Mark[];
  lettering: Lettering;
  camera: Camera;
  random: () => number;
  sizes: readonly number[];
  linesPerSize: number;
  box: { x: number; y: number; width: number };
  spell: (word: string) => string;
}): void {
  const { context, marks, lettering, camera, random, box } = options;
  let y = box.y;
  for (const size of options.sizes) {
    const templates = new Map<number, Template[]>();
    for (let line = 0; line < options.linesPerSize; line++) {
      let x = box.x;
      for (;;) {
        const word = options.spell(WORDS[Math.floor(random() * WORDS.length)]!);
        const wide = [...word].reduce((sum, letter) => sum + lettering.advance(letter, size), 0);
        if (x + wide > box.x + box.width) break;
        for (const letter of word) {
          const width = lettering.advance(letter, size);
          context.save();
          context.translate(x, y);
          lettering.draw(context, letter, size, random);
          context.restore();
          if (!templates.has(width))
            templates.set(width, letterTemplates(lettering, size, width, camera));
          marks.push({
            x,
            y,
            size,
            truth: lettering.alphabet.indexOf(letter),
            candidates: templates.get(width)!,
          });
          x += width;
        }
        x += Math.round(size * 0.35);
      }
      y += Math.round(lettering.height(size) * 1.15);
    }
    y += Math.round(size * 0.4);
  }
}

/** Threads of a cloth, one patch per spacing and direction. */
function weave(context: Context, marks: Mark[], random: () => number): void {
  const patch = 96;
  // Templates have length 1; this brings a wave back to a height of 1.
  const unit = patch / Math.SQRT2;
  const directions = [0, 45, 90, 135];
  const spacings = [3.4, 4, 4.7, 5.5, 6.5, 8];
  const templates = new Map<number, { cos: Template[]; sin: Template[] }>();
  for (const spacing of spacings) {
    const wave = (degrees: number, shift: number): Template => {
      const ink = new Float32Array(patch * patch);
      const [cos, sin] = [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];
      for (let y = 0; y < patch; y++)
        for (let x = 0; x < patch; x++)
          ink[y * patch + x] = Math.cos((2 * Math.PI * (x * cos + y * sin)) / spacing + shift);
      return template(patch, patch, ink);
    };
    templates.set(spacing, {
      cos: directions.map((degrees) => wave(degrees, 0)),
      sin: directions.map((degrees) => wave(degrees, Math.PI / 2)),
    });
  }
  for (let row = 0; row * 112 + 120 < SCENE_HEIGHT; row++) {
    for (let column = 0; column * 112 + 120 < SCENE_WIDTH; column++) {
      const spacing = spacings[Math.floor(random() * spacings.length)]!;
      const truth = Math.floor(random() * directions.length);
      const phase = random() * 2 * Math.PI;
      const { cos, sin } = templates.get(spacing)!;
      const image = context.createImageData(patch, patch);
      // A fibre is uneven: brightness drifts along it, and its contrast is low.
      const contrast = 9 + random() * 9;
      const tone = 96 + random() * 60;
      for (let i = 0; i < patch * patch; i++) {
        const thread =
          (cos[truth]!.ink[i]! * Math.cos(phase) + sin[truth]!.ink[i]! * Math.sin(phase)) * unit;
        const value = tone + contrast * thread + (random() - 0.5) * 26;
        image.data.set([value * 1.08, value, value * 0.82, 255], i * 4);
      }
      const x = 16 + column * 112;
      const y = 16 + row * 112;
      context.putImageData(image, x, y);
      marks.push({ x, y, size: spacing, truth, candidates: cos, quadrature: sin });
    }
  }
}

/** Lens, sensor and the phone's own JPEG. */
async function photograph(
  drawing: OffscreenCanvas,
  camera: Camera,
  random: () => number,
): Promise<Blob> {
  const [canvas, context] = sheet(SCENE_WIDTH, SCENE_HEIGHT);
  context.filter = `blur(${camera.blur}px)`;
  context.drawImage(drawing, 0, 0);
  context.filter = "none";
  const image = context.getImageData(0, 0, SCENE_WIDTH, SCENE_HEIGHT);
  // Gaussian samples from a table; a new random offset per row keeps rows unrelated.
  const table = new Float32Array(1 << 16);
  for (let i = 0; i < table.length; i++)
    table[i] =
      camera.noise * Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const { data } = image;
  for (let y = 0; y < SCENE_HEIGHT; y++) {
    let at = Math.floor(random() * table.length);
    for (let i = y * SCENE_WIDTH * 4, end = i + SCENE_WIDTH * 4; i < end; i++)
      if (i % 4 !== 3) data[i] = data[i]! + table[(at += 7) & 0xffff]!;
  }
  context.putImageData(image, 0, 0);
  return canvas.convertToBlob({ type: "image/jpeg", quality: 0.95 });
}

const DAYLIGHT: Camera = { blur: 0.7, noise: 2.5 };
const LAMPLIGHT: Camera = { blur: 0.9, noise: 9 };

interface SceneDrawing {
  name: string;
  camera: Camera;
  paper: string;
  draw(context: Context, marks: Mark[], random: () => number): void;
}

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** Without 0 and 1, which look like O and I at some sizes even in the original. */
const CAPITALS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ23456789";

function drawings(): SceneDrawing[] {
  return [
    {
      name: "printed small text",
      camera: DAYLIGHT,
      paper: "#e9e6dc",
      draw(context, marks, random) {
        context.fillStyle = "#26231f";
        writeLines({
          context,
          marks,
          random,
          camera: DAYLIGHT,
          lettering: printed(400, LETTERS),
          sizes: [48, 38, 30, 25, 21, 18, 15, 13, 11],
          linesPerSize: 6,
          box: { x: 140, y: 100, width: 3740 },
          spell: (word) => (random() < 0.3 ? word[0]!.toUpperCase() + word.slice(1) : word),
        });
      },
    },
    {
      name: "handwriting",
      camera: DAYLIGHT,
      paper: "#f0ead8",
      draw(context, marks, random) {
        context.fillStyle = "#b9c4cf";
        for (let y = 90; y < SCENE_HEIGHT; y += 74) context.fillRect(0, y, SCENE_WIDTH, 2);
        context.strokeStyle = "#5b6488";
        writeLines({
          context,
          marks,
          random,
          camera: DAYLIGHT,
          lettering: handwritten,
          sizes: [64, 48, 38, 30, 24, 20, 16, 13],
          linesPerSize: 4,
          box: { x: 120, y: 100, width: 3780 },
          spell: (word) => word,
        });
      },
    },
    {
      name: "dense label",
      camera: DAYLIGHT,
      paper: "#1f3a4a",
      draw(context, marks, random) {
        const half = SCENE_WIDTH / 2;
        context.fillStyle = "#d9a441";
        context.fillRect(half, 0, half, SCENE_HEIGHT);
        for (const [x, ink] of [
          [60, "#e8edf0"],
          [half + 60, "#4a2c12"],
        ] as const) {
          context.fillStyle = ink;
          for (let y = 60; y < SCENE_HEIGHT; y += 330) context.fillRect(x, y, half - 120, 4);
          writeLines({
            context,
            marks,
            random,
            camera: DAYLIGHT,
            lettering: printed(500, CAPITALS),
            sizes: [30, 25, 21, 18, 15, 13, 11, 9],
            linesPerSize: 6,
            box: { x, y: 90, width: half - 120 },
            spell: (word) =>
              random() < 0.4
                ? Array.from({ length: 5 }, () => 2 + Math.floor(random() * 8)).join("")
                : word.toUpperCase(),
          });
        }
      },
    },
    {
      name: "low light",
      camera: LAMPLIGHT,
      paper: "#2c2620",
      draw(context, marks, random) {
        const lamp = context.createRadialGradient(1400, 1100, 200, 1400, 1100, 3200);
        lamp.addColorStop(0, "rgba(255,190,110,0.22)");
        lamp.addColorStop(1, "rgba(0,0,0,0.3)");
        context.fillStyle = lamp;
        context.fillRect(0, 0, SCENE_WIDTH, SCENE_HEIGHT);
        context.fillStyle = "rgba(214,190,150,0.36)";
        writeLines({
          context,
          marks,
          random,
          camera: LAMPLIGHT,
          lettering: printed(500, LETTERS),
          sizes: [64, 50, 40, 32, 26, 21, 17, 14],
          linesPerSize: 5,
          box: { x: 140, y: 100, width: 3740 },
          spell: (word) => word,
        });
      },
    },
    { name: "fine texture", camera: DAYLIGHT, paper: "#8a7a5c", draw: weave },
  ];
}

/**
 * Headings, not body text: a contact sheet shows a photo at a few hundred
 * pixels. The same kinds of writing, 176 px down to 42.
 */
function headings(): SceneDrawing[] {
  const page = (
    name: string,
    camera: Camera,
    paper: string,
    ink: string,
    lettering: Lettering,
    capitals = false,
  ): SceneDrawing => ({
    name,
    camera,
    paper,
    draw(context, marks, random) {
      context.fillStyle = context.strokeStyle = ink;
      writeLines({
        context,
        marks,
        random,
        camera,
        lettering,
        sizes: [176, 144, 118, 96, 78, 64, 52, 42],
        linesPerSize: 2,
        box: { x: 80, y: 40, width: SCENE_WIDTH - 160 },
        spell: (word) => (capitals ? word.toUpperCase() : word),
      });
    },
  });
  return [
    page("printed", DAYLIGHT, "#e9e6dc", "#26231f", printed(500, LETTERS)),
    page("handwriting", DAYLIGHT, "#f0ead8", "#3b4468", handwritten),
    page("label", DAYLIGHT, "#1f3a4a", "#e8edf0", printed(500, CAPITALS), true),
    page("low light", LAMPLIGHT, "#2c2620", "rgba(214,190,150,0.5)", printed(500, LETTERS)),
  ];
}

export const SCENE_COUNT = 5;
export const HEADING_SCENE_COUNT = 4;

export const makeScene = (index: number) => paint(drawings()[index]!, 20_260_712 + index);
/** Another `take` is a photo of the same kind of writing with other words, places and sensor noise. */
export const makeHeadingScene = (index: number, take = 0) =>
  paint(headings()[index]!, 20_260_812 + index + take * HEADING_SCENE_COUNT);

async function paint(scene: SceneDrawing, seed: number): Promise<Scene> {
  const random = seeded(seed);
  const [drawing, context] = sheet(SCENE_WIDTH, SCENE_HEIGHT);
  context.fillStyle = scene.paper;
  context.fillRect(0, 0, SCENE_WIDTH, SCENE_HEIGHT);
  const marks: Mark[] = [];
  scene.draw(context, marks, random);
  if (marks.some(({ y, candidates }) => y + candidates[0]!.height > SCENE_HEIGHT))
    throw new Error(`"${scene.name}" has writing below its edge`);
  return { name: scene.name, marks, photo: await photograph(drawing, scene.camera, random) };
}
