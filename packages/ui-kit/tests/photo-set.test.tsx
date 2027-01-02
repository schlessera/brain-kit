/**
 * The wording of a photo set (#6583, approved on #6580 §7), and the picture
 * `AttachmentRow` draws for a sent set. The components' own behaviour is
 * proven in a browser: `tests/visual/photo-*.visual.tsx` and the stories.
 */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { AttachmentRow } from "../src/conversation/AttachmentRow.js";
import {
  failureNotice,
  lostNote,
  photoCount,
  statusLine,
  type PhotoFailure,
  type PhotoFailureReason,
} from "../src/photos/photo-set.js";

const failed = (reason: PhotoFailureReason, ...numbers: number[]): PhotoFailure[] =>
  numbers.map((number) => ({ number, reason }));

describe("the status line", () => {
  test("says what every state approved, and `all stored` only for `stored`", () => {
    expect([
      statusLine(0, { state: "stored" }).text,
      statusLine(1, { state: "stored" }).text,
      statusLine(12, { state: "stored" }).text,
      statusLine(12, { state: "uploading", photos: 3 }).text,
      statusLine(17, { state: "offline", photos: 5 }).text,
      statusLine(17, { state: "checking", photos: 1 }).text,
      statusLine(17, { state: "not-uploaded", photos: 1 }).text,
      statusLine(31, { state: "not-stored", photos: 1 }).text,
      // A caller that does not know yet makes no claim.
      statusLine(12, undefined).text,
    ]).toEqual([
      "No photos yet",
      "1 photo · all stored",
      "12 photos · all stored",
      "12 photos · 3 uploading",
      "17 photos · 5 waiting for connection",
      "17 photos · checking 1",
      "17 photos · 1 not uploaded",
      "31 photos · 1 not stored",
      "12 photos",
    ]);
  });
});

describe("one notice for the failed photos", () => {
  test("a single failure says its number and offers Retry only where it can help", () => {
    const notice = (reason: PhotoFailureReason, number: number) => {
      const { text, retry } = failureNotice(failed(reason, number))!;
      return [text, Boolean(retry)];
    };
    expect(notice("not-uploaded", 9)).toEqual(["Photo 9 didn't upload.", true]);
    expect(notice("host-full", 31)).toEqual([
      "Photo 31 wasn't stored. This host's attachment space is full.",
      true,
    ]);
    expect(notice("not-stored", 9)).toEqual(["Photo 9 wasn't stored.", false]);
    expect(notice("not-processed", 9)).toEqual(["Photo 9 didn't work. Take it again.", false]);
  });

  test("several failures share one notice, with Retry if one of them can be sent again", () => {
    expect(failureNotice([])).toBeNull();
    expect(failureNotice(failed("not-uploaded", 9, 11, 12))).toMatchObject({
      text: "3 photos didn't upload.",
      retry: true,
    });
    expect(failureNotice([...failed("not-stored", 9), ...failed("not-uploaded", 11)])!.retry).toBe(
      true,
    );
    expect(failureNotice(failed("not-stored", 9, 11))!.retry).toBe(false);
  });

  test("several photos the host refused were not stored, as the status line says", () => {
    expect(failureNotice(failed("not-stored", 9, 11))).toMatchObject({
      text: "2 photos weren't stored.",
      retry: false,
    });
    expect(
      failureNotice([...failed("not-stored", 9), ...failed("host-full", 11, 12)]),
    ).toMatchObject({ text: "3 photos weren't stored.", retry: true });
    // One notice for different failures keeps the approved words.
    expect(failureNotice([...failed("not-stored", 9), ...failed("not-uploaded", 11)])!.text).toBe(
      "2 photos didn't upload.",
    );
  });

  test("several photos that did not work ask to be taken again, without Retry", () => {
    const notice = failureNotice(failed("not-processed", 9, 11))!;
    expect(notice.text).toBe("2 photos didn't work. Take them again.");
    expect(notice.retry).toBeFalsy();
    // One that can be sent again keeps the notice about the upload, and Retry.
    expect(
      failureNotice([...failed("not-processed", 9), ...failed("not-uploaded", 11)]),
    ).toMatchObject({ text: "2 photos didn't upload.", retry: true });
  });
});

test("the note about lost photos names one, a range, or each of them", () => {
  expect(lostNote([13])).toBe(
    "The page closed before photo 13 was stored. Take it again if you need it.",
  );
  expect(lostNote([15, 13, 14])).toBe(
    "The page closed before photos 13 to 15 were stored. Take them again if you need them.",
  );
  expect(lostNote([13, 15, 18])).toBe(
    "The page closed before photos 13, 15 and 18 were stored. Take them again if you need them.",
  );
});

test("one photo is singular", () => {
  expect([photoCount(1), photoCount(2)]).toEqual(["1 photo", "2 photos"]);
});

describe("AttachmentRow with a picture", () => {
  const row = (preview?: { src?: string; stack?: boolean }) =>
    renderToStaticMarkup(
      <AttachmentRow
        kind="image"
        label="29 photos"
        meta="14.2 MB"
        preview={preview}
        onClick={() => {}}
      />,
    );

  test("draws it in place of the placeholder, with edges for a set, and is read as a list", () => {
    const set = row({ src: "/harbour.jpg", stack: true });
    expect(set).toContain('src="/harbour.jpg"');
    expect(set).toContain("data-stack");
    expect(set).toContain('aria-label="29 photos, 14.2 MB"');
    expect(row({ src: "/harbour.jpg" })).not.toContain("data-stack");
  });

  test("keeps the kind's placeholder when the picture is gone", () => {
    const gone = row({ stack: true });
    expect(gone).not.toContain("<img");
    expect(gone).toContain("bk-preview-thumb-none");
  });

  test("a row without its own state draws what it is given, and one that loads or failed no picture", () => {
    const state = (state: "loading" | "ready" | "failed") =>
      renderToStaticMarkup(
        <AttachmentRow kind="image" label="raft.jpg" preview={{ src: "/raft.jpg", state }} />,
      );
    expect(state("ready")).toContain('src="/raft.jpg"');
    expect(state("loading")).not.toContain("<img");
    expect(state("loading")).toContain("bk-preview-thumb-ring");
    expect(state("failed")).not.toContain("<img");
    expect(state("failed")).not.toContain("bk-preview-thumb-ring");
  });

  test("a row without a preview has neither a picture nor a name of its own", () => {
    const plain = row();
    expect(plain).not.toContain("bk-preview-thumb");
    expect(plain).not.toContain("aria-label");
  });
});
