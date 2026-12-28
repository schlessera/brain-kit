/**
 * Video references (#5790): the Files API lifecycle a large clip goes
 * through, and where a clip is sent inline instead.
 */
import { afterEach, describe, expect, jest, test } from "bun:test";
import { setImmediate as checkpoint } from "node:timers/promises";

import { geminiProvider } from "../src/providers/gemini";
import { openaiProvider } from "../src/providers/openai";
import { route } from "../src/routing";
import { availableModels } from "../src/providers/index";
import { configSchema } from "../src/module";
import type { ImageInput, ImageRequest } from "../src/types";
import { INLINE_VIDEO_MAX_BYTES, uploadVideo } from "../src/video";
import { png, rgbaMask } from "./image-bytes";

const BASE = "https://generativelanguage.googleapis.com/v1beta";
const UPLOAD = "https://generativelanguage.googleapis.com/upload/v1beta/files";
const session = (id: number) => `${UPLOAD}?upload_id=ithaca-${id}`;
const file = (id: number) => `${BASE}/files/harbour${id}`;
const interaction = `${BASE}/interactions`;
const PNG_B64 = Buffer.from("fake-png-bytes").toString("base64");
const clip = (bytes: number, mime = "video/webm"): ImageInput => ({
  data: new Uint8Array(bytes),
  mime,
  label: "harbour.webm",
});

interface Call {
  method: string;
  url: string;
  headers: Headers;
  body: RequestInit["body"];
}

// By default the upload is already ACTIVE when finalize returns.
function files(
  opts: {
    states?: string[];
    noUploadUrl?: boolean;
    startStatus?: number;
    fileName?: string;
    pollBytes?: number;
    deleteThrows?: boolean;
    noUri?: boolean;
    failUpload?: number;
    pollStatus?: number;
    deleteStatus?: number;
    interactionStatus?: number;
    interactionThrows?: boolean;
    noImage?: boolean;
  } = {},
) {
  const calls: Call[] = [];
  const states = opts.states ?? ["ACTIVE"];
  let uploads = 0;
  const polls = new Map<number, number>();
  function status(id: number, index: number) {
    const state = states[index];
    return {
      name: opts.fileName ?? `files/harbour${id}`,
      state,
      uri: state === "ACTIVE" && !opts.noUri ? file(id) : undefined,
    };
  }
  const send = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ method, url, headers: new Headers(init?.headers), body: init?.body });
    if (url === UPLOAD && method === "POST") {
      uploads++;
      return new Response("{}", {
        status: opts.startStatus ?? 200,
        headers: opts.noUploadUrl ? {} : { "x-goog-upload-url": session(uploads) },
      });
    }
    if (url === session(uploads) && method === "POST") {
      if (opts.failUpload === uploads) return new Response(null, { status: 503 });
      return Response.json({ file: status(uploads, 0) });
    }
    for (let id = 1; id <= uploads; id++) {
      if (url !== (opts.fileName ? `${BASE}/${opts.fileName}` : file(id))) continue;
      if (method === "GET") {
        const index = (polls.get(id) ?? 0) + 1;
        polls.set(id, index);
        if (opts.pollBytes) {
          const body = JSON.stringify(status(id, index));
          return new Response(body.padEnd(opts.pollBytes));
        }
        return Response.json(status(id, index), { status: opts.pollStatus ?? 200 });
      }
      if (method === "DELETE" && opts.deleteThrows) throw new Error("offline");
      if (method === "DELETE") return Response.json({}, { status: opts.deleteStatus ?? 200 });
    }
    if (url === interaction && method === "POST") {
      if (opts.interactionThrows) throw new Error("interaction offline");
      if (opts.noImage) return Response.json({ status: "failed" });
      if (opts.interactionStatus)
        return Response.json(
          { error: { message: "fixture failure" } },
          { status: opts.interactionStatus },
        );
      return Response.json({
        steps: [
          {
            type: "model_output",
            content: [{ type: "image", data: PNG_B64, mime_type: "image/png" }],
          },
        ],
      });
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  return { calls, send };
}

const noWait = async () => {};
const requests = (calls: Call[]) => calls.map(({ method, url }) => `${method} ${url}`);
const start = [`POST ${UPLOAD}`, `POST ${session(1)}`];
const immediateUpload = [...start, `POST ${interaction}`, `DELETE ${file(1)}`];
function inputBlocks(calls: Call[]) {
  const interactions = calls.filter((call) => call.url === interaction);
  expect(interactions, "VIDEO_ONE_INTERACTION").toHaveLength(1);
  return JSON.parse(String(interactions[0].body)).input;
}

describe("uploadVideo: the Files API lifecycle (#5790)", () => {
  test("starts a resumable upload, sends the bytes, waits for ACTIVE and can delete", async () => {
    const { calls, send } = files({ states: ["PROCESSING", "PROCESSING", "ACTIVE"] });
    const storage = new Uint8Array(68).fill(255);
    const video = { ...clip(0), data: storage.subarray(2, 66) };
    video.data.set([1, 23, 45, 67], 60);
    const expectedBytes = Uint8Array.from(video.data);
    const waits: number[][] = [];
    const uploaded = await uploadVideo(video, BASE, "k", send, async (ms) => {
      waits.push([calls.length, ms]);
    });
    expect(waits, "VIDEO_POLL_CADENCE").toEqual([
      [2, 2_000],
      [3, 2_000],
    ]);
    expect(JSON.parse(String(calls[0].body)), "VIDEO_DISPLAY_NAME").toEqual({
      file: { display_name: "harbour.webm" },
    });
    expect(uploaded.uri).toBe(`${BASE}/files/harbour1`);
    expect(calls[0].headers.get("content-type")).toBe("application/json");
    expect(calls[0].headers.get("x-goog-upload-protocol")).toBe("resumable");
    expect(calls[0].headers.get("x-goog-upload-command")).toBe("start");
    expect(calls[0].headers.get("x-goog-upload-header-content-type")).toBe("video/webm");
    expect(calls[0].headers.get("x-goog-upload-header-content-length")).toBe("64");
    expect(calls[1].headers.get("x-goog-upload-command")).toBe("upload, finalize");
    expect(calls[1].headers.get("x-goog-upload-offset"), "VIDEO_UPLOAD_OFFSET").toBe("0");
    expect(calls[1].headers.get("content-length"), "VIDEO_UPLOAD_LENGTH").toBe("64");
    const payload = calls[1].body as Blob;
    expect(payload.type, "VIDEO_UPLOAD_MIME").toBe("video/webm");
    expect(new Uint8Array(await payload.arrayBuffer()), "VIDEO_UPLOAD_BYTES").toEqual(
      expectedBytes,
    );
    expect(await uploaded.remove(), "VIDEO_UPLOAD_REMOVED").toBeNull();
    expect(calls.map((c) => c.headers.get("x-goog-api-key"))).toEqual(["k", null, "k", "k", "k"]);
    expect(requests(calls), "VIDEO_POLL_SEQUENCE").toEqual([
      ...start,
      `GET ${file(1)}`,
      `GET ${file(1)}`,
      `DELETE ${file(1)}`,
    ]);
  });

  test("an error response cannot start an upload even with a session URL", async () => {
    const { calls, send } = files({ startStatus: 429 });
    await expect(uploadVideo(clip(1), BASE, "k", send, noWait)).rejects.toThrow(
      "did not start (429)",
    );
    expect(requests(calls)).toEqual([`POST ${UPLOAD}`]);
  });

  test("unnamed clips get a display name and report cleanup failure for a full length file ID", async () => {
    const fileName = "files/" + "a".repeat(62) + "-9";
    const { calls, send } = files({ fileName, deleteThrows: true });
    const uploaded = await uploadVideo(
      { data: Uint8Array.of(7), mime: "video/mp4" },
      BASE,
      "k",
      send,
      noWait,
    );
    expect(JSON.parse(String(calls[0].body))).toEqual({
      file: { display_name: "brain-image-reference" },
    });
    expect(calls[0].headers.get("x-goog-upload-header-content-type")).toBe("video/mp4");
    expect(uploaded.uri).toBe(file(1));
    expect(await uploaded.remove()).toBe(
      `the uploaded clip ${fileName} was not deleted; Google deletes it after 48 hours`,
    );
    expect(requests(calls)).toEqual([...start, `DELETE ${BASE}/${fileName}`]);
  });

  test("invalid file names stop before polling or cleanup", async () => {
    for (const fileName of [
      "",
      "files/",
      "files/" + "a".repeat(65),
      "files/Harbour",
      "files/a/b",
      "other/harbour",
    ]) {
      const { calls, send } = files({ fileName, states: ["PROCESSING", "ACTIVE"] });
      await expect(uploadVideo(clip(1), BASE, "k", send, noWait), fileName).rejects.toThrow(
        "returned no file name",
      );
      expect(requests(calls)).toEqual(start);
    }
  });

  test("a missing processing state still releases the named file", async () => {
    const { calls, send } = files({ states: [] });
    await expect(uploadVideo(clip(1), BASE, "k", send, noWait)).rejects.toThrow(
      "did not become ACTIVE (undefined)",
    );
    expect(requests(calls)).toEqual([...start, `DELETE ${file(1)}`]);
  });

  test("a poll response fits at one MiB and releases the file one byte over", async () => {
    for (const pollBytes of [1048576, 1048577]) {
      const { calls, send } = files({ states: ["PROCESSING", "ACTIVE"], pollBytes });
      const result = uploadVideo(clip(1), BASE, "k", send, noWait);
      if (pollBytes === 1048576) {
        const uploaded = await result;
        expect(uploaded.uri).toBe(file(1));
        expect(await uploaded.remove()).toBeNull();
      } else {
        await expect(result).rejects.toThrow("Gemini Files response body exceeds 1048576 bytes");
      }
      expect(requests(calls)).toEqual([...start, `GET ${file(1)}`, `DELETE ${file(1)}`]);
    }
  });

  test.serial("processing can poll at five minutes but expires a millisecond later", async () => {
    const { calls, send } = files({
      states: ["PROCESSING", "PROCESSING", "PROCESSING", "ACTIVE"],
      deleteStatus: 503,
    });
    jest.useFakeTimers({ now: new Date("2026-07-12T12:00:00Z") });
    try {
      // Simulate a delayed first wake. The next poll starts right at the deadline.
      let wakes = 0;
      const result = uploadVideo(clip(1), BASE, "k", send, async () => {
        jest.advanceTimersByTime(++wakes === 1 ? 300_000 : 1);
      });
      await expect(result).rejects.toThrow("files/harbour1 was still processing after 5 minutes");
      expect(requests(calls)).toEqual([
        ...start,
        `GET ${file(1)}`,
        `GET ${file(1)}`,
        `DELETE ${file(1)}`,
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a clip that fails processing is deleted before the error surfaces", async () => {
    const { calls, send } = files({ states: ["PROCESSING", "FAILED"] });
    await expect(uploadVideo(clip(64), BASE, "k", send, noWait)).rejects.toThrow(
      /did not become ACTIVE \(FAILED\)/,
    );
    expect(requests(calls), "VIDEO_FAILED_DELETED").toEqual([
      ...start,
      `GET ${file(1)}`,
      `DELETE ${file(1)}`,
    ]);
  });

  test("an upload that does not start is an error, with nothing to delete", async () => {
    const { calls, send } = files({ noUploadUrl: true });
    await expect(uploadVideo(clip(64), BASE, "k", send, noWait)).rejects.toThrow(/did not start/);
    expect(requests(calls)).toEqual([`POST ${UPLOAD}`]);
  });

  test("a poll error deletes the uploaded clip before rejecting", async () => {
    const { calls, send } = files({ states: ["PROCESSING", "ACTIVE"], pollStatus: 503 });
    await expect(
      uploadVideo(clip(64), BASE, "k", send, noWait),
      "VIDEO_POLL_ERROR",
    ).rejects.toMatchObject({ message: "Gemini Files: reading files/harbour1 failed (503)" });
    expect(requests(calls), "VIDEO_POLL_ERROR_CLEANUP").toEqual([
      ...start,
      `GET ${file(1)}`,
      `DELETE ${file(1)}`,
    ]);
  });

  test("a failed poll names a retained clip without losing the retryable error", async () => {
    const { calls, send } = files({ states: ["PROCESSING"], pollStatus: 503, deleteStatus: 403 });
    await expect(uploadVideo(clip(64), BASE, "k", send, noWait)).rejects.toMatchObject({
      message:
        "Gemini Files: reading files/harbour1 failed (503) — the uploaded clip files/harbour1 was not deleted (403); Google deletes it after 48 hours",
      opts: { retryable: true },
    });
    expect(requests(calls)).toEqual([...start, `GET ${file(1)}`, `DELETE ${file(1)}`]);
  });

  test("ACTIVE without a URI is unusable and still needs cleanup", async () => {
    const { calls, send } = files({ noUri: true });
    await expect(
      uploadVideo(clip(64), BASE, "k", send, noWait),
      "VIDEO_URI_REQUIRED",
    ).rejects.toThrow(/did not become ACTIVE/);
    expect(requests(calls), "VIDEO_URI_CLEANUP").toEqual([...start, `DELETE ${file(1)}`]);
  });
});

describe.serial("gemini provider — video references (#5790)", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch")!;
  afterEach(() => {
    Object.defineProperty(globalThis, "fetch", descriptor);
  });
  const NB3 = "gemini-nano-banana-3";
  const install = (stand: ReturnType<typeof files>) => {
    globalThis.fetch = stand.send;
    return stand.calls;
  };

  test("a small clip goes inline as a video block", async () => {
    const calls = install(files());
    const video = clip(32);
    video.data.set([1, 2, 3]);
    await geminiProvider.generate(NB3, { prompt: "a poster of this", references: [video] }, "k");
    expect(
      calls.map((c) => c.url),
      "VIDEO_INLINE_NO_UPLOAD",
    ).toEqual([`${BASE}/interactions`]);
    expect(inputBlocks(calls)[1], "VIDEO_INLINE_BLOCK").toEqual({
      type: "video",
      mime_type: "video/webm",
      data: Buffer.from(video.data).toString("base64"),
    });
  });

  test("a large clip is uploaded, sent by URI, and deleted after the call", async () => {
    const calls = install(files({ states: ["PROCESSING", "ACTIVE"] }));
    jest.useFakeTimers({ now: new Date("2026-07-12T12:00:00Z") });
    try {
      const pending = geminiProvider.generate(
        NB3,
        { prompt: "a poster of this", references: [clip(INLINE_VIDEO_MAX_BYTES + 1, "video/mp4")] },
        "k",
      );
      // Drain the in-memory responses without advancing the provider clock.
      await checkpoint();
      expect(jest.getTimerCount()).toBe(1);
      jest.advanceTimersByTime(1_999);
      await checkpoint();
      expect(requests(calls)).toEqual(start);
      jest.advanceTimersByTime(1);
      await checkpoint();
      expect(requests(calls)[2]).toBe(`GET ${file(1)}`);
      await pending;
    } finally {
      jest.useRealTimers();
    }
    expect(inputBlocks(calls)[1], "VIDEO_UPLOADED_BLOCK").toEqual({
      type: "video",
      mime_type: "video/mp4",
      uri: `${BASE}/files/harbour1`,
    });
    expect(requests(calls), "VIDEO_DELETED_AFTER_CALL").toEqual([
      ...start,
      `GET ${file(1)}`,
      `POST ${interaction}`,
      `DELETE ${file(1)}`,
    ]);
  });

  test("clips share one inline budget: the one past it is uploaded", async () => {
    const calls = install(files());
    const first = clip(32);
    first.data[0] = 123;
    await geminiProvider.generate(
      NB3,
      {
        prompt: "a poster of these",
        references: [first, clip(INLINE_VIDEO_MAX_BYTES - first.data.length + 1)],
      },
      "k",
    );
    const input = inputBlocks(calls);
    expect(Buffer.from(input[1].data, "base64").equals(first.data), "VIDEO_INLINE_FIRST").toBe(
      true,
    );
    expect(input[2], "VIDEO_UPLOADED_PAST_BUDGET").toEqual({
      type: "video",
      mime_type: "video/webm",
      uri: `${BASE}/files/harbour1`,
    });
    expect(requests(calls)).toEqual(immediateUpload);
  });

  test("the images beside a clip count against the same budget", async () => {
    const calls = install(files());
    const image = { data: png(16, 16), mime: "image/png" };
    await geminiProvider.generate(
      NB3,
      {
        prompt: "a poster of these",
        references: [image, clip(INLINE_VIDEO_MAX_BYTES - image.data.length + 1)],
      },
      "k",
    );
    expect(inputBlocks(calls)[2], "VIDEO_UPLOADED_BESIDE_IMAGE").toEqual({
      type: "video",
      mime_type: "video/webm",
      uri: `${BASE}/files/harbour1`,
    });
    expect(requests(calls)).toEqual(immediateUpload);
  });

  test("a clip Google did not delete is named in the note", async () => {
    const calls = install(files({ deleteStatus: 500 }));
    const result = await geminiProvider.generate(
      NB3,
      { prompt: "a poster of this", references: [clip(INLINE_VIDEO_MAX_BYTES + 1)] },
      "k",
    );
    expect(requests(calls), "VIDEO_RETAINED_DELETE_ONCE").toEqual(immediateUpload);
    expect(result.note, "VIDEO_RETAINED_NAMED").toMatch(
      /files\/harbour1 was not deleted \(500\).*48 hours/,
    );
  });

  test("a clip exactly at the inline limit never opens an upload", async () => {
    const calls = install(files());
    const video = clip(12 * 1024 * 1024);
    video.data[video.data.length - 1] = 123;
    await geminiProvider.generate(NB3, { prompt: "Ithaca", references: [video] }, "k");
    expect(requests(calls), "VIDEO_EXACT_INLINE_LIMIT").toEqual([`POST ${interaction}`]);
    const block = inputBlocks(calls)[1];
    expect(Buffer.from(block.data, "base64").equals(video.data), "VIDEO_INLINE_BYTES").toBe(true);
  });

  test("distinct uploads keep their URI and MIME pairing and are both released", async () => {
    const calls = install(files());
    const size = INLINE_VIDEO_MAX_BYTES + 1;
    await geminiProvider.generate(
      NB3,
      { prompt: "Ithaca", references: [clip(size), clip(size, "video/mp4"), clip(8)] },
      "k",
    );
    expect(inputBlocks(calls), "VIDEO_INPUT_ORDER").toEqual([
      { type: "text", text: "Ithaca" },
      { type: "video", mime_type: "video/webm", uri: file(1) },
      { type: "video", mime_type: "video/mp4", uri: file(2) },
      { type: "video", mime_type: "video/webm", data: Buffer.alloc(8).toString("base64") },
    ]);
    expect(requests(calls).slice(0, 5)).toEqual([
      ...start,
      `POST ${UPLOAD}`,
      `POST ${session(2)}`,
      `POST ${interaction}`,
    ]);
    expect(requests(calls).slice(5).sort(), "VIDEO_ALL_RELEASED").toEqual([
      `DELETE ${file(1)}`,
      `DELETE ${file(2)}`,
    ]);
  });

  test("a failed second upload releases the first without generating", async () => {
    const calls = install(files({ failUpload: 2 }));
    const video = clip(INLINE_VIDEO_MAX_BYTES + 1);
    await expect(
      geminiProvider.generate(NB3, { prompt: "Ithaca", references: [video, video] }, "k"),
      "VIDEO_SECOND_UPLOAD_FAILURE",
    ).rejects.toThrow(/upload failed \(503\)/);
    expect(requests(calls), "VIDEO_FIRST_RELEASED").toEqual([
      ...start,
      `POST ${UPLOAD}`,
      `POST ${session(2)}`,
      `DELETE ${file(1)}`,
    ]);
  });

  test("a refused interaction releases the clip and preserves the provider error", async () => {
    const calls = install(files({ interactionStatus: 400 }));
    await expect(
      geminiProvider.generate(
        NB3,
        { prompt: "Ithaca", references: [clip(INLINE_VIDEO_MAX_BYTES + 1)] },
        "k",
      ),
      "VIDEO_INTERACTION_FAILURE",
    ).rejects.toMatchObject({
      message: "Gemini: fixture failure",
      opts: { status: 400, retryable: false },
    });
    expect(requests(calls), "VIDEO_INTERACTION_CLEANUP").toEqual(immediateUpload);
  });

  test("an HTTP failure names every retained clip and preserves status and retry advice", async () => {
    const calls = install(files({ interactionStatus: 503, deleteStatus: 500 }));
    const video = clip(INLINE_VIDEO_MAX_BYTES + 1);
    await expect(
      geminiProvider.generate(NB3, { prompt: "Ithaca", references: [video, video] }, "k"),
    ).rejects.toMatchObject({
      message:
        "Gemini: fixture failure — the uploaded clip files/harbour1 was not deleted (500); Google deletes it after 48 hours — the uploaded clip files/harbour2 was not deleted (500); Google deletes it after 48 hours",
      opts: { status: 503, retryable: true },
    });
    expect(requests(calls).filter((call) => call.startsWith("DELETE"))).toEqual([
      `DELETE ${file(1)}`,
      `DELETE ${file(2)}`,
    ]);
  });

  for (const [label, opts, message] of [
    ["a thrown interaction", { interactionThrows: true }, "interaction offline"],
    ["an HTTP 200 refusal", { noImage: true }, "Gemini returned no image (status: failed)"],
  ] as const) {
    test(`${label} names the retained clip when deletion throws`, async () => {
      const calls = install(files({ ...opts, deleteThrows: true }));
      await expect(
        geminiProvider.generate(
          NB3,
          { prompt: "Ithaca", references: [clip(INLINE_VIDEO_MAX_BYTES + 1)] },
          "k",
        ),
      ).rejects.toMatchObject({
        message: `${message} — the uploaded clip files/harbour1 was not deleted; Google deletes it after 48 hours`,
      });
      expect(requests(calls)).toEqual(immediateUpload);
    });
  }

  test("a clip on Pro, with SVG or with a mask, and on OpenAI, is refused before any request", async () => {
    const base = { data: png(512, 512), mime: "image/png" };
    const layer = { data: rgbaMask(512, 512, (x, y) => x === 0 && y === 0), mime: "image/png" };
    const cases: [string, ImageRequest, RegExp][] = [
      [
        NB3,
        { prompt: "x", references: [base, clip(8)], mask: layer },
        /takes no mask, markup, SVG or upscale/,
      ],
      [
        NB3,
        { prompt: "x", references: [base, clip(8)], markup: layer },
        /takes no mask, markup, SVG or upscale/,
      ],
      [
        NB3,
        { prompt: "x", references: [clip(8)], upscale: true },
        /takes no mask, markup, SVG or upscale/,
      ],
      ["gemini-3-pro-image", { prompt: "x", references: [clip(8)] }, /takes no video reference/],
      [
        NB3,
        { prompt: "x", references: [clip(8)], format: "svg" },
        /takes no mask, markup, SVG or upscale/,
      ],
    ];
    for (const [model, req, why] of cases) {
      const calls = install(files());
      await expect(
        geminiProvider.generate(model, req, "k"),
        `VIDEO_REFUSED_${model}`,
      ).rejects.toThrow(why);
      expect(calls).toHaveLength(0);
    }
    const calls = install(files());
    await expect(
      openaiProvider.generate(
        "gpt-image-2.6-sunburst",
        { prompt: "x", references: [clip(8)] },
        "k",
      ),
    ).rejects.toThrow(/takes no video reference/);
    expect(calls, "VIDEO_OPENAI_NO_REQUEST").toHaveLength(0);
  });
});

describe("routing a video reference (#5790)", () => {
  const ALL = availableModels(configSchema.parse({}), {
    OPENAI_API_KEY: "x",
    GEMINI_API_KEY: "y",
  } as NodeJS.ProcessEnv);
  const reason = (d: ReturnType<typeof route>) => {
    expect(d.kind).toBe("impossible");
    return (d as { reason: string }).reason;
  };

  test("a clip goes to Nano Banana 3 and is refused on models without video", () => {
    const d = route({ request: { prompt: "x", references: [clip(8)] }, available: ALL });
    expect(d.kind).toBe("resolved");
    expect((d as { model: { id: string } }).model.id, "ROUTE_VIDEO_NB3").toBe(
      "gemini-nano-banana-3",
    );
    for (const pinned of ["gpt-image-2.6-sunburst", "gemini-3-pro-image"]) {
      expect(
        reason(
          route({
            request: { prompt: "x", references: [clip(8)] },
            available: ALL,
            pinnedModel: pinned,
          }),
        ),
        `ROUTE_VIDEO_REFUSED_${pinned}`,
      ).toContain(`${pinned} does not`);
    }
    expect(
      reason(
        route({
          request: {
            prompt: "x",
            references: [clip(8)],
            mask: { data: rgbaMask(16, 16, () => true), mime: "image/png" },
          },
          available: ALL,
        }),
      ),
    ).toContain("takes no mask, markup or SVG");
  });
});
