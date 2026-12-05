/**
 * What three views conclude from a failed request (#5429), rendered in
 * happy-dom against a real root. Only the transport is a fixture: a request
 * passed through `BrainUiRootOptions.request`, or an api passed through
 * `BrainUiRootOptions.api` built on one. A sign-out is the root's own auth
 * state, its phase leaving `active`; an abort or a 401 that ends no sign-in
 * is shown in words that claim no cause. Odysseus fixtures only.
 */
import { registerRequestFailureDom, unregisterRequestFailureDom } from "./request-failure-dom.js";
import { overlayGeometry } from "./overlay-geometry.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render as renderDom, waitFor, type RenderResult } from "@testing-library/react";
import type { ReactNode } from "react";
import type { InboxActionItem } from "@schlessera/brain-ui-sdk/protocol";
import { createBrainUiRoot, type BrainUiRoot, type BrainUiRootOptions } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainApi } from "../../src/lib/api-client.js";
import { MarkedUntrustedList, UntrustedMarksProvider, useUntrustedToolbar } from "../../src/components/files/untrusted-marks.js";
import { HygienePrivateDetails } from "../../src/components/activity/hygiene-private-details.js";
import type { HygieneController } from "../../src/components/activity/hygiene-review.js";
import { DraftIndicator } from "../../src/components/chat/draft-indicator.js";
import { watchdogMs } from "../../../../scripts/test-deadlines.js";

const LOOM = "notes/penelope-loom.md";
const JULY_12 = Date.UTC(2026, 6, 12, 9);
const ITHACA = "odysseus-ithaca";
const ACCOUNT = "odysseus-key";

type Route = (init: RequestInit | undefined) => Response | Promise<Response>;

/** A transport that answers from a route table, keyed `METHOD /path`. Anything else is the host's not-found. */
function transport(routes: Record<string, Route>): NonNullable<BrainUiRootOptions["request"]> {
  return async (url, init) => {
    const route = routes[`${init?.method ?? "GET"} ${new URL(url, "http://localhost").pathname}`];
    return route ? route(init) : Response.json({ error: "not_found" }, { status: 404 });
  };
}
/** What a transport throws when it cancels a request for its own reasons. */
const transportAbort = () => new DOMException("The rowers stopped mid-stroke", "AbortError");
const unauthorized = () => Response.json({ error: "Authentication required" }, { status: 401 });

let roots: BrainUiRoot[] = [];
let restoreGeometry: () => void = () => {};
const socketDescriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
beforeAll(registerRequestFailureDom);
beforeEach(() => { restoreGeometry = overlayGeometry(); });
afterEach(() => {
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
  restoreGeometry();
  if (socketDescriptor) Object.defineProperty(globalThis, "WebSocket", socketDescriptor);
});
afterAll(unregisterRequestFailureDom);

function boot(options: BrainUiRootOptions): BrainUiRoot {
  const root = createBrainUiRoot({ storage: null, ...options });
  roots.push(root);
  return root;
}
/** A signed-in root: a 401 or an expiry ends this sign-in. A root never signed in has none to end. */
function signIn(root: BrainUiRoot): void { root.stores.connection.getState().setVpnStatus("connected", ACCOUNT); }
const phase = (root: BrainUiRoot) => root.authLock.state.getState().phase;
const render = (root: BrainUiRoot, node: ReactNode) => renderDom(<BrainUiProvider root={root}>{node}</BrainUiProvider>);
/** Every fixture answers at once: a few turns let each reply, the auth lock and React settle. */
async function flush(): Promise<void> {
  await act(async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
}
const text = (view: RenderResult) => view.baseElement.textContent ?? "";

describe("the Marked untrusted list", () => {
  const List = () => <UntrustedMarksProvider><MarkedUntrustedList onAllFiles={() => {}} onFind={() => {}} /></UntrustedMarksProvider>;
  const loading = (view: RenderResult) => view.baseElement.querySelector('[aria-label="Loading marked files"]');

  test("an abort the transport chose, while the sign-in stays active, is no sign-out: the list says it couldn't load", async () => {
    const root = boot({ request: transport({ "GET /api/files/untrusted/list": () => { throw transportAbort(); } }) });
    signIn(root);
    const view = render(root, <List />);
    await flush();
    expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
    expect(text(view), "LIST_ABORT_NAMES_NO_CAUSE").toContain("Couldn't load this list.");
    expect(loading(view), "LIST_ABORT_DOES_NOT_WAIT_FOR_SIGN_IN").toBeNull();
    expect(text(view)).not.toContain("Can't reach your brain");
  });

  test("a 401 on a root with no sign-in to end is no sign-out either", async () => {
    const root = boot({ request: transport({ "GET /api/files/untrusted/list": unauthorized }) });
    const view = render(root, <List />);
    await flush();
    expect(phase(root), "NO_SIGN_IN_ENDED").toBe("active");
    expect(text(view), "LIST_COLD_401_NAMES_NO_CAUSE").toContain("Couldn't load this list.");
    expect(loading(view), "LIST_COLD_401_DOES_NOT_WAIT").toBeNull();
  });

  test("a 401 that ends the sign-in is a sign-out: the list waits for the sign-in and claims nothing", async () => {
    const root = boot({ request: transport({ "GET /api/files/untrusted/list": unauthorized }) });
    signIn(root);
    const view = render(root, <List />);
    await flush();
    expect(phase(root), "SIGN_IN_ENDED").toBe("locked");
    expect(loading(view), "SIGNED_OUT_LIST_WAITS").not.toBeNull();
    expect(text(view), "SIGNED_OUT_LIST_CLAIMS_NOTHING").not.toContain("Couldn't load this list.");
    expect(text(view)).not.toContain("Can't reach your brain");
  });
});

describe("one file's untrusted mark", () => {
  function Toolbar() {
    const { control, cue } = useUntrustedToolbar(LOOM, true, "penelope-loom.md", () => {});
    return <div data-toolbar="">{control}{cue}</div>;
  }
  const view = (root: BrainUiRoot) => render(root, <UntrustedMarksProvider><Toolbar /></UntrustedMarksProvider>);
  const list = () => Response.json({ marks: [], canClear: true });

  test("an abort the transport chose, while the sign-in stays active, is no sign-out: the mark couldn't be checked", async () => {
    const root = boot({ request: transport({ "GET /api/files/untrusted/list": list, "GET /api/files/untrusted": () => { throw transportAbort(); } }) });
    signIn(root);
    const page = view(root);
    await flush();
    expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
    expect(text(page), "DETAIL_ABORT_NAMES_NO_CAUSE").toContain("Couldn't check the untrusted mark");
  });

  test("a sign-in that ends while the mark is read is a sign-out: no cue and no control", async () => {
    let root!: BrainUiRoot;
    root = boot({ request: transport({ "GET /api/files/untrusted/list": list, "GET /api/files/untrusted": () => {
      void root.authLock.expire();
      return Response.json({ path: LOOM, marked: false, canClear: true });
    } }) });
    signIn(root);
    const page = view(root);
    await flush();
    expect(phase(root), "SIGN_IN_ENDED").toBe("locked");
    expect(page.baseElement.querySelector("[data-untrusted-unknown]"), "SIGNED_OUT_DETAIL_CLAIMS_NOTHING").toBeNull();
    expect(page.baseElement.querySelector("[data-untrusted-control]"), "SIGNED_OUT_DETAIL_OFFERS_NOTHING").toBeNull();
  });

  test("a 401 that ends the sign-in is a sign-out: no cue and no control", async () => {
    // One read, so its own 401 decides: the list beside it reads twice, and its later read is refused before it is sent.
    const root = boot({ request: transport({ "GET /api/files/untrusted/list": list, "GET /api/files/untrusted": unauthorized }) });
    signIn(root);
    const page = view(root);
    await flush();
    expect(phase(root), "SIGN_IN_ENDED").toBe("locked");
    expect(page.baseElement.querySelector("[data-untrusted-unknown]"), "SIGNED_OUT_401_DETAIL_CLAIMS_NOTHING").toBeNull();
    expect(page.baseElement.querySelector("[data-untrusted-control]"), "SIGNED_OUT_401_DETAIL_OFFERS_NOTHING").toBeNull();
  });

  test("a mark whose reply the transport aborted, while the sign-in stays active, is settled by a read, not dropped as a sign-out", async () => {
    let marked = false;
    const root = boot({ request: transport({
      "GET /api/files/untrusted/list": list,
      "GET /api/files/untrusted": () => Response.json(marked
        ? { path: LOOM, marked: true, markedAt: JULY_12, missing: false, canClear: true }
        : { path: LOOM, marked: false, canClear: true }),
      // The host applied the mark; the transport cancelled before its reply came back.
      "PUT /api/files/untrusted": () => { marked = true; throw transportAbort(); },
    }) });
    signIn(root);
    const page = view(root);
    await flush();
    fireEvent.click(page.getByRole("button", { name: "Mark untrusted" }));
    await flush();
    const confirm = page.getAllByRole("button", { name: "Mark untrusted" }).find((element) => element.closest("dialog"));
    expect(confirm, "THE_CONFIRMATION_OPENED").toBeDefined();
    fireEvent.click(confirm!);
    await flush();
    expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
    expect(page.baseElement.querySelector("[data-untrusted-cue]"), "ABORTED_MARK_SETTLED_BY_READ").not.toBeNull();
    expect(page.baseElement.querySelector("[data-untrusted-announcer]")?.textContent, "ABORTED_MARK_ANNOUNCED").toBe("penelope-loom.md marked untrusted");
  });
});

describe("a managed worktree's private details", () => {
  const item = { id: "hygiene-ithaca-raft" } as InboxActionItem;
  const controller = { refresh: async () => {}, command: async () => {} } as unknown as HygieneController;
  const DETAILS = "GET /api/hygiene/review/details/hygiene-ithaca-raft";
  /** An api passed to the root, built on its own transport. */
  function withApi(routes: Record<string, Route>, override: Partial<ReturnType<typeof createBrainApi>> = {}): BrainUiRoot {
    const request = transport(routes);
    const root = boot({ request, api: { ...createBrainApi(() => "/api", request), ...override } });
    root.stores.inbox.setState({ online: true });
    return root;
  }
  async function open(root: BrainUiRoot): Promise<RenderResult> {
    const page = render(root, <HygienePrivateDetails item={item} controller={controller} />);
    fireEvent.click(page.getByRole("button", { name: "Private details" }));
    await flush();
    return page;
  }
  const region = (page: RenderResult) => page.baseElement.querySelector<HTMLElement>('[role="region"][aria-label="Private details"]')!;

  test("an abort the injected api chose, while the sign-in stays active, is no sign-out: the details say they couldn't load", async () => {
    const root = withApi({}, { hygieneDetails: () => Promise.reject(transportAbort()) });
    signIn(root);
    const page = await open(root);
    expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
    expect(region(page).hidden, "ABORTED_DETAILS_STAY_OPEN").toBe(false);
    expect(region(page).textContent, "ABORTED_DETAILS_NAME_NO_CAUSE").toContain("Couldn't load the details. Nothing was changed.");
    expect(region(page).textContent).not.toContain("Can't reach your brain");
  });

  test("a 401 on a root with no sign-in to end is no sign-out either", async () => {
    const root = withApi({ [DETAILS]: unauthorized });
    const page = await open(root);
    expect(phase(root), "NO_SIGN_IN_ENDED").toBe("active");
    expect(region(page).textContent, "COLD_401_DETAILS_NAME_NO_CAUSE").toContain("Couldn't load the details. Nothing was changed.");
  });

  test("a 401 that ends the sign-in is a sign-out: the details close and say nothing", async () => {
    const root = withApi({ [DETAILS]: unauthorized });
    signIn(root);
    const page = await open(root);
    expect(phase(root), "SIGN_IN_ENDED").toBe("locked");
    expect(region(page).hidden, "SIGNED_OUT_DETAILS_CLOSE").toBe(true);
    expect(region(page).textContent, "SIGNED_OUT_DETAILS_SAY_NOTHING").toBe("");
  });
});

describe("the draft indicator's Check again", () => {
  class FixtureSocket {
    static last: FixtureSocket | undefined;
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror = null;
    constructor() { FixtureSocket.last = this; }
    send() {}
    close() { this.readyState = 3; this.onclose?.({ code: 1006, reason: "" } as CloseEvent); }
    open() { this.readyState = 1; this.onopen?.(); }
    deliver(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent); }
  }

  /**
   * A draft whose save answer never came back, open in its indicator's
   * details, then Check again. `socketClosed`: the socket is gone before the
   * check, so the root holds no sign-in a 401 could end.
   */
  async function checkAgain(read: Route, { socketClosed = false } = {}) {
    const request = transport({ "GET /api/drafts": () => Response.json({ drafts: [] }) });
    const root = boot({ request: async (url, init) => {
      const path = new URL(url, "http://localhost").pathname;
      const method = init?.method ?? "GET";
      // Every save is sent and its answer lost: the draft stays unconfirmed.
      if (method === "PUT" && path.startsWith("/api/drafts/")) throw new TypeError("fetch failed");
      if (method === "GET" && path.startsWith("/api/drafts/")) return read(init);
      return request(url, init);
    }, config: { backendUrl: "https://ithaca-harbour.example" } });
    globalThis.WebSocket = FixtureSocket as unknown as typeof WebSocket;
    root.connection.connect();
    const socket = FixtureSocket.last!;
    socket.open();
    act(() => socket.deliver({ type: "server_hello", protocolRev: 5, capabilities: { chatRequestAck: true, sessionDrafts: true } }));
    const drafts = () => root.stores.drafts.getState();
    const id = drafts().idFor(ITHACA);
    act(() => drafts().edit(id, ITHACA, { text: "Steer closer to Scylla." }));
    await waitFor(() => expect(drafts().drafts[id]?.failure, "THE_SAVE_ANSWER_WAS_LOST").toEqual({ kind: "unsaved", lost: true }), { timeout: watchdogMs(5_000) });
    const page = render(root, <DraftIndicator draftId={id} queued={[]} online />);
    if (socketClosed) {
      act(() => socket.close());
      expect(root.stores.connection.getState().wsStatus, "NO_SOCKET").not.toBe("connected");
    }
    fireEvent.click(page.baseElement.querySelector<HTMLElement>(".bk-status-indicator-btn")!);
    await flush();
    const check = page.baseElement.querySelector<HTMLElement>('[data-draft-action="check"] [role="button"]');
    expect(check, "CHECK_AGAIN_OFFERED").not.toBeNull();
    fireEvent.click(check!);
    await flush();
    const checked = [...page.baseElement.querySelectorAll(".bk-status-facts > div")].find((row) => row.querySelector("dt")?.textContent === "Checked");
    return { root, page, checked: checked?.querySelector("dd")?.textContent ?? null };
  }

  test("an error status is not shown as an unreachable brain", async () => {
    const { root, page, checked } = await checkAgain(() => Response.json({ error: "internal_error" }, { status: 500 }));
    expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
    expect(checked, "ERROR_STATUS_CLAIMS_NO_CAUSE").toBe("Couldn't check. Try again.");
    expect(text(page)).not.toContain("Couldn't reach the brain");
  });

  test("a 401 on a root with no sign-in to end is not shown as an unreachable brain", async () => {
    const { root, checked } = await checkAgain(unauthorized, { socketClosed: true });
    expect(phase(root), "NO_SIGN_IN_ENDED").toBe("active");
    expect(checked, "COLD_401_CLAIMS_NO_CAUSE").toBe("Couldn't check. Try again.");
  });

  test("an abort the transport chose, while the sign-in stays active, is no sign-out, in words that claim no cause", async () => {
    const { root, checked } = await checkAgain(() => { throw transportAbort(); });
    expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
    expect(checked, "ABORT_CLAIMS_NO_CAUSE").toBe("Couldn't check. Try again.");
  });

  test("a 401 that ends the sign-in is a sign-out: the check says nothing", async () => {
    const { root, page, checked } = await checkAgain(unauthorized);
    expect(phase(root), "SIGN_IN_ENDED").toBe("locked");
    expect(checked, "SIGNED_OUT_CHECK_SAYS_NOTHING").toBeNull();
    expect(text(page)).not.toContain("Couldn't reach the brain");
  });
});
