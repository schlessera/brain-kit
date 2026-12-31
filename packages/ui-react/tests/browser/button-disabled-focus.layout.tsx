import { useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { AskUserCard } from "@schlessera/brain-ui-kit";
import type { WorkerHostStatus } from "@schlessera/brain-ui-sdk/protocol";

import { WorkerHostNotice } from "../../src/components/chat/worker-host-notice.js";
import { ModelsCatalogView } from "../../src/components/settings/models-list.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { installConsumerStyles } from "./harness.js";

installConsumerStyles();

let cleanupHost: (() => void) | null = null;

afterEach(() => {
  cleanupHost?.();
  cleanupHost = null;
});

function mountHost(node: React.ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  flushSync(() => root.render(node));
  cleanupHost = () => {
    flushSync(() => root.unmount());
    host.remove();
  };
  return host;
}

const DOWN: WorkerHostStatus = {
  ordinary: {
    available: false,
    requirement: "sandbox probe requires unmasked /proc",
    checkedAt: "2026-07-12T08:00:00.000Z",
    trigger: "boot",
  },
};

test("WorkerHostNotice keeps native disabled while checking, restores focus when done, and never steals moved focus", async () => {
  await page.viewport(1280, 900);
  let checkPosts = 0;
  let releaseCheck: (() => void) | null = null;
  const uiRoot = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      if (url.endsWith("/api/status/worker-host") && init?.method === "POST") {
        checkPosts += 1;
        await new Promise<void>((resolve) => {
          releaseCheck = resolve;
        });
        return Response.json(DOWN);
      }
      if (url.endsWith("/api/status")) {
        return Response.json({ healthy: true, runtime: { boot: [], workerHost: DOWN } });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });
  mountHost(
    <BrainUiProvider root={uiRoot}>
      <WorkerHostNotice />
    </BrainUiProvider>,
  );

  const checkBtn = page.getByRole("button", { name: "Check again", exact: true });
  await expect.element(checkBtn).toBeVisible();
  const buttonEl = checkBtn.element() as HTMLButtonElement;
  buttonEl.focus();
  expect(document.activeElement).toBe(buttonEl);

  await userEvent.keyboard("{Enter}");
  await expect.poll(() => checkPosts).toBe(1);
  expect(buttonEl.disabled, "transient check button is natively disabled").toBe(true);
  expect(buttonEl.getAttribute("aria-disabled")).toBeNull();
  // Native disabled blocks click reentry without handler guards.
  buttonEl.click();
  expect(checkPosts).toBe(1);

  releaseCheck!();
  releaseCheck = null;
  await expect.poll(() => buttonEl.disabled).toBe(false);
  expect(document.activeElement, "WORKER_HOST_CHECK_RESTORES_FOCUS_AFTER_DISABLED").toBe(buttonEl);

  // If the user moves focus while disabled, completion must not steal it back.
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => checkPosts).toBe(2);
  expect(buttonEl.disabled).toBe(true);
  const link = page.getByRole("link", { name: /Fix the host/ }).element() as HTMLElement;
  link.focus();
  expect(document.activeElement).toBe(link);

  releaseCheck!();
  releaseCheck = null;
  await expect.poll(() => buttonEl.disabled).toBe(false);
  expect(document.activeElement, "WORKER_HOST_CHECK_NEVER_STEALS_MOVED_FOCUS").toBe(link);
});

test("ModelsCatalogView Refresh keeps native disabled while refreshing, restores focus when done, and never steals moved focus", async () => {
  await page.viewport(1280, 900);
  let refreshes = 0;
  let finishRefresh: (() => void) | null = null;
  function Harness() {
    const [refreshing, setRefreshing] = useState(false);
    return (
      <div>
        <button type="button" data-outside-target="">
          Elsewhere
        </button>
        <ModelsCatalogView
          catalog={{
            models: [],
            customModels: [],
            defaultModelId: null,
            discovery: { enabled: true },
            stale: false,
            refreshedAt: 1783843200000,
          }}
          loading={false}
          refreshing={refreshing}
          error={null}
          sections={null}
          onToggleHidden={() => {}}
          onBilling={() => {}}
          onThinking={() => {}}
          onDefault={() => {}}
          onCustomModels={() => {}}
          onRefresh={() => {
            refreshes += 1;
            setRefreshing(true);
            finishRefresh = () => setRefreshing(false);
          }}
        />
      </div>
    );
  }
  mountHost(<Harness />);

  const refreshBtn = page.getByRole("button", { name: "Refresh", exact: true });
  const buttonEl = refreshBtn.element() as HTMLButtonElement;
  buttonEl.focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => refreshes).toBe(1);
  expect(buttonEl.disabled).toBe(true);
  expect(buttonEl.getAttribute("aria-disabled")).toBeNull();
  buttonEl.click();
  expect(refreshes).toBe(1);

  flushSync(() => finishRefresh!());
  await expect.poll(() => buttonEl.disabled).toBe(false);
  expect(document.activeElement, "MODELS_REFRESH_RESTORES_FOCUS").toBe(buttonEl);

  await userEvent.keyboard("{Enter}");
  await expect.poll(() => refreshes).toBe(2);
  const elsewhere = document.querySelector<HTMLButtonElement>("[data-outside-target]")!;
  elsewhere.focus();
  expect(document.activeElement).toBe(elsewhere);

  flushSync(() => finishRefresh!());
  await expect.poll(() => buttonEl.disabled).toBe(false);
  expect(document.activeElement, "MODELS_REFRESH_NEVER_STEALS_MOVED_FOCUS").toBe(elsewhere);
});

test("AskUserCard blank Other Submit uses native disabled without aria-disabled and enables on non-blank text", async () => {
  await page.viewport(1280, 900);
  const submitted: string[] = [];
  function Harness() {
    const [otherOpen, setOtherOpen] = useState(false);
    const [otherText, setOtherText] = useState("");
    return (
      <AskUserCard
        question="Which harbour next?"
        state="pending"
        options={[
          { title: "Pylos", onClick: () => setOtherOpen(false) },
          { title: "Other", selected: otherOpen, onClick: () => setOtherOpen(true) },
        ]}
        otherOpen={otherOpen}
        otherText={otherText}
        onOtherChange={setOtherText}
        onOtherSubmit={(text) => submitted.push(text)}
        onSecondary={() => {}}
      />
    );
  }
  mountHost(<Harness />);

  await page.getByRole("radio", { name: "Other" }).click();
  const field = page.getByRole("textbox", { name: "Your own answer", exact: true });
  const submit = page.getByRole("button", { name: "Submit", exact: true });
  const submitEl = submit.element() as HTMLButtonElement;

  await field.fill("   ");
  expect(submitEl.disabled, "BLANK_OTHER_SUBMIT_DISABLED").toBe(true);
  expect(submitEl.getAttribute("aria-disabled")).toBeNull();
  await userEvent.keyboard("{Enter}");
  expect(submitted).toEqual([]);

  await field.fill("Scheria");
  expect(submitEl.disabled).toBe(false);
  await userEvent.click(submit);
  expect(submitted).toEqual(["Scheria"]);
});
