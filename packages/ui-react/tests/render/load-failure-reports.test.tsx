// Five ui-react loads report why they failed (#5464): an image original's
// frame, a track card, an SVG file's source, a chat's profile facts and the
// persona settings. Each still draws what it drew before. The root's
// connection store hears one code per cause, once per object and cause until
// that object loads, and nothing from a view that is gone. Mounted in
// happy-dom against the real root, with only its request injected.
import { registerLoadReportsDom, unregisterLoadReportsDom } from "./load-failure-reports-dom.js";

registerLoadReportsDom();

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import type { AttachmentFile, FileContentResponse, LivePersona, LivePersonaStatus, LivePersonaSummary, SessionWorkerProfile } from "@schlessera/brain-ui-sdk/protocol";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { disposeFrames, ensureFrame, frameOf } from "../../src/lib/image-frames.js";
import { loadReports } from "../../src/lib/load-failures.js";
import { TrackBlockCard } from "../../src/components/chat/tool-cards/track-block.js";
import { SvgSource } from "../../src/components/files/svg-source.js";
import { useSessionProfile } from "../../src/hooks/use-session-profile.js";
import { PersonaSettings } from "../../src/components/settings/persona-settings.js";
import { trackView } from "../track-fixtures.js";

/** Answers every request the root sends; each test routes it by URL and method. */
type Route = (url: string, method: string) => Response | Promise<Response>;
/** One answer, now or once a test hands it over. */
type Reply = () => Response | Promise<Response>;
const nothing: Route = () => new Response("{}", { status: 404 });
let route: Route = nothing;
const requested: string[] = [];
const roots: BrainUiRoot[] = [];

afterEach(async () => {
  await act(async () => {
    cleanup();
    for (const root of roots.splice(0)) root.dispose();
  });
  route = nothing;
  requested.length = 0;
});
afterAll(unregisterLoadReportsDom);

/** Every report the root's connection store takes, in order: each `reportError` sets a new `lastError`, so a repeat is a change of its own. */
function reportsOf(root: BrainUiRoot) {
  const seen: { code: string; message: string }[] = [];
  root.stores.connection.subscribe((state, prev) => {
    if (state.lastError && state.lastError !== prev.lastError) seen.push({ code: state.lastError.code, message: state.lastError.message });
  });
  return seen;
}

function fixture() {
  const root = createBrainUiRoot({ storage: null, request: async (url, init) => {
    const method = init?.method ?? "GET";
    requested.push(`${method} ${url}`);
    return route(String(url), method);
  } });
  roots.push(root);
  return { root, reports: reportsOf(root) };
}

/** A connection store whose `reportError` throws; it records each code it was asked to report. */
function throwingReports(root: BrainUiRoot) {
  const tried: string[] = [];
  root.stores.connection.setState({ reportError: (code) => { tried.push(code); throw new Error("The herald has lost his voice."); } });
  return tried;
}

/** Lets every pending answer, body read and state update land. */
const flush = () => act(async () => { for (let i = 0; i < 12; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });

/** An answer the test hands over when it chooses: the load waits on it until then. */
function held() {
  let settle: (response: Response) => void = () => {};
  const reply = new Promise<Response>((resolve) => { settle = resolve; });
  return { reply: () => reply, settle: async (response: Response) => { await act(async () => settle(response)); await flush(); } };
}

interface Cause { label: string; reply: () => Response; kind: string; words: string }
const silent: Cause = { label: "no answer at all", reply: () => { throw new TypeError("The ship is lost at sea."); }, kind: "UNREACHABLE", words: "a request got no answer" };
const missing: Cause = { label: "a 404", reply: () => Response.json({ error: "not_found" }, { status: 404 }), kind: "NOT_FOUND", words: "a request was answered as not found (HTTP 404)" };
const refused: Cause = { label: "a 403", reply: () => Response.json({ error: "forbidden" }, { status: 403 }), kind: "REFUSED", words: "a request was refused (HTTP 403)" };
const broken: Cause = { label: "an unreadable 502 from a proxy", reply: () => new Response("<html>", { status: 502 }), kind: "SERVER_ERROR", words: "a request was answered with an error (HTTP 502)" };
const garbled: Cause = { label: "a 200 that is not JSON", reply: () => new Response("<html>", { status: 200 }), kind: "UNREADABLE", words: "an answer could not be read" };
const torn: Cause = {
  label: "a 200 whose body breaks off",
  reply: () => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError("The scroll is torn.")); } })),
  kind: "UNREADABLE", words: "an answer could not be read",
};
const reported = (prefix: string, subject: string, cause: Cause) => ({ code: `${prefix}_${cause.kind}`, message: `${subject} could not be loaded: ${cause.words}.` });

describe("an image original's frame (ensureFrame)", () => {
  const ORIGINAL: AttachmentFile = {
    fileId: "raft-plan", name: "raft-plan.gif", path: ".brain-ui/attachments/raft-plan/raft-plan.gif",
    mediaType: "image/gif", bytes: 6, sha256: "a".repeat(64), kind: "image", reader: "image",
  };
  const gif = () => new Response(new Blob([new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])], { type: "image/gif" }));
  const report = (cause: Cause) => reported("IMAGE_FRAME", "An image original", cause);
  const only = (reply: Reply): Route => (url) => url.endsWith(`/attachments/${ORIGINAL.fileId}`) ? reply() : nothing(url, "GET");
  /** Asks for the frame, as the composer does for a draft's image original, and returns the state it settled in. */
  async function frame(root: BrainUiRoot) {
    ensureFrame(root, ORIGINAL);
    await flush();
    return frameOf(root, ORIGINAL.fileId)?.state;
  }

  for (const cause of [silent, missing, refused, broken, torn]) {
    test(`${cause.label} leaves the frame failed, as before, and reports IMAGE_FRAME_${cause.kind}`, async () => {
      const { root, reports } = fixture();
      route = only(cause.reply);
      expect(await frame(root), "IMAGE_FRAME_DRAWS_AS_BEFORE").toBe("failed");
      expect(reports, "IMAGE_FRAME_REPORTS_ITS_KIND").toEqual([report(cause)]);
    });
  }

  test("bytes read that no frame can be made from report a kind of their own", async () => {
    const { root, reports } = fixture();
    route = only(gif);
    // The GIF path reads its bytes through a FileReader; this one fails, as a reader can.
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "FileReader")!;
    class CrackedReader {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      error = new Error("The wax tablet cracked.");
      readAsDataURL() { setTimeout(() => this.onerror?.(), 0); }
    }
    Object.defineProperty(globalThis, "FileReader", { ...descriptor, value: CrackedReader });
    try {
      expect(await frame(root), "IMAGE_FRAME_UNMADE_DRAWS_FAILED").toBe("failed");
    } finally { Object.defineProperty(globalThis, "FileReader", descriptor); }
    expect(reports, "IMAGE_FRAME_NOT_MADE_REPORTS").toEqual([{ code: "IMAGE_FRAME_NOT_MADE", message: "No frame could be made from an image original." }]);
  });

  test("a 404 and no answer, both drawn as failed, report different codes", async () => {
    const { root, reports } = fixture();
    route = only(missing.reply);
    const first = await frame(root);
    route = only(silent.reply);
    expect([first, await frame(root)], "both draw as failed").toEqual(["failed", "failed"]);
    expect(reports, "IMAGE_FRAME_CAUSES_REPORT_APART").toEqual([report(missing), report(silent)]);
  });

  test("a repeated failure of one original and kind reports once; another original reports its own", async () => {
    const { root, reports } = fixture();
    route = (url) => url.includes("/attachments/") ? broken.reply() : nothing(url, "GET");
    await frame(root);
    expect(await frame(root), "the second ask failed too").toBe("failed");
    ensureFrame(root, { ...ORIGINAL, fileId: "sail-plan", name: "sail-plan.gif", path: ".brain-ui/attachments/sail-plan/sail-plan.gif" });
    await flush();
    expect(requested.filter((u) => u.includes("/attachments/")).length, "each ask was sent").toBe(3);
    expect(reports, "IMAGE_FRAME_ONCE_PER_ORIGINAL_AND_KIND").toEqual([report(broken), report(broken)]);
  });

  test("a frame that settles lets the original report again", async () => {
    const { root, reports } = fixture();
    route = only(missing.reply);
    await frame(root);
    route = only(gif);
    expect(await frame(root), "the original was read back").toBe("ready");
    // Only a failed frame is asked for again: the page lets the settled one go first.
    disposeFrames(root);
    route = only(missing.reply);
    expect(await frame(root), "the next read failed").toBe("failed");
    expect(reports, "IMAGE_FRAME_SETTLED_LETS_IT_REPORT_AGAIN").toEqual([report(missing), report(missing)]);
  });

  test("an answer that arrives after the frames were let go reports nothing and clears nothing", async () => {
    const { root, reports } = fixture();
    const late = held();
    route = only(late.reply);
    ensureFrame(root, ORIGINAL);
    disposeFrames(root);
    await late.settle(missing.reply());
    expect(reports, "IMAGE_FRAME_GONE_REPORTS_NOTHING").toEqual([]);
    route = only(missing.reply);
    await frame(root);
    expect(reports, "the kept frame's failure reports").toEqual([report(missing)]);
    // A frame read back after it was let go lets nothing report again.
    const served = held();
    route = only(served.reply);
    ensureFrame(root, ORIGINAL);
    disposeFrames(root);
    await served.settle(gif());
    route = only(missing.reply);
    expect(await frame(root), "the next read failed").toBe("failed");
    expect(reports, "IMAGE_FRAME_GONE_CLEARS_NOTHING").toEqual([report(missing)]);
  });

  // A load runs on after the call that started it, with nothing to await: a throw that escaped a report
  // would fail these tests through the runner's unhandled-rejection check. `loadReports`'s own test,
  // at the end, proves the guard by name.
  test("a report that throws leaves the frame as it is", async () => {
    const { root } = fixture();
    const tried = throwingReports(root);
    route = only(missing.reply);
    expect(await frame(root), "IMAGE_FRAME_THROWING_REPORT_KEEPS_STATE").toBe("failed");
    expect(tried, "IMAGE_FRAME_REPORT_WAS_TRIED").toEqual(["IMAGE_FRAME_NOT_FOUND"]);
    route = only(gif);
    expect(await frame(root), "IMAGE_FRAME_STILL_LOADS").toBe("ready");
  });
});

describe("a track card (loadTrackDisplay, TrackBlockCard)", () => {
  const PATH = trackView().file.path;
  const OTHER = ".brain-ui/inbox/00000000-0000-0000-0000-000000000001/aeaea-shore.geojson";
  const report = (cause: Cause) => reported("TRACK", "The track", cause);
  const UNLOADED = "The original track could not be loaded.";
  /** The track route answers `reply`; any background request finds nothing, so a loaded card draws the track alone. */
  const only = (reply: Reply): Route => (url) => url.includes("/tracks?path=") ? reply() : nothing(url, "GET");
  const loads = () => Response.json(trackView());

  /** Track cards side by side in one root, each in a box named by its key. */
  function cards(list: readonly (readonly [string, string])[]) {
    const { root, reports } = fixture();
    const drawn = (keys: readonly string[]) => (
      <BrainUiProvider root={root}>
        {list.filter(([key]) => keys.includes(key)).map(([key, path]) => (
          <div key={key} data-card={key}><TrackBlockCard block={{ kind: "track", source: { path } }} /></div>
        ))}
      </BrainUiProvider>
    );
    const view = render(drawn([]));
    /** Draw only these cards: a card left out unmounts, a card put back mounts and loads again. */
    const show = async (keys: readonly string[]) => { await act(async () => view.rerender(drawn(keys))); await flush(); };
    /** What the card says while it has no track: its error, or its loading line. */
    const status = (key: string) => view.container.querySelector(`[data-card='${key}'] [role='status']`)?.firstChild?.textContent ?? null;
    return { root, reports, show, status };
  }

  for (const [cause, says] of [[silent, "The ship is lost at sea."], [missing, UNLOADED], [refused, UNLOADED], [broken, UNLOADED]] as const) {
    test(`${cause.label} draws "${says}" and reports TRACK_${cause.kind}`, async () => {
      const deck = cards([["track", PATH]]);
      route = only(cause.reply);
      await deck.show(["track"]);
      expect(deck.status("track"), "TRACK_DRAWS_ITS_WORDS").toBe(says);
      expect(deck.reports, "TRACK_REPORTS_ITS_KIND").toEqual([report(cause)]);
    });
  }

  test("an answer that is not JSON draws what its parser said, as before, and reports TRACK_UNREADABLE", async () => {
    const parser = await garbled.reply().json().then(() => "", (error: Error) => error.message);
    const deck = cards([["track", PATH]]);
    route = only(garbled.reply);
    await deck.show(["track"]);
    expect(deck.status("track"), "TRACK_UNREADABLE_DRAWS_AS_BEFORE").toBe(parser);
    expect(deck.reports, "TRACK_UNREADABLE_REPORTS").toEqual([report(garbled)]);
  });

  test("a track the host will not give says it could not be loaded, and guesses no cause", async () => {
    const deck = cards([["track", PATH]]);
    route = only(() => Response.json({ error: "track_unavailable" }, { status: 422 }));
    await deck.show(["track"]);
    expect(deck.status("track"), "TRACK_WORDS_GUESS_NO_CAUSE").toBe(UNLOADED);
    expect(deck.status("track"), "TRACK_WORDS_NAME_NO_EXPIRY").not.toContain("expired");
  });

  test("a 404 and a 502, both drawn with the same words, report different codes", async () => {
    const deck = cards([["first", PATH], ["second", PATH]]);
    route = only(missing.reply);
    await deck.show(["first"]);
    route = only(broken.reply);
    await deck.show(["first", "second"]);
    expect([deck.status("first"), deck.status("second")], "both draw the same words").toEqual([UNLOADED, UNLOADED]);
    expect(deck.reports, "TRACK_CAUSES_REPORT_APART").toEqual([report(missing), report(broken)]);
  });

  test("a repeated failure of one track and kind reports once; another track reports its own", async () => {
    const deck = cards([["first", PATH], ["second", PATH], ["other", OTHER]]);
    route = only(refused.reply);
    await deck.show(["first"]);
    await deck.show(["first", "second"]);
    await deck.show(["first", "second", "other"]);
    expect(requested.filter((u) => u.includes("/tracks?path=")).length, "each card asked").toBe(3);
    expect(deck.reports, "TRACK_ONCE_PER_TRACK_AND_KIND").toEqual([report(refused), report(refused)]);
  });

  test("a track that loads lets it report again", async () => {
    const deck = cards([["first", PATH], ["second", PATH], ["third", PATH]]);
    route = only(missing.reply);
    await deck.show(["first"]);
    route = only(loads);
    await deck.show(["second"]);
    expect(deck.status("second"), "the second card drew the track").toBeNull();
    route = only(missing.reply);
    await deck.show(["third"]);
    expect(deck.status("third"), "the third card failed").toBe(UNLOADED);
    expect(deck.reports, "TRACK_LOAD_LETS_IT_REPORT_AGAIN").toEqual([report(missing), report(missing)]);
  });

  test("an answer that arrives after its card is gone reports nothing and clears nothing", async () => {
    const deck = cards([["first", PATH], ["second", PATH]]);
    const late = held();
    route = only(late.reply);
    await deck.show(["first"]);
    await deck.show([]);
    await late.settle(missing.reply());
    expect(deck.reports, "TRACK_GONE_CARD_REPORTS_NOTHING").toEqual([]);
    route = only(missing.reply);
    await deck.show(["second"]);
    expect(deck.reports, "the shown card's failure reports").toEqual([report(missing)]);
    // A track that arrives after its card is gone lets nothing report again. This one is
    // too wide for a background map, so no later request of its own sees the card go.
    const served = held();
    route = only(served.reply);
    await deck.show(["first"]);
    await deck.show([]);
    await served.settle(Response.json(trackView([[0, 2], [6, 2]])));
    route = only(missing.reply);
    await deck.show(["second"]);
    expect(deck.status("second"), "the shown card failed again").toBe(UNLOADED);
    expect(deck.reports, "TRACK_GONE_CARD_CLEARS_NOTHING").toEqual([report(missing)]);
  });

  test("a report that throws leaves the card as it is", async () => {
    const deck = cards([["first", PATH], ["second", PATH]]);
    const tried = throwingReports(deck.root);
    route = only(missing.reply);
    await deck.show(["first"]);
    expect(deck.status("first"), "TRACK_THROWING_REPORT_KEEPS_STATE").toBe(UNLOADED);
    expect(tried, "TRACK_REPORT_WAS_TRIED").toEqual(["TRACK_NOT_FOUND"]);
    route = only(loads);
    await deck.show(["first", "second"]);
    expect(deck.status("second"), "TRACK_CARD_STILL_LOADS").toBeNull();
  });
});

describe("an SVG file's source (SvgSource)", () => {
  const PATH = "ithaca/loom-pattern.svg";
  const SOURCE = '<svg xmlns="http://www.w3.org/2000/svg"><title>Penelope\'s loom</title></svg>';
  const CONTENT: FileContentResponse = { path: PATH, kind: "binary", size: SOURCE.length, mtime: Date.UTC(2026, 6, 12), mime: "image/svg+xml" };
  const report = (cause: Cause) => reported("SVG_SOURCE", "The SVG source", cause);
  const FAILED = "Couldn't open this file.";
  const loads = () => new Response(SOURCE, { headers: { "Content-Type": "image/svg+xml" } });
  /** The file store's check of the raw route: the file is still there unless a test says otherwise. */
  let present = () => new Response(null, { status: 200 });
  afterEach(() => { present = () => new Response(null, { status: 200 }); });
  /** The raw route answers `reply`; the file store's own reads and checks answer as a present file. */
  const only = (reply: Reply): Route => (url, method) => {
    if (url.includes("/files/content?") && url.endsWith("&raw=1")) return method === "HEAD" ? present() : reply();
    if (url.includes("/files/content?")) return Response.json(CONTENT);
    return nothing(url, method);
  };

  /** The file open in the file store, its source drawn by `SvgSource` under a key, so a new key mounts a new view. */
  async function viewer() {
    const { root, reports } = fixture();
    const raw = route;
    route = only(loads);
    await act(async () => root.stores.file.getState().openFile(PATH));
    route = raw;
    const content = root.stores.file.getState().currentContent!;
    const drawn = (key: number | null) => <BrainUiProvider root={root}>{key !== null && <SvgSource key={key} content={content} />}</BrainUiProvider>;
    const view = render(drawn(null));
    const show = async (key: number | null) => { await act(async () => view.rerender(drawn(key))); await flush(); };
    const retry = async () => {
      await act(async () => fireEvent.click(view.getByRole("button", { name: "Try again" })));
      await flush();
    };
    const state = () => view.container.querySelector("h3")?.textContent ?? (view.container.textContent?.includes("Penelope's loom") ? "source" : "loading");
    return { root, reports, show, retry, state };
  }

  for (const cause of [silent, missing, refused, broken, torn]) {
    test(`${cause.label} for a present file draws the failure, as before, and reports SVG_SOURCE_${cause.kind}`, async () => {
      const svg = await viewer();
      route = only(cause.reply);
      await svg.show(1);
      expect(svg.state(), "SVG_SOURCE_DRAWS_AS_BEFORE").toBe(FAILED);
      expect(svg.reports, "SVG_SOURCE_REPORTS_ITS_KIND").toEqual([report(cause)]);
    });
  }

  test("a file the store finds gone is the store's to draw: the source reports nothing", async () => {
    const svg = await viewer();
    present = () => new Response(null, { status: 404 });
    route = only(missing.reply);
    await svg.show(1);
    expect(svg.state(), "the source view keeps waiting").toBe("loading");
    expect(svg.reports, "SVG_SOURCE_STORE_FAILURE_NOT_REPORTED").toEqual([]);
  });

  test("a 404 and no answer, both drawn as the same failure, report different codes", async () => {
    const svg = await viewer();
    route = only(missing.reply);
    await svg.show(1);
    route = only(silent.reply);
    await svg.retry();
    expect(svg.state(), "both draw the same failure").toBe(FAILED);
    expect(svg.reports, "SVG_SOURCE_CAUSES_REPORT_APART").toEqual([report(missing), report(silent)]);
  });

  test("a repeated failure of one file and kind reports once", async () => {
    const svg = await viewer();
    route = only(broken.reply);
    await svg.show(1);
    await svg.retry();
    await svg.show(2);
    expect(requested.filter((u) => u.startsWith("GET") && u.endsWith("&raw=1")).length, "each view asked").toBe(3);
    expect(svg.reports, "SVG_SOURCE_ONCE_PER_FILE_AND_KIND").toEqual([report(broken)]);
  });

  test("a source that loads lets it report again", async () => {
    const svg = await viewer();
    route = only(missing.reply);
    await svg.show(1);
    route = only(loads);
    await svg.retry();
    expect(svg.state(), "the retry drew the source").toBe("source");
    route = only(missing.reply);
    await svg.show(2);
    expect(svg.state(), "the next view failed").toBe(FAILED);
    expect(svg.reports, "SVG_SOURCE_LOAD_LETS_IT_REPORT_AGAIN").toEqual([report(missing), report(missing)]);
  });

  test("an answer that arrives after its view is gone reports nothing and clears nothing", async () => {
    const svg = await viewer();
    const late = held();
    route = only(late.reply);
    await svg.show(1);
    await svg.show(null);
    await late.settle(missing.reply());
    expect(svg.reports, "SVG_SOURCE_GONE_VIEW_REPORTS_NOTHING").toEqual([]);
    route = only(missing.reply);
    await svg.show(2);
    expect(svg.reports, "the shown view's failure reports").toEqual([report(missing)]);
    const served = held();
    route = only(served.reply);
    await svg.show(3);
    await svg.show(null);
    await served.settle(loads());
    route = only(missing.reply);
    await svg.show(4);
    expect(svg.state(), "the shown view failed again").toBe(FAILED);
    expect(svg.reports, "SVG_SOURCE_GONE_VIEW_CLEARS_NOTHING").toEqual([report(missing)]);
  });

  test("a report that throws leaves the view as it is", async () => {
    const svg = await viewer();
    const tried = throwingReports(svg.root);
    route = only(missing.reply);
    await svg.show(1);
    expect(svg.state(), "SVG_SOURCE_THROWING_REPORT_KEEPS_STATE").toBe(FAILED);
    expect(tried, "SVG_SOURCE_REPORT_WAS_TRIED").toEqual(["SVG_SOURCE_NOT_FOUND"]);
    route = only(loads);
    await svg.retry();
    expect(svg.state(), "SVG_SOURCE_STILL_LOADS").toBe("source");
  });
});

describe("a chat's profile facts (useSessionProfile)", () => {
  const FACTS: SessionWorkerProfile = { preference: "governed", policyProfile: "governed", policyHash: null, origin: "interactive", limits: [] };
  const report = (cause: Cause) => reported("SESSION_PROFILE", "Profile facts", cause);
  const UNAVAILABLE = "Profile facts are unavailable.";
  const shapeless: Cause = { label: "a 200 that is no profile", reply: () => Response.json({ preference: "reckless" }), kind: "UNREADABLE", words: "an answer could not be read" };
  const loads = () => Response.json(FACTS);
  /** The profile route of `session` answers `reply`. */
  const only = (reply: Reply, session = "session-ithaca"): Route => (url, method) => url.endsWith(`/sessions/${session}/profile`) ? reply() : nothing(url, method);

  /** The hook as the composer runs it, online and supported, for one chat at a time. */
  async function hook() {
    const { root, reports } = fixture();
    const wrapper = ({ children }: { children: ReactNode }) => <BrainUiProvider root={root}>{children}</BrainUiProvider>;
    const view = renderHook(({ session }: { session: string }) => useSessionProfile(session, "draft-ithaca", true, false, true, 0), { wrapper, initialProps: { session: "session-ithaca" } });
    await flush();
    const drawn = () => ({ error: view.result.current.chat.error, profile: view.result.current.chat.profile });
    const again = async () => { await act(async () => view.result.current.refresh()); await flush(); };
    const chat = async (session: string) => { await act(async () => view.rerender({ session })); await flush(); };
    return { root, reports, view, drawn, again, chat };
  }

  for (const cause of [silent, missing, refused, broken, garbled, shapeless]) {
    test(`${cause.label} draws "${UNAVAILABLE}", as before, and reports SESSION_PROFILE_${cause.kind}`, async () => {
      route = only(cause.reply);
      const facts = await hook();
      expect(facts.drawn(), "SESSION_PROFILE_DRAWS_AS_BEFORE").toEqual({ error: UNAVAILABLE, profile: null });
      expect(facts.reports, "SESSION_PROFILE_REPORTS_ITS_KIND").toEqual([report(cause)]);
    });
  }

  test("a 502 and an unreadable 200, both drawn as unavailable, report different codes", async () => {
    route = only(broken.reply);
    const facts = await hook();
    route = only(garbled.reply);
    await facts.again();
    expect(facts.drawn(), "both draw as unavailable").toEqual({ error: UNAVAILABLE, profile: null });
    expect(facts.reports, "SESSION_PROFILE_CAUSES_REPORT_APART").toEqual([report(broken), report(garbled)]);
  });

  test("a repeated failure of one chat's profile and kind reports once; another chat's reports its own", async () => {
    route = (url) => url.endsWith("/profile") ? refused.reply() : nothing(url, "GET");
    const facts = await hook();
    await facts.again();
    await facts.chat("session-aeaea");
    expect(requested.filter((u) => u.endsWith("/profile")).length, "each read was sent").toBe(3);
    expect(facts.reports, "SESSION_PROFILE_ONCE_PER_PROFILE_AND_KIND").toEqual([report(refused), report(refused)]);
  });

  test("facts that load let it report again", async () => {
    route = only(missing.reply);
    const facts = await hook();
    route = only(loads);
    await facts.again();
    expect(facts.drawn(), "the facts loaded").toEqual({ error: undefined, profile: "governed" });
    route = only(missing.reply);
    await facts.again();
    expect(facts.reports, "SESSION_PROFILE_LOAD_LETS_IT_REPORT_AGAIN").toEqual([report(missing), report(missing)]);
  });

  test("an answer that arrives after its view is gone reports nothing and clears nothing", async () => {
    const late = held();
    route = only(late.reply);
    const gone = await hook();
    await act(async () => gone.view.unmount());
    await late.settle(missing.reply());
    expect(gone.reports, "SESSION_PROFILE_GONE_VIEW_REPORTS_NOTHING").toEqual([]);
    // Another view of the same chat, under the same root, still hears its own failure.
    route = only(missing.reply);
    const wrapper = ({ children }: { children: ReactNode }) => <BrainUiProvider root={gone.root}>{children}</BrainUiProvider>;
    const shown = renderHook(() => useSessionProfile("session-ithaca", "draft-ithaca", true, false, true, 0), { wrapper });
    await flush();
    expect(gone.reports, "the shown view's failure reports").toEqual([report(missing)]);
    const served = held();
    route = only(served.reply);
    const leaving = renderHook(() => useSessionProfile("session-ithaca", "draft-ithaca", true, false, true, 0), { wrapper });
    await act(async () => leaving.unmount());
    await served.settle(loads());
    route = only(missing.reply);
    await act(async () => shown.result.current.refresh());
    await flush();
    expect(shown.result.current.chat.error, "the shown view failed again").toBe(UNAVAILABLE);
    expect(gone.reports, "SESSION_PROFILE_GONE_VIEW_CLEARS_NOTHING").toEqual([report(missing)]);
  });

  test("a report that throws leaves the facts as they are", async () => {
    const { root } = fixture();
    const tried = throwingReports(root);
    // No answer: the hook's last handler reports it, so nothing after it would catch a throw that escaped.
    route = only(silent.reply);
    const wrapper = ({ children }: { children: ReactNode }) => <BrainUiProvider root={root}>{children}</BrainUiProvider>;
    const view = renderHook(() => useSessionProfile("session-ithaca", "draft-ithaca", true, false, true, 0), { wrapper });
    await flush();
    expect(view.result.current.chat.error, "SESSION_PROFILE_THROWING_REPORT_KEEPS_STATE").toBe(UNAVAILABLE);
    expect(tried, "SESSION_PROFILE_REPORT_WAS_TRIED").toEqual(["SESSION_PROFILE_UNREACHABLE"]);
    route = only(loads);
    await act(async () => view.result.current.refresh());
    await flush();
    expect(view.result.current.chat.profile, "SESSION_PROFILE_STILL_LOADS").toBe("governed");
  });
});

describe("the persona settings (PersonaSettings refresh and openEditor)", () => {
  const STANDARD: LivePersonaSummary = { id: "standard", name: "Standard", voices: {}, instructionBytes: 0, revision: "builtin", builtIn: true };
  const STEWARD: LivePersona = { id: "ithaca-steward", name: "Ithaca steward", voices: { "gpt-live": "cedar" }, instructionBytes: 9, revision: "r-1", instructions: "Calm words." };
  const { instructions: _instructions, ...stewardSummary } = STEWARD;
  const STATUS: LivePersonaStatus = { selected: "standard", selectedMissing: false, selectedInvalid: false, persona: STANDARD, personaRef: { id: "standard", revision: "builtin" }, providers: {} };
  const listReport = (cause: Cause) => reported("PERSONA_LIST", "The personas", cause);
  const personaReport = (cause: Cause) => reported("PERSONA", "The persona", cause);
  const UNLOADED = "Couldn't load the personas.";
  const STALE = "Couldn't check the personas just now. What's shown may be out of date.";
  const UNOPENED = "Couldn't open that persona.";
  const OWNER = "Only the owner can see and change personas.";
  const listed = () => Response.json({ personas: [STANDARD, stewardSummary] });
  /** The list answers `list`, one persona answers `persona`, and the voice settings answer as they are. */
  const routes = (list: Reply, persona: Reply = () => Response.json(STEWARD)): Route => (url, method) => {
    if (url.endsWith("/voice/personas")) return list();
    if (url.endsWith(`/voice/personas/${STEWARD.id}`)) return persona();
    if (url.endsWith("/settings/voice")) return Response.json({ persona: { value: "standard", revision: 0 }, livePersona: STATUS });
    return nothing(url, method);
  };

  async function pane(root = fixture()) {
    const view = render(<BrainUiProvider root={root.root}><PersonaSettings active /></BrainUiProvider>);
    await flush();
    const press = async (name: string) => { await act(async () => fireEvent.click(view.getByRole("button", { name }))); await flush(); };
    /** Which of its failure lines the group says, which rows it lists, and whether the editor is open. */
    const drawn = () => ({
      says: [UNLOADED, STALE, UNOPENED, OWNER].filter((line) => view.container.textContent?.includes(line)),
      rows: [...view.container.querySelectorAll("[data-persona-row]")].map((n) => n.getAttribute("data-persona-row")),
      editing: view.container.querySelector("[data-persona-instructions]") !== null,
    });
    return { ...root, view, press, drawn };
  }

  for (const cause of [silent, missing, broken, garbled]) {
    test(`${cause.label} for the list draws "${UNLOADED}", as before, and reports PERSONA_LIST_${cause.kind}`, async () => {
      route = routes(cause.reply);
      const group = await pane();
      expect(group.drawn().rows, "PERSONA_LIST_DRAWS_NO_ROWS").toEqual([]);
      expect(group.view.getByText(UNLOADED), "PERSONA_LIST_DRAWS_AS_BEFORE").toBeTruthy();
      expect(group.reports, "PERSONA_LIST_REPORTS_ITS_KIND").toEqual([listReport(cause)]);
    });
  }

  test("a 403 for the list draws the owner line, as before, and reports PERSONA_LIST_REFUSED", async () => {
    route = routes(refused.reply);
    const group = await pane();
    expect(group.view.getByText("Only the owner can see and change personas."), "PERSONA_LIST_FORBIDDEN_DRAWS_AS_BEFORE").toBeTruthy();
    expect(group.reports, "PERSONA_LIST_FORBIDDEN_REPORTS").toEqual([listReport(refused)]);
  });

  test("a 404 and a 502 for the list, both drawn as not loaded, report different codes", async () => {
    route = routes(missing.reply);
    const group = await pane();
    route = routes(broken.reply);
    await group.press("Try again");
    expect(group.view.getByText(UNLOADED), "both draw as not loaded").toBeTruthy();
    expect(group.reports, "PERSONA_LIST_CAUSES_REPORT_APART").toEqual([listReport(missing), listReport(broken)]);
  });

  test("a repeated failure of the list and kind reports once", async () => {
    route = routes(broken.reply);
    const group = await pane();
    await group.press("Try again");
    await group.press("Try again");
    expect(requested.filter((u) => u.endsWith("/voice/personas")).length, "each press asked").toBe(3);
    expect(group.reports, "PERSONA_LIST_ONCE_PER_KIND").toEqual([listReport(broken)]);
  });

  test("a list that loads lets it report again", async () => {
    route = routes(broken.reply);
    const group = await pane();
    route = routes(listed);
    await group.press("Try again");
    expect(group.drawn().rows, "the list loaded").toEqual(["standard", "ithaca-steward"]);
    // A return to the window reads the list again.
    route = routes(broken.reply);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await flush();
    expect(group.view.getByText(STALE), "the next read failed").toBeTruthy();
    expect(group.reports, "PERSONA_LIST_LOAD_LETS_IT_REPORT_AGAIN").toEqual([listReport(broken), listReport(broken)]);
  });

  test("a list answer that arrives after the group is gone reports nothing and clears nothing", async () => {
    const root = fixture();
    const late = held();
    route = routes(late.reply);
    const gone = await pane(root);
    await act(async () => gone.view.unmount());
    await late.settle(missing.reply());
    expect(root.reports, "PERSONA_LIST_GONE_REPORTS_NOTHING").toEqual([]);
    route = routes(missing.reply);
    const shown = await pane(root);
    expect(root.reports, "the shown group's failure reports").toEqual([listReport(missing)]);
    const served = held();
    route = routes(served.reply);
    const leaving = await pane(root);
    await act(async () => leaving.view.unmount());
    await served.settle(listed());
    route = routes(missing.reply);
    await shown.press("Try again");
    expect(root.reports, "PERSONA_LIST_GONE_CLEARS_NOTHING").toEqual([listReport(missing)]);
  });

  test("a report that throws leaves the list as it is", async () => {
    const root = fixture();
    const tried = throwingReports(root.root);
    route = routes(missing.reply);
    const group = await pane(root);
    expect(group.view.getByText(UNLOADED), "PERSONA_LIST_THROWING_REPORT_KEEPS_STATE").toBeTruthy();
    expect(tried, "PERSONA_LIST_REPORT_WAS_TRIED").toEqual(["PERSONA_LIST_NOT_FOUND"]);
    route = routes(listed);
    await group.press("Try again");
    expect(group.drawn().rows, "PERSONA_LIST_STILL_LOADS").toEqual(["standard", "ithaca-steward"]);
  });

  for (const cause of [silent, missing, refused, broken, garbled]) {
    test(`${cause.label} for one persona draws "${UNOPENED}", as before, and reports PERSONA_${cause.kind}`, async () => {
      route = routes(listed, cause.reply);
      const group = await pane();
      await group.press("Edit Ithaca steward");
      expect(group.drawn(), "PERSONA_DRAWS_AS_BEFORE").toEqual({ says: [UNOPENED], rows: ["standard", "ithaca-steward"], editing: false });
      expect(group.reports, "PERSONA_REPORTS_ITS_KIND").toEqual([personaReport(cause)]);
    });
  }

  test("a 404 and no answer for one persona, both drawn as not opened, report different codes", async () => {
    route = routes(listed, missing.reply);
    const group = await pane();
    await group.press("Edit Ithaca steward");
    route = routes(listed, silent.reply);
    await group.press("Edit Ithaca steward");
    expect(group.drawn().says, "both draw as not opened").toEqual([UNOPENED]);
    expect(group.reports, "PERSONA_CAUSES_REPORT_APART").toEqual([personaReport(missing), personaReport(silent)]);
  });

  test("a repeated failure of one persona and kind reports once", async () => {
    route = routes(listed, broken.reply);
    const group = await pane();
    await group.press("Edit Ithaca steward");
    await group.press("Edit Ithaca steward");
    expect(requested.filter((u) => u.endsWith(`/voice/personas/${STEWARD.id}`)).length, "each press asked").toBe(2);
    expect(group.reports, "PERSONA_ONCE_PER_PERSONA_AND_KIND").toEqual([personaReport(broken)]);
  });

  test("a persona that opens lets it report again", async () => {
    route = routes(listed, broken.reply);
    const group = await pane();
    await group.press("Edit Ithaca steward");
    route = routes(listed);
    await group.press("Edit Ithaca steward");
    expect(group.drawn().editing, "the persona opened").toBe(true);
    await group.press("Back to personas");
    route = routes(listed, broken.reply);
    await group.press("Edit Ithaca steward");
    expect(group.drawn().says, "the next open failed").toEqual([UNOPENED]);
    expect(group.reports, "PERSONA_OPEN_LETS_IT_REPORT_AGAIN").toEqual([personaReport(broken), personaReport(broken)]);
  });

  test("a persona answer that arrives after the group is gone reports nothing and clears nothing", async () => {
    const root = fixture();
    const late = held();
    route = routes(listed, late.reply);
    const gone = await pane(root);
    await act(async () => fireEvent.click(gone.view.getByRole("button", { name: "Edit Ithaca steward" })));
    await act(async () => gone.view.unmount());
    await late.settle(missing.reply());
    expect(root.reports, "PERSONA_GONE_REPORTS_NOTHING").toEqual([]);
    route = routes(listed, missing.reply);
    const shown = await pane(root);
    await shown.press("Edit Ithaca steward");
    expect(root.reports, "the shown group's failure reports").toEqual([personaReport(missing)]);
    const served = held();
    route = routes(listed, served.reply);
    const leaving = await pane(root);
    await act(async () => fireEvent.click(leaving.view.getAllByRole("button", { name: "Edit Ithaca steward" }).at(-1)!));
    await act(async () => leaving.view.unmount());
    await served.settle(Response.json(STEWARD));
    route = routes(listed, missing.reply);
    await shown.press("Edit Ithaca steward");
    expect(root.reports, "PERSONA_GONE_CLEARS_NOTHING").toEqual([personaReport(missing)]);
  });

  test("a report that throws leaves the persona list as it is", async () => {
    const root = fixture();
    const tried = throwingReports(root.root);
    route = routes(listed, missing.reply);
    const group = await pane(root);
    await group.press("Edit Ithaca steward");
    expect(group.drawn(), "PERSONA_THROWING_REPORT_KEEPS_STATE").toEqual({ says: [UNOPENED], rows: ["standard", "ithaca-steward"], editing: false });
    expect(tried, "PERSONA_REPORT_WAS_TRIED").toEqual(["PERSONA_NOT_FOUND"]);
    route = routes(listed);
    await group.press("Edit Ithaca steward");
    expect(group.drawn().editing, "PERSONA_STILL_OPENS").toBe(true);
  });
});

describe("loadReports", () => {
  test("catches a report that throws where it is made, and counts it as made", () => {
    const { root } = fixture();
    const tried = throwingReports(root);
    const reports = loadReports("ITHACA_LOOM", "The loom");
    const report = () => {
      try { reports.failed(root, "loom", { kind: "status", status: 404 }); return null; } catch (error) { return error; }
    };
    expect([report(), report()], "LOAD_REPORT_NEVER_ESCAPES").toEqual([null, null]);
    expect(tried, "LOAD_REPORT_THROWN_COUNTS_AS_MADE").toEqual(["ITHACA_LOOM_NOT_FOUND"]);
  });

  test("keeps each root's reports apart", () => {
    const first = fixture();
    const second = fixture();
    const reports = loadReports("ITHACA_LOOM", "The loom");
    reports.failed(first.root, "loom", { kind: "unreachable" });
    reports.failed(second.root, "loom", { kind: "unreachable" });
    reports.failed(first.root, "loom", { kind: "unreachable" });
    const expected = { code: "ITHACA_LOOM_UNREACHABLE", message: "The loom could not be loaded: a request got no answer." };
    expect([first.reports, second.reports], "LOAD_REPORT_PER_ROOT").toEqual([[expected], [expected]]);
  });
});
