import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright";
import { runtimePackageBuild } from "./fixtures/runtime-package-build";
import {
  act,
  assertEmpty,
  association,
  associationShown,
  awaitCaptureChunk,
  boot,
  click,
  createAssociationSignoutHooks,
  origin,
  runtimeTest,
  settled,
  signIn,
  signout,
  work,
} from "./association-signout-harness.ts";

const { setUp, tearDown } = createAssociationSignoutHooks(
  "association-signout-races-runtime.test.ts",
  (repo, hook) => runtimePackageBuild(repo, ["ui-react", "ui-server", "core"], hook),
);
beforeAll(setUp, 180_000);
afterAll(tearDown);

runtimeTest(
  "expanded unassigned loss requires a refreshed unticked warning before deletion",
  async () => {
    const { page, context } = await boot();
    try {
      await signIn(page);
      await work(page, (w) => w.seed("unassigned", "sirens"));
      await click(page, "Sign out everywhere");
      await signout(page).waitFor();
      await signout(page).getByRole("checkbox").check();
      const other = await context.newPage();
      await other.goto(origin());
      await other.waitForFunction(() => !!window.__work?.key());
      await work(other, (w) => w.seed("unassigned", "aeolus"));
      await click(page, "Sign out and delete");
      await signout(page).getByText("Local work changed.").waitFor();
      expect(
        await signout(page).count(),
        "expanded unassigned loss requires renewed destructive consent",
      ).toBe(1);
      expect(await signout(page).innerText()).toContain("Local work changed.");
      expect(
        await signout(page).getByRole("checkbox").getAttribute("aria-checked"),
        "expanded unassigned deletion returns to unticked",
      ).toBe("false");
      expect(await signout(page).innerText()).toContain("Also delete 2 recordings");
      expect(
        (await work(page, (w) => w.rows("unassigned"))).length,
        "refreshing consent deletes no recording",
      ).toBe(2);
      expect(
        await page.evaluate(async () => (await fetch("/api/vpn-check")).status),
        "refreshing consent does not perform logout",
      ).toBe(200);
      await signout(page).getByRole("checkbox").check();
      const nav = page.waitForNavigation();
      await click(page, "Sign out and delete");
      await nav;
      expect(
        await work(page, (w) => w.read("unassigned")),
        "renewed explicit consent deletes the displayed unassigned inventory",
      ).toEqual([]);
    } finally {
      await context.close();
    }
  },
  30_000,
);

runtimeTest(
  "expanded account loss requires refreshed counts before deletion",
  async () => {
    const { page, context } = await boot();
    try {
      await signIn(page);
      const key = (await work(page, (w) => w.key()))!;
      await work(page, (w) => w.edit());
      await click(page, "Sign out everywhere");
      await signout(page).waitFor();
      const other = await context.newPage();
      await other.goto(origin());
      await other.waitForFunction(() => !!window.__work?.key());
      await work(other, (w) => w.seed(`account:${w.key()!}`, "aeolus"));
      await click(page, "Sign out and delete");
      await signout(page).getByText("1 recordings not yet added to a draft").waitFor();
      expect(
        await signout(page).count(),
        "expanded account loss requires renewed destructive consent",
      ).toBe(1);
      expect(
        await signout(page).innerText(),
        "refreshed account warning includes the new recording",
      ).toContain("1 recordings not yet added to a draft");
      expect(
        (await page.evaluate((key) => window.__work.read(`account:${key}`), key)).some((r) =>
          r.key.startsWith("recording:index:"),
        ),
        "refreshing account consent preserves the new recording",
      ).toBe(true);
      const nav = page.waitForNavigation();
      await click(page, "Sign out and delete");
      await nav;
      await assertEmpty(page, key);
    } finally {
      await context.close();
    }
  },
  30_000,
);

runtimeTest(
  "a paused administrative clear cannot delete a newer unassigned capture generation",
  async () => {
    const { page, context } = await boot();
    try {
      await work(page, (w) => w.seed("unassigned", "sirens"));
      await work(page, (w) => w.prepareUnassignedClear());
      const other = await context.newPage();
      await other.goto(origin());
      await other.waitForFunction(() => !!window.__work);
      await work(other, (w) => w.captureUnassigned());
      await awaitCaptureChunk(other);
      await work(other, (w) => w.stopCapture());
      expect(
        await work(other, (w) => w.captureEffectAccount()),
        "the account-clear effect committed before the newer unassigned generation started capture",
      ).toBeNull();
      const kept = await work(other, (w) => w.read("unassigned"));
      expect(
        kept.filter((r) => r.key.startsWith("recording:index:")).length,
        "a newer generation really committed its capture",
      ).toBe(2);
      expect(
        await work(page, (w) => w.staleUnassignedClear()),
        "native administrative authority refuses an older clear",
      ).toBe("PartitionRefusedError");
      expect(
        await work(other, (w) => w.read("unassigned")),
        "a paused older clear preserves every byte of the newer capture",
      ).toEqual(kept);
    } finally {
      await context.close();
    }
  },
  30_000,
);

runtimeTest(
  "a paused administrative admission cannot reopen a newer native sign-out fence",
  async () => {
    const { page, context } = await boot();
    try {
      await work(page, (w) => w.clearUnassigned());
      await work(page, (w) => w.stageAdmission());
      const other = await context.newPage();
      await other.goto(origin());
      await other.waitForFunction(() => !!window.__work);
      await work(other, (w) => w.clearUnassigned());
      expect(
        await work(other, (w) => w.unassignedClosed()),
        "the newer administrative clear committed its native fence",
      ).toBe(true);
      expect(
        await work(page, (w) => w.finishStaleAdmission()),
        "native administrative authority refuses an older admission",
      ).toBe("PartitionRefusedError");
      expect(
        await work(other, (w) => w.unassignedClosed()),
        "an older admission leaves the newer native fence closed",
      ).toBe(true);
      expect(await work(other, (w) => w.read("unassigned"))).toEqual([]);
    } finally {
      await context.close();
    }
  },
  30_000,
);

for (const action of ["associate", "discard", "transcript"] as const)
  runtimeTest(
    `explicit ${action} recovers survivors of a failed unassigned clear without reviving old writers`,
    async () => {
      const { page, context } = await boot();
      try {
        await signIn(page);
        const key = (await work(page, (w) => w.key()))!;
        await work(page, async (w) => {
          await w.seed("unassigned", "sirens");
          await w.seed("unassigned", "aeolus");
        });
        const other = await context.newPage();
        await other.goto(origin());
        await other.waitForFunction(() => !!window.__work?.key());
        await work(other, (w) => w.holdUnassignedWriter());
        await click(page, "Sign out everywhere");
        await signout(page).waitFor();
        await signout(page).getByRole("checkbox").check();
        await work(page, (w) => w.failUnassignedClear());
        const nav = page.waitForNavigation();
        await click(page, "Sign out and delete");
        await nav;
        await page.locator("input[type=password]").waitFor();
        await assertEmpty(page, key);
        expect(
          (await work(page, (w) => w.read("unassigned"))).filter((r) =>
            r.key.startsWith("recording:index:"),
          ).length,
          "native failed clear retains both recovery candidates",
        ).toBe(2);
        expect(await page.locator("body").innerText()).toContain("could not be completely cleared");
        await signIn(page);
        await associationShown(page);
        await click(page, "Not now");
        expect(
          await page.evaluate((action) => window.__work.recoveryAction(action, "sirens"), action),
          `explicit ${action} of a failed-clear survivor succeeds`,
        ).toBe("ok");
        expect(
          await work(other, (w) => w.staleUnassignedWrite()),
          "recovery never readmits the old independent writer",
        ).toBe("PartitionRefusedError");
        const kept = await work(page, (w) => w.read("unassigned"));
        expect(
          kept.some((r) => r.key === "recording:index:aeolus"),
          "recovery keeps the untouched sibling",
        ).toBe(true);
        if (action === "associate")
          expect(
            (await page.evaluate((key) => window.__work.read(`account:${key}`), key)).some(
              (r) => r.key === "recording:index:sirens",
            ),
          ).toBe(true);
        else if (action === "discard")
          expect(kept.some((r) => r.key === "recording:index:sirens")).toBe(false);
        else
          expect(
            (kept.find((r) => r.key === "recording:index:sirens")!.value as { transcript: string })
              .transcript,
          ).toBe("Aeolus keeps the bag sealed.");
      } finally {
        await context.close();
      }
    },
    30_000,
  );

runtimeTest(
  "cold transcript staging reports native lock refusal before its read hook",
  async () => {
    const { page, context } = await boot();
    try {
      await signIn(page);
      await work(page, (w) => w.seed("unassigned", "sirens"));
      const other = await context.newPage();
      await other.goto(origin());
      await other.waitForFunction(() => !!window.__work);
      await work(other, (w) => w.mountColdReader());
      await other
        .locator("[data-cold-reader]")
        .getByText(/^On this device ·/)
        .waitFor();
      // A real native owner makes saveTranscript reject before get("sirens").
      await work(page, (w) => w.holdRecordingLock());
      const result = await other.evaluate(async () => {
        const observed: { staging: string | null } = { staging: null };
        void window.__work.stageColdTranscript().then(
          () => {
            observed.staging = "staged";
          },
          (error) => {
            observed.staging = error.message;
          },
        );
        const mutation = await window.__work.releaseColdTranscript();
        // Let the already-settled operation's rejection reach the staging caller.
        await new Promise((resolve) => setTimeout(resolve, 0));
        return { mutation, staging: observed.staging };
      });
      expect(result.mutation, "the native write actually refused the occupied lock").toBe("Error");
      expect(result.staging, "staging must reject when its read hook can no longer run").toBe(
        "Cold transcript settled before staging its read: Error",
      );
      const failure = await work(other, (w) => w.transcriptFailure());
      expect(
        failure?.message,
        "the original native lock refusal survives the diagnostic transport",
      ).toBe("Recording in another Brain tab");
      expect(failure?.stack).toContain("Recording in another Brain tab");
      expect(
        failure?.locks.held.some((lock) => lock.name === "brain-ui:recording"),
        "the diagnostic observes the actual occupied native lock",
      ).toBe(true);
    } finally {
      await work(page, (w) => w.releaseRecordingLock());
      await context.close();
    }
  },
  30_000,
);

runtimeTest(
  "cold reader mounting waits for native inventory recovery before transcript staging",
  async () => {
    const { page, context } = await boot();
    let other: Page | undefined;
    try {
      await signIn(page);
      await work(page, (w) => w.seed("unassigned", "sirens"));
      other = await context.newPage();
      await other.goto(origin());
      await other.waitForFunction(() => !!window.__work?.key());
      await work(other, (w) => w.ready());
      await work(other, (w) => w.holdInventoryRecovery());
      const mount = await other.evaluateHandle(() => {
        const state = { done: false, error: null as string | null };
        void window.__work.mountColdReader().then(
          () => {
            state.done = true;
          },
          (error) => {
            state.error = String(error);
          },
        );
        return state;
      });
      await other
        .locator("[data-cold-reader]")
        .getByText(/^On this device ·/)
        .waitFor();
      const events = await work(other, (w) => w.recoveryEvents());
      expect(
        events.some(
          (event) =>
            event.root === "primary" &&
            event.partition === "unassigned" &&
            event.state === "pending",
        ),
        "a real primary recovery still owns the recording lock",
      ).toBe(true);
      expect(
        events.some(
          (event) =>
            event.root === "cold" &&
            event.state === "rejected" &&
            event.error === "Error: Recording in another Brain tab",
        ),
        "the visible cold inventory is a fallback after actual native recovery contention",
      ).toBe(true);
      expect(
        await mount.evaluate((state) => state.done),
        "mount completion must wait for the actual native inventory recovery, even when rows are visible",
      ).toBe(false);
      await work(other, (w) => w.releaseInventoryRecovery());
      await other.waitForFunction((state) => state.done || state.error !== null, mount);
      expect(await mount.evaluate((state) => state.error)).toBeNull();
      await work(other, (w) => w.stageColdTranscript());
      expect(
        await work(other, (w) => w.releaseColdTranscript()),
        "the original transcript really stages after the native recovery releases its lock",
      ).toBe("ok");
    } finally {
      if (other) await work(other, (w) => w.releaseInventoryRecovery()).catch(() => {});
      await context.close();
    }
  },
  30_000,
);

for (const delayStorage of [false, true])
  runtimeTest(
    `recovering unassigned survivors never readmits an earlier transcript request in the same store (${delayStorage ? "delayed" : "ordinary"} storage events)`,
    async () => {
      // Keep the last started boundary in the log even if Bun kills Chrome at the
      // existing deadline. Later closed-browser errors cannot identify this await.
      const step = async <T>(name: string, run: () => Promise<T>) => {
        console.error(`SURVIVOR ${delayStorage ? "delayed" : "ordinary"} start ${name}`);
        const result = await run();
        console.error(`SURVIVOR ${delayStorage ? "delayed" : "ordinary"} done ${name}`);
        return result;
      };
      const { page, context } = await step("boot", () => boot());
      try {
        await step("sign-in", () => signIn(page));
        await step("seed", () =>
          work(page, async (w) => {
            await w.seed("unassigned", "sirens");
            await w.seed("unassigned", "aeolus");
          }),
        );
        const other = await step("peer-page", () => context.newPage());
        other.on("console", (message) => {
          if (message.text().startsWith("STAGED TRANSCRIPT")) console.error(message.text());
        });
        await step("peer-navigation", () => other.goto(origin()));
        await step("peer-work", () => other.waitForFunction(() => !!window.__work));
        await step("cold-mount", () =>
          other.evaluate((delay) => window.__work.mountColdReader(delay), delayStorage),
        );
        await step("cold-inventory", () =>
          other
            .locator("[data-cold-reader]")
            .getByText(/^On this device ·/)
            .waitFor(),
        );
        await step("stage-transcript", () => work(other, (w) => w.stageColdTranscript()));
        await step("sign-out-dialog", async () => {
          await click(page, "Sign out everywhere");
          await signout(page).waitFor();
        });
        await step("delete-selection", () => signout(page).getByRole("checkbox").check());
        await step("clear-failure", () => work(page, (w) => w.failUnassignedClear()));
        const nav = page.waitForNavigation();
        await step("sign-out-click", () => click(page, "Sign out and delete"));
        await step("sign-out-navigation", () => nav);
        await step("logged-out", () => page.locator("input[type=password]").waitFor());
        // Admission happens before lock acquisition: this explicit recovery opens
        // the new writer generation, then the still-held old request owns the lock.
        expect(await step("cold-recovery", () => work(other, (w) => w.coldRecovery()))).toBe(
          "Error",
        );
        expect(
          await step("release-transcript", () => work(other, (w) => w.releaseColdTranscript())),
          "recovery refuses the earlier transcript continuation in the same store",
        ).toBe("PartitionRefusedError");
        const row = (
          await step("survivor-read", () => work(page, (w) => w.read("unassigned")))
        ).find((r) => r.key === "recording:index:sirens")!;
        expect(row, "the failed clear left a real survivor to protect").toBeDefined();
        expect(
          (row.value as { transcript?: string }).transcript,
          "an earlier transcript request never writes after renewed admission",
        ).not.toBe("This old transcript must never commit.");
      } finally {
        await context.close();
      }
    },
    30_000,
  );

runtimeTest(
  "a queued unassigned close invalidates old playback even after recovery reopens its writer",
  async () => {
    const { page, context } = await boot();
    try {
      await signIn(page);
      await work(page, async (w) => {
        await w.seed("unassigned", "sirens");
        await w.seed("unassigned", "aeolus");
      });
      const other = await context.newPage();
      await other.goto(origin());
      await other.waitForFunction(() => !!window.__work);
      await work(other, (w) => w.mountColdReader(true));
      await other
        .locator("[data-cold-reader]")
        .getByText(/^On this device ·/)
        .waitFor();
      await work(other, (w) => w.coldPlayback());
      await click(page, "Sign out everywhere");
      await signout(page).waitFor();
      await signout(page).getByRole("checkbox").check();
      await work(page, (w) => w.failUnassignedClear());
      const nav = page.waitForNavigation();
      await click(page, "Sign out and delete");
      await nav;
      await page.locator("input[type=password]").waitFor();
      expect(
        await work(other, (w) => w.coldRecovery()),
        "the surviving peer opens a real new writer generation",
      ).toBe("ok");
      expect(
        await work(other, (w) => w.coldPlayable()),
        "the frozen peer still holds an older real blob before receiving its queued event",
      ).toBe(true);
      await work(other, (w) => w.flushColdStorage());
      expect(
        await work(other, (w) => w.coldPlayable()),
        "the queued close invalidates older playback even after reopening",
      ).toBe(false);
    } finally {
      await context.close();
    }
  },
  30_000,
);

for (const action of ["capture", "transcript", "playback"] as const)
  runtimeTest(
    `a queued older close preserves a newly admitted ${action}`,
    async () => {
      const { page, context } = await boot();
      try {
        await signIn(page);
        await work(page, async (w) => {
          await w.seed("unassigned", "sirens");
          await w.seed("unassigned", "aeolus");
        });
        const other = await context.newPage();
        await other.goto(origin());
        await other.waitForFunction(() => !!window.__work);
        await work(other, (w) => w.mountColdReader(true));
        await other
          .locator("[data-cold-reader]")
          .getByText(/^On this device ·/)
          .waitFor();
        await click(page, "Sign out everywhere");
        await signout(page).waitFor();
        await signout(page).getByRole("checkbox").check();
        await work(page, (w) => w.failUnassignedClear());
        const nav = page.waitForNavigation();
        await click(page, "Sign out and delete");
        await nav;
        await page.locator("input[type=password]").waitFor();
        expect(
          await work(other, (w) => w.coldRecovery()),
          "an explicit survivor recovery really admits the new generation",
        ).toBe("ok");
        if (action === "capture") await work(other, (w) => w.coldStart());
        else if (action === "transcript") await work(other, (w) => w.stageColdTranscript());
        else {
          await work(other, (w) => w.coldPlayback());
          expect(
            await work(other, (w) => w.coldPlayable()),
            "fresh playback really owns a playable blob before the queued close",
          ).toBe(true);
        }
        await work(other, (w) => w.flushColdStorage());
        await other.waitForTimeout(300);
        if (action === "capture") {
          expect(
            await work(other, (w) => w.coldActive()),
            "an older queued close never stops a newly admitted capture",
          ).not.toBeNull();
          await work(other, (w) => w.coldStop());
        } else if (action === "transcript")
          expect(
            await work(other, (w) => w.releaseColdTranscript()),
            "an older queued close never refuses a newly admitted transcript",
          ).toBe("ok");
        else
          expect(
            await work(other, (w) => w.coldPlayable()),
            "an older queued close never revokes newly admitted playback",
          ).toBe(true);
      } finally {
        await context.close();
      }
    },
    30_000,
  );

for (const surface of ["cached-offline", "forbidden"] as const)
  for (const failedClear of [false, true])
    runtimeTest(
      `sign-out ${failedClear ? "failure" : "retention"} notice survives a ${surface} boot`,
      async () => {
        const { page, context } = await boot();
        try {
          await signIn(page);
          await work(page, (w) => w.seed("unassigned", "sirens"));
          if (surface === "cached-offline") await work(page, (w) => w.cacheShell());
          await page.route("**/api/auth/logout", async (route) => {
            const response = await route.fetch();
            if (surface === "cached-offline") await context.setOffline(true);
            else
              await page.route("**/api/vpn-check", (r) =>
                r.fulfill({
                  status: 403,
                  contentType: "application/json",
                  body: '{"error":"VPN required"}',
                }),
              );
            await route.fulfill({ response });
          });
          await click(page, "Sign out everywhere");
          await signout(page).waitFor();
          if (failedClear) await work(page, (w) => w.clearFailure());
          const nav = page.waitForNavigation();
          await click(page, "Sign out and delete");
          await nav;
          if (surface === "cached-offline")
            await page.locator("[data-local-capture-screen]").waitFor();
          else await page.getByRole("heading", { name: "VPN Required" }).waitFor();
          if (failedClear)
            expect(
              await page.locator("body").innerText(),
              `${surface} boot reports the failed sign-out attempt`,
            ).toContain("could not be completely cleared");
          expect(
            await page.locator("body").innerText(),
            `${surface} boot shows the retained unassigned recording count`,
          ).toContain("1 recordings not linked to any account are still on this device.");
        } finally {
          await context.close();
        }
      },
      30_000,
    );

runtimeTest(
  "unassigned clearing revokes idle peer playback, cancels its pending result and refreshes its tray",
  async () => {
    const { page, context } = await boot();
    try {
      await signIn(page);
      await work(page, (w) => w.seed("unassigned", "sirens"));
      const other = await context.newPage();
      await other.goto(origin());
      await other.waitForFunction(() => !!window.__work);
      await work(other, (w) => w.mountColdReader());
      const cold = other.locator("[data-cold-reader]");
      await cold.getByText(/^On this device ·/).waitFor();
      expect(
        await work(other, (w) => w.coldKey()),
        "the independent reader has no account key",
      ).toBeNull();
      await work(other, (w) => w.coldPlayback());
      expect(
        await work(other, (w) => w.coldPlayable()),
        "the idle peer owns a playable nonempty blob URL before clearing",
      ).toBe(true);
      await work(other, (w) => w.stageColdPlayback());
      const refreshBefore = await work(other, (w) => w.coldRefreshes());
      await work(page, (w) => w.stageUnassignedClear());
      await click(page, "Sign out everywhere");
      await signout(page).waitFor();
      await signout(page).getByRole("checkbox").check();
      const nav = page.waitForNavigation();
      await click(page, "Sign out and delete");
      await page.waitForFunction(() => window.__work.clearWaiting());
      await other.waitForFunction(
        (before) => window.__work.coldRefreshes() > before,
        refreshBefore,
      );
      expect(
        await cold.getByText(/^On this device ·/).count(),
        "the preparation refresh finishes while real unassigned rows still exist",
      ).toBe(1);
      await work(page, (w) => w.releaseUnassignedClear());
      await nav;
      await page.locator("input[type=password]").waitFor();
      await other
        .waitForFunction(async () => !(await window.__work.coldPlayable()), {}, { timeout: 1500 })
        .catch(() => {});
      expect(
        await work(other, (w) => w.coldPlayable()),
        "unassigned clearing revokes the idle peer's existing blob URL",
      ).toBe(false);
      expect(
        await work(other, (w) => w.releaseColdPlayback()),
        "unassigned clearing refuses a previously read pending playback result",
      ).not.toBe("ok");
      await cold
        .getByText(/^On this device ·/)
        .waitFor({ state: "detached", timeout: 1500 })
        .catch(() => {});
      expect(
        await cold.getByText(/^On this device ·/).count(),
        "committed unassigned clearing refreshes the mounted idle peer tray",
      ).toBe(0);
      expect(await work(page, (w) => w.read("unassigned"))).toEqual([]);
    } finally {
      await context.close();
    }
  },
  30_000,
);

for (const phase of ["initial", "refreshed"] as const)
  for (const kind of ["recording", "transcript", "unassigned"] as const)
    runtimeTest(
      `${phase} inventory includes durable ${kind} committed during peer discovery`,
      async () => {
        const { page, context } = await boot();
        try {
          await signIn(page);
          const key = (await work(page, (w) => w.key()))!;
          if (kind === "transcript" || phase === "refreshed")
            await page.evaluate(
              ({ key, kind }) =>
                window.__work.seed(
                  kind === "unassigned" ? "unassigned" : `account:${key}`,
                  "sirens",
                ),
              { key, kind },
            );
          const other = await context.newPage();
          await other.goto(origin());
          await other.waitForFunction(() => !!window.__work?.key());
          await work(other, (w) => w.ready());
          if (phase === "refreshed") {
            await click(page, "Sign out everywhere");
            await signout(page).waitFor();
            if (kind === "unassigned") await signout(page).getByRole("checkbox").check();
          }
          await work(page, (w) => w.holdPeerQuery());
          await click(page, phase === "initial" ? "Sign out everywhere" : "Sign out and delete");
          await page.waitForFunction(() => window.__work.peerQueryWaiting());
          const partition = kind === "unassigned" ? "unassigned" : `account:${key}`;
          await other.evaluate(
            ({ partition, kind }) =>
              window.__work.seed(
                partition,
                kind === "transcript" ? "sirens" : "aeolus",
                kind === "transcript",
              ),
            { partition, kind },
          );
          expect(
            (await other.evaluate((partition) => window.__work.read(partition), partition)).some(
              (r) => r.key === `recording:index:${kind === "transcript" ? "sirens" : "aeolus"}`,
            ),
            "the peer really committed its late recording metadata",
          ).toBe(true);
          await work(page, (w) => w.releasePeerQuery());
          const expectedPeerWarning =
            kind === "transcript"
              ? "1 with an unaccepted transcript"
              : kind === "unassigned"
                ? `Also delete ${phase === "initial" ? 1 : 2} recordings`
                : `${phase === "initial" ? 1 : 2} recordings not yet added to a draft`;
          await signout(page).getByText(expectedPeerWarning).waitFor();
          if (phase === "refreshed") await signout(page).getByText("Local work changed.").waitFor();
          expect(
            await signout(page).count(),
            `${phase} inventory includes durable ${kind} before destructive consent`,
          ).toBe(1);
          const shown = await signout(page).innerText();
          expect(
            shown,
            `${phase} warning counts the durable ${kind} committed during peer discovery`,
          ).toContain(
            kind === "transcript"
              ? "1 with an unaccepted transcript"
              : kind === "unassigned"
                ? `Also delete ${phase === "initial" ? 1 : 2} recordings`
                : `${phase === "initial" ? 1 : 2} recordings not yet added to a draft`,
          );
          if (phase === "refreshed") expect(shown).toContain("Local work changed.");
          expect(await page.evaluate(async () => (await fetch("/api/vpn-check")).status)).toBe(200);
          await click(page, "Keep working");
        } finally {
          await context.close();
        }
      },
      30_000,
    );

for (const offer of ["automatic", "tray"] as const)
  runtimeTest(
    `${offer} association belongs to its requesting root and never carries selection into a replacement`,
    async () => {
      const { page, context } = await boot();
      try {
        await signIn(page);
        await work(page, async (w) => {
          await w.seed("unassigned", "sirens");
          await w.seed("unassigned", "aeolus");
        });
        await click(page, "Sign out everywhere");
        await signout(page).waitFor();
        const nav = page.waitForNavigation();
        await click(page, "Sign out and delete");
        await nav;
        await page.locator("input[type=password]").waitFor();
        await signIn(page);
        await associationShown(page);
        if (offer === "tray") {
          await click(page, "Not now");
          await act(page, page.getByRole("button", { name: /On this device/ }));
          await act(
            page,
            page.getByRole("button", { name: "Add to my account…", exact: true }).first(),
          );
          await associationShown(page);
        }
        await association(page).getByRole("checkbox").first().check();
        expect(
          await association(page).getByRole("checkbox").first().getAttribute("aria-checked"),
          "the original sheet has a real selected recording",
        ).toBe("true");
        await work(page, (w) => w.replaceRoot());
        await page.waitForFunction(() => window.__work.replacementReady());
        await settled(page);
        expect(
          await work(page, (w) => w.replacementHasSignIn()),
          "the replacement connects by a real background probe without an explicit sign-in marker",
        ).toBe(false);
        expect(
          await association(page).count(),
          `${offer} association never opens on a replacement root without its own explicit request`,
        ).toBe(0);
        const trayHeader = page.getByRole("button", { name: /On this device/ });
        if ((await trayHeader.getAttribute("aria-expanded")) !== "true")
          await act(page, trayHeader);
        await act(
          page,
          page.getByRole("button", { name: "Add to my account…", exact: true }).first(),
        );
        await associationShown(page);
        expect(
          await association(page)
            .getByRole("checkbox")
            .evaluateAll((els) => els.some((el) => el.getAttribute("aria-checked") === "true")),
          "an explicit replacement-root offer carries no old selection",
        ).toBe(false);
        await click(page, "Not now");
      } finally {
        await context.close();
      }
    },
    30_000,
  );

runtimeTest(
  "committed deletion invalidates peer playback opened during its closed generation",
  async () => {
    const { page, context } = await boot();
    try {
      await signIn(page);
      await work(page, (w) => w.seed("unassigned", "sirens"));
      const other = await context.newPage();
      await other.goto(origin());
      await other.waitForFunction(() => !!window.__work);
      await work(other, (w) => w.mountColdReader());
      await other
        .locator("[data-cold-reader]")
        .getByText(/^On this device ·/)
        .waitFor();
      await work(page, (w) => w.stageUnassignedClear());
      await click(page, "Sign out everywhere");
      await signout(page).waitFor();
      await signout(page).getByRole("checkbox").check();
      const nav = page.waitForNavigation();
      await click(page, "Sign out and delete");
      await page.waitForFunction(() => window.__work.clearWaiting());
      await work(other, (w) => w.coldPlayback());
      expect(
        await work(other, (w) => w.coldPlayable()),
        "the closing generation has a real readable survivor before deletion commits",
      ).toBe(true);
      await work(other, (w) => w.stageColdPlayback());
      await work(page, (w) => w.releaseUnassignedClear());
      await nav;
      await page.locator("input[type=password]").waitFor();
      await other.waitForFunction(async () => !(await window.__work.coldPlayable()));
      expect(
        await work(other, (w) => w.coldPlayable()),
        "committed deletion revokes playback opened during the closed generation",
      ).toBe(false);
      expect(
        await work(other, (w) => w.releaseColdPlayback()),
        "committed deletion refuses pending playback from the closed generation",
      ).not.toBe("ok");
      expect(await work(page, (w) => w.read("unassigned"))).toEqual([]);
    } finally {
      await context.close();
    }
  },
  30_000,
);

for (const phase of ["initial", "refreshed"] as const)
  for (const kind of ["dictation", "draft", "track"] as const)
    runtimeTest(
      `${phase} loss inventory includes late ${kind} work before destructive consent`,
      async () => {
        const { page, context } = await boot();
        try {
          await signIn(page);
          if (phase === "refreshed") {
            await work(page, (w) => w.seed(`account:${w.key()!}`, "sirens"));
            await click(page, "Sign out everywhere");
            await signout(page).waitFor();
          }
          await work(page, (w) => w.pendingInventory());
          await click(page, phase === "initial" ? "Sign out everywhere" : "Sign out and delete");
          if (kind === "dictation") await work(page, (w) => w.live("partial"));
          else if (kind === "draft") await work(page, (w) => w.dirty());
          else await work(page, (w) => w.stage());
          await work(page, (w) => w.release());
          await work(page, (w) => w.pendingDone());
          const expectedLateWarning =
            kind === "dictation"
              ? "Unaccepted dictation text"
              : kind === "draft"
                ? "1 unsent drafts"
                : "1 staged track references";
          await signout(page).getByText(expectedLateWarning).waitFor();
          if (phase === "refreshed") await signout(page).getByText("Local work changed.").waitFor();
          expect(
            await signout(page).count(),
            `${phase} inventory warns about late ${kind} before deletion or logout`,
          ).toBe(1);
          const shown = await signout(page).innerText();
          expect(shown).toContain(
            kind === "dictation"
              ? "Unaccepted dictation text"
              : kind === "draft"
                ? "1 unsent drafts"
                : "1 staged track references",
          );
          if (phase === "refreshed") expect(shown).toContain("Local work changed.");
          expect(
            await page.evaluate(async () => (await fetch("/api/vpn-check")).status),
            "late local work requires a new confirmation before logout",
          ).toBe(200);
          await click(page, "Keep working");
        } finally {
          await context.close();
        }
      },
      30_000,
    );

for (const action of ["Keep working", "Escape", "uncheck"] as const)
  runtimeTest(
    `pending destructive consent is invalidated by ${action}`,
    async () => {
      const { page, context } = await boot();
      try {
        await signIn(page);
        const key = (await work(page, (w) => w.key()))!;
        await page.evaluate((key) => window.__work.seed(`account:${key}`, "sirens", true), key);
        await work(page, (w) => w.seed("unassigned", "aeolus"));
        const accountBefore = await page.evaluate(
          (key) => window.__work.read(`account:${key}`),
          key,
        );
        const unassignedBefore = await work(page, (w) => w.read("unassigned"));
        expect(
          accountBefore.filter((r) => r.key.startsWith("recording:chunk:")).length,
          "cancelled consent has nonempty account audio to protect",
        ).toBe(1);
        await click(page, "Sign out everywhere");
        await signout(page).waitFor();
        await signout(page).getByRole("checkbox").check();
        await work(page, (w) => w.pendingTranscript());
        await click(page, "Sign out and delete");
        if (action === "Escape") await page.keyboard.press("Escape");
        else if (action === "uncheck") await signout(page).getByRole("checkbox").uncheck();
        else await click(page, "Keep working");
        await work(page, (w) => w.release());
        await work(page, (w) => w.pendingDone());
        await page.waitForTimeout(600);
        expect(
          await page.evaluate(async () => (await fetch("/api/vpn-check")).status),
          `${action} invalidates pending consent before logout`,
        ).toBe(200);
        const accountAfter = await page.evaluate(
          (key) => window.__work.read(`account:${key}`),
          key,
        );
        expect(
          accountAfter.filter((r) => r.key.startsWith("recording:chunk:")),
          `${action} preserves account audio after cancelling pending consent`,
        ).toEqual(accountBefore.filter((r) => r.key.startsWith("recording:chunk:")));
        expect(
          await work(page, (w) => w.read("unassigned")),
          `${action} never deletes unassigned audio through stale consent`,
        ).toEqual(unassignedBefore);
        if (action === "uncheck") {
          expect(await signout(page).getByRole("checkbox").getAttribute("aria-checked")).toBe(
            "false",
          );
          const nav = page.waitForNavigation();
          await click(page, "Sign out and delete");
          await nav;
          await assertEmpty(page, key);
          expect(
            await work(page, (w) => w.read("unassigned")),
            "a new confirmation honors the current unticked option",
          ).toEqual(unassignedBefore);
        } else expect(await signout(page).count()).toBe(0);
      } finally {
        await context.close();
      }
    },
    30_000,
  );

runtimeTest(
  "a tray mutation refused by this store's own recovery says the recordings are still being checked, not another tab",
  async () => {
    const { page, context } = await boot();
    let other: Page | undefined;
    const tray = page.locator("[data-recordings-tray]");
    // The tray item's own error line; it shows the store's refusal message as is.
    const refusal = async (after: string | null) => {
      const alert = tray.getByRole("alert").filter(after === null ? {} : { hasNotText: after });
      await alert.waitFor({ timeout: 5000 });
      return await alert.textContent();
    };
    const kept = async () =>
      (await work(page, (w) => w.read("unassigned"))).filter(
        (r) => r.key === "recording:index:sirens" || r.key.startsWith("recording:chunk:sirens:"),
      ).length;
    try {
      await work(page, (w) => w.seed("unassigned", "sirens"));
      await signIn(page);
      await associationShown(page);
      await click(page, "Not now");
      await act(page, page.getByRole("button", { name: /On this device/ }));
      // This page's own recovery holds the native recording lock (#3326); the mounted tray item stays actionable.
      await work(page, (w) => w.holdInventoryRecovery());
      expect(
        (await work(page, (w) => w.recoveryEvents())).some(
          (event) =>
            event.root === "primary" &&
            event.partition === "unassigned" &&
            event.state === "pending",
        ),
        "a real primary recovery owns the recording lock",
      ).toBe(true);
      await act(page, page.getByRole("button", { name: /^Discard recording from / }));
      await act(page, page.getByRole("button", { name: /^Delete recording from / }));
      expect(await refusal(null), "this store's own recovery is not another tab").toBe(
        "Recordings are still being checked. Try again in a moment.",
      );
      expect(await kept(), "a refused discard keeps the recording metadata and audio").toBe(2);
      await work(page, (w) => w.releaseInventoryRecovery());
      // A real recording in another tab still reads as another tab.
      other = await context.newPage();
      await other.goto(origin());
      await other.waitForFunction(() => !!window.__work?.key());
      await work(other, (w) => w.captureUnassigned());
      expect(
        (await work(other, (w) => w.captureActive()))?.partition,
        "the second tab really records",
      ).toBe("unassigned");
      await act(page, page.getByRole("button", { name: /^Delete recording from / }));
      expect(
        await refusal("Recordings are still being checked. Try again in a moment."),
        "another tab's real recording keeps the cross-tab refusal",
      ).toBe("Recording in another Brain tab");
      expect(await kept(), "a discard refused by another tab's recording keeps the recording").toBe(
        2,
      );
      await work(other, (w) => w.stopCapture());
      // So does a real recording held by this same store.
      await work(page, (w) => w.captureUnassigned());
      expect(
        (await work(page, (w) => w.captureActive()))?.partition,
        "this page really records",
      ).toBe("unassigned");
      const refused = await work(page, (w) => w.fullDiscard("sirens"));
      expect(
        refused.startsWith("Error: Recording in another Brain tab "),
        `this store's own live recording keeps the recording refusal: ${refused}`,
      ).toBe(true);
      expect(await kept(), "a discard refused by a live recording keeps the recording").toBe(2);
    } finally {
      await work(page, (w) => w.releaseInventoryRecovery()).catch(() => {});
      await work(page, (w) => w.stopCapture()).catch(() => {});
      if (other) await work(other, (w) => w.stopCapture()).catch(() => {});
      await context.close();
    }
  },
  30_000,
);

for (const generation of ["initial", "reopened"] as const)
  runtimeTest(
    `a full origin permits explicit unassigned discard in its ${generation} admitted generation`,
    async () => {
      const { page, context } = await boot();
      try {
        await signIn(page);
        if (generation === "reopened") await work(page, (w) => w.reopenUnassigned());
        await work(page, (w) => w.seed("unassigned", "sirens"));
        expect(
          await work(page, (w) => w.fullDiscard("sirens")),
          `full-origin discard uses the existing ${generation} admission without allocating a fence`,
        ).toBe("ok");
        expect(
          await work(page, (w) => w.read("unassigned")),
          "full-origin discard deletes all of the recording metadata and audio",
        ).toEqual([]);
      } finally {
        await context.close();
      }
    },
    30_000,
  );

runtimeTest(
  "full-origin discard waits for this page's inventory recovery and still refuses another tab's recording lock",
  async () => {
    const { page, context } = await boot();
    try {
      await signIn(page);
      await work(page, (w) => w.seed("unassigned", "sirens"));
      // A real primary recovery holds the native recording lock, as the mounted tray's does after sign-in (#1266).
      await work(page, (w) => w.holdInventoryRecovery());
      const discard = await page.evaluateHandle(() => {
        const state = { result: null as string | null };
        void window.__work.fullDiscard("sirens").then((result) => {
          state.result = result;
        });
        return state;
      });
      await page.waitForFunction(
        (state) =>
          state.result !== null ||
          (window.__work.discardBarrier() === "recovery" &&
            window.__work
              .recoveryEvents()
              .some(
                (event) =>
                  event.root === "primary" &&
                  event.partition === "unassigned" &&
                  event.state === "pending",
              )),
        discard,
      );
      expect(
        await discard.evaluate((state) => state.result),
        "explicit discard waits for this page's pending recovery instead of refusing its own lock",
      ).toBeNull();
      await work(page, (w) => w.releaseInventoryRecovery());
      await page.waitForFunction((state) => state.result !== null, discard);
      expect(
        await discard.evaluate((state) => state.result),
        "the waiting discard succeeds once its own recovery releases the native lock",
      ).toBe("ok");
      expect(
        await work(page, (w) => w.read("unassigned")),
        "the waiting discard deletes all of the recording metadata and audio",
      ).toEqual([]);
      await work(page, (w) => w.seed("unassigned", "aeolus"));
      const other = await context.newPage();
      await other.goto(origin());
      await other.waitForFunction(() => !!window.__work);
      await work(other, (w) => w.holdRecordingLock());
      const refused = await work(page, (w) => w.fullDiscard("aeolus"));
      expect(
        refused.startsWith("Error: Recording in another Brain tab "),
        `another tab's native recording lock still refuses discard: ${refused}`,
      ).toBe(true);
      const kept = await work(page, (w) => w.read("unassigned"));
      expect(
        kept.some((r) => r.key === "recording:index:aeolus"),
        "a refused discard keeps the recording metadata",
      ).toBe(true);
      expect(
        kept.filter((r) => r.key.startsWith("recording:chunk:aeolus:")).length,
        "a refused discard keeps the saved audio",
      ).toBe(1);
      await work(other, (w) => w.releaseRecordingLock());
      expect(
        await work(page, (w) => w.fullDiscard("aeolus")),
        "discard succeeds after the other tab releases its lock",
      ).toBe("ok");
      expect(await work(page, (w) => w.read("unassigned"))).toEqual([]);
    } finally {
      await context.close();
    }
  },
  30_000,
);
