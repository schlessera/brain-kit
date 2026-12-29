import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Page, Request, Response, Route } from "playwright";
import { until as untilCondition } from "../../../tests/helpers/until.js";
import { deadlineFactor, watchdogMs } from "../../../scripts/test-deadlines.ts";
import { expectRejectedValue } from "./fixtures/expect-rejected-value.js";
import { runtimeHookPhases } from "./fixtures/runtime-hook-phases";
import { runtimePackageBuild } from "./fixtures/runtime-package-build";
import {
  aborted,
  app,
  button,
  clearHostDrafts,
  composer,
  confirmations,
  device,
  executablePath,
  gates,
  hostDrafts,
  hostUntil,
  leaveRuns,
  newChat,
  openFromSessions,
  openTracker,
  origin,
  phone,
  press,
  probe,
  receivedChats,
  release,
  restartHost,
  runs,
  SAIL,
  SESSION_WAIT_MS,
  send,
  settleCase,
  startCase,
  setUp,
  started,
  tearDown,
  until,
  wide,
  withTrackOnline,
  withoutHostCapability,
  type Device,
  type Run,
} from "./parallel-sessions-harness";

// The parallel-sessions proof (#953, harness in parallel-sessions-harness.ts),
// split by case (#5808): each session's own draft through every entry point,
// a staged track on a host without composer files (#1112), the connectivity
// control, and the staged-track leave guard (#1150, `leaveRuns`).
let server: ReturnType<typeof Bun.serve> | undefined;
const hook = runtimeHookPhases("parallel-sessions-drafts-runtime.test.ts");
beforeAll(
  () =>
    setUp((repo) => runtimePackageBuild(repo, ["ui-react", "ui-server", "core"], hook), {
      hook,
      get: () => server,
      set: (next) => {
        server = next;
      },
    }),
  240_000,
);
beforeEach(startCase);
afterEach(settleCase);
afterAll(tearDown);

describe.skipIf(!executablePath)("mounted parallel sessions", () => {
  test("an interrupted drain cannot restart a listener behind the next case", async () => {
    const current = app!;
    const close = current.close;
    const held = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    current.close = async () => {
      await close();
      held.resolve();
      await resume.promise;
    };
    const cleanup = settleCase();
    try {
      await Promise.race([held.promise, cleanup]);
      expect(server).toBeUndefined();
      const error = await startCase().catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("host transition pending");
    } finally {
      current.close = close;
      resume.resolve();
      await cleanup;
    }
    expect(server, "late cleanup never binds a listener").toBeUndefined();
    expect(app).toBeUndefined();
  });

  test("a failing staged-track upload restores the preceding offline descriptor", async () => {
    const a = await device(runs[0]!);
    const failure = new Error("the fixture deliberately stops before upload");
    try {
      await a.page.evaluate(() =>
        Object.defineProperty(navigator, "onLine", {
          configurable: true,
          enumerable: true,
          get: () => false,
        }),
      );
      await expectRejectedValue(
        withTrackOnline(a.page, async () => {
          expect(await a.page.evaluate(() => navigator.onLine)).toBe(true);
          throw failure;
        }),
        failure,
      );
      expect(await a.page.evaluate(() => navigator.onLine), "the following offline sentinel").toBe(
        false,
      );
    } finally {
      await a.context.close();
      await clearHostDrafts();
    }
  }, 120_000);
  // Keep the native combined command at every width. Only the additional
  // desktop case has a separate PUT to refuse twice (#4478).
  const separate = { ...runs.find(wide)!, name: "1440 desktop, separate save and send" };
  for (const run of [...runs, separate]) {
    test(`${run.name}: each session keeps its own draft through every entry point, a reload, a host restart and another device; refused saves keep the words`, async () => {
      const tag = `(${run.name})`;
      const a = await device(
        run,
        run === separate
          ? { prepare: (context) => withoutHostCapability(context, "draftSaveAndSend") }
          : {},
      );
      let b: Device | undefined;
      const plan = `Plan: Harbours of Ithaca ${tag}`;
      const draftA = `Ask which harbour is safest in winter ${tag}`;
      const letter = `Letter to Penelope ${tag}`;
      const late = `Late: Word to Telemachus ${tag}`;
      const other = `Tell Eumaeus to wait ${tag}`;
      const tab = (page: Page, name: string) =>
        page
          .getByRole("tab", { name: new RegExp(`^${name}`) })
          .locator("visible=true")
          .first();
      /** A's own text and image are in the composer, and nothing else is. */
      const holdsA = async (page: Page, where: string) => {
        await until(page, `p.draft().text === ${JSON.stringify(draftA)} && p.draft().images === 1`);
        expect(await composer(page).inputValue(), `A's words after ${where}`).toBe(draftA);
        // A restored image original's thumbnail is its frame, made again from the original the host keeps (#3155).
        await page.locator("[data-composer] img").first().waitFor();
        expect(await page.locator("[data-composer] img").count(), `A's image after ${where}`).toBe(
          1,
        );
      };
      /** Goes to a destination that unmounts the composer, and back to Chat. */
      const away = async (page: Page, to: "Actions" | "Graph") => {
        if (to === "Actions") await press(run, tab(page, "Actions"));
        else if (phone(run)) {
          await press(run, tab(page, "More"));
          await press(
            run,
            page
              .getByRole("dialog", { name: "More" })
              .getByRole("button", { name: /^Graph/ })
              .first(),
          );
        } else {
          await press(
            run,
            page
              .getByRole("button", { name: /^All commands/ })
              .locator("visible=true")
              .first(),
          );
          await press(run, page.getByRole("option", { name: /^Graph/ }));
        }
        await until(
          page,
          `p.view() === ${JSON.stringify(to === "Actions" ? "activity" : "graph")}`,
        );
        expect(await composer(page).count(), `${to} unmounts the composer`).toBe(0);
        await press(run, tab(page, "Chat"));
        await until(page, "p.view() === 'chat'");
      };
      try {
        await send(run, a.page, plan);
        await until(a.page, "p.activeSessionId() !== null");
        const A = (await probe(a.page, (p) => p.activeSessionId()))!;
        await a.page.getByText("Noted: Harbours of Ithaca").first().waitFor();
        await composer(a.page).fill(draftA);
        await a.page
          .locator('input[type="file"][accept="image/*"]:not([capture])')
          .setInputFiles({ name: "sail.png", mimeType: "image/png", buffer: SAIL });
        await until(a.page, "p.draft().images === 1");
        await a.page.locator('[data-draft-save="saved"]').waitFor();
        // The draft indicator's summary (#3155): this exact text and its image.
        expect(
          await a.page.locator("[data-draft-save]").getAttribute("data-draft-summary"),
        ).toMatch(/^Draft saved \d\d:\d\d: this text and 1 file\.$/);
        await hostUntil((d) =>
          d.some(
            (x) =>
              x.sessionId === A &&
              x.preview === draftA &&
              (x.attachmentCount ?? 0) + (x.fileCount ?? 0) === 1,
          ),
        );

        // New chat by the visible control: empty, and the letter is its own draft.
        await newChat(run, a.page);
        expect(await composer(a.page).inputValue()).toBe("");
        await composer(a.page).fill(letter);
        await a.page.locator('[data-draft-save="saved"]').waitFor();
        // Back to A through the Sessions destination's own row.
        await openFromSessions(run, a.page, A);
        await holdsA(a.page, "the Sessions row");
        // Through destinations that unmount the composer, and back.
        await away(a.page, "Actions");
        await holdsA(a.page, "Actions and back");
        await away(a.page, "Graph");
        await holdsA(a.page, "Graph and back");

        // New chat by a second entry point: the palette row from 480 up,
        // the Sessions drawer's New conversation on a phone. Repeating it on
        // an empty chat adds nothing.
        const second = async () => {
          if (phone(run)) {
            await press(run, tab(a.page, "Sessions"));
            await press(run, button(a.page, "New conversation"));
          } else {
            await press(
              run,
              a.page
                .getByRole("button", { name: /^All commands/ })
                .locator("visible=true")
                .first(),
            );
            await press(run, a.page.getByRole("option", { name: /^New chat/ }));
          }
          await until(a.page, "p.activeSessionId() === null && p.view() === 'chat'");
        };
        await second();
        expect(await composer(a.page).inputValue(), "the second New chat is empty too").toBe("");
        await second();
        expect(
          await probe(a.page, (p) => p.unbound()),
          "repeated empty New chats add nothing",
        ).toEqual([letter]);

        // The letter is a Draft entry in Sessions; opening it sends nothing.
        const before = started.length;
        if (!wide(run)) await press(run, tab(a.page, "Sessions"));
        const entry = a.page
          .locator("[data-drafts-group] [data-draft-row] [role='button']")
          .locator("visible=true")
          .first();
        expect(await entry.getAttribute("aria-label")).toBe(`Draft: ${letter}, saved. Open draft.`);
        await press(run, entry);
        await until(
          a.page,
          `p.draft().text === ${JSON.stringify(letter)} && p.activeSessionId() === null`,
        );
        expect(await composer(a.page).inputValue()).toBe(letter);
        expect(started.length, "opening a draft starts nothing").toBe(before);

        // A reload, then a normal host restart and another reload: the host
        // brings back A's text and image and the letter's entry.
        await a.page.reload();
        await until(a.page, "p?.connected() && p.draftsSupported() === true");
        await until(a.page, `p.unbound().length === 1`);
        await openFromSessions(run, a.page, A);
        await holdsA(a.page, "a reload");
        await restartHost();
        await a.page.reload();
        await until(a.page, "p?.connected() && p.draftsSupported() === true");
        await openFromSessions(run, a.page, A);
        await holdsA(a.page, "a host restart");
        expect(await probe(a.page, (p) => p.unbound())).toEqual([letter]);

        // Another device of the same operator: the same draft and entry.
        b = await device(run);
        await until(b.page, `p.unbound().length === 1`);
        await openFromSessions(run, b.page, A);
        await holdsA(b.page, "opening it on another device");
        await b.context.close();
        b = undefined;

        // No answer from the host: kept, and never called saved, until the
        // host answers again; the indicator couldn't confirm it (#3155).
        await a.context.route("**/api/drafts/**", (route) => route.abort());
        const offline = `${draftA}, and the wind`;
        await composer(a.page).fill(offline);
        await a.page.locator('[data-draft-save="unconfirmed"]').waitFor({ timeout: 20_000 });
        expect(await a.page.locator("[data-draft-save]").getAttribute("data-draft-summary")).toBe(
          "Couldn't confirm the draft was saved.",
        );
        expect(
          (await hostDrafts()).find((x) => x.sessionId === A)?.preview,
          "the host still has the last saved words",
        ).toBe(draftA);
        await a.context.unroute("**/api/drafts/**");
        await a.page.locator('[data-draft-save="saved"]').waitFor({ timeout: 20_000 });
        // Too large for the host: kept here, and the host's copy untouched.
        const huge = `${draftA} ${"wine-dark sea ".repeat(5_000)}`;
        await composer(a.page).fill(huge);
        await a.page.locator('[data-draft-save="too_large"]').waitFor({ timeout: 20_000 });
        expect(await a.page.locator("[data-draft-save]").getAttribute("data-draft-summary")).toBe(
          "Draft not saved: too large to save (64 KB max). Your text is kept on this device.",
        );
        expect(await composer(a.page).inputValue(), "the words stay").toBe(huge);
        expect((await hostDrafts()).find((x) => x.sessionId === A)?.preview).toBe(offline);
        await composer(a.page).fill(draftA);
        await a.page.locator('[data-draft-save="saved"]').waitFor({ timeout: 20_000 });

        // A first message still unanswered when the reader leaves its new
        // chat: its session, once named, is not selected, and the new chat's
        // words stay its own.
        // A transient refusal keeps an outgoing snapshot due through the
        // draft client's retry backoff. Exercise both retries on desktop.
        const responses: number[] = [];
        const matches = (request: Request) =>
          request.method() === "PUT" &&
          new URL(request.url()).pathname.startsWith("/api/drafts/") &&
          request.postData()?.includes(late);
        const record = (response: Response) => {
          if (matches(response.request())) responses.push(response.status());
        };
        let refusals = run === separate ? 2 : 0;
        const refuse = async (route: Route) => {
          if (refusals && matches(route.request())) {
            refusals--;
            return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
          }
          return route.fallback();
        };
        if (run === separate) await a.context.route("**/api/drafts/*", refuse);
        a.page.on("response", record);
        try {
          await newChat(run, a.page);
          await send(run, a.page, late);
          // A "dispatched" save can still be due. Share the fixture's single
          // session wait across dispatch and host admission. A received frame
          // can spend more than the default five seconds awaiting admission.
          const budget = watchdogMs(SESSION_WAIT_MS);
          const deadline = performance.now() + budget;
          await until(a.page, 'p.outgoing()?.dispatch === "sent"', budget);
          // untilCondition scales its own input under deliberate load.
          await untilCondition(
            () => gates.has(late),
            "the host holds the first message unnamed",
            Math.max(1, (deadline - performance.now()) / deadlineFactor()),
          );
        } catch (error) {
          const state = await probe(a.page, (p) => ({
            connected: p.connected(),
            empty: !p.draft().text,
            outgoing: p.outgoing(),
          })).catch(() => null);
          throw new Error(
            "the host holds the first message unnamed " +
              JSON.stringify({
                state,
                responses,
                hostFrames: receivedChats.get(late) ?? 0,
                starts: started.filter((s) => s.command === late).length,
              }),
            { cause: error },
          );
        } finally {
          a.page.off("response", record);
          if (run === separate) await a.context.unroute("**/api/drafts/*", refuse);
        }
        if (run === separate) expect(responses.slice(0, 3)).toEqual([503, 503, 200]);
        expect(gates.has(late), "the host holds the first message unnamed").toBe(true);
        // Still unanswered: leave it by New chat.
        await newChat(run, a.page);
        expect(await composer(a.page).inputValue()).toBe("");
        await composer(a.page).fill(other);
        await a.page.locator('[data-draft-save="saved"]').waitFor();
        await release(late);
        await until(a.page, `p.views().some((v) => !${JSON.stringify([A])}.includes(v.sessionId))`);
        expect(
          await probe(a.page, (p) => p.activeSessionId()),
          "the late session is not selected",
        ).toBeNull();
        expect(await composer(a.page).inputValue(), "the new chat keeps its own words").toBe(other);
        const L = started.find((s) => s.command === late)!.sessionId;
        expect(
          await probe(a.page, (p) => p.transcript(null).join("\n")),
          "the late answer is not in the new chat",
        ).not.toContain("Telemachus");
        await openTracker(run, a.page, L);
        await until(a.page, `p.activeSessionId() === ${JSON.stringify(L)}`);
        await a.page.getByText("Noted: Word to Telemachus").first().waitFor();
        expect(
          await composer(a.page).inputValue(),
          "the late session's draft was its sent message, consumed",
        ).toBe("");
        expect(await probe(a.page, (p) => p.unbound()).then((u) => u.sort())).toEqual(
          [letter, other].sort(),
        );
        expect(
          started.filter((s) => s.command === late),
          "sent once",
        ).toHaveLength(1);
        expect(receivedChats.get(late), "one chat_message reached the host").toBe(1);

        // Full: the host keeps 100 drafts; the 101st is kept here and says so.
        // The host remembers idempotency keys after these drafts are deleted.
        const variant = run === separate ? "separate" : run.options.viewport!.width;
        const live = (await hostDrafts()).length;
        for (let i = live; i < 100; i++) {
          const id = `odysseus-filler-${i}-${variant}`;
          const res = await fetch(`${origin}/api/drafts/${id}`, {
            method: "PUT",
            headers: {
              origin,
              "content-type": "application/json",
              "if-match": "0",
              "idempotency-key": `${id}-k`,
            },
            body: JSON.stringify({ sessionId: null, text: `Supply list ${i}`, attachmentIds: [] }),
          });
          if (!res.ok) throw new Error(`filler ${i}: ${res.status} ${await res.text()}`);
        }
        await newChat(run, a.page);
        const overflow = `One more list for the raft ${tag}`;
        await composer(a.page).fill(overflow);
        await a.page.locator('[data-draft-save="full"]').waitFor({ timeout: 20_000 });
        expect(
          await a.page.locator("[data-draft-save]").getAttribute("data-draft-summary"),
        ).toMatch(/100 drafts saved/);
        expect(await composer(a.page).inputValue()).toBe(overflow);
        expect(
          (await hostDrafts()).some((x) => x.preview === overflow),
          "never claimed saved",
        ).toBe(false);
        expect(a.dialogs).toEqual([]);
        expect(
          aborted.filter((p) => p === plan || p === late),
          "nothing this test sent was aborted",
        ).toEqual([]);
      } finally {
        await b?.context.close();
        await a.context.close();
        gates.get(late)?.("ok");
        await clearHostDrafts();
      }
    }, 240_000);
  }

  for (const run of runs) {
    test(`${run.name}: on a host without composer files, a new chat holding only a staged track stays reachable through New chat and sends nothing; removing its track ends the entry (#1112)`, async () => {
      const tag = `(${run.name})`;
      const a = await device(run, { legacyHost: true });
      const plan = `Plan: Route to Pylos ${tag}`;
      const name = "ithaca-to-pylos-coastal-route-day-3.geojson";
      const route = Buffer.from(
        JSON.stringify({
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              properties: { name: "Ithaca to Pylos" },
              geometry: {
                type: "LineString",
                coordinates: [
                  [20.71, 38.37],
                  [20.95, 38.1],
                  [21.3, 37.6],
                  [21.69, 37.03],
                ],
              },
            },
          ],
        }),
      );
      const tab = (page: Page, label: string) =>
        page
          .getByRole("tab", { name: new RegExp(`^${label}`) })
          .locator("visible=true")
          .first();
      const remove = () => a.page.getByRole("button", { name: `Remove ${name}`, exact: true });
      const entry = () =>
        a.page
          .locator("[data-drafts-group] [data-draft-row] [role='button']")
          .locator("visible=true");
      /** The staged track is in this composer, read by the real host. */
      const chipReady = async () => {
        await remove().waitFor();
        try {
          await a.page.waitForFunction(
            (n) =>
              /km/.test(
                document
                  .querySelector(`[data-track-chip][aria-label^="${n}"]`)
                  ?.getAttribute("aria-label") ?? "",
              ),
            name,
          );
        } catch (error) {
          console.error(
            "STAGED_TRACK_CONNECTIVITY",
            JSON.stringify({
              bytes: route.length,
              ...(await a.page.evaluate(
                (n) => ({
                  online: navigator.onLine,
                  chip: document
                    .querySelector(`[data-track-chip][aria-label^="${n}"]`)
                    ?.getAttribute("aria-label"),
                }),
                name,
              )),
            }),
          );
          throw error;
        }
      };
      const openEntry = async () => {
        if (!wide(run)) await press(run, tab(a.page, "Sessions"));
        expect(await entry().count(), "one Draft entry").toBe(1);
        expect(await entry().first().getAttribute("aria-label")).toBe(
          "Draft: Draft with 1 track file, tracks in this tab only. Open draft.",
        );
        await press(run, entry().first());
        await until(a.page, "p.activeSessionId() === null && p.view() === 'chat'");
        await chipReady();
        expect(await composer(a.page).inputValue(), "no words appeared").toBe("");
      };
      try {
        await send(run, a.page, plan);
        await until(a.page, "p.activeSessionId() !== null");
        await a.page.getByText("Noted: Route to Pylos").first().waitFor();
        await newChat(run, a.page);
        expect(route.length, "the native picked track is nonempty").toBeGreaterThan(0);
        await withTrackOnline(a.page, async () => {
          await a.page
            .locator('input[type="file"][accept*=".gpx"]')
            .setInputFiles({ name, mimeType: "application/geo+json", buffer: route });
          await chipReady();
        });
        const before = started.length;

        // New chat by the palette from 480 up, and by Sessions' New conversation at every width.
        if (!phone(run)) {
          await press(
            run,
            a.page
              .getByRole("button", { name: /^All commands/ })
              .locator("visible=true")
              .first(),
          );
          await press(run, a.page.getByRole("option", { name: /^New chat/ }));
          await until(a.page, "p.activeSessionId() === null");
          expect(await remove().count(), "the new chat opens without the track").toBe(0);
          await openEntry();
        }
        if (!wide(run)) await press(run, tab(a.page, "Sessions"));
        await press(run, button(a.page, "New conversation"));
        await until(a.page, "p.activeSessionId() === null");
        expect(await remove().count(), "the new chat opens without the track").toBe(0);
        await openEntry();
        expect(started.length, "nothing was sent").toBe(before);

        // The last track removed: out of Drafts, the field focused, nothing asked.
        await press(run, remove());
        await remove().waitFor({ state: "detached" });
        expect(
          await a.page.evaluate(
            () => document.activeElement?.matches("textarea[data-composer]") ?? false,
          ),
          "focus is in the field",
        ).toBe(true);
        if (!wide(run)) await press(run, tab(a.page, "Sessions"));
        expect(await a.page.locator("[data-drafts-group]").count(), "no Draft entry is left").toBe(
          0,
        );
        expect(await confirmations(a.page)).toBe(0);
        expect(a.dialogs).toEqual([]);
        expect(started.length, "nothing was sent").toBe(before);
      } finally {
        await a.context.close();
        await clearHostDrafts();
      }
    }, 120_000);
  }
});

describe.skipIf(!executablePath)(
  "on a host without composer files, a staged track guards the tab it lives in",
  () => {
    const name = "ithaca-to-pylos-coastal-route-day-3.geojson";
    const route = Buffer.from(
      JSON.stringify({
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { name: "Ithaca to Pylos" },
            geometry: {
              type: "LineString",
              coordinates: [
                [20.71, 38.37],
                [20.95, 38.1],
                [21.3, 37.6],
                [21.69, 37.03],
              ],
            },
          },
        ],
      }),
    );
    const remove = (page: Page) =>
      page.getByRole("button", { name: `Remove ${name}`, exact: true });
    const loads = (page: Page) =>
      page.evaluate(() => (window as unknown as { __loads: number }).__loads);

    /** A browser reload: whether Chromium asked first, and whether a new document loaded. */
    async function reload(a: Device): Promise<{ asked: boolean; reloaded: boolean }> {
      const before = await loads(a.page);
      const asked = a.dialogs.length;
      // A refused confirmation leaves the reload waiting forever: bounded.
      const done = a.page.reload({ timeout: 4_000 }).then(
        () => true,
        () => false,
      );
      const prompt = a.page.waitForEvent("dialog", { timeout: 4_000 }).then(
        () => true,
        () => false,
      );
      // Asked: wait out the bound, so a navigation the refusal failed to stop is seen.
      if (await Promise.race([done.then(() => false), prompt])) await done;
      else if (await done) await until(a.page, "p?.connected()");
      return {
        asked: a.dialogs.slice(asked).includes("beforeunload"),
        reloaded: (await loads(a.page)) === before + 1,
      };
    }

    /** Session A, then a staged track in A's composer, then a new chat in view. Returns A. */
    async function stageInA(run: Run, a: Device, tag: string): Promise<string> {
      await send(run, a.page, `Plan: Route to Pylos ${tag}`);
      await until(a.page, "p.activeSessionId() !== null");
      await a.page.getByText("Noted: Route to Pylos").first().waitFor();
      const id = (await probe(a.page, (p) => p.activeSessionId()))!;
      expect(route.length, "the native picked track is nonempty").toBeGreaterThan(0);
      await withTrackOnline(a.page, async () => {
        await a.page
          .locator('input[type="file"][accept*=".gpx"]')
          .setInputFiles({ name, mimeType: "application/geo+json", buffer: route });
        await remove(a.page).waitFor();
        await a.page.waitForFunction(
          (n) =>
            /km/.test(
              document
                .querySelector(`[data-track-chip][aria-label^="${n}"]`)
                ?.getAttribute("aria-label") ?? "",
            ),
          name,
        );
      });
      await newChat(run, a.page);
      expect(await remove(a.page).count(), "A is not in view").toBe(0);
      expect(await probe(a.page, (p) => p.staged()), "A holds the track").toBe(true);
      return id;
    }

    /** Back in A, its last track ends: removed by its chip, or sent with a message the host accepts. */
    async function end(run: Run, a: Device, id: string, ending: "removed" | "sent", tag: string) {
      await openFromSessions(run, a.page, id);
      await remove(a.page).waitFor();
      if (ending === "removed") {
        await press(run, remove(a.page));
      } else {
        const before = started.length;
        await send(run, a.page, `Note: Which harbour on this route? ${tag}`);
        await untilCondition(() => started.length !== before, "the message went to A", 10_000);
        expect(started.at(-1)?.sessionId, "the message went to A").toBe(id);
        expect(started.at(-1)?.prompt, "the track went with it").toStartWith(
          `Note: Which harbour on this route? ${tag}\n\n<brain-track-files>`,
        );
      }
    }

    for (const run of leaveRuns)
      for (const ending of ["removed", "sent"] as const) {
        test(`${run.name}: a reload asks while A holds a staged track out of view, and not once it is ${ending}`, async () => {
          const tag = `(${run.name}, leave, ${ending})`;
          const a = await device(run, { update: true, legacyHost: true });
          try {
            // Nothing staged: nothing asked.
            await press(run, composer(a.page));
            expect(await reload(a), "no staged track: the reload proceeds").toEqual({
              asked: false,
              reloaded: true,
            });

            const id = await stageInA(run, a, tag);
            expect(await reload(a), "Chromium asks, and the refusal keeps the page").toEqual({
              asked: true,
              reloaded: false,
            });
            expect(await probe(a.page, (p) => p.staged()), "A's track is still staged").toBe(true);

            await end(run, a, id, ending, tag);
            await until(a.page, "!p.staged()");
            expect(
              await reload(a),
              `the track ${ending}: the reload proceeds without asking`,
            ).toEqual({ asked: false, reloaded: true });
            expect(a.dialogs, "one confirmation, for the staged track").toEqual(["beforeunload"]);
            expect(await confirmations(a.page)).toBe(0);
          } finally {
            await a.context.close();
            await clearHostDrafts();
          }
        }, 120_000);

        test(`${run.name}: a waiting update holds while A holds a staged track, then reloads once without asking when it is ${ending}`, async () => {
          const tag = `(${run.name}, update, ${ending})`;
          const a = await device(run, { update: true, legacyHost: true });
          try {
            const id = await stageInA(run, a, tag);
            const before = await loads(a.page);
            const errors: string[] = [];
            a.page.on("pageerror", (error) => errors.push(error.message));
            const check = await a.page.evaluate(() =>
              (window as unknown as { __worker: { takeover(): unknown } }).__worker.takeover(),
            );
            await a.page.waitForTimeout(500);
            expect(errors, "worker installation raised no page error").toEqual([]);
            expect(check, "the page requested a readiness check").toEqual({
              type: "CHECK_UPDATE",
              changed: false,
            });
            expect(await loads(a.page), "the update waits for the staged track").toBe(before);

            await end(run, a, id, ending, tag);
            // The takeover's own reload: a script navigation, which a stale guard would ask about and stop.
            const loaded = () =>
              loads(a.page).then(
                (n) => n === before + 1,
                () => false,
              );
            const deadline = Date.now() + watchdogMs(15_000);
            while (a.dialogs.length === 0 && !(await loaded()) && Date.now() < deadline)
              await Bun.sleep(25);
            expect(a.dialogs, "the takeover's reload asks nothing").toEqual([]);
            expect(await loaded(), "the update reloads once the track is gone").toBe(true);
            await until(a.page, "p?.connected()");
            await a.page.waitForTimeout(1_000);
            expect(await loads(a.page), "exactly one reload").toBe(before + 1);
            expect(a.dialogs, "nothing asked").toEqual([]);
          } finally {
            await a.context.close();
            await clearHostDrafts();
          }
        }, 120_000);
      }
  },
);
