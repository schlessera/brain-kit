import { afterAll, beforeAll, expect } from "bun:test";
import type { Page } from "playwright";
import { runtimePackageBuild } from "./fixtures/runtime-package-build";
import {
  PASSWORD,
  accessible,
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
  "association-signout-runtime.test.ts",
  (repo, hook) => runtimePackageBuild(repo, ["ui-react", "ui-server", "core"], hook),
);
beforeAll(setUp, 180_000);
afterAll(tearDown);

// AccountTheme stories cover both themes on these actual consumer dialogs.
// Keep every native width/pointer pair for auth, IndexedDB ownership, playback,
// scoped deletion, focus and accessibility; theme selection stays deterministic.
for (const [width, theme] of [
  [320, "dark"],
  [390, "light"],
  [900, "dark"],
  [1280, "light"],
] as const)
  for (const coarse of [false, true]) {
    runtimeTest(
      `explicit association and scoped sign-out ${width}px ${theme} ${coarse ? "coarse" : "fine"}`,
      async () => {
        const { page, context, blocked, hostWrites } = await boot(width, theme, coarse);
        try {
          expect(await page.evaluate(() => innerWidth), "actual viewport width").toBe(width);
          expect(
            await page.evaluate(() => matchMedia("(pointer:coarse)").matches),
            "actual pointer matches the cell",
          ).toBe(coarse);
          await work(page, async (w) => {
            await w.seed("unassigned", "sirens");
            await w.seed("unassigned", "aeolus");
            await w.seed("account:nestor", "pylos", true);
          });
          await signIn(page);
          const key = (await work(page, (w) => w.key()))!;
          await associationShown(page);
          if (process.env.BRAIN_REVIEW_CAPTURES)
            await page.screenshot({
              path: `${process.env.BRAIN_REVIEW_CAPTURES}/association-${width}-${theme}-${coarse ? "coarse" : "fine"}.png`,
            });
          await accessible(page, association(page));
          expect(
            await page.evaluate(() => document.activeElement?.tagName),
            "association initially focuses its title",
          ).toBe("H2");
          expect(
            await association(page).locator("[role=checkbox][aria-checked=true]").count(),
            "association selects nothing by default",
          ).toBe(0);
          expect(await work(page, (w) => w.held()), "association holds update reload").toBe(true);
          await click(page, "Not now");
          expect(
            (await work(page, (w) => w.rows("unassigned"))).map((r) => r.id).sort(),
            "Not now leaves both unassigned",
          ).toEqual(["aeolus", "sirens"]);
          await page.reload();
          await page.waitForFunction(() => !!window.__work?.key());
          await settled(page);
          expect(
            await association(page).count(),
            "reload in the same sign-in never repeats the association sheet",
          ).toBe(0);
          await act(page, page.locator("[data-recordings-tray] button[aria-expanded]"));
          await act(
            page,
            page.getByRole("button", { name: "Play recording from 09:00, 0 minutes 10 seconds" }),
          );
          await page.locator("audio").waitFor();
          await page.waitForFunction(() => document.querySelector("audio")!.readyState >= 2);
          expect(
            await page.evaluate(() => document.querySelector("audio")!.duration),
            "unassigned audio remains playable after Not now and reload",
          ).toBeGreaterThan(0);
          const writesBeforeAssociation = hostWrites.length;
          await act(
            page,
            page.getByRole("button", { name: "Add to my account…", exact: true }).first(),
          );
          await associationShown(page);
          expect(
            await association(page).locator("[role=checkbox][aria-checked=true]").count(),
            "manual association also starts with no selection",
          ).toBe(0);
          await act(
            page,
            association(page).getByRole("checkbox", {
              name: "Add recording from 09:00, 0 minutes 10 seconds",
            }),
          );
          await click(page, "Add selected to my account");
          await page.waitForFunction(() => !document.querySelector("dialog"));
          expect(
            hostWrites.slice(writesBeforeAssociation),
            "association makes no host upload or transcription request",
          ).toEqual([]);
          expect(
            (await work(page, (w) => w.rows("unassigned"))).map((r) => r.id),
            "exactly the unselected recording remains unassigned",
          ).toEqual(["aeolus"]);
          expect(
            (await page.evaluate((key) => window.__work.rows(`account:${key}`), key)).map(
              (r) => r.id,
            ),
            "only explicitly selected recording enters the account",
          ).toEqual(["sirens"]);
          await act(page, page.getByRole("button", { name: "Add to my account…", exact: true }));
          await associationShown(page);
          expect(
            await association(page).getByRole("checkbox").count(),
            "account-bound recordings are never offered in association",
          ).toBe(1);
          expect(
            await association(page)
              .getByRole("checkbox", { name: "Add recording from 10:00, 0 minutes 10 seconds" })
              .count(),
            "only the remaining unassigned recording is offered",
          ).toBe(1);
          await click(page, "Not now");
          expect(
            await work(page, (w) => w.assign("sirens")),
            "an account recording cannot be reassigned by assign",
          ).not.toBe("ok");
          expect(
            await page.evaluate(
              (key) =>
                window.__work.move(`account:${key}`, "unassigned", ["recording:index:sirens"]),
              key,
            ),
            "the exported partition move refuses account-to-unassigned transfer",
          ).toBe("PartitionRefusedError");
          await page.evaluate(async (key) => {
            await window.__work.seed(`account:${key}`, "sirens", true);
            await window.__work.seed(`account:${key}`, "laertes", true);
            await window.__work.receipt(`account:${key}`);
            await window.__work.extra(`account:${key}`);
            await window.__work.edit();
            window.__work.stage();
          }, key);
          const unassignedBefore = await work(page, (w) => w.read("unassigned"));
          const otherBefore = await work(page, (w) => w.read("account:nestor"));
          await click(page, "Sign out everywhere");
          await signout(page).waitFor();
          if (process.env.BRAIN_REVIEW_CAPTURES)
            await page.screenshot({
              path: `${process.env.BRAIN_REVIEW_CAPTURES}/signout-${width}-${theme}-${coarse ? "coarse" : "fine"}.png`,
            });
          await accessible(page, signout(page));
          const content = await signout(page).innerText();
          expect(content, "warning counts recordings and unaccepted transcripts").toContain(
            "1 recordings not yet added to a draft · 313 KB · 1 with an unaccepted transcript",
          );
          expect(content, "warning counts accepted receipts separately").toContain(
            "1 accepted recordings awaiting cleanup",
          );
          expect(content, "warning counts unsent drafts").toContain("1 unsent drafts");
          expect(content, "warning includes the staged references lost on reload").toContain(
            "1 staged track references",
          );
          expect(
            await signout(page).getByRole("checkbox").isChecked(),
            "unassigned deletion is unticked by default",
          ).toBe(false);
          expect(
            await page.evaluate(() => document.activeElement?.textContent?.trim()),
            "Keep working has default focus",
          ).toBe("Keep working");
          expect(await work(page, (w) => w.held()), "sign-out dialog holds update reload").toBe(
            true,
          );
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
            "dialog fits the viewport",
          ).toBe(true);
          await click(page, "Keep working");
          expect(
            (await page.evaluate((key) => window.__work.rows(`account:${key}`), key)).length,
            "cancel never deletes account work",
          ).toBe(2);
          await click(page, "Sign out everywhere");
          await signout(page).waitFor();
          const navigation = page.waitForNavigation();
          await click(page, "Sign out and delete");
          await navigation;
          await page.locator("input[type=password]").waitFor();
          await page.waitForFunction(() => !!window.__work);
          expect(
            await page.locator("body").innerText(),
            "post-sign-out screen reports the retained unassigned count",
          ).toContain("1 recordings not linked to any account are still on this device.");
          await assertEmpty(page, key);
          expect(
            await work(page, (w) => w.read("unassigned")),
            "unticked keeps the complete unassigned metadata and audio bytes",
          ).toEqual(unassignedBefore);
          expect(
            await work(page, (w) => w.read("account:nestor")),
            "another account partition remains byte-for-byte unchanged",
          ).toEqual(otherBefore);
          expect(blocked, "no external browser egress").toEqual([]);
        } finally {
          await context.close();
        }
      },
      60_000,
    );
  }

runtimeTest(
  "association failure keeps the selected recording and leaves other recordings untouched",
  async () => {
    const { page, context } = await boot();
    try {
      await work(page, async (w) => {
        await w.seed("unassigned", "sirens");
        await w.seed("unassigned", "aeolus");
      });
      await signIn(page);
      await associationShown(page);
      const before = await work(page, (w) => w.read("unassigned"));
      expect(before.map(({ key }) => key).sort()).toEqual([
        "recording:chunk:aeolus:00000000",
        "recording:chunk:sirens:00000000",
        "recording:index:aeolus",
        "recording:index:sirens",
      ]);
      const selected = association(page).getByRole("checkbox", {
        name: "Add recording from 09:00, 0 minutes 10 seconds",
      });
      await selected.check();
      await work(page, (w) => w.quota("sirens"));
      // An unrelated write on this origin cannot consume the recording fault.
      const unrelated = await work(page, async (w) =>
        w.extra("account:nestor").then(
          () => "committed",
          (error: Error) => error.name,
        ),
      );
      expect(unrelated, "UNRELATED_WRITE_COMMITS").toBe("committed");
      await click(page, "Add selected to my account");
      // Associating successfully closes the dialog. Report a missed fault
      // immediately instead of waiting for an alert that cannot appear.
      await page.waitForFunction(
        () =>
          !document.querySelector("dialog") || !!document.querySelector('dialog [role="alert"]'),
      );
      expect(await work(page, (w) => w.quotaFailures()), "ASSOCIATION_MOVE_HIT_QUOTA").toBe(1);
      const alert = association(page).getByRole("alert");
      expect(await alert.isVisible()).toBe(true);
      expect(await alert.innerText()).toContain("Couldn't add this recording");
      expect(await selected.isChecked(), "the failed recording stays selected").toBe(true);
      await work(page, (w) => w.restore());
      expect(
        await work(page, (w) => w.read("unassigned")),
        "failed association retains the complete source and untouched sibling",
      ).toEqual(before);
      expect(
        await work(page, (w) => w.rows(`account:${w.key()}`)),
        "failed association adds nothing to the account",
      ).toEqual([]);
    } finally {
      await context.close();
    }
  },
  // Let Playwright report a stalled action and close its context before Bun
  // would stop the browser shared by the remaining cases.
  60_000,
);

runtimeTest(
  "ticked unassigned deletion clears it; no pending work signs out without a dialog",
  async () => {
    const { page, context } = await boot();
    try {
      await work(page, (w) => w.seed("unassigned", "sirens"));
      await signIn(page);
      await associationShown(page);
      await click(page, "Not now");
      const key = (await work(page, (w) => w.key()))!;
      await click(page, "Sign out everywhere");
      await signout(page).waitFor();
      await signout(page).getByRole("checkbox").check();
      let navigation = page.waitForNavigation();
      await click(page, "Sign out and delete");
      await navigation;
      await page.waitForFunction(() => !!window.__work);
      expect(
        await work(page, (w) => w.read("unassigned")),
        "ticked deletes all unassigned records",
      ).toEqual([]);
      await assertEmpty(page, key);
      await signIn(page);
      navigation = page.waitForNavigation();
      await click(page, "Sign out everywhere");
      await page.waitForFunction(
        () =>
          !!document.querySelector("dialog") || !!document.querySelector("input[type=password]"),
      );
      expect(await signout(page).count(), "no local work needs no sign-out dialog").toBe(0);
      await navigation;
      await page.locator("input[type=password]").waitFor();
      expect(await signout(page).count(), "no local work needs no dialog").toBe(0);
    } finally {
      await context.close();
    }
  },
  30_000,
);

runtimeTest(
  "partition clearing failure still reaches real logout and reports the failure after reload",
  async () => {
    const { page, context } = await boot();
    try {
      await signIn(page);
      await work(page, (w) => w.edit());
      await click(page, "Sign out everywhere");
      await signout(page).waitFor();
      await work(page, (w) => w.clearFailure());
      const navigation = page.waitForNavigation();
      await click(page, "Sign out and delete");
      await navigation;
      await page.getByText(/could not be completely cleared/).waitFor();
      expect(
        await page.locator("body").innerText(),
        "failed clearing is reported on the signed-out screen",
      ).toContain("could not be completely cleared");
      expect(
        await page.evaluate(async () => (await fetch("/api/vpn-check")).status),
        "logout completed against the real auth route despite storage failure",
      ).toBe(401);
    } finally {
      await context.close();
    }
  },
  30_000,
);

runtimeTest(
  "auth expiry makes an open sign-out authorization stale and preserves account work",
  async () => {
    const { page, context } = await boot();
    try {
      await signIn(page);
      await work(page, (w) => w.edit());
      const key = (await work(page, (w) => w.key()))!;
      await click(page, "Sign out everywhere");
      await signout(page).waitFor();
      await work(page, (w) => w.authorize());
      await work(page, (w) => w.authExpire());
      await page.locator("input[type=password]").waitFor();
      expect(await signout(page).count(), "auth expiry removes the protected dialog").toBe(0);
      expect(
        await work(page, (w) => w.tryStale()),
        "a stale account authorization never starts deletion or logout",
      ).toBe(false);
      expect(
        (await page.evaluate((key) => window.__work.read(`account:${key}`), key)).length,
        "auth expiry does not clear retained drafts",
      ).toBeGreaterThan(0);
    } finally {
      await context.close();
    }
  },
  30_000,
);

for (const kind of ["final", "partial", "draining"] as const)
  runtimeTest(
    `sign-out warns about ${kind} dictation before deleting it`,
    async () => {
      const { page, context } = await boot(1280);
      try {
        await signIn(page);
        await page.evaluate((kind) => window.__work.live(kind), kind);
        await click(page, "Sign out everywhere");
        await page.waitForFunction(
          () =>
            !!document.querySelector("dialog") || !!document.querySelector("input[type=password]"),
        );
        expect(
          await signout(page).count(),
          "live and draining dictation is listed in the deletion warning",
        ).toBe(1);
        await signout(page).waitFor();
        expect(
          await signout(page).innerText(),
          "live and draining dictation is listed in the deletion warning",
        ).toContain("Unaccepted dictation text");
        await click(page, "Keep working");
        const voice = await work(page, (w) => w.background());
        expect(
          voice.finalText || voice.partial,
          "Keep working preserves unaccepted live text",
        ).not.toBe("");
      } finally {
        await context.close();
      }
    },
    30_000,
  );

runtimeTest(
  "Escape cancels only the local-work dialog while Settings and Dictation stay open",
  async () => {
    const { page, context } = await boot(1280);
    try {
      await signIn(page);
      await work(page, (w) => {
        w.live("final");
        w.compose();
      });
      await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
      await click(page, "Sign out everywhere");
      await signout(page).waitFor();
      await page.keyboard.press("Escape");
      await signout(page).waitFor({ state: "detached" });
      expect(
        await work(page, (w) => w.background()),
        "Escape never reaches the underlying Settings or Dictation handlers",
      ).toEqual({
        settingsClosed: 0,
        dictationCancelled: 0,
        finalText: "Odysseus approaches Ithaca.",
        partial: "",
      });
      expect(
        await page.getByRole("button", { name: "Sign out everywhere", exact: true }).isVisible(),
        "Settings remains usable after cancellation",
      ).toBe(true);
    } finally {
      await context.close();
    }
  },
  30_000,
);

runtimeTest(
  "sign-out waits for an in-flight transcript write then clears its account completely",
  async () => {
    const { page, context } = await boot();
    try {
      await signIn(page);
      const key = (await work(page, (w) => w.key()))!;
      await page.evaluate((key) => window.__work.seed(`account:${key}`, "sirens"), key);
      await click(page, "Sign out everywhere");
      await signout(page).waitFor();
      await work(page, (w) => w.pendingTranscript());
      await click(page, "Sign out and delete");
      await page.waitForTimeout(100);
      expect(
        await signout(page).count(),
        "the consent stays mounted while a pending native write blocks its refreshed inventory",
      ).toBe(1);
      expect(
        await page.evaluate(async () => (await fetch("/api/vpn-check")).status),
        "logout waits while the existing native transaction owns the recording lock",
      ).toBe(200);
      await work(page, (w) => w.release());
      await page.waitForFunction(
        () =>
          document.body.textContent?.includes("Local work changed.") ||
          !!document.querySelector("input[type=password]"),
      );
      expect(
        await signout(page).count(),
        "the pending transcript requires a refreshed warning before deletion",
      ).toBe(1);
      expect(
        await signout(page).innerText(),
        "the refreshed warning includes the committed pending transcript",
      ).toContain("1 with an unaccepted transcript");
      const navigation = page.waitForNavigation();
      await click(page, "Sign out and delete");
      await navigation;
      await page.locator("input[type=password]").waitFor();
      await assertEmpty(page, key);
      expect(
        await page.locator("body").innerText(),
        "a healthy pending write causes no false deletion failure",
      ).not.toContain("could not be completely cleared");
    } finally {
      await context.close();
    }
  },
  30_000,
);

runtimeTest(
  "another tab cannot resurrect deleted drafts or write through a stale account handle",
  async () => {
    const { page, context } = await boot();
    let other: Page | undefined;
    try {
      await signIn(page);
      await work(page, (w) => w.edit());
      await work(page, (w) => w.seed("unassigned", "aeolus"));
      const key = (await work(page, (w) => w.key()))!;
      other = await context.newPage();
      await other.goto(origin());
      await other.waitForFunction(() => !!window.__work?.key());
      await work(other, (w) => w.ready());
      await work(other, async (w) => {
        await w.holdWriter();
        w.dirty();
      });
      const snapshotsBefore = await work(other, (w) => w.snapshots());
      await click(page, "Sign out everywhere");
      await signout(page).waitFor();
      const navigation = page.waitForNavigation();
      await click(page, "Sign out and delete");
      await navigation;
      await page.locator("input[type=password]").waitFor();
      await other.locator("input[type=password]").waitFor();
      expect(
        await work(other, (w) => w.snapshots()),
        "intentional sign-out in another tab omits the auth-expiry snapshot",
      ).toBe(snapshotsBefore);
      await assertEmpty(page, key);
      expect(
        await work(other, (w) => w.staleWrite()),
        "a previously held account handle is fenced after confirmed deletion",
      ).toBe("PartitionRefusedError");
      expect(
        await work(other, (w) => w.staleNative()),
        "the native transaction fence refuses a writer even with a stale storage marker",
      ).not.toBe("ok");
      const retained = await work(page, (w) => w.read("unassigned"));
      expect(
        await work(other, (w) => w.staleNativeMove()),
        "a move also validates the destination native writer fence",
      ).not.toBe("ok");
      expect(
        await work(page, (w) => w.read("unassigned")),
        "a fenced destination cannot consume the retained unassigned source",
      ).toEqual(retained);
      await work(other, (w) => w.snapshot());
      await assertEmpty(page, key);
      await signIn(page);
      await associationShown(page);
      await click(page, "Not now");
      await work(page, (w) => w.edit());
      expect(
        await work(other, (w) => w.staleWrite()),
        "an explicit new sign-in cannot revive the previous writer generation",
      ).toBe("PartitionRefusedError");
      expect(
        (await page.evaluate((key) => window.__work.read(`account:${key}`), key)).some(
          (r) => r.key === "stale:penelope",
        ),
      ).toBe(false);
    } finally {
      await context.close();
    }
  },
  30_000,
);

runtimeTest(
  "failed logout reports its notice even when the next boot remains authenticated",
  async () => {
    const { page, context } = await boot();
    try {
      await signIn(page);
      await work(page, (w) => w.edit());
      await click(page, "Sign out everywhere");
      await signout(page).waitFor();
      await page.route("**/api/auth/logout", (route) =>
        route.fulfill({ status: 503, json: { error: "Scripted logout failure" } }),
      );
      const navigation = page.waitForNavigation();
      await click(page, "Sign out and delete");
      await navigation;
      await page.waitForFunction(() => !!window.__work?.key());
      expect(
        await page.locator("body").innerText(),
        "authenticated boot still reports failed logout",
      ).toContain("could not be completely cleared");
      expect(
        await page.evaluate(async () => (await fetch("/api/vpn-check")).status),
        "fixture actually retains the real session cookie",
      ).toBe(200);
      await page.unroute("**/api/auth/logout");
      const retry = page.waitForNavigation();
      await click(page, "Sign out everywhere");
      await page.waitForFunction(
        () =>
          !!document.querySelector("dialog") || !!document.querySelector("input[type=password]"),
      );
      expect(
        await signout(page).count(),
        "an already-cleared account needs no extra deletion warning on retry",
      ).toBe(0);
      await retry;
      await page.locator("input[type=password]").waitFor();
      expect(
        await page.locator("body").innerText(),
        "retrying an already-cleared account reports no false storage failure",
      ).not.toContain("could not be completely cleared");
      expect(await page.evaluate(async () => (await fetch("/api/vpn-check")).status)).toBe(401);
    } finally {
      await context.close();
    }
  },
  30_000,
);

runtimeTest(
  "an unrelated recording lock cannot delay scoped account sign-out",
  async () => {
    const { page, context } = await boot();
    let other: Page | undefined;
    try {
      await signIn(page);
      await work(page, (w) => w.edit());
      const key = (await work(page, (w) => w.key()))!;
      other = await context.newPage();
      await other.goto(origin());
      await other.waitForFunction(() => !!window.__work?.key());
      await work(other, (w) => w.holdRecordingLock());
      await click(page, "Sign out everywhere");
      await signout(page).waitFor();
      const navigation = page.waitForNavigation({ timeout: 10_000 });
      await click(page, "Sign out and delete");
      await page
        .locator("input[type=password]")
        .waitFor({ timeout: 2000 })
        .catch(() => {});
      expect(
        await page.locator("input[type=password]").count(),
        "sign-out completes while an unrelated recording lock stays held",
      ).toBe(1);
      await navigation;
      expect(
        await work(other, (w) => w.lockHeld()),
        "the unrelated native recording lock stays held while sign-out finishes",
      ).toBe(true);
      await assertEmpty(page, key);
      await work(other, (w) => w.releaseRecordingLock());
    } finally {
      await context.close();
    }
  },
  30_000,
);

runtimeTest(
  "unassigned capture waits for a delayed account-clear effect",
  async () => {
    const { page, context } = await boot();
    try {
      await signIn(page);
      await work(page, (w) => w.holdAccountCommit());
      await work(page, (w) => w.beginUnassignedCapture());
      // Advance on either the acknowledgement request or a real start attempt.
      // A missing barrier must reach the assertion, rather than a polling timeout.
      await page.waitForFunction(() => {
        const p = window.__work.captureProgress();
        return p.held && (p.requested || p.started);
      });
      expect(
        (await work(page, (w) => w.captureProgress())).started,
        "capture does not start before the held account-clear effect commits",
      ).toBe(false);
      await work(page, (w) => w.releaseAccountCommit());
      await work(page, (w) => w.captureDone());
      expect(
        (await work(page, (w) => w.captureActive()))?.partition,
        "released account effects admit a real unassigned capture",
      ).toBe("unassigned");
      expect(
        await work(page, (w) => w.captureEffectAccount()),
        "capture observes the committed null account after release",
      ).toBeNull();
    } finally {
      await work(page, (w) => w.releaseAccountCommit());
      await work(page, (w) => w.captureDone()).catch(() => {});
      await work(page, (w) => w.stopCapture()).catch(() => {});
      await context.close();
    }
  },
  30_000,
);

runtimeTest(
  "optional unassigned deletion stops a cold tab's capture and admits a new explicit capture",
  async () => {
    const { page, context } = await boot();
    let other: Page | undefined;
    try {
      await signIn(page);
      const key = (await work(page, (w) => w.key()))!;
      other = await context.newPage();
      await other.goto(origin());
      await other.waitForFunction(() => !!window.__work?.key());
      await work(other, (w) => w.captureUnassigned());
      expect(
        (await work(other, (w) => w.captureActive()))?.partition,
        "the second tab really records to unassigned",
      ).toBe("unassigned");
      expect(
        await work(other, (w) => w.captureEffectAccount()),
        "the account-clear effect committed before the second tab started capture",
      ).toBeNull();
      await click(page, "Sign out everywhere");
      await signout(page).waitFor();
      await signout(page).getByRole("checkbox").check();
      const navigation = page.waitForNavigation({ timeout: 10_000 });
      await click(page, "Sign out and delete");
      await navigation;
      await page.locator("input[type=password]").waitFor();
      await other
        .waitForFunction(() => window.__work.captureActive() === null, undefined, { timeout: 1500 })
        .catch(() => {});
      expect(
        await work(other, (w) => w.captureActive()),
        "optional deletion stops the cold unassigned capture",
      ).toBe(null);
      expect(
        await work(page, (w) => w.read("unassigned")),
        "a stopped cold writer cannot recreate any deleted unassigned audio",
      ).toEqual([]);
      await assertEmpty(page, key);
      await work(page, (w) => w.captureUnassigned());
      await awaitCaptureChunk(page);
      await work(page, (w) => w.stopCapture());
      expect(
        await work(page, (w) => w.captureEffectAccount()),
        "the signed-out account effects committed before the new cold capture",
      ).toBeNull();
      expect(
        (await work(page, (w) => w.read("unassigned"))).filter((r) =>
          r.key.startsWith("recording:index:"),
        ).length,
        "a new explicit cold capture reopens only its unassigned writer generation",
      ).toBe(1);
    } finally {
      await context.close();
    }
  },
  30_000,
);

runtimeTest(
  "another tab's uncommitted draft requires a warning before any destructive sign-out",
  async () => {
    const { page, context } = await boot();
    let other: Page | undefined;
    try {
      await signIn(page);
      const key = (await work(page, (w) => w.key()))!;
      other = await context.newPage();
      await other.goto(origin());
      await other.waitForFunction(() => !!window.__work?.key());
      await work(other, (w) => w.ready());
      await work(other, (w) => w.snapshot());
      await other.waitForFunction(async () => {
        const key = window.__work.key()!;
        return (
          (await navigator.locks.query()).held!.filter((lock) =>
            lock.name?.startsWith(`brain-ui:account-presence:${encodeURIComponent(key)}:`),
          ).length === 2
        );
      });
      const time = new Date("2026-07-12T12:00:00Z");
      await other.clock.install({ time });
      await other.clock.pauseAt(new Date(time.getTime() + 10));
      await work(other, (w) => w.dirty());
      expect(
        await work(other, (w) => w.pending()),
        "the other draft is still waiting for its debounce",
      ).toBe(true);
      expect(
        await work(other, (w) => w.draftTexts()),
        "the other tab really holds unsaved draft text",
      ).toContain("Aeolus closes the bag.");
      expect(
        (await page.evaluate((key) => window.__work.read(`account:${key}`), key)).filter((r) =>
          r.key.includes("/draft/"),
        ),
        "the pending draft has not reached IndexedDB",
      ).toEqual([]);
      await click(page, "Sign out everywhere");
      await page.waitForFunction(
        () =>
          !!document.querySelector("dialog") || !!document.querySelector("input[type=password]"),
      );
      expect(
        await signout(page).count(),
        "uncommitted work in another tab requires a deletion warning",
      ).toBe(1);
      expect(
        await signout(page).innerText(),
        "the warning acknowledges unknown work in other account tabs",
      ).toContain("Local work in other tabs for this account is included above.");
      expect(
        await signout(page).innerText(),
        "the uncommitted peer draft is counted exactly once",
      ).toContain("1 unsent drafts");
      await click(page, "Keep working");
      expect(
        await work(other, (w) => w.draftTexts()),
        "Keep working retains the other tab's pending draft",
      ).toContain("Aeolus closes the bag.");
      await click(page, "Sign out everywhere");
      await signout(page).waitFor();
      const nav = page.waitForNavigation();
      await click(page, "Sign out and delete");
      await nav;
      await page.locator("input[type=password]").waitFor();
      await assertEmpty(page, key);
    } finally {
      await context.close();
    }
  },
  30_000,
);

runtimeTest(
  "a background auth probe cannot cancel explicit sign-in completion or writer admission",
  async () => {
    const { page, context } = await boot();
    let release = () => {};
    try {
      await signIn(page);
      const key = (await work(page, (w) => w.key()))!;
      await work(page, async (w) => {
        await w.seed("unassigned", "sirens");
        await w.seed("unassigned", "aeolus");
      });
      await click(page, "Sign out everywhere");
      await signout(page).waitFor();
      let nav = page.waitForNavigation();
      await click(page, "Sign out and delete");
      await nav;
      await page.locator("input[type=password]").waitFor();
      let started!: () => void;
      const verification = new Promise<void>((r) => {
        started = r;
      });
      const held = new Promise<void>((r) => {
        release = r;
      });
      let first = true;
      await page.route("**/api/vpn-check", async (route) => {
        if (first) {
          first = false;
          started();
          await held;
        }
        await route.continue();
      });
      await page.locator("input[type=password]").fill(PASSWORD);
      nav = page.waitForNavigation();
      await click(page, "Sign in");
      await verification;
      await work(page, (w) => w.probe());
      await page.waitForFunction(() => window.__work.vpn() === "connected");
      expect(
        await page.locator("input[type=password]").count(),
        "a background probe keeps the explicit sign-in form alive until completion",
      ).toBe(1);
      release();
      await nav;
      await associationShown(page);
      expect(
        await association(page).getByRole("checkbox").count(),
        "completed explicit sign-in still offers both retained recordings",
      ).toBe(2);
      await click(page, "Not now");
      await work(page, (w) => w.edit());
      expect(
        (await page.evaluate((key) => window.__work.read(`account:${key}`), key)).some((r) =>
          r.key.includes("/draft/"),
        ),
        "explicit sign-in admits the writer after the probe race",
      ).toBe(true);
    } finally {
      release();
      await context.close();
    }
  },
  30_000,
);

runtimeTest(
  "cold sign-in confirmation failure reloads and verifies the account before admission and association",
  async () => {
    const { page, context } = await boot();
    try {
      await signIn(page);
      const key = (await work(page, (w) => w.key()))!;
      await work(page, async (w) => {
        await w.seed("unassigned", "sirens");
        await w.seed("unassigned", "aeolus");
      });
      await click(page, "Sign out everywhere");
      await signout(page).waitFor();
      let nav = page.waitForNavigation();
      await click(page, "Sign out and delete");
      await nav;
      await page.locator("input[type=password]").waitFor();
      let first = true;
      await page.route("**/api/vpn-check", (route) => {
        if (first) {
          first = false;
          return route.abort("failed");
        }
        return route.continue();
      });
      await page.locator("input[type=password]").fill(PASSWORD);
      const fallbackNavigation = page.waitForNavigation({ timeout: 5000 }).then(
        () => true,
        () => false,
      );
      await click(page, "Sign in");
      expect(await fallbackNavigation, "cold confirmation failure uses the approved reload").toBe(
        true,
      );
      await associationShown(page);
      expect(
        await association(page).getByRole("checkbox").count(),
        "cold fallback retains the explicit offer until authenticated boot",
      ).toBe(2);
      expect(
        await association(page)
          .getByRole("checkbox")
          .evaluateAll((els) => els.some((el) => el.getAttribute("aria-checked") === "true")),
        "cold fallback still selects no recordings",
      ).toBe(false);
      await click(page, "Not now");
      await work(page, (w) => w.edit()).catch(() => {});
      expect(
        (await page.evaluate((key) => window.__work.read(`account:${key}`), key)).some((r) =>
          r.key.includes("/draft/"),
        ),
        "authenticated cold fallback admits the new writer generation",
      ).toBe(true);
    } finally {
      await context.close();
    }
  },
  30_000,
);

runtimeTest(
  "two idle account tabs still sign out without an unnecessary warning",
  async () => {
    const { page, context } = await boot();
    let other: Page | undefined;
    try {
      await signIn(page);
      other = await context.newPage();
      await other.goto(origin());
      await other.waitForFunction(() => !!window.__work?.key());
      await work(other, (w) => w.ready());
      await other.waitForFunction(async () => {
        const key = window.__work.key()!;
        return (
          (await navigator.locks.query()).held!.filter((lock) =>
            lock.name?.startsWith(`brain-ui:account-presence:${encodeURIComponent(key)}:`),
          ).length === 2
        );
      });
      const nav = page.waitForNavigation();
      await click(page, "Sign out everywhere");
      await page.waitForFunction(
        () =>
          !!document.querySelector("dialog") || !!document.querySelector("input[type=password]"),
      );
      expect(
        await signout(page).count(),
        "responsive idle tabs do not create a pending-work warning",
      ).toBe(0);
      await nav;
    } finally {
      await context.close();
    }
  },
  30_000,
);
