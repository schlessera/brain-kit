/** A photo set as the host describes it, and the parts of an app's root that a set uses. */
import type { AttachmentFile, PhotoSetSummary } from "@schlessera/brain-ui-sdk/protocol";
import type { BrainUiServices } from "../../src/root.js";

export const SET_ID = "0b1c2d3e-4f50-4617-8899-aabbccddeeff";
/** A digest that differs with `seed`. */
export const digest = (seed: number) => seed.toString(16).padStart(64, "0");

export function photoSet(
  count: number,
  summary: Partial<PhotoSetSummary> = {},
  version = 1,
): AttachmentFile {
  return {
    fileId: SET_ID,
    name: "photos",
    path: `.brain-ui/attachments/${SET_ID}`,
    mediaType: "application/x-photo-set",
    bytes: 1_000,
    sha256: digest(version),
    kind: "photo-set",
    reader: "none",
    photoSet: { state: "finished", count, bytes: 1_000, lastNumber: count, ...summary },
  };
}

export const rootWith = (request: (url: string, init?: RequestInit) => Promise<Response>) =>
  ({
    apiBase: () => "/api",
    request,
    stores: { drafts: { subscribe: () => () => {}, getState: () => ({ drafts: {}, sends: {} }) } },
  }) as unknown as BrainUiServices;
