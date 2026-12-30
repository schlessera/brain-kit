import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Browser } from "playwright";
import { inspectPng, launchCaptureBrowser } from "./browser.ts";
import type { Catalogue } from "./catalogue.ts";
import { APPROVAL_CONTENT } from "./fixture-data.ts";
import { captureRuntime } from "./runtime.ts";

type Cause = { name: string; message: string; stack?: string };
type Failure = {
  decision: string;
  detected_at: string;
  failed_responses?: unknown[];
  faults: string[];
  browserState?: { approvals?: string[]; errors?: Array<{ chain: Cause[] }>; text?: string };
  consoleErrors?: Array<Array<{ chain?: Cause[] }>>;
  hostEvidence?: { events?: Array<{ span_id: string }>; files?: Array<{ path: string }> };
};

/** Real native faults must remain failures and retain their original causes. */
export async function checkFaultEvidence(
  root: string,
  cache: string,
  catalogue: Catalogue,
  output: string,
  clientBundlePath = process.env.BRAIN_CAPTURE_CLIENT_BUNDLE,
) {
  assert(
    APPROVAL_CONTENT.trim().length > 0,
    "fault evidence needs a nonempty actual approval input",
  );
  const recipe = catalogue.harness_requirements.find((entry) => entry.id === "approval-roundtrip")!;
  const run = (browser: Browser, directory: string) =>
    captureRuntime(
      browser,
      root,
      cache,
      catalogue,
      recipe,
      directory,
      recipe.theme,
      undefined,
      clientBundlePath,
    );

  // Ask for a fixture session before its turn exists. A native subresource holds
  // load open until the 404 arrives, well before save checks the browser faults.
  const missing = await Promise.all(
    (
      [
        ["allow", "/api/sessions/odysseus-approval-1/network-grants"],
        ["deny", "/api/sessions/odysseus-approval-2/google/read-grants"],
      ] as const
    ).map(async ([decision, route]) => {
      const directory = resolve(output, "fault-evidence", `http-${decision}`);
      await mkdir(directory, { recursive: true });
      const browser = await launchCaptureBrowser();
      const newContext = browser.newContext.bind(browser);
      let first = true;
      browser.newContext = async (options) => {
        const context = await newContext(options);
        const current = first ? "allow" : "deny";
        first = false;
        if (current === decision) {
          await context.addInitScript((route) => {
            document.addEventListener("DOMContentLoaded", () => {
              const image = new Image();
              image.src = route + "?probe=odysseus-query-marker";
              document.head.append(image);
            });
          }, route);
        }
        return context;
      };
      try {
        await assert.rejects(run(browser, directory), /404/);
        const text = await readFile(resolve(directory, "approval-roundtrip-failure.json"), "utf8");
        inspectPng(await readFile(resolve(directory, "approval-roundtrip-failure.png")));
        return { decision, route, text };
      } finally {
        await browser.close();
      }
    }),
  );
  for (const { decision, route, text } of missing) {
    const data = JSON.parse(text) as Failure;
    assert.equal(data.decision, decision);
    assert.equal(data.detected_at, "before-decision capture");
    assert.equal(data.browserState?.approvals?.length, 1, "expected the pending approval card");
    assert.deepEqual(
      data.hostEvidence?.events?.map((event) => event.span_id),
      decision === "allow" ? [] : ["raft-write-1"],
      "the failed capture must stop before the decision",
    );
    assert.deepEqual(data.consoleErrors, [[]], "expected a native error without arguments");
    assert.deepEqual(
      data.failed_responses,
      [{ method: "GET", route, status: 404, observed_at: "load" }],
      `${decision}: missing or misattributed fixture response`,
    );
    assert(!text.includes("odysseus-query-marker"), "fixture query reached the artifact");
  }

  return Promise.all(
    (["window", "console"] as const).map(async (mode) => {
      const directory = resolve(output, "fault-evidence", mode);
      await mkdir(directory, { recursive: true });
      const browser = await launchCaptureBrowser();
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (options) => {
        const context = await newContext(options);
        await context.addInitScript((mode) => {
          window.addEventListener(
            "DOMContentLoaded",
            () => {
              const error = new Error("odysseus-capture-wrapper", {
                cause: new TypeError("odysseus-capture-original"),
              });
              // React's default recovered-error handler uses native reportError.
              // The fixed browser clock reports thrown timer errors to console.
              if (mode === "window") reportError(error);
              else
                setTimeout(() => {
                  throw error;
                }, 0);
            },
            { once: true },
          );
        }, mode);
        return context;
      };
      try {
        let failure: Error | undefined;
        try {
          await run(browser, directory);
        } catch (error) {
          failure = error as Error;
        }
        assert(
          failure?.message.includes("odysseus-capture-wrapper"),
          `${mode}: browser fault was admitted or rejected for another reason: ${failure?.message ?? "no failure"}`,
        );
        const data = JSON.parse(
          await readFile(resolve(directory, "approval-roundtrip-failure.json"), "utf8"),
        ) as Failure;
        assert(
          data.faults.length > 0 &&
            data.faults.every((fault) => fault.includes("odysseus-capture-wrapper")),
          `${mode}: expected injected faults only`,
        );
        const chains =
          mode === "window"
            ? (data.browserState?.errors ?? []).map((error) => error.chain)
            : (data.consoleErrors ?? []).flatMap((group) =>
                group.map((error) => error.chain ?? []),
              );
        assert(
          chains.some(
            (chain) =>
              chain.length === 2 &&
              chain[0]?.name === "Error" &&
              chain[0].message === "odysseus-capture-wrapper" &&
              chain[1]?.name === "TypeError" &&
              chain[1].message === "odysseus-capture-original" &&
              chain.every((error) => !!error.stack),
          ),
          `${mode}: nested error cause/stack evidence missing`,
        );
        assert.equal(
          data.detected_at,
          "before-decision capture",
          `${mode}: fault detection phase differs`,
        );
        assert(
          data.browserState?.text?.includes(APPROVAL_CONTENT),
          `${mode}: populated actual approval request is missing`,
        );
        assert(
          data.hostEvidence?.files?.some((file) => file.path === "notes/raft-supplies-1.md"),
          `${mode}: fixture host observation is missing`,
        );
        inspectPng(await readFile(resolve(directory, "approval-roundtrip-failure.png")));
        return { mode, rejected: true as const, cause_retained: true as const };
      } finally {
        await browser.close();
      }
    }),
  );
}
