/**
 * The checks and prices behind `brain image upscale` (#5785).
 */
import { describe, expect, test } from "bun:test";

import { estimateUpscaleCost, upscaleOutputName, upscaleProblem } from "../src/upscale";
import { jpeg, png, webp } from "./image-bytes";

const input = (data: Uint8Array, label = "photos/ithaca.png") => ({
  data,
  mime: "image/png",
  label,
});

describe("upscaleProblem reads the guide's rules from the header (#5785)", () => {
  test("a 1K image goes to 2K or 4K, and a 2K-tier image to 8K", () => {
    for (const tier of ["2K", "4K"] as const) {
      expect(upscaleProblem(input(png(1024, 1024)), tier), `UPSCALE_OK_${tier}`).toBeNull();
    }
    expect(upscaleProblem(input(png(2048, 2048)), "8K"), "UPSCALE_OK_8K").toBeNull();
    // A long side of 4,096 is 2K-tier however few pixels it has.
    expect(upscaleProblem(input(png(4096, 600)), "8K")).toBeNull();
    // A tiny input is fine below 8K.
    expect(upscaleProblem(input(png(16, 16)), "4K")).toBeNull();
    for (const [w, h] of [
      [16_384, 2048],
      [2048, 16_384],
      [8192, 8192],
      [16_384, 4096],
      [4096, 16_384],
      [16, 128],
      [128, 16],
    ]) {
      expect(upscaleProblem(input(png(w, h)), "2K"), `${w}x${h}`).toBeNull();
    }
  });

  test("the long side qualifies exactly at the 8K pixel threshold", () => {
    // At 4096x512 both the area and 8:1 limits are exact. A 2048x1024
    // input has the same area but lacks the qualifying long side.
    for (const [w, h] of [
      [4096, 512],
      [512, 4096],
      [2048, 1025],
      [1025, 2048],
    ]) {
      expect(upscaleProblem(input(png(w, h)), "8K"), `${w}x${h}`).toBeNull();
    }
    for (const [w, h] of [
      [4095, 512],
      [512, 4095],
      [2048, 1024],
      [1024, 2048],
    ]) {
      expect(upscaleProblem(input(png(w, h)), "8K")).toContain(
        `photos/ithaca.png is ${w}x${h}, below the 2K tier`,
      );
    }
  });

  test("a single pixel past each limit reports the offending dimensions", () => {
    for (const [w, h, reason] of [
      [15, 120, "16 to 16,384"],
      [16385, 4096, "16 to 16,384"],
      [8193, 8192, "at most 8192x8192"],
      [129, 16, "ratios between 1:8 and 8:1"],
    ] as const) {
      for (const [width, height] of [
        [w, h],
        [h, w],
      ]) {
        expect(upscaleProblem({ data: webp(width, height), mime: "image/webp" }, "2K")).toContain(
          `the image is ${width}x${height}; upscale takes ${reason}`,
        );
      }
    }
  });

  const refused: [string, Uint8Array, "2K" | "4K" | "8K", RegExp][] = [
    [
      "a 1K input to 8K",
      png(1024, 1024),
      "8K",
      /below the 2K tier that 8K needs; upscale it to 2K first/,
    ],
    ["just under the 2K tier to 8K", png(1448, 1448), "8K", /below the 2K tier/],
    ["a 1:9 input", png(900, 100), "2K", /between 1:8 and 8:1/],
    ["a side under 16 px", png(15, 64), "2K", /16 to 16,384 px a side/],
    ["a side over 16,384 px", png(16_385, 2048), "2K", /16 to 16,384 px a side/],
    ["more than 8192x8192 in all", png(10_000, 8000), "2K", /at most 8192x8192/],
    ["an unreadable file", new Uint8Array([1, 2, 3]), "2K", /Cannot read the width and height/],
  ];
  for (const [label, data, tier, why] of refused) {
    test(`${label} is refused`, () => {
      expect(upscaleProblem(input(data), tier), `UPSCALE_REFUSED_${label}`).toMatch(why);
    });
  }

  test("a rotated JPEG is measured as displayed", () => {
    const photo = (w: number, h: number, orientation: number) => ({
      data: jpeg(w, h, orientation),
      mime: "image/jpeg",
      label: "photos/ithaca.jpg",
    });
    expect(upscaleProblem(photo(600, 4096, 6), "8K")).toBeNull();
    // Eligibility is symmetric. The diagnostic exposes the displayed axes.
    for (const orientation of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const shown = orientation < 5 ? "512x1024" : "1024x512";
      expect(upscaleProblem(photo(512, 1024, orientation), "8K"), String(orientation)).toContain(
        `photos/ithaca.jpg is ${shown}, below the 2K tier`,
      );
    }
  });
});

describe("upscale pricing and names (#5785)", () => {
  test("the dry-run price is the token table at the tier asked for", () => {
    // 1,120 input tokens at $1.50/M plus the tier's image tokens at $30/M.
    expect(estimateUpscaleCost(1, "2K"), "UPSCALE_PRICE").toBeCloseTo(0.05208, 10);
    expect(estimateUpscaleCost(1, "4K")).toBeCloseTo(0.11508, 10);
    expect(estimateUpscaleCost(3, "8K")).toBeCloseTo(1.02564, 10);
    expect(estimateUpscaleCost(14, "4K")).toBeCloseTo(1.61112, 10);
  });

  test("an upscale is named after its image and tier, as a PNG", () => {
    expect(upscaleOutputName("photos.v2/ithaca", "2K")).toBe("photos.v2/ithaca-2k.png");
    expect(upscaleOutputName("photos.v2\\ithaca", "4K")).toBe("photos.v2\\ithaca-4k.png");
    expect(upscaleOutputName("photos/ithaca.jpg", "4K")).toBe("photos/ithaca-4k.png");
    expect(upscaleOutputName("assets/images/loom.v2.png", "8K")).toBe(
      "assets/images/loom.v2-8k.png",
    );
  });
});
