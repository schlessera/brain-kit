import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Route } from "playwright";
import type { SessionRecovery } from "@schlessera/brain-ui-sdk/protocol";
import { until as untilCondition } from "../../../tests/helpers/until.js";
import { expectQuestionCall } from "./fixtures/question-call";
import { runtimeHookPhases } from "./fixtures/runtime-hook-phases";
import { runtimePackageBuild } from "./fixtures/runtime-package-build";
import {
  answers,
  app,
  ASKS,
  browser,
  button,
  clearHostDrafts,
  device,
  drawn,
  dropConnections,
  executablePath,
  neverDone,
  newChat,
  openTracker,
  origin,
  port,
  press,
  probe,
  release,
  restartHost,
  runs,
  send,
  settleCase,
  startCase,
  setUp,
  tearDown,
  terminalRecovery,
  until,
  waitForHostIdle,
  wide,
  type ApprovalInput,
  type AskKind,
  type Run,
  type View,
} from "./parallel-sessions-harness";

const questionTools: Record<AskKind, string> = {
  "Ask user": "ask_user",
  "Ask list": "ask_user_list",
  "Ask rank": "ask_user_rank",
  "Ask form": "ask_user_form",
};

// Summary and recovery across reconnect, reload and host restart.
let server: ReturnType<typeof Bun.serve> | undefined;
const hook = runtimeHookPhases("parallel-sessions-summary-runtime.test.ts");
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
  test("a composer resize behind Files offers the unseen end of the turn without scrolling", async () => {
    const run = runs.find(wide)!;
    const { page, context, approvals } = await device(run);
    const prompt = "Hold: Steer for Ithaca";
    try {
      await send(run, page, prompt);
      await until(page, "p.activeSessionId() !== null && p.streaming(p.activeSessionId())");
      const id = (await probe(page, (p) => p.activeSessionId()))!;
      const tracker = `p.views().find((v) => v.sessionId === ${JSON.stringify(id)})`;
      await newChat(run, page);
      await until(page, `${tracker}?.state === "running"`);
      await openTracker(run, page, id);
      await until(page, `p.activeSessionId() === ${JSON.stringify(id)}`);
      await page.getByText("Day 40: the wax held, and the crew rowed on.").first().waitFor();
      const tab = (name: RegExp) => page.getByRole("tab", { name }).locator("visible=true").first();
      await press(run, tab(/^Files/));
      await release(prompt);
      await until(page, `${tracker}?.state === "done"`);
      // The result marks the tracker done before the final journal updates
      // and idle. Those still commit transcript entries and can legitimately
      // re-tail the chat. Measure a viewport-only change after this turn.
      const turnId = await probe(
        page,
        (p) => p.views().find((v) => v.sessionId === p.activeSessionId())?.turnId,
      );
      await waitForHostIdle(approvals, id, turnId);
      await until(page, `p.recoveryReads()[${JSON.stringify(id)}]?.complete === true`);
      await page.getByText("Landed: Steer for Ithaca").first().waitFor({ state: "attached" });

      const resize = (pixels: number) =>
        page.evaluate(async (growth) => {
          const scroller = document.querySelector("[data-reading-column]")!.parentElement!;
          const top = scroller.scrollTop;
          const frame = document.querySelector<HTMLElement>("div[data-composer]")!;
          frame.style.paddingBottom = `${growth}px`;
          // Let layout and ResizeObserver run. Never scroll the transcript.
          await new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          );
          return {
            moved: scroller.scrollTop !== top,
            gap: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
          };
        }, pixels);
      expect(await resize(24)).toEqual({ moved: false, gap: 24 });
      await press(run, tab(/^Chat/));
      expect(
        await probe(page, (p) => p.views().find((v) => v.sessionId === p.activeSessionId())),
      ).toMatchObject({
        state: "done",
        cleared: false,
      });
      const disc = button(page, "Scroll to latest");
      expect(await disc.isVisible(), "the finished turn is 24 px below the viewport").toBe(true);
      await press(run, disc);
      await until(page, `${tracker}?.cleared === true`);
      await disc.waitFor({ state: "hidden" });
      // With the original 24px of padding still in place, straddle the
      // ordinary following threshold in both directions.
      for (const gap of [19, 20, 19]) {
        expect(await resize(24 + gap)).toEqual({ moved: false, gap });
        await disc.waitFor({ state: gap >= 20 ? "visible" : "hidden" });
      }
    } finally {
      await context.close();
    }
  });

  for (const run of runs) {
    for (const touch of run.options.hasTouch
      ? [
          undefined,
          { holdMs: 0, motion: "reduce" as const },
          { holdMs: 150, motion: "reduce" as const },
          { holdMs: 0, motion: "no-preference" as const },
          { holdMs: 0, motion: "reduce" as const, refused: true },
        ]
      : [undefined]) {
      const approvalRun: Run = touch
        ? { ...run, options: { ...run.options, reducedMotion: touch.motion } }
        : run;
      const refused = touch && "refused" in touch;
      const activation = refused
        ? " [refused send recovery]"
        : touch
          ? ` [native touch, ${touch.holdMs}ms, motion=${touch.motion}]`
          : "";
      test(`${run.name}${activation}: an approval, all four question forms and running work fold into a summary; a reconnect, a reload and a host restart keep them, and none reads done`, async () => {
        const tag = `(${run.name}${activation})`;
        const a = await device(approvalRun);
        const approve = `Approve: Seal the crew's ears ${tag}`;
        const asks = (Object.keys(ASKS) as AskKind[]).map(
          (kind) => `${kind}: Plan the raft, ${kind.toLowerCase()} ${tag}`,
        );
        const hold = `Hold: Keep watch on the cliffs ${tag}`;
        const ids: Record<string, string> = {};
        // Reproduce a leave-read lost during the socket drop and a slower
        // native reconnect response. This one responsive case owns the fault;
        // every response still comes from the real host, with real Chrome.
        const delayedRecovery = run.name === "1279 desktop, dark, fine pointer";
        let interruptedRead: Route | undefined;
        let recoveryAttempt = 0;
        const recoveryEvidence: Array<{ attempt: number; status: number; body: SessionRecovery }> =
          [];
        try {
          // Six sessions, each left by New chat while it waits on the reader
          // or still runs.
          for (const prompt of [approve, ...asks, hold]) {
            await send(run, a.page, prompt);
            await until(
              a.page,
              `p.activeSessionId() !== null && !${JSON.stringify(Object.values(ids))}.includes(p.activeSessionId())`,
            );
            ids[prompt] = (await probe(a.page, (p) => p.activeSessionId()))!;
            if (prompt === approve) {
              await a.page.locator("[data-approval-card]").waitFor();
            } else if (prompt !== hold) {
              await a.page.locator("[data-ask-waiting]").first().waitFor();
              const kind = prompt.split(":", 1)[0] as AskKind;
              await expectQuestionCall(
                a.page,
                "parallel-scripted",
                "mcp__brain-ui__",
                questionTools[kind],
              );
            } else {
              await a.page.getByText("Setting out: Keep watch on the cliffs").first().waitFor();
            }
            if (prompt === hold && delayedRecovery) {
              await a.context.route(`**/api/sessions/${ids[hold]}/recovery`, async (route) => {
                const attempt = ++recoveryAttempt;
                const response = await route.fetch();
                recoveryEvidence.push({
                  attempt,
                  status: response.status(),
                  body: (await response.json()) as SessionRecovery,
                });
                if (attempt === 1) {
                  interruptedRead = route;
                  return;
                }
                if (attempt === 2) await Bun.sleep(750);
                await route.fulfill({ response });
              });
            }
            await newChat(run, a.page);
          }
          const all = Object.values(ids);
          const expected = (v: View) =>
            v.sessionId === ids[approve]
              ? v.state === "needs_you" && v.pendingKind === "approval"
              : v.sessionId === ids[hold]
                ? v.state === "running"
                : v.state === "needs_you" && v.pendingKind === "question";
          const states = async () => probe(a.page, (p) => p.views());
          await until(
            a.page,
            `p.views().length === 6 && p.views().every((v) => v.state === "needs_you" || v.state === "running")`,
          );
          for (const v of await states())
            expect(expected(v), `${v.sessionId}: ${v.state} ${v.pendingKind}`).toBe(true);
          // Needs you sorts first; running last.
          expect((await states()).at(-1)!.sessionId, "running sorts after needs you").toBe(
            ids[hold],
          );
          await neverDone(run, a.page, all);

          // Overflow: below 1280 the most urgent pill and a summary of the rest,
          // whose sheet lists all six; from 1280 the pane's Working lists all six.
          if (wide(run)) {
            await until(
              a.page,
              `document.querySelectorAll("section[data-sessions-pane] [data-working-row]").length === 6`,
            );
            expect((await drawn(run, a.page)).sort()).toEqual([...all].sort());
          } else {
            const summary = a.page.locator(
              '[data-row-half="left"] [data-strip-summary="overflow"]',
            );
            await summary.waitFor();
            expect(await drawn(run, a.page), "one pill beside the summary").toHaveLength(1);
            expect(await summary.getAttribute("aria-label")).toMatch(
              /^5 more working sessions: .*\. Open list\.$/,
            );
            const box = (await summary.boundingBox())!;
            expect(box.height, "the summary is a 44px target").toBeGreaterThanOrEqual(43.5);
            await press(run, summary);
            const sheet = a.page.locator("[data-working-sheet]");
            await sheet.waitFor();
            expect(
              (
                await sheet
                  .locator("[data-session]")
                  .evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.session!))
              ).sort(),
              "the sheet lists all six",
            ).toEqual([...all].sort());
            await a.page.keyboard.press("Escape");
            await sheet.waitFor({ state: "detached" });
          }

          // A dropped connection: the same six, still unfinished.
          const opened = a.sockets.length;
          if (delayedRecovery) {
            await until(
              a.page,
              `p.recoveryReads()[${JSON.stringify(ids[hold])}]?.complete === false`,
            );
            await untilCondition(
              () => interruptedRead !== undefined,
              "the old socket's native recovery response is held",
              15_000,
            );
            expect(
              interruptedRead,
              "the old socket's native recovery response is held",
            ).toBeDefined();
          }
          await dropConnections();
          if (interruptedRead) await interruptedRead.abort("connectionreset");
          // The page notices and opens a new socket to the host.
          await untilCondition(
            () => a.sockets.length !== opened,
            "a new socket after the drop",
            30_000,
          );
          expect(a.sockets.length, "a new socket after the drop").toBeGreaterThan(opened);
          await until(a.page, "p.connected()", 30_000);
          await until(a.page, "p.views().length === 6 && p.views().every((v) => v.settled)");
          // `settled` can still describe the previous connection, including
          // its failed leave-read. Await each actual read started by this
          // socket's hello; a completed unavailable result must still fail
          // the unchanged needs-you/running assertions below.
          await until(
            a.page,
            `${JSON.stringify(all)}.every(id => { const read = p.recoveryReads()[id]; return read?.socket === p.socketOpens() && read.complete; })`,
          );
          console.log(
            "PARALLEL_RECONNECT_READ_RECEIPT",
            JSON.stringify({
              reads: await probe(a.page, (p) => p.recoveryReads()),
              views: await states(),
              recoveryEvidence,
              frames: a.approvals.filter((entry) => entry.socket >= opened),
            }),
          );
          for (const v of await states())
            expect(
              expected(v),
              `after reconnect, ${v.sessionId}: ${v.state} ${v.pendingKind}`,
            ).toBe(true);
          await neverDone(run, a.page, all);

          // A reload whose recovery reads fail: the running session can't be
          // checked, a question the host hands over again still needs you, and
          // none reads done.
          await a.context.route("**/api/sessions/*/recovery", (route) => route.abort());
          await a.page.reload();
          await until(a.page, "p?.connected()");
          // The host hands the questions over again, but the running session
          // comes back only from this root's own stored set.
          await until(a.page, "p.views().length >= 5 && p.views().every((v) => v.settled)");
          await a.page.waitForTimeout(500);
          expect(
            (await states()).map((v) => v.sessionId).sort(),
            "the stored set brings every tracker back",
          ).toEqual([...all].sort());
          await until(
            a.page,
            `p.views().find((v) => v.sessionId === ${JSON.stringify(ids[hold])})?.state === "cant_check"`,
          );
          for (const v of await states())
            expect(["needs_you", "cant_check"], `unreadable, ${v.sessionId}`).toContain(v.state);
          await neverDone(run, a.page, all);
          // The reads come back: the host's own answer, restored, and a cold
          // load announces nothing.
          await a.context.unroute("**/api/sessions/*/recovery");
          await a.page.reload();
          await until(a.page, "p?.connected()");
          await until(
            a.page,
            "p.views().length === 6 && p.views().every((v) => v.settled && v.state !== 'cant_check')",
          );
          for (const v of await states())
            expect(expected(v), `after reload, ${v.sessionId}: ${v.state} ${v.pendingKind}`).toBe(
              true,
            );
          await a.page.waitForTimeout(500);
          expect(await probe(a.page, (p) => p.spoken()), "a reload announces nothing").toEqual([]);

          // The approval, opened from its tracker after the reload: its card is
          // restored, answering it finishes the turn, and seeing that clears it.
          await openTracker(run, a.page, ids[approve]!);
          await until(a.page, `p.activeSessionId() === ${JSON.stringify(ids[approve])}`);
          const card = a.page.locator("[data-approval-card]");
          await card.waitFor();
          expect(answers.has(approve), "nothing answered by opening").toBe(false);
          const original = a.approvals
            .map((entry) => entry.frame)
            .find(
              (frame) => frame.type === "tool_approval_request" && frame.sessionId === ids[approve],
            );
          expect(original?.type, "the original approval request was observed").toBe(
            "tool_approval_request",
          );
          if (original?.type !== "tool_approval_request")
            throw new Error("Missing original approval request");
          expect(original.turnId, "the host bound the approval to a turn").toBeTruthy();
          const replies = () =>
            a.approvals.filter(
              ({ event, frame }) =>
                event === "framesent" &&
                frame.type === "tool_approval" &&
                frame.toolUseId === original.toolUseId,
            );
          expect(replies(), "opening and restoring never sends an approval").toHaveLength(0);
          try {
            if (refused) {
              server!.stop(true);
              server = undefined;
              await until(a.page, "!p.connected()");
              await press(run, card.getByRole("button", { name: "Allow", exact: true }));
              expect(replies(), "a disconnected click sends no approval").toHaveLength(0);
              expect(answers.has(approve), "a disconnected click settles no host decision").toBe(
                false,
              );
              const tools = await a.page.evaluate(
                (id) =>
                  (
                    window as unknown as {
                      __parallel: {
                        approvalTools: (id: string) => Array<{ id: string; status: string }>;
                      };
                    }
                  ).__parallel.approvalTools(id),
                ids[approve]!,
              );
              expect(
                tools.find((tool) => tool.id === original.toolUseId)?.status,
                "a refused send keeps the original tool pending locally",
              ).toBe("pending_approval");
              expect(
                await card.getByRole("button", { name: "Allow", exact: true }).count(),
                "a refused send keeps the original control available",
              ).toBe(1);
              server = Bun.serve({
                hostname: "127.0.0.1",
                port,
                fetch: app!.fetch,
                websocket: app!.websocket,
              });
              await until(a.page, "p.connected()", 30_000);
              await card.getByRole("button", { name: "Allow", exact: true }).waitFor();
              expect(
                replies(),
                "reconnect does not send the unsent decision automatically",
              ).toHaveLength(0);
            }
            const allow = card.getByRole("button", { name: "Allow", exact: true });
            if (touch && !refused) {
              // A reader can touch a visible card before its entrance settles.
              // No stable-element wait, second tap or synthetic DOM click (#1217).
              await allow.scrollIntoViewIfNeeded();
              const box = (await allow.boundingBox())!;
              const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
              expect(
                await a.page.evaluate(
                  ({ x, y }) =>
                    document.elementFromPoint(x, y)?.closest('button, [role="button"]')
                      ?.textContent,
                  point,
                ),
                "the native gesture targets the visible Allow control",
              ).toContain("Allow");
              const cdp = await a.context.newCDPSession(a.page);
              try {
                await cdp.send("Input.dispatchTouchEvent", {
                  type: "touchStart",
                  touchPoints: [point],
                });
                if (touch.holdMs) await Bun.sleep(touch.holdMs);
                await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
              } finally {
                await cdp.detach();
              }
            } else await press(run, allow);
            // `cleared` means seen (D52 §4), and may already be true while the
            // card still waits. It cannot prove delivery or completion (#1217).
            await untilCondition(
              () => replies().length > 0,
              "Allow emits a reply for the original approval",
              5_000,
            );
            expect(
              replies(),
              "Allow emits exactly one reply for the original approval",
            ).toHaveLength(1);
            if (touch && !refused) {
              const inputs = await a.page.evaluate(
                () =>
                  (window as unknown as { __approvalTouches: ApprovalInput[] }).__approvalTouches,
              );
              const down = inputs.find(
                (event) => event.type === "pointerdown" && event.target?.trim() === "Allow",
              );
              const up = inputs.find(
                (event) => event.type === "pointerup" && event.target?.trim() === "Allow",
              );
              expect(down, "the native touch reached Allow").toBeDefined();
              expect(up, "the native touch ended on Allow").toBeDefined();
              expect(up!.node, "the same control survives the gesture").toBe(down!.node);
              expect(up!.connected, "the control stays mounted until the gesture ends").toBe(true);
              expect(
                Math.abs(up!.y! - down!.y!),
                "the approval target stays still through the gesture",
              ).toBeLessThan(0.5);
              expect(
                inputs.filter(
                  (event) => event.type === "click" && event.target?.trim() === "Allow",
                ),
                "the gesture generated exactly one click",
              ).toHaveLength(1);
            }
            expect(replies()[0]!.frame).toMatchObject({
              type: "tool_approval",
              toolUseId: original.toolUseId,
              turnId: original.turnId,
              channel: "card",
            });
            await untilCondition(
              () => answers.has(approve),
              "the backend settled the original approval",
              5_000,
            );
            expect(answers.get(approve), "the backend settled the original approval").toBe("allow");
            await a.page
              .getByText("Sealed: Seal the crew's ears.", { exact: true })
              .first()
              .waitFor({ state: "attached" });
            await until(
              a.page,
              `p.views().some((v) => v.sessionId === ${JSON.stringify(ids[approve])} && v.turnId === ${JSON.stringify(original.turnId)} && v.state === "done" && v.cleared)`,
            );
            expect(
              a.approvals
                .filter(
                  ({ event, frame }) =>
                    event === "framereceived" &&
                    frame.type === "tool_result" &&
                    frame.toolUseId === original.toolUseId,
                )
                .map(({ frame }) => frame),
            ).toEqual([
              expect.objectContaining({
                type: "tool_result",
                sessionId: ids[approve],
                turnId: original.turnId,
                isError: false,
                output: "Ears sealed.",
              }),
            ]);
            const recovery = await terminalRecovery(a.approvals, ids[approve]!, original.turnId!);
            expect(recovery).toMatchObject({
              sessionId: ids[approve],
              latest: { turnId: original.turnId, state: "terminal", outcome: "success" },
              pending: [],
            });
            expect(replies(), "completion introduced no duplicate decision").toHaveLength(1);
            for (const v of (await states()).filter((v) => v.sessionId !== ids[approve])) {
              expect(expected(v), `approval completion does not settle ${v.sessionId}`).toBe(true);
              expect(v.cleared, `approval completion does not clear ${v.sessionId}`).toBe(false);
            }
          } catch (error) {
            // Keep the failed assertion, plus evidence separating a missed
            // gesture, a missing/wrong reply and a host that did not settle.
            const [touches, views, records, recovery] = await Promise.allSettled([
              a.page.evaluate(
                () => (window as unknown as { __approvalTouches: unknown[] }).__approvalTouches,
              ),
              states(),
              probe(a.page, (p) => p.records()),
              fetch(`${origin}/api/sessions/${ids[approve]}/recovery`).then((response) =>
                response.json(),
              ),
            ]);
            console.error(
              "Restored approval diagnostic",
              JSON.stringify({
                run: `${run.name}${activation}`,
                runtime: Bun.version,
                browser: browser!.version(),
                original,
                frames: a.approvals,
                answer: answers.get(approve) ?? null,
                touches,
                views,
                records,
                recovery,
                tools: await a.page.evaluate(
                  (id) =>
                    (
                      window as unknown as {
                        __parallel: { approvalTools: (id: string) => unknown };
                      }
                    ).__parallel.approvalTools(id),
                  ids[approve]!,
                ),
              }),
            );
            throw error;
          }

          // A normal host restart ends the running turn and the waiting
          // questions with the process. The trackers stay, and none reads done.
          await restartHost();
          await until(a.page, "p.connected()", 30_000);
          await a.page.reload();
          await until(a.page, "p?.connected()");
          const left = all.filter((id) => id !== ids[approve]);
          // The host no longer holds any of this work, so only the root's own
          // stored set can bring these trackers back.
          await until(
            a.page,
            `${JSON.stringify(left)}.every((id) => p.views().some((v) => v.sessionId === id && v.settled && !v.cleared))`,
          );
          expect(
            (await states()).map((v) => v.sessionId).sort(),
            "the trackers survive a restart and a reload",
          ).toEqual(expect.arrayContaining([...left].sort()));
          await neverDone(run, a.page, left);
          for (const v of (await states()).filter((x) => left.includes(x.sessionId))) {
            expect(
              ["failed", "cancelled", "unknown"],
              `after a restart, ${v.sessionId} is ${v.state}`,
            ).toContain(v.state);
          }
          expect(a.dialogs).toEqual([]);
        } finally {
          await a.context.close();
          // Questions still waiting would reach the next test's page.
          await restartHost();
          await clearHostDrafts();
        }
      }, 240_000);
    }
  }
});
