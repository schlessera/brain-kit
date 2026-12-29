import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { runtimeHookPhases } from "./fixtures/runtime-hook-phases";
import { runtimePackageBuild } from "./fixtures/runtime-package-build";
import {
  aborted,
  answers,
  button,
  clearHostDrafts,
  composer,
  confirmations,
  device,
  drawn,
  executablePath,
  gates,
  hostUntil,
  neverDone,
  newChat,
  openFromSessions,
  openTracker,
  press,
  probe,
  release,
  runs,
  SAIL,
  scrollUp,
  send,
  settleCase,
  startCase,
  setUp,
  started,
  tearDown,
  titles,
  trackerControl,
  until,
} from "./parallel-sessions-harness";

// Actor approvals and trackers during parallel turns and a queued follow-up.
let server: ReturnType<typeof Bun.serve> | undefined;
const hook = runtimeHookPhases("parallel-sessions-trackers-runtime.test.ts");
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
  for (const run of runs) {
    test(`${run.name}: Actor approvals offer once, always and deny with the full input`, async () => {
      for (const choice of ["Allow once", "Always allow", "Deny"] as const) {
        const a = await device(run);
        const prompt = `Actorapprove: Sea charts ${choice} (${run.name})`;
        try {
          await send(run, a.page, prompt);
          const card = a.page.locator("[data-approval-card]");
          try {
            await card.waitFor();
          } catch (error) {
            console.error(
              "ACTOR_BROWSER_PENDING",
              JSON.stringify({
                started: started.filter((s) => s.command === prompt),
                frames: a.approvals.map((f) => f.frame),
                body: await a.page.locator("body").innerText(),
              }),
            );
            throw error;
          }
          for (const label of ["Allow once", "Always allow", "Deny"])
            expect(
              await card
                .getByRole("button", {
                  name: label === "Always allow" ? /^Always allow\b/ : label,
                  exact: true,
                })
                .count(),
            ).toBe(1);
          await press(run, card.getByRole("button", { name: "Full input · 1 field", exact: true }));
          expect(await card.locator("[data-apify-full-input]").textContent()).toContain(
            "Record the harbour notices",
          );
          await press(
            run,
            card.getByRole("button", {
              name: choice === "Always allow" ? /^Always allow\b/ : choice,
              exact: true,
            }),
          );
          await a.page.getByText("Actor answered:", { exact: false }).first().waitFor();
          expect(answers.get(prompt), "ACTOR_BROWSER_DECISION").toMatchObject(
            choice === "Deny" ? { behavior: "deny" } : { behavior: "allow" },
          );
          expect(
            (answers.get(prompt) as { always?: boolean }).always,
            "ACTOR_BROWSER_ALWAYS_SCOPE",
          ).toBe(choice === "Always allow" ? true : undefined);
        } finally {
          await a.context.close();
          await clearHostDrafts();
        }
      }
    }, 120_000);
    test(`${run.name}: A and B stream side by side; trackers follow success, failure and a queued follow-up, and clear only once seen`, async () => {
      const tag = `(${run.name})`;
      const a = await device(run, { clock: true });
      const pa = `Hold: Sail past the Sirens ${tag}`;
      const pb = `Hold: Row through Scylla's strait ${tag}`;
      const draftA = `Hold: Then bind me to the mast ${tag}`;
      const pc = `Hold: Row on to Thrinacia ${tag}`;
      const state = (id: string) => `p.views().find((v) => v.sessionId === ${JSON.stringify(id)})`;
      // Announcements keep the label they first spoke. Before the session
      // list supplies the host title, the label falls back to the prompt.
      const listed = (id: string) =>
        `p.listedTitle(${JSON.stringify(id)}) === ${JSON.stringify(titles.get(id))}`;
      try {
        // A streams in the session in view: nothing is tracked while it is watched.
        await send(run, a.page, pa);
        await until(a.page, "p.activeSessionId() !== null && p.streaming(p.activeSessionId())");
        const A = (await probe(a.page, (p) => p.activeSessionId()))!;
        await a.page.getByText("Setting out: Sail past the Sirens").first().waitFor();
        const watched = await probe(a.page, (p) => ({
          active: p.activeSessionId(),
          views: p.views(),
        }));
        expect(
          watched.views,
          "a watched session is not tracked: " + JSON.stringify(watched),
        ).toEqual([]);

        // A's own unsent words and image, typed while it streams, saved on the host.
        await composer(a.page).fill(draftA);
        await a.page
          .locator('input[type="file"][accept="image/*"]:not([capture])')
          .setInputFiles({ name: "sail.png", mimeType: "image/png", buffer: SAIL });
        await until(a.page, "p.draft().images === 1");
        await a.page.locator('[data-draft-save="saved"]').waitFor();
        await hostUntil((d) =>
          d.some(
            (x) =>
              x.sessionId === A &&
              (x.attachmentCount ?? 0) + (x.fileCount ?? 0) === 1 &&
              x.preview === draftA,
          ),
        );

        // Leaving A mid-stream: an empty composer, A tracked as running, and
        // neither a confirmation nor an abort.
        await newChat(run, a.page);
        expect(await composer(a.page).inputValue(), "New chat opens empty").toBe("");
        expect(await a.page.locator("[data-composer] img").count()).toBe(0);
        // Once the host has answered for it and the session list has been
        // read again (its lastActiveAt is newer than the leave), A is still
        // not done: it is running.
        await until(a.page, `${state(A)}?.settled === true`);
        await a.page.waitForTimeout(500);
        await neverDone(run, a.page, [A]);
        await until(a.page, `${state(A)}?.state === "running"`);
        await trackerControl(run, a.page, A).waitFor();

        // B streams in the new chat; nothing of A reaches it.
        await send(run, a.page, pb);
        await until(
          a.page,
          `p.activeSessionId() !== null && p.activeSessionId() !== ${JSON.stringify(A)}`,
        );
        const B = (await probe(a.page, (p) => p.activeSessionId()))!;
        await a.page.getByText("Setting out: Row through Scylla's strait").first().waitFor();
        const inB = (await probe(a.page, (p) => p.transcript(p.activeSessionId()))).join("\n");
        expect(inB, "B's transcript is B's").toContain("Scylla");
        expect(inB, "and holds nothing of A").not.toContain("Sirens");
        expect(await probe(a.page, (p) => p.views().map((v) => v.sessionId))).toEqual([A]);

        // Leaving B: two trackers, both running, drawn where the width puts them.
        await newChat(run, a.page);
        await until(
          a.page,
          "p.views().length === 2 && p.views().every((v) => v.state === 'running')",
        );
        await trackerControl(run, a.page, B).waitFor();
        expect((await drawn(run, a.page)).sort(), "both drawn").toEqual([A, B].sort());
        await neverDone(run, a.page, [A, B]);

        // B's failure and A's running age both use the listed titles.
        await until(a.page, `${listed(A)} && ${listed(B)}`);
        // B's recovery reads from here on answer only after the clock moves,
        // as a slow read under load does (#3414): the fake clock also runs
        // the read's timeout, so the fast-forward below cuts B's read short.
        let answerB!: () => void;
        const slowB = new Promise<void>((resolve) => {
          answerB = resolve;
        });
        const readsB = `**/api/sessions/${B}/recovery`;
        await a.context.route(readsB, async (route) => {
          await slowB;
          await route.continue().catch(() => {});
        });
        await release(pb, "fail");
        await until(a.page, `${state(B)}?.state === "failed"`);
        await until(a.page, "p.spoken().length >= 1");
        await a.page.waitForTimeout(300);
        expect(await probe(a.page, (p) => p.spoken()), "B's failure is spoken once").toEqual([
          `${titles.get(B)} failed.`,
        ]);
        await until(a.page, `p.recoveryReads()[${JSON.stringify(B)}]?.complete === false`);

        // Two minutes pass: A's age is redrawn, and nothing is announced for
        // it. B's cut-short read makes B "can't check" until the next read
        // answers it failed again: the same failure, which is not a change.
        await a.page.clock.fastForward("02:05");
        await until(a.page, `${state(B)}?.state === "cant_check"`);
        answerB();
        await a.context.unroute(readsB);
        await until(a.page, `${state(B)}?.state === "failed"`);
        const age = trackerControl(run, a.page, A).first();
        await a.page.waitForFunction(
          (el) => el?.textContent?.includes("running · 2m") ?? false,
          await age.elementHandle(),
          { timeout: 10_000 },
        );
        expect(await age.getAttribute("aria-label")).toBe(
          `${titles.get(A)}, running, 2m. Open session.`,
        );
        expect(await probe(a.page, (p) => p.spoken()), "a ticking age announces nothing").toEqual([
          `${titles.get(B)} failed.`,
        ]);

        // Opening A by its tracker: A's own text and image come back. A is
        // still running, so selecting it acknowledged nothing.
        await openTracker(run, a.page, A);
        await until(a.page, `p.activeSessionId() === ${JSON.stringify(A)}`);
        await until(
          a.page,
          `p.draft().text === ${JSON.stringify(draftA)} && p.draft().images === 1`,
        );
        expect(await composer(a.page).inputValue(), "A's words are back").toBe(draftA);
        await a.page.locator("[data-composer] img").first().waitFor();
        expect(await a.page.locator("[data-composer] img").count(), "and A's image").toBe(1);
        await a.page.waitForTimeout(300);
        expect(
          await probe(
            a.page,
            (p) => p.views().find((v) => v.sessionId === p.activeSessionId())?.cleared,
          ),
          "selecting A cleared nothing",
        ).toBe(false);

        // Sent while A still runs: a follow-up the host queues. Leaving A
        // through Sessions tracks its newest request, queued, over the older
        // running turn; B, opened there, shows its failure and is seen.
        // A is still running, so its composer offers Stop, not Send, at
        // every width: the follow-up goes with the keyboard's Enter. (The
        // phone run pressed Send while a history replay wrongly ended A's
        // stream; #1013 keeps it running.)
        await composer(a.page).press("Enter");
        await a.page.locator('[data-row-half="right"] [data-pill]').first().waitFor();
        await openFromSessions(run, a.page, B);
        await until(a.page, `${state(A)}?.state === "queued"`);
        await neverDone(run, a.page, [A]);
        await until(a.page, `${state(B)}?.cleared === true`);

        // Open A while its latest request is still queued: it has no turn
        // to see yet. Start the follow-up only once Files covers Chat; if
        // it streams first, opening A may legitimately show its latest
        // line before the Files click, and the panel cannot undo that proof.
        await openTracker(run, a.page, A);
        await until(a.page, `p.activeSessionId() === ${JSON.stringify(A)}`);
        await press(
          run,
          a.page
            .getByRole("tab", { name: /^Files/ })
            .locator("visible=true")
            .first(),
        );
        // A's first turn ends and the follow-up runs: running again, not done.
        await release(pa);
        await until(a.page, `${state(A)}?.state === "running"`);
        await neverDone(run, a.page, [A]);
        // It finishes behind the panel, and is not seen until the panel
        // goes and its latest turn is on screen.
        await release(draftA);
        await until(a.page, `${state(A)}?.state === "done"`);
        await a.page.waitForTimeout(400);
        expect(
          await probe(
            a.page,
            (p) => p.views().find((v) => v.sessionId === p.activeSessionId())?.cleared,
          ),
          "a panel over Chat is not seen",
        ).toBe(false);
        await press(
          run,
          a.page.getByRole("tab", { name: /^Chat/ }).locator("visible=true").first(),
        );
        const disc = button(a.page, "Scroll to latest");
        if (
          !(await until(a.page, `${state(A)}?.cleared === true`, 3000).then(
            () => true,
            () => false,
          ))
        )
          await press(run, disc);
        await until(a.page, `${state(A)}?.cleared === true`);
        expect(await probe(a.page, (p) => p.records())).toMatchObject({
          [A]: { seen: { basis: "proof" } },
        });

        // C, left running and opened again, finishes while the reader has
        // scrolled up: not seen until the latest turn is brought into view.
        await newChat(run, a.page);
        await send(run, a.page, pc);
        await until(
          a.page,
          `p.activeSessionId() !== null && ![${JSON.stringify(A)}, ${JSON.stringify(B)}].includes(p.activeSessionId())`,
        );
        const C = (await probe(a.page, (p) => p.activeSessionId()))!;
        await newChat(run, a.page);
        await until(a.page, `${state(C)}?.state === "running"`);
        await openTracker(run, a.page, C);
        await until(a.page, `p.activeSessionId() === ${JSON.stringify(C)}`);
        await a.page
          .getByText("Day 40: the wax held, and the crew rowed on.")
          .first()
          .waitFor({ state: "attached" });
        await scrollUp(run, a.page);
        await disc.waitFor();
        await until(a.page, listed(C));
        await release(pc);
        await until(a.page, `${state(C)}?.state === "done"`);
        await a.page
          .getByText("Landed: Row on to Thrinacia")
          .first()
          .waitFor({ state: "attached" });
        await a.page.waitForTimeout(400);
        expect(
          await probe(
            a.page,
            (p) => p.views().find((v) => v.sessionId === p.activeSessionId())?.cleared,
          ),
          "scrolled up is not seen",
        ).toBe(false);
        await press(run, disc);
        await until(a.page, `${state(C)}?.cleared === true`);

        // Each change was spoken exactly once, in order: B's failure, A
        // finishing behind the panel, C finishing while scrolled up. Nothing
        // else (no age tick, no replay, no reopening) was spoken. Nothing was
        // aborted or confirmed, and each prompt ran exactly once.
        expect(
          await probe(a.page, (p) => p.spoken()),
          "every change spoken once, and nothing else",
        ).toEqual([
          `${titles.get(B)} failed.`,
          `${titles.get(A)} is done.`,
          `${titles.get(C)} is done.`,
        ]);
        expect(
          aborted.filter((p) => [pa, pb, draftA, pc].includes(p)),
          "nothing aborted",
        ).toEqual([]);
        expect(a.dialogs, "no native dialog").toEqual([]);
        expect(await confirmations(a.page), "no confirmation").toBe(0);
        for (const p of [pa, pb, draftA, pc])
          expect(
            started.filter((s) => s.command === p),
            `${p} ran once`,
          ).toHaveLength(1);
      } finally {
        await a.context.close();
        for (const p of [pa, pb, draftA, pc]) gates.get(p)?.("ok");
        await clearHostDrafts();
      }
    }, 180_000);
  }
});
