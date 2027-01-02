/// <reference types="@vitest/browser-playwright" />
import { createServer } from "node:http";
import { resolve } from "node:path";
import { mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { strict as assert } from "node:assert";
import type { BrowserCommand } from "vitest/node";
import type { Page } from "playwright";

type Scenario =
  | "lost-admission"
  | "admission"
  | "send-refused"
  | "reload"
  | "auth"
  | "race"
  | "idle-and-handover"
  | "safety"
  | "another-login"
  | "same-person-again"
  | "unmount"
  | "shared-consumers"
  | "multiple-confirmed"
  | "dismiss"
  | "confirmed"
  | "lost-response"
  | "signout"
  | "transfer"
  | "transfer-signout"
  | "partial"
  | "ttl";
let bundle: Promise<string> | undefined;
type Original = { id: string; text: string; bytes: number[] };
async function action<T>(page: Page, method: string): Promise<T> {
  return page.evaluate(
    (method) =>
      (window as unknown as { shareProof: Record<string, () => unknown> }).shareProof[method]!(),
    method,
  ) as Promise<T>;
}
async function ready(page: Page) {
  await page.waitForFunction(() => "shareProof" in window);
}
type Admission = { requested: number; settled: number; opens: number; lists: number };
const admission = (page: Page) => action<Admission>(page, "admission");
// Wait for durable recovery (or failure), or for the native queue to
// acknowledge this tab's request behind the live owner.
async function decided(page: Page, since = 0) {
  await page.waitForFunction(async (since) => {
    const proof = (
      window as unknown as { shareProof: { queue(): string[]; admission(): Admission } }
    ).shareProof;
    const { requested, settled } = proof.admission();
    return (
      proof.queue().length > 0 ||
      (requested > since &&
        (settled === requested ||
          (await navigator.locks.query()).pending?.some((lock) =>
            lock.name?.startsWith("brain-ui:share-review:"),
          )))
    );
  }, since);
}

/**
 * Every review this tab asked for has run to its end. `decided` also accepts one
 * still queued, and a reloaded page can be queued behind the document it replaced.
 */
async function settled(page: Page) {
  await page.waitForFunction(() => {
    const { requested, settled } = (
      window as unknown as { shareProof: { admission(): Admission } }
    ).shareProof.admission();
    return requested > 0 && settled === requested;
  });
}

async function pendingReviews(page: Page, count: number) {
  await page.waitForFunction(
    async (expected) =>
      (await navigator.locks.query()).pending?.filter((lock) =>
        lock.name?.startsWith("brain-ui:share-review:"),
      ).length === expected,
    count,
  );
}

async function scanned(page: Page, count: number) {
  await page.waitForFunction(
    (count) =>
      (window as unknown as { shareProof: { admission(): Admission } }).shareProof.admission()
        .lists >= count,
    count,
  );
  assert.equal((await admission(page)).lists, count);
}

async function visibility(page: Page, hidden: boolean) {
  await page.evaluate((hidden) => {
    if (hidden)
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    else Reflect.deleteProperty(document, "visibilityState");
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

async function queue(page: Page) {
  await page.waitForFunction(
    () =>
      (window as unknown as { shareProof: { queue(): string[] } }).shareProof.queue().length === 1,
  );
}
async function empty(page: Page) {
  await page.waitForFunction(
    () =>
      (window as unknown as { shareProof: { queue(): string[] } }).shareProof.queue().length === 0,
  );
}
async function original(page: Page) {
  const originals = await action<Original[]>(page, "inventory");
  assert.equal(originals.length, 1, "one durable original remains before authoritative handoff");
  assert.equal(originals[0]!.text, "Penelope keeps the original loom plan.");
  assert.deepEqual(
    originals[0]!.bytes,
    [0, 1, 2, 255, 17],
    "original file bytes survive native IndexedDB",
  );
}

export const shareReview: BrowserCommand<[Scenario], string> = async (ctx, scenario) => {
  bundle ??= build({
    entryPoints: [resolve("../ui-react/tests/browser/share-review/app.tsx")],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
  }).then((result) => result.outputFiles[0]!.text);
  const script = await bundle;
  let uploads = 0;
  const signsInAgain = scenario === "another-login" || scenario === "same-person-again";
  const probes: import("node:http").ServerResponse[] = [];
  const contents: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    if (url.pathname === "/app.js") {
      res.setHeader("content-type", "text/javascript");
      res.end(script);
      return;
    }
    if (url.pathname.endsWith("/share")) {
      uploads++;
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        contents.push(Buffer.concat(chunks).toString("latin1"));
        if (scenario === "lost-response" && uploads === 1) {
          // Start the response before losing its body. An unopened response on
          // a reused connection can be transparently retried by Chromium.
          // Close only after the opened response is flushed to the socket.
          res.writeHead(201, { "content-type": "application/json" });
          res.write("{", () => res.destroy());
          return;
        }
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            ...(scenario === "lost-admission" && uploads > 1
              ? { filingSessionId: "odysseus-filing" }
              : {}),
            id: "odysseus-intake",
            receivedAt: Date.now(),
            dir: ".brain/inbox/odysseus-intake",
            text: "Penelope keeps the original loom plan.",
            files:
              scenario === "partial"
                ? []
                : [
                    {
                      name: "loom.pdf",
                      path: ".brain/inbox/odysseus-intake/loom.pdf",
                      mediaType: "application/pdf",
                      bytes: 5,
                    },
                  ],
          }),
        );
      });
      return;
    }
    if (signsInAgain && url.pathname === "/api/vpn-check") {
      probes.push(res);
      return;
    }
    if (url.pathname.startsWith("/api")) {
      res.setHeader("content-type", "application/json");
      res.end("{}");
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end(
      '<!doctype html><html><body><div id="app"></div><script src="/app.js"></script></body></html>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const context = await ctx.context.browser()!.newContext();
  context.setDefaultTimeout(8000);
  const egress: string[] = [];
  context.on("request", (req) => {
    if (new URL(req.url()).origin !== origin) egress.push(req.url());
  });
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  try {
    const page = await context.newPage();
    if (scenario === "idle-and-handover") {
      const peer = await context.newPage();
      await page.clock.install();
      for (const tab of [page, peer]) {
        await tab.goto(origin);
        await ready(tab);
        await scanned(tab, 2);
      }
      const baseline = await Promise.all([admission(page), admission(peer)]);
      await page.clock.runFor(10_000);
      assert.deepEqual(
        await Promise.all([admission(page), admission(peer)]),
        baseline,
        "idle tabs do not open IndexedDB for ten seconds",
      );
      await page.goto(await action<string>(page, "stash"));
      await ready(page);
      await queue(page);
      await pendingReviews(peer, 1);
      await scanned(peer, 4);
      await peer.clock.runFor(60_000);
      await scanned(peer, 6);
      assert.equal((await admission(peer)).requested, 1, "the safety pass skips a queued lock");
      await action(peer, "unmount");
      await pendingReviews(page, 0);
      await action(peer, "remount");
      await pendingReviews(peer, 1);
      await page.close();
      await queue(peer);
      await original(peer);
      assert.equal(uploads, 0);
      assert.deepEqual(egress, []);
      return "passed";
    }
    if (signsInAgain) {
      await page.goto(origin);
      await ready(page);
      await scanned(page, 2);
      for (const login of ["odysseus", "penelope"])
        await page.evaluate(
          (login) =>
            (
              window as unknown as { shareProof: { nameLogin(login: string): void } }
            ).shareProof.nameLogin(login),
          login,
        );
      // The page still names the earlier login's account when the share arrives.
      await action(page, "stash");
      await visibility(page, true);
      await visibility(page, false);
      await page.waitForFunction(async () =>
        (await navigator.locks.query()).held?.some((lock) =>
          lock.name?.startsWith("brain-ui:share-review:"),
        ),
      );
      assert.equal(await action(page, "account"), "odysseus-ithaca");
      // Reads of the same database: a claim begun with the lock is in by now.
      for (let i = 0; i < 5; i++) await original(page);
      assert.equal(await action(page, "owned"), 0, "NOT_THE_EARLIER_LOGINS_SHARE");
      assert.equal(probes.length > 0, true, "the new login's account is asked for");
      const next = scenario === "another-login" ? "odysseus-sparta" : "odysseus-ithaca";
      // Another account reloads the page: it comes back as that account.
      await page.evaluate((next) => history.replaceState(null, "", `/?account=${next}`), next);
      const reloaded = scenario === "another-login" ? page.waitForEvent("load") : undefined;
      for (const res of probes) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ vpn: true, accountKey: next }));
      }
      await reloaded;
      await ready(page);
      // Well before the next minute's pass over the stash.
      await queue(page);
      assert.equal(await action(page, "owned"), 1, "kept under the account it arrived in");
      await original(page);
      assert.equal(uploads, 0);
      assert.deepEqual(egress, []);
      return "passed";
    }
    await page.goto(origin);
    await ready(page);
    const landing = await action<string>(page, "stash");
    if (scenario === "transfer" || scenario === "transfer-signout") {
      const faulty = new URL(landing);
      faulty.searchParams.set("copyFailure", "yes");
      await page.goto(faulty.href);
      await ready(page);
      await settled(page);
      assert.deepEqual(
        await action(page, "queue"),
        [],
        "failed durable copy never admits memory-only review",
      );
      await original(page);
      assert.equal(
        (await action<{ shares: number }>(page, "loss")).shares,
        1,
        "sign-out inventory includes the interrupted transfer",
      );
      if (scenario === "transfer-signout") {
        await action(page, "clear");
        assert.deepEqual(
          await action(page, "cleared"),
          { originals: 0, account: true },
          "intentional sign-out removes the transfer remnant as well as account work",
        );
        assert.equal(uploads, 0);
        assert.deepEqual(egress, []);
        return "passed";
      }
      const other = await context.newPage();
      await other.goto(`${origin}/?account=odysseus-sparta`);
      await ready(other);
      await settled(other);
      assert.deepEqual(
        await action(other, "queue"),
        [],
        "transfer journal prevents cross-account adoption after a failed copy",
      );
      await other.close();
      await page.goto(landing);
      await ready(page);
      await queue(page);
      await original(page);
      assert.equal(uploads, 0);
      assert.deepEqual(egress, [], "fixture has no external egress");
      return "passed";
    }
    await page.goto(landing);
    await ready(page);
    await queue(page);
    await original(page);
    assert.equal(uploads, 0, "review admission never uploads before consent");
    assert.equal(
      await action(page, "chats"),
      0,
      "review admission never starts chat before consent",
    );
    if (scenario === "admission" || scenario === "send-refused" || scenario === "lost-admission") {
      await action(page, scenario !== "send-refused" ? "holdAdmission" : "refuseSend");
      await action(page, "resume");
      await action(page, "startConfirm");
      await page.waitForFunction((refused) => {
        const proof = (
          window as unknown as {
            shareProof: {
              chats(): number;
              status(): { share: { busy: boolean; error: string | null } };
            };
          }
        ).shareProof;
        return refused
          ? !proof.status().share.busy && !!proof.status().share.error
          : proof.chats() > 0;
      }, scenario === "send-refused");
      await original(page);
      assert.equal(
        (await action<string[]>(page, "queue")).length,
        1,
        "UNACCEPTED_FILING_RETAINS_REVIEW",
      );
      if (scenario === "lost-admission") {
        await page.waitForFunction(() =>
          (window as unknown as { shareProof: { pending(): boolean } }).shareProof.pending(),
        );
        await page.reload();
        await ready(page);
        await queue(page);
        await original(page);
        await action(page, "resume");
        await page.waitForFunction(
          () =>
            (window as unknown as { shareProof: { queue(): string[] } }).shareProof.queue()
              .length === 0,
        );
        assert.equal(
          await action(page, "chats"),
          0,
          "LOST_ADMISSION_OPENS_SESSION_WITHOUT_ANOTHER_PROMPT",
        );
        assert.deepEqual(await action(page, "inventory"), []);
        assert.equal(uploads, 2, "duplicate intake recovers the durable binding");
      } else if (scenario === "admission") {
        await page.waitForFunction(() =>
          (window as unknown as { shareProof: { pending(): boolean } }).shareProof.pending(),
        );
        await action(page, "accept");
        await page.waitForFunction(
          () =>
            (window as unknown as { shareProof: { queue(): string[] } }).shareProof.queue()
              .length === 0,
        );
        assert.deepEqual(
          await action(page, "inventory"),
          [],
          "only correlated host acceptance retires device review",
        );
      } else {
        await page.reload();
        await ready(page);
        await queue(page);
        await original(page);
        assert.equal(uploads, 1, "refused send remains confirmed and recoverable across reload");
      }
    } else if (scenario === "reload") {
      await page.reload();
      await ready(page);
      await queue(page);
      await original(page);
      assert.equal(uploads, 0, "reload does not imply consent");
    } else if (scenario === "auth") {
      await action(page, "expire");
      assert.deepEqual(await action(page, "queue"), [], "auth lock drops the memory payload");
      const other = await context.newPage();
      await other.goto(`${origin}/?account=odysseus-sparta`);
      await ready(other);
      // Admission reads only this account's review rows and the stashed
      // originals, which `inventory` reads too. Both are empty, so this page
      // has nothing it could admit and the queue check needs no window.
      assert.deepEqual(
        await action(other, "inventory"),
        [],
        "another account cannot read this original",
      );
      assert.deepEqual(
        await action(other, "queue"),
        [],
        "another account cannot recover this original",
      );
      await other.close();
      assert.equal(await action(page, "restore"), true, "real auth lock restores the same account");
      await queue(page);
      await original(page);
      assert.equal(uploads, 0);
    } else if (scenario === "safety") {
      const peer = await context.newPage();
      await peer.clock.install();
      await peer.goto(origin + "/?loseQueue");
      await ready(peer);
      await decided(peer);
      await scanned(peer, 2);
      await visibility(peer, true);
      await peer.clock.runFor(120_000);
      assert.equal((await admission(peer)).lists, 2, "no hidden safety pass");
      await visibility(peer, false);
      await decided(peer, 1);
      await scanned(peer, 4);
      await page.close();
      await action(peer, "abandon");
      await peer.clock.runFor(59_000);
      assert.equal((await admission(peer)).requested, 2, "no early retry");
      await peer.clock.runFor(1000);
      await queue(peer).catch(async (err) => {
        throw new Error(
          `queue: ${err} ${JSON.stringify(await admission(peer))} ${JSON.stringify(await action(peer, "status"))}`,
        );
      });
      await scanned(peer, 6);
      assert.equal(
        (await admission(peer)).requested,
        3,
        "one safety pass recovers a dropped queue",
      );
      await original(peer);
      assert.equal(uploads, 0);
    } else if (scenario === "unmount") {
      await action(page, "unmount");
      assert.deepEqual(
        await action(page, "queue"),
        [],
        "unmount drops review memory when releasing ownership",
      );
      await original(page);
      const peer = await context.newPage();
      await peer.goto(origin);
      await ready(peer);
      await queue(peer);
      const since = (await admission(page)).requested;
      await action(page, "remount");
      await decided(page, since);
      assert.deepEqual(
        await action(page, "queue"),
        [],
        "a remounted root cannot show another tab's review",
      );
      await peer.close();
      await queue(page);
      await original(page);
      assert.equal(uploads, 0);
    } else if (scenario === "shared-consumers") {
      await action(page, "mountSecond");
      await action(page, "unmount");
      assert.equal(
        (await action<string[]>(page, "queue")).length,
        1,
        "a remaining consumer keeps the root's ownership",
      );
      await action(page, "confirm");
      await original(page);
      const peer = await context.newPage();
      await peer.goto(origin);
      await ready(peer);
      await decided(peer);
      assert.deepEqual(
        await action(peer, "queue"),
        [],
        "another tab cannot claim a root with a live consumer",
      );
      await action(page, "resume");
      await page.waitForFunction(
        () =>
          (window as unknown as { shareProof: { queue(): string[] } }).shareProof.queue().length ===
          0,
      );
      assert.equal(uploads, 1, "the remaining consumer confirms and resumes exactly once");
      assert.deepEqual(await action(page, "inventory"), []);
      await peer.close();
    } else if (scenario === "multiple-confirmed") {
      await page.goto(await action<string>(page, "stash"));
      await ready(page);
      await page.waitForFunction(
        () =>
          (window as unknown as { shareProof: { queue(): string[] } }).shareProof.queue().length ===
          2,
      );
      await action(page, "confirmAll");
      assert.equal(uploads, 0);
      await page.reload();
      await ready(page);
      await page.waitForFunction(
        () =>
          (window as unknown as { shareProof: { queue(): string[] } }).shareProof.queue().length ===
          2,
      );
      const retained = await action<Original[]>(page, "inventory");
      assert.equal(retained.length, 2);
      assert(
        retained.every(
          (row) =>
            row.text === "Penelope keeps the original loom plan." &&
            JSON.stringify(row.bytes) === "[0,1,2,255,17]",
        ),
      );
      await action(page, "resume");
      await page.waitForFunction(
        () =>
          (window as unknown as { shareProof: { queue(): string[] } }).shareProof.queue().length ===
          0,
      );
      assert.equal(uploads, 2, "all prior confirmations resume sequentially after reload");
      assert.deepEqual(await action(page, "inventory"), []);
    } else if (scenario === "race") {
      // Terminate the initial owner; two independent tabs then race recovery.
      await page.close();
      const [first, second] = await Promise.all([context.newPage(), context.newPage()]);
      await Promise.all([first.goto(landing), second.goto(landing)]);
      await Promise.all([ready(first), ready(second)]);
      // Once one tab admits the share, its peer can only be queued.
      const admitted = [first, second].map((tab) => queue(tab).then(() => tab));
      admitted.forEach((wait) => wait.catch(() => {}));
      const loser = (await Promise.race(admitted)) === first ? second : first;
      await decided(loser);
      const counts = [
        (await action<string[]>(first, "queue")).length,
        (await action<string[]>(second, "queue")).length,
      ];
      assert.equal(counts[0]! + counts[1]!, 1, "native lock admits exactly one racing tab");
      const owner = counts[0] ? first : second;
      const survivor = counts[0] ? second : first;
      await owner.close();
      await queue(survivor);
      await original(survivor);
      assert.equal(uploads, 0, "abandonment does not grant consent");
    } else if (scenario === "dismiss") {
      // Dismiss removes the review from the queue only after its durable delete.
      await action(page, "dismiss");
      await empty(page);
      assert.deepEqual(await action(page, "inventory"), [], "dismiss commits durable cleanup");
      await page.reload();
      await ready(page);
      // Nothing is left to admit (see "auth"), so the queue check needs no window.
      assert.deepEqual(await action(page, "inventory"), []);
      assert.deepEqual(await action(page, "queue"), []);
      assert.equal(uploads, 0);
    } else if (scenario === "signout") {
      assert.equal(
        (await action<{ shares: number }>(page, "loss")).shares,
        1,
        "sign-out warns about the retained original",
      );
      await page.setViewportSize({ width: 320, height: 800 });
      await page.addStyleTag({
        content: await readFile(resolve("../ui-react/dist/styles.css"), "utf8"),
      });
      await page.getByRole("button", { name: "Sign out everywhere", exact: true }).click();
      await page.getByText("1 shared item kept on this device", { exact: true }).waitFor();
      const dialog = page.getByRole("dialog", { name: "Sign out of Brain?" });
      assert.equal(
        await dialog.evaluate(
          (el) => el.getBoundingClientRect().width <= 320 && el.scrollWidth <= el.clientWidth,
        ),
        true,
        "share loss warning fits at 320px",
      );
      await page.addScriptTag({
        content: await readFile(resolve("../../node_modules/axe-core/axe.min.js"), "utf8"),
      });
      const violations = await page.evaluate(async () =>
        (
          await (window as unknown as { axe: typeof import("axe-core") }).axe.run(
            document.querySelector("[data-local-work-dialog]")!,
            { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] } },
          )
        ).violations.map((v) => v.id),
      );
      assert.deepEqual(violations, [], "share loss warning remains accessible");
      await mkdir(resolve("../../tmp/share-review"), { recursive: true });
      await dialog.screenshot({ path: resolve("../../tmp/share-review/signout-320.png") });
      await page.getByRole("button", { name: "Keep working", exact: true }).click();
      await original(page);
      await action(page, "clear");
      await page.close();
      const fresh = await context.newPage();
      await fresh.goto(origin);
      await ready(fresh);
      // Sign-out removed the originals and sealed the account partition, so
      // this page has nothing it could admit and the queue check needs no window.
      assert.deepEqual(
        await action(fresh, "cleared"),
        { originals: 0, account: true },
        "account sign-out clear removes retained originals",
      );
      assert.deepEqual(
        await action(fresh, "queue"),
        [],
        "account sign-out clear removes retained shares",
      );
      assert.equal(uploads, 0);
    } else if (scenario === "ttl") {
      const [{ id }] = await action<[Original]>(page, "inventory");
      // Another account's share, as old as it is, is not this account's to remove.
      const sibling = await context.newPage();
      await sibling.goto(`${origin}/?account=odysseus-sparta`);
      await ready(sibling);
      const theirs = new URL(await action<string>(sibling, "stash"));
      theirs.searchParams.set("account", "odysseus-sparta");
      await sibling.goto(theirs.href);
      await ready(sibling);
      await queue(sibling);
      await action(sibling, "expireRecord");
      // Consent given before it expired does not outlive it.
      await action(page, "confirm");
      await action(page, "expireRecord");
      // The lock a reload can still find held, by the document it replaces.
      const before = await context.newPage();
      await before.goto(`${origin}/api/blank`);
      await before.evaluate((name) => {
        void navigator.locks.request(
          name,
          () => new Promise<void>((release) => Object.assign(window, { release })),
        );
      }, `brain-ui:share-review:${id}`);
      await page.reload();
      await ready(page);
      await pendingReviews(page, 1);
      await original(page);
      assert.deepEqual(await action(page, "queue"), [], "nothing is admitted ahead of the lock");
      await before.evaluate(() => (window as unknown as { release(): void }).release());
      await settled(page);
      assert.deepEqual(await action(page, "queue"), [], "expired account reviews are not admitted");
      assert.deepEqual(
        await action(page, "inventory"),
        [],
        "existing TTL bounds retained originals",
      );
      await action(page, "resume");
      await page.reload();
      await ready(page);
      assert.deepEqual(await action(page, "inventory"), [], "nor is it back after a reload");
      await original(sibling);
      assert.equal((await action<string[]>(sibling, "queue")).length, 1);
      assert.equal(uploads, 0);
    } else if (scenario === "partial") {
      await action(page, "resume");
      await action(page, "confirm");
      assert.equal(uploads, 1);
      await original(page);
      assert.equal(
        await action(page, "chats"),
        0,
        "incomplete receipt never hands off or starts chat",
      );
      await action(page, "dismiss");
      await empty(page);
      assert.deepEqual(await action(page, "inventory"), []);
    } else {
      if (scenario === "lost-response") await action(page, "resume");
      await action(page, "confirm");
      await original(page);
      assert.equal(
        uploads,
        scenario === "lost-response" ? 1 : 0,
        JSON.stringify(await action(page, "status")),
      );
      await page.reload();
      await ready(page);
      await queue(page);
      await original(page);
      await action(page, "resume");
      await page
        .waitForFunction(
          () =>
            (window as unknown as { shareProof: { queue(): string[] } }).shareProof.queue()
              .length === 0,
        )
        .catch(async (error) => {
          throw new Error(`${error}: ${JSON.stringify(await action(page, "status"))}`);
        });
      assert.deepEqual(
        await action(page, "inventory"),
        [],
        "successful server intake is the authoritative handoff",
      );
      assert.equal(
        uploads,
        scenario === "lost-response" ? 2 : 1,
        "only previously confirmed work resumes",
      );
      assert(
        contents.every(
          (body) =>
            body.includes("Penelope keeps the original loom plan.") &&
            body.includes(String.fromCharCode(0, 1, 2, 255, 17)),
        ),
        "upload retries carry the original bytes",
      );
    }
    assert.deepEqual(egress, [], "fixture has no external egress");
    return "passed";
  } finally {
    await context.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
};
declare module "vitest/browser" {
  interface BrowserCommands {
    shareReview(scenario: Scenario): Promise<string>;
  }
}
