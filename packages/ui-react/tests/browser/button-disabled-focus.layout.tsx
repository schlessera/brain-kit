import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { AskUserCard, Button, ContactCard } from "@schlessera/brain-ui-kit";
import type { WorkerHostStatus } from "@schlessera/brain-ui-sdk/protocol";

import { NetworkGrantsBar } from "../../src/components/chat/network-grants-bar.js";
import { WorkerHostNotice } from "../../src/components/chat/worker-host-notice.js";
import { GraphNodeRail } from "../../src/components/graph/graph-node-rail.js";
import { ModelsCatalogView } from "../../src/components/settings/models-list.js";
import { createModuleSettingsSession } from "../../src/components/settings/module-settings-state.js";
import { ModulesTab } from "../../src/components/settings/modules-tab.js";
import { PrincipalList } from "../../src/components/settings/principal-list.js";
import { LocalRecordingItem } from "../../src/components/voice/local-recording-item.js";
import type { Recording, RecordingStore } from "../../src/lib/recordings.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { installConsumerStyles } from "./harness.js";

installConsumerStyles();

let cleanupHost: (() => void) | null = null;

afterEach(() => {
  cleanupHost?.();
  cleanupHost = null;
  delete document.documentElement.dataset.theme;
  document.documentElement.classList.remove("dark");
});

function mountHost(node: React.ReactElement, theme: "dark" | "light" = "dark") {
  document.documentElement.dataset.theme = theme;
  document.documentElement.classList.toggle("dark", theme === "dark");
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
  buttonEl.click();
  expect(checkPosts).toBe(1);

  releaseCheck!();
  releaseCheck = null;
  await expect.poll(() => buttonEl.disabled).toBe(false);
  await expect
    .poll(() => document.activeElement, {
      message: "WORKER_HOST_CHECK_RESTORES_FOCUS_AFTER_DISABLED",
    })
    .toBe(buttonEl);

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
  await expect
    .poll(() => document.activeElement, { message: "MODELS_REFRESH_RESTORES_FOCUS" })
    .toBe(buttonEl);

  await userEvent.keyboard("{Enter}");
  await expect.poll(() => refreshes).toBe(2);
  const elsewhere = document.querySelector<HTMLButtonElement>("[data-outside-target]")!;
  elsewhere.focus();
  expect(document.activeElement).toBe(elsewhere);

  flushSync(() => finishRefresh!());
  await expect.poll(() => buttonEl.disabled).toBe(false);
  expect(document.activeElement, "MODELS_REFRESH_NEVER_STEALS_MOVED_FOCUS").toBe(elsewhere);
});

test("AskUserCard blank Other Submit uses native disabled without aria-disabled and enabling never steals focus from the textbox", async () => {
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
  expect(document.activeElement, "NO_BLANKET_REFOCUS_ON_ENABLE").toBe(field.element());
  await userEvent.click(submit);
  expect(submitted).toEqual(["Scheria"]);
});

test("LocalRecordingItem Play restores focus on success and Delete restores focus on failure without breaking unmount on success", async () => {
  await page.viewport(1280, 900);
  const row: Recording = {
    id: "rec-ithaca-1",
    partition: "unassigned",
    state: "saved",
    createdAt: Date.parse("2026-07-12T08:00:00.000Z"),
    mime: "audio/webm",
    durationMs: 4000,
    bytes: 2048,
    savedThroughMs: 4000,
    contentHash: "hash-1",
    chunkCount: 2,
  };
  let releasePlayback: (() => void) | null = null;
  let releaseDiscard: ((err?: Error) => void) | null = null;
  const store = {
    playback: async () => {
      await new Promise<void>((resolve) => {
        releasePlayback = resolve;
      });
      return { url: "blob:odysseus-audio", revoke: () => {} };
    },
  } as unknown as RecordingStore;

  function Harness() {
    const [present, setPresent] = useState(true);
    if (!present) return <p data-gone="">Removed</p>;
    return (
      <LocalRecordingItem
        row={row}
        store={store}
        onDiscard={async () => {
          await new Promise<void>((resolve, reject) => {
            releaseDiscard = (err) => (err ? reject(err) : resolve());
          });
          setPresent(false);
        }}
      />
    );
  }
  mountHost(<Harness />);

  const playEl = page
    .getByRole("button", { name: /^Play recording/ })
    .element() as HTMLButtonElement;
  playEl.focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => playEl.disabled).toBe(true);
  releasePlayback!();
  await expect.poll(() => playEl.disabled).toBe(false);
  await expect
    .poll(() => document.activeElement, { message: "RECORDING_PLAY_RESTORES_FOCUS_ON_SUCCESS" })
    .toBe(playEl);

  await userEvent.click(page.getByRole("button", { name: /^Discard recording/ }));
  const deleteEl = page
    .getByRole("button", { name: /^Delete recording/ })
    .element() as HTMLButtonElement;
  deleteEl.focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => deleteEl.disabled).toBe(true);
  releaseDiscard!(new Error("Disk busy"));
  await expect.poll(() => deleteEl.disabled).toBe(false);
  await expect
    .poll(() => document.activeElement, { message: "RECORDING_DELETE_RESTORES_FOCUS_ON_FAILURE" })
    .toBe(deleteEl);

  // Success unmounts the row cleanly without throwing.
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => deleteEl.disabled).toBe(true);
  releaseDiscard!();
  await expect.poll(() => document.querySelector("[data-gone]")?.textContent).toBe("Removed");
});

test("ModulesTab Preview migration restores focus on failure and success, Save restores focus on 500, and 422 moves focus to the invalid field", async () => {
  await page.viewport(1280, 900);
  let failPreview = true;
  let saveStatus: 500 | 422 = 500;
  let releasePending: (() => void) | null = null;
  const snapshot = {
    module: "jobs",
    key: "jobs",
    state: "active" as const,
    canBeDormant: true,
    dormancyReason: null,
    revision: '"rev-1"',
    schema: {
      type: "object",
      properties: {
        title: { type: "string", title: "Title" },
      },
    },
    ui: {
      fields: [{ key: "title", label: "Title" }],
      actions: [],
      migration: {
        label: "Move legacy rules",
        target: "legacy",
        help: "Preview legacy rules before moving.",
      },
    },
    values: { title: "Ithaca" },
    inherited: {},
    overrides: { title: "Ithaca" },
    provenance: {},
    inheritedProvenance: {},
    notes: [],
  };

  const uiRoot = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      if (url.endsWith("/api/modules") && (!init?.method || init.method === "GET")) {
        return Response.json({
          modules: [{ name: "jobs", state: "active", canBeDormant: true, summary: "Jobs" }],
        });
      }
      if (url.endsWith("/api/modules/jobs/settings") && (!init?.method || init.method === "GET")) {
        return Response.json(snapshot);
      }
      if (url.endsWith("/api/modules/jobs/migration/preview")) {
        await new Promise<void>((resolve) => {
          releasePending = resolve;
        });
        if (failPreview) {
          return Response.json({ error: "Migration source unavailable" }, { status: 503 });
        }
        return Response.json({
          source: "legacy.md",
          revision: '"mig-1"',
          values: { title: "Legacy Ithaca" },
          alreadyMoved: false,
        });
      }
      if (url.endsWith("/api/modules/jobs/settings") && init?.method === "PUT") {
        await new Promise<void>((resolve) => {
          releasePending = resolve;
        });
        if (saveStatus === 500) {
          return Response.json({ error: "Server write failed" }, { status: 500 });
        }
        return Response.json(
          {
            error: "Validation failed",
            errors: [{ path: "title", message: "Title is invalid" }],
          },
          { status: 422 },
        );
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });

  const session = createModuleSettingsSession();
  session.setState({
    name: "jobs",
    snapshot,
    snapshots: { jobs: snapshot },
    draft: { ...snapshot.overrides },
  });

  mountHost(
    <BrainUiProvider root={uiRoot}>
      <ModulesTab active session={session} />
    </BrainUiProvider>,
  );

  const previewBtn = page.getByRole("button", { name: "Preview migration", exact: true });
  await expect.element(previewBtn).toBeVisible();
  const previewEl = previewBtn.element() as HTMLButtonElement;

  // Preview migration failure restores focus.
  previewEl.focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => previewEl.disabled).toBe(true);
  releasePending!();
  releasePending = null;
  await expect.poll(() => previewEl.disabled).toBe(false);
  await expect
    .poll(() => document.activeElement, { message: "MODULES_PREVIEW_RESTORES_FOCUS_ON_FAILURE" })
    .toBe(previewEl);

  // Preview migration success keeps button mounted and restores focus.
  failPreview = false;
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => previewEl.disabled).toBe(true);
  releasePending!();
  releasePending = null;
  await expect.poll(() => previewEl.disabled).toBe(false);
  await expect
    .poll(() => document.activeElement, { message: "MODULES_PREVIEW_RESTORES_FOCUS_ON_SUCCESS" })
    .toBe(previewEl);

  // Close migration preview, then edit the live field so Save bar appears.
  await userEvent.click(page.getByRole("button", { name: "Cancel migration", exact: true }));
  const titleInput = document.getElementById("module-setting-title") as HTMLInputElement;
  expect(titleInput).not.toBeNull();
  await userEvent.fill(titleInput, "Scheria");

  const saveEl = page
    .getByRole("button", { name: "Save", exact: true })
    .element() as HTMLButtonElement;
  saveEl.focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => saveEl.disabled).toBe(true);
  releasePending!();
  releasePending = null;
  await expect.poll(() => saveEl.disabled).toBe(false);
  await expect
    .poll(() => document.activeElement, { message: "MODULES_SAVE_RESTORES_FOCUS_ON_500" })
    .toBe(saveEl);

  // 422 validation error focuses the invalid field instead of leaving focus on Save.
  saveStatus = 422;
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => saveEl.disabled).toBe(true);
  releasePending!();
  releasePending = null;
  await expect.poll(() => saveEl.disabled).toBe(false);
  await expect
    .poll(() => document.activeElement, { message: "MODULES_SAVE_422_FOCUSES_INVALID_FIELD" })
    .toBe(titleInput);
});

test("NetworkGrantsBar Revoke and PrincipalList Create agent credential restore focus on failure", async () => {
  await page.viewport(1280, 900);
  let failRevoke = true;
  let releaseRevoke: (() => void) | null = null;
  const uiRoot = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      if (url.includes("/network-grants/") && init?.method === "DELETE") {
        await new Promise<void>((resolve) => {
          releaseRevoke = resolve;
        });
        return failRevoke
          ? Response.json({ error: "host down" }, { status: 500 })
          : Response.json({ revoked: true });
      }
      if (url.includes("/network-grants")) {
        return Response.json({
          grants: [
            {
              grantId: "g-1",
              scope: "origin",
              host: "ithaca.example",
              scheme: "https",
              port: 443,
              transport: "http",
              suspended: false,
            },
          ],
        });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });
  uiRoot.stores.chat.setState({
    activeSessionId: "s-ithaca",
    networkGrants: {
      "s-ithaca": [
        {
          grantId: "g-1",
          scope: "origin",
          host: "ithaca.example",
          scheme: "https",
          port: 443,
          transport: "http",
          grantedClasses: ["read"],
          suspended: false,
          createdAt: 1783843200000,
        },
      ],
    },
  });

  let finishMint: (() => void) | null = null;
  function Harness() {
    const [minting, setMinting] = useState(false);
    return (
      <BrainUiProvider root={uiRoot}>
        <NetworkGrantsBar />
        <PrincipalList
          state="ready"
          principals={[]}
          error={null}
          label="Harbor agent"
          ttlDays={7}
          minting={minting}
          onLabel={() => {}}
          onTtlDays={() => {}}
          onMint={() => {
            setMinting(true);
            finishMint = () => setMinting(false);
          }}
          onRevoke={() => {}}
        />
      </BrainUiProvider>
    );
  }
  mountHost(<Harness />);

  const revokeEl = page
    .getByRole("button", { name: "Revoke network grant for ithaca.example", exact: true })
    .element() as HTMLButtonElement;
  revokeEl.focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => revokeEl.disabled).toBe(true);
  releaseRevoke!();
  releaseRevoke = null;
  await expect.poll(() => revokeEl.disabled).toBe(false);
  await expect
    .poll(() => document.activeElement, { message: "NETWORK_GRANT_REVOKE_RESTORES_ON_FAILURE" })
    .toBe(revokeEl);

  // Success removes the grant cleanly.
  failRevoke = false;
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => revokeEl.disabled).toBe(true);
  releaseRevoke!();
  releaseRevoke = null;
  await expect.poll(() => document.querySelector("[data-network-grant]")).toBeNull();

  // PrincipalList Create agent credential restores focus on failure.
  const mintEl = page
    .getByRole("button", { name: "Create agent credential", exact: true })
    .element() as HTMLButtonElement;
  mintEl.focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => mintEl.disabled).toBe(true);
  flushSync(() => finishMint!());
  await expect.poll(() => mintEl.disabled).toBe(false);
  await expect
    .poll(() => document.activeElement, { message: "PRINCIPAL_CREATE_RESTORES_ON_FAILURE" })
    .toBe(mintEl);
});

test("Button press-proven focus restoration obeys non-theft, no blanket refocus, form submit, and parent error/dialog focus", async () => {
  await page.viewport(1280, 900);
  function Harness() {
    const [unpressedDisabled, setUnpressedDisabled] = useState(false);
    const [staleDisabled, setStaleDisabled] = useState(false);
    const [submitBusy, setSubmitBusy] = useState(false);
    const [parentMovesBusy, setParentMovesBusy] = useState(false);
    const [showError, setShowError] = useState(false);
    const errorRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
      if (showError) errorRef.current?.focus();
    }, [showError]);

    return (
      <div>
        <button
          type="button"
          data-toggle-unpressed=""
          onClick={() => setUnpressedDisabled((v) => !v)}
        >
          Toggle unpressed
        </button>
        <Button
          label="Never pressed"
          data-case="unpressed"
          disabled={unpressedDisabled}
          onClick={() => {}}
        />

        <button type="button" data-toggle-stale="" onClick={() => setStaleDisabled((v) => !v)}>
          Toggle stale
        </button>
        <Button
          label="Clicked without disabling"
          data-case="stale"
          disabled={staleDisabled}
          onClick={() => {}}
        />

        <form
          onSubmit={(e) => {
            e.preventDefault();
            setSubmitBusy(true);
          }}
        >
          <input aria-label="Form text" data-case="form-input" defaultValue="Ithaca" />
          <Button label="Submit form" type="submit" data-case="form-submit" disabled={submitBusy} />
        </form>
        <button type="button" data-finish-submit="" onClick={() => setSubmitBusy(false)}>
          Finish submit
        </button>

        <Button
          label="Trigger parent focus"
          data-case="parent-focus"
          disabled={parentMovesBusy}
          onClick={() => setParentMovesBusy(true)}
        />
        <button
          type="button"
          data-finish-parent-focus=""
          onClick={() => {
            setParentMovesBusy(false);
            setShowError(true);
          }}
        >
          Finish with error focus
        </button>
        {showError && (
          <div ref={errorRef} tabIndex={-1} role="alert" data-case="error-target">
            Error took focus
          </div>
        )}
      </div>
    );
  }
  mountHost(<Harness />);

  // 1. Focusing without pressing + disabled->enabled does NOT refocus.
  const unpressedBtn = document.querySelector<HTMLButtonElement>('[data-case="unpressed"]')!;
  const toggleUnpressed = document.querySelector<HTMLButtonElement>("[data-toggle-unpressed]")!;
  unpressedBtn.focus();
  flushSync(() => toggleUnpressed.click());
  expect(unpressedBtn.disabled).toBe(true);
  (document.activeElement as HTMLElement | null)?.blur();
  expect(document.activeElement).toBe(document.body);
  flushSync(() => toggleUnpressed.click());
  expect(unpressedBtn.disabled).toBe(false);
  await new Promise((r) => queueMicrotask(() => r(undefined)));
  expect(document.activeElement, "NO_REFOCUS_WITHOUT_PRESS").toBe(document.body);

  // 2. Clicking a button that does NOT disable itself must NOT arm stale refocus later.
  const staleBtn = document.querySelector<HTMLButtonElement>('[data-case="stale"]')!;
  const toggleStale = document.querySelector<HTMLButtonElement>("[data-toggle-stale]")!;
  staleBtn.focus();
  await userEvent.keyboard("{Enter}");
  await new Promise((r) => requestAnimationFrame(() => r(undefined)));
  flushSync(() => toggleStale.click());
  expect(staleBtn.disabled).toBe(true);
  (document.activeElement as HTMLElement | null)?.blur();
  flushSync(() => toggleStale.click());
  expect(staleBtn.disabled).toBe(false);
  await new Promise((r) => queueMicrotask(() => r(undefined)));
  expect(document.activeElement, "NON_DISABLING_CLICK_DOES_NOT_ARM_STALE_REFOCUS").toBe(
    document.body,
  );

  // 3. Native type="submit" pressed while focused restores focus when form submission fails.
  const formSubmit = document.querySelector<HTMLButtonElement>('[data-case="form-submit"]')!;
  const finishSubmit = document.querySelector<HTMLButtonElement>("[data-finish-submit]")!;
  formSubmit.focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => formSubmit.disabled).toBe(true);
  flushSync(() => finishSubmit.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  await expect.poll(() => formSubmit.disabled).toBe(false);
  await expect
    .poll(() => document.activeElement, { message: "FORM_SUBMIT_RESTORES_FOCUS_ON_ERROR" })
    .toBe(formSubmit);

  // 4. Parent useEffect moving focus to an error alert wins over Button restoration.
  const parentFocusBtn = document.querySelector<HTMLButtonElement>('[data-case="parent-focus"]')!;
  const finishParent = document.querySelector<HTMLButtonElement>("[data-finish-parent-focus]")!;
  parentFocusBtn.focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => parentFocusBtn.disabled).toBe(true);
  flushSync(() => finishParent.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  await expect.poll(() => parentFocusBtn.disabled).toBe(false);
  await new Promise((r) => queueMicrotask(() => r(undefined)));
  expect(document.activeElement, "PARENT_ERROR_FOCUS_WINS").toBe(
    document.querySelector('[data-case="error-target"]'),
  );
});

for (const theme of ["dark", "light"] as const) {
  test(`ContactCard preserves public ariaDisabled appearance while GraphNodeRail Expand keeps dimmed discovery appearance and focus (${theme})`, async () => {
    await page.viewport(1440, 900);
    const uiRoot = createBrainUiRoot({ storage: null });
    uiRoot.stores.graph.setState({
      mode: "discovery",
      selectedId: 1,
      subgraph: {
        nodes: [
          {
            id: 1,
            path: "people/penelope.md",
            title: "Penelope",
            type: "person",
            inDegree: 1,
            outDegree: 0,
            distance: 1,
          },
        ],
        edges: [],
        truncated: false,
      },
      meta: {
        available: true,
        schemaVersion: 8,
        computedAt: "2026-07-12T08:00:00.000Z",
        stale: false,
        nodeCount: 1,
        edgeCount: 0,
        communities: [],
        defaultRoot: { path: "people/penelope.md", virtual: false },
      },
    });
    const clicks: string[] = [];
    mountHost(
      <BrainUiProvider root={uiRoot}>
        <div data-public-contact-card="">
          <ContactCard
            label="Penelope"
            actions={[
              {
                label: "Message",
                ariaDisabled: true,
                onClick: () => clicks.push("public"),
              },
            ]}
          />
        </div>
        <GraphNodeRail />
      </BrainUiProvider>,
      theme,
    );

    const publicBtn = document.querySelector<HTMLButtonElement>(
      "[data-public-contact-card] [data-bk-button]",
    )!;
    expect(publicBtn.disabled).toBe(false);
    expect(publicBtn.getAttribute("aria-disabled")).toBe("true");
    expect(
      getComputedStyle(publicBtn).opacity,
      `CONTACT_CARD_PUBLIC_ARIA_DISABLED_OPACITY_${theme}`,
    ).toBe("1");
    expect(
      getComputedStyle(publicBtn).cursor,
      `CONTACT_CARD_PUBLIC_ARIA_DISABLED_CURSOR_${theme}`,
    ).toBe("pointer");

    const railExpand = document.querySelector<HTMLButtonElement>(
      "[data-discovery-node-details] [data-bk-button][aria-disabled='true']",
    )!;
    expect(railExpand).not.toBeNull();
    expect(railExpand.disabled).toBe(false);
    expect(railExpand.getAttribute("aria-disabled")).toBe("true");
    expect(getComputedStyle(railExpand).opacity, `DISCOVERY_RAIL_EXPAND_OPACITY_${theme}`).toBe(
      "0.45",
    );
    expect(getComputedStyle(railExpand).cursor, `DISCOVERY_RAIL_EXPAND_CURSOR_${theme}`).toBe(
      "not-allowed",
    );
    railExpand.focus();
    expect(document.activeElement).toBe(railExpand);
  });
}
