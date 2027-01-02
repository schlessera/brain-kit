import { ConnectionGate } from "../../src/components/connectivity/connection-gate.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { AppShell } from "../../src/components/layout/app-shell.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { activeChat } from "../../src/stores/chat-store.js";
import type { SessionWorkerProfile } from "@schlessera/brain-ui-sdk/protocol";
/// <reference types="@vitest/browser-playwright" />
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, afterEach, expect, test, vi } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { ModelPicker, type ModelPickerProps } from "../../../ui-kit/src/chrome/ModelPicker.js";
import "../../../ui-kit/src/styles.css";
import { requestFrame } from "../ask-request-fixtures.js";

let ui: BrainUiRoot | undefined;
let consumerStyles: HTMLStyleElement;
beforeAll(async () => {
  consumerStyles = document.createElement("style");
  consumerStyles.textContent = await commands.formConsumerStyles();
  document.head.append(consumerStyles);
});
afterAll(() => consumerStyles.remove());
let renderer: Root | undefined;
let host: HTMLDivElement | undefined;
let outer: { width: number; height: number } | undefined;
const originalTheme = document.documentElement.dataset.theme;
const viewport = { width: innerWidth, height: innerHeight };
afterEach(async () => {
  if (renderer) flushSync(() => renderer!.unmount());
  renderer = undefined;
  ui?.dispose();
  ui = undefined;
  vi.unstubAllGlobals();
  host?.remove();
  host = undefined;
  localStorage.removeItem("brain-ui:notice-client");
  if (originalTheme === undefined) delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = originalTheme;
  await page.viewport(viewport.width, viewport.height);
  if (outer) await commands.formViewport(outer.width - 100, outer.height - 120);
  outer = undefined;
});

async function mount(width: number, theme: "dark" | "light", disabledReason?: string) {
  const height = width === 640 ? 400 : 800;
  outer = await commands.formViewport(width, height);
  await page.viewport(width, height);
  document.documentElement.dataset.theme = theme;
  const save = vi.fn();
  let update!: (value: Partial<NonNullable<ModelPickerProps["chat"]>>) => void;
  function Harness() {
    const opener = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);
    const [chat, setChat] = useState<NonNullable<ModelPickerProps["chat"]>>({
      profile: "governed",
      disabledReason,
      running: true,
      limits: null,
      onProfile: (profile) => {
        save(profile);
        setChat((current) => ({ ...current, saving: true }));
      },
    });
    useEffect(() => {
      update = (patch) => flushSync(() => setChat((current) => ({ ...current, ...patch })));
    }, []);
    useEffect(() => {
      if (!open) opener.current?.focus();
    }, [open]);
    return (
      <div style={{ position: "fixed", inset: 0, padding: 16 }}>
        <button ref={opener} type="button" data-picker-opener="" onClick={() => setOpen(true)}>
          Ithaca model
        </button>
        <div style={{ position: "absolute", bottom: 16, left: 0, right: 0 }}>
          {open && (
            <ModelPicker
              models={[{ id: "ithaca", label: "Ithaca model" }]}
              selectedModelId="ithaca"
              modelLocked
              phone={width < 900}
              chat={chat}
              onModel={() => {}}
              onEffort={() => {}}
              onDismiss={() => setOpen(false)}
            />
          )}
        </div>
      </div>
    );
  }
  host = document.createElement("div");
  document.body.append(host);
  renderer = createRoot(host);
  flushSync(() => renderer!.render(<Harness />));
  await document.fonts.ready;
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => host!.querySelector('[role="dialog"]')).not.toBeNull();
  return { save, update };
}

const profile = (name: string) =>
  host!.querySelector<HTMLInputElement>(`input[data-profile][value="${name}"]`);
const access = (mode: string) =>
  host!.querySelector<HTMLInputElement>(`input[data-code-mode][value="${mode}"]`);
/** The composer's model chip: plain text while a chat's one model is fixed, else the picker's trigger. */
const modelChip = () => host!.querySelector<HTMLElement>("[data-composer-hint] > span")!;
const settled = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
const limits = () =>
  [...host!.querySelectorAll<HTMLElement>('[role="button"]')].find((el) =>
    el.textContent?.includes("Limits for this chat"),
  )!;

// One theme per width: nothing measured here takes a theme-specific class,
// and Storybook owns light/dark parity.
for (const [width, theme] of [
  [320, "dark"],
  [1280, "light"],
  [640, "dark"],
] as const) {
  test(`profile save keeps confirmed choice and focus, ${width} ${theme}`, async () => {
    const control = await mount(width, theme);
    expect(profile("governed"), "SESSION_PROFILE_AVAILABLE_WITH_FIXED_MODEL").not.toBeNull();
    expect(profile("governed")!.checked).toBe(true);
    profile("governed")!.focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(control.save).toHaveBeenCalledExactlyOnceWith("strict");
    expect(profile("governed")!.checked, "pending save retains the confirmed value").toBe(true);
    expect(document.activeElement, "pending save retains radio focus").toBe(profile("strict"));
    expect(host!.textContent).toContain("Saving profile");
    control.update({ saving: false, error: "Profile could not be saved. Try again." });
    expect(profile("governed")!.checked, "failed save retains confirmed value").toBe(true);
    expect(document.activeElement, "failure does not steal focus").toBe(profile("strict"));
    expect(host!.querySelector('[role="alert"]')?.textContent).toContain("could not be saved");
    await userEvent.keyboard(" ");
    expect(control.save).toHaveBeenCalledTimes(2);
    control.update({ saving: false, error: undefined, profile: "strict" });
    expect(profile("strict")!.checked).toBe(true);
    expect(host!.textContent).toContain("This turn keeps its profile");
    await userEvent.tab();
    expect(document.activeElement, "limits are a native Tab destination").toBe(limits());
    expect(limits().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    await userEvent.keyboard("{Enter}");
    expect(host!.textContent).toContain("Limits are unknown");
    for (const radio of host!.querySelectorAll<HTMLInputElement>("input[data-profile]")) {
      const row = radio.closest("label")!;
      expect(row.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1);
    }
    expect(document.documentElement.scrollWidth, "no horizontal page overflow").toBeLessThanOrEqual(
      width,
    );
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => host!.querySelector('[role="dialog"]')).toBeNull();
    await expect
      .poll(() => document.activeElement)
      .toBe(host!.querySelector("[data-picker-opener]"));
  });
}

for (const reason of [
  "Voice uses this brain's policy",
  "Set by this brain's policy.",
  "Needs the host.",
]) {
  test(`profile facts remain visible and read-only: ${reason}`, async () => {
    const control = await mount(320, "dark", reason);
    expect(profile("governed"), "SESSION_PROFILE_READ_ONLY_FACTS_REMAIN_VISIBLE").not.toBeNull();
    expect(host!.textContent).toContain(reason);
    expect(profile("strict")!.disabled).toBe(true);
    profile("strict")!.click();
    expect(control.save).not.toHaveBeenCalled();
    limits().focus();
    await userEvent.keyboard("{Enter}");
    expect(host!.textContent).toContain("Limits are unknown");
  });
}

class ProfileSocket {
  static last: ProfileSocket;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose = null;
  onerror = null;
  sent: string[] = [];
  constructor() {
    ProfileSocket.last = this;
  }
  send(raw: string) {
    this.sent.push(raw);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(frame: object) {
    flushSync(() => this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent));
  }
  chats() {
    return this.sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === "chat_message");
  }
}
const profileFacts = (
  preference: "governed" | "strict" = "governed",
  patch: Partial<SessionWorkerProfile> = {},
): SessionWorkerProfile => ({
  preference,
  policyProfile: "governed",
  policyHash: null,
  origin: "interactive",
  limits: [{ name: "Network recording", value: "Unknown" }],
  ...patch,
});
async function mountComposer(
  sessionId: string | null = "ithaca-chat",
  width = 1280,
  theme = "dark",
  gate = false,
) {
  await page.viewport(width, width === 640 ? 400 : 800);
  document.documentElement.dataset.theme = theme;
  vi.stubGlobal("WebSocket", ProfileSocket);
  const facts = new Map<string, SessionWorkerProfile>();
  const calls: { path: string; method: string; preference?: string }[] = [];
  const codeCalls: { id: string; method: string; enabled?: boolean }[] = [];
  const codeEnabled = new Map<string, boolean>();
  let codeStatus = 200;
  let deferCode = false;
  let codeResponse: (() => void) | undefined;
  let saveResponse: ((response: Response) => void) | undefined;
  let fail = false;
  let deferRead: string | undefined;
  let readResponse: ((response: Response) => void) | undefined;
  const providers = [{ id: "claude", label: "Ithaca model", backendId: "claude" }];
  const backends = {
    claude: { id: "claude", capabilities: { concurrentSessions: true, followUp: false } },
  };
  const request = async (input: string, init?: RequestInit) => {
    const path = new URL(input, "http://fixture.invalid").pathname;
    if (path.endsWith("/profile")) {
      const id = decodeURIComponent(path.split("/").at(-2)!);
      const method = init?.method ?? "GET";
      calls.push({ path, method, ...(method === "PUT" ? JSON.parse(String(init?.body)) : {}) });
      if (method === "PUT") {
        if (fail) return Response.json({ error: "Expired authentication" }, { status: 401 });
        return await new Promise<Response>((resolve) => {
          saveResponse = resolve;
        });
      }
      if (id === deferRead)
        return await new Promise<Response>((resolve) => {
          readResponse = resolve;
        });
      return Response.json(
        facts.get(id) ?? profileFacts("governed", { draftPreferenceStored: false }),
      );
    }
    if (path.endsWith("/code-changes")) {
      const id = decodeURIComponent(path.split("/").at(-2)!);
      const method = init?.method ?? "GET";
      if (method !== "PUT") {
        codeCalls.push({ id, method });
        return Response.json({ enabled: codeEnabled.get(id) ?? false });
      }
      const { enabled } = JSON.parse(String(init?.body)) as { enabled: boolean };
      codeCalls.push({ id, method, enabled });
      if (deferCode) await new Promise<void>((resolve) => (codeResponse = resolve));
      if (codeStatus !== 200) return Response.json({ error: "Not saved" }, { status: codeStatus });
      codeEnabled.set(id, enabled);
      return Response.json({ enabled });
    }
    if (path.endsWith("/providers")) return Response.json({ providers, backends });
    if (path.endsWith("/sessions")) return Response.json({ sessions: [] });
    if (path.endsWith("/status"))
      return Response.json({
        healthy: true,
        runtime: {
          boot: [],
          workerHost: {
            ordinary: { available: true, checkedAt: "2026-07-12T09:41:00.000Z", trigger: "boot" },
          },
        },
      });
    return Response.json({});
  };
  ui = createBrainUiRoot({ storage: null, request });
  ui.stores.provider.setState({
    available: providers as never,
    backends,
    pinnedId: "claude",
    loaded: true,
  });
  if (sessionId) {
    ui.stores.chat.getState().setActiveSession(sessionId);
    ui.stores.chat.getState().setSessionBackend(sessionId, "claude");
    ui.stores.chat.getState().setMessages(sessionId, []);
  }
  host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0";
  document.body.append(host);
  renderer = createRoot(host);
  flushSync(() =>
    renderer!.render(
      <BrainUiProvider root={ui!}>
        {gate ? (
          <ConnectionGate>
            <AppShell>
              <ChatPage />
            </AppShell>
          </ConnectionGate>
        ) : (
          <AppShell>
            <ChatPage />
          </AppShell>
        )}
      </BrainUiProvider>,
    ),
  );
  ui.connection.connect();
  const socket = ProfileSocket.last;
  flushSync(() => socket.open());
  socket.receive({
    type: "server_hello",
    protocolRev: 5,
    principalKey: "athena-device",
    capabilities: { chatRequestAck: true, sessionProfiles: true },
  });
  await document.fonts.ready;
  // The chat's profile and limits live in the chat policy panel (D59 P5),
  // opened from its disc and then its "Governed · Limits" link (#5983); the
  // model picker keeps model and effort.
  const trigger = () => host!.querySelector<HTMLElement>('button[aria-label^="Chat policy:"]')!;
  const openLimits = async () => {
    const link = () =>
      [...host!.querySelectorAll<HTMLElement>("[data-policy-spend] button")].find((el) =>
        el.textContent?.endsWith("· Limits"),
      ) ?? null;
    // The policy panel loads on first use (#6391).
    await expect.poll(link).not.toBeNull();
    link()!.focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => profile("governed")).not.toBeNull();
  };
  await expect.poll(trigger).not.toBeNull();
  trigger().focus();
  await userEvent.keyboard("{Enter}");
  await openLimits();
  await expect.poll(() => profile("governed")?.disabled).toBe(false);
  // The repositories' choice is confirmed apart from the profile.
  await expect.poll(() => access("read")?.checked || access("change")?.checked).toBe(true);
  return {
    socket,
    calls,
    codeCalls,
    codeEnabled,
    deferCodeSaves(on = true) {
      deferCode = on;
    },
    codeSaves(status: number) {
      codeStatus = status;
    },
    finishCodeSave() {
      codeResponse!();
    },
    facts,
    trigger,
    openLimits,
    finishSave(value: SessionWorkerProfile) {
      saveResponse!(Response.json(value));
    },
    failSave() {
      saveResponse!(Response.json({ error: "Failed save" }, { status: 500 }));
    },
    expire() {
      fail = true;
    },
    delayRead(id: string) {
      deferRead = id;
    },
    finishRead(value: SessionWorkerProfile) {
      readResponse!(Response.json(value));
    },
  };
}

for (const [width, theme] of [
  [320, "dark"],
  [1280, "light"],
  [640, "dark"],
] as const)
  test(`mounted Composer saves confirmed profile with fixed model, ${width} ${theme}`, async () => {
    const f = await mountComposer("ithaca-chat", width, theme);
    const reads = () =>
      f.calls.filter(
        (call) => call.method === "GET" && call.path.endsWith("/sessions/ithaca-chat/profile"),
      ).length;
    // The composer's one read, and the refresh opening the panel asks for: the
    // panel draws the composer's facts and has no read of its own.
    await expect.poll(reads).toBe(2);
    expect(
      f.trigger().querySelector(".bk-disc-pip"),
      "SESSION_PROFILE_GOVERNED_HAS_NO_PIP",
    ).toBeNull();
    profile("governed")!.focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(() => f.calls.filter((call) => call.method === "PUT").length).toBe(1);
    expect(
      f.calls.filter((call) => call.method === "PUT"),
      "SESSION_PROFILE_PANEL_SAVES_THROUGH_THE_SAME_REQUEST",
    ).toEqual([
      {
        path: expect.stringMatching(/\/sessions\/ithaca-chat\/profile$/),
        method: "PUT",
        preference: "strict",
      },
    ]);
    expect(reads(), "SESSION_PROFILE_ONE_HOOK_INSTANCE").toBe(2);
    expect(profile("governed")!.checked, "SESSION_PROFILE_COMPOSER_PENDING_CONFIRMED").toBe(true);
    expect(document.activeElement).toBe(profile("strict"));
    f.failSave();
    await expect.poll(() => host!.textContent).toContain("Couldn't confirm");
    expect(profile("governed")!.checked).toBe(true);
    expect(document.activeElement).toBe(profile("strict"));
    await userEvent.keyboard(" ");
    await expect.poll(() => f.calls.filter((call) => call.method === "PUT").length).toBe(2);
    f.finishSave(profileFacts("strict"));
    await expect.poll(() => profile("strict")!.checked).toBe(true);
    expect(document.activeElement).toBe(profile("strict"));
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement, "Tab moves on to the repositories' choice").toBe(access("read"));
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(limits());
    await userEvent.keyboard("{Enter}");
    expect(host!.textContent).toContain("Unknown");
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.activeElement).toBe(f.trigger());
    expect(
      f.trigger().getAttribute("aria-label"),
      "SESSION_PROFILE_STRICT_NAMED_ON_THE_DISC",
    ).toMatch(/, Strict$/);
    expect(
      f.trigger().querySelector(".bk-disc-pip"),
      "SESSION_PROFILE_STRICT_SHOWS_THE_PIP",
    ).not.toBeNull();
    expect(f.socket.chats()).toEqual([]);
  });

test("mounted first send carries only its confirmed draft identity and waits for truthful named adoption", async () => {
  const f = await mountComposer(null);
  const draftId = ui!.stores.drafts.getState().idFor(null);
  profile("governed")!.focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.poll(() => f.calls.some((call) => call.method === "PUT")).toBe(true);
  // A send while the save is unconfirmed is held: no chat message leaves.
  await userEvent.keyboard("{Escape}");
  const pendingField = host!.querySelector<HTMLTextAreaElement>("[data-composer] textarea")!;
  await userEvent.fill(pendingField, "Odysseus reviews the harbor.");
  await userEvent.keyboard("{Enter}");
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  // A send clears the composer once it is taken (a snapshot or a frame); a held one keeps the text.
  expect(pendingField.value.trim(), "SESSION_PROFILE_SEND_HELD_WHILE_SAVING").toBe(
    "Odysseus reviews the harbor.",
  );
  expect(f.socket.chats()).toEqual([]);
  f.trigger().focus();
  await userEvent.keyboard("{Enter}");
  await f.openLimits();
  await expect.poll(() => profile("strict")).not.toBeNull();
  f.finishSave(profileFacts("strict", { draftPreferenceStored: true }));
  await expect.poll(() => profile("strict")!.checked).toBe(true);
  await userEvent.keyboard("{Escape}");
  const field = host!.querySelector<HTMLTextAreaElement>("[data-composer] textarea")!;
  await userEvent.fill(field, "Odysseus reviews the harbor.");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => f.socket.chats().length).toBe(1);
  const sent = f.socket.chats()[0];
  expect(sent.profileDraftId, "SESSION_PROFILE_FIRST_SEND_EXISTING_DRAFT").toBe(draftId);
  expect(sent.draftId).toBeTruthy();
  expect(sent.requestId).toBeTruthy();
  f.socket.receive({
    type: "session_info",
    sessionId: "foreign-chat",
    isNew: true,
    draftId: "another-correlation",
    backendId: "claude",
  });
  expect(
    ui!.stores.chat.getState().activeSessionId,
    "SESSION_PROFILE_UNRELATED_NAME_NOT_ADOPTED",
  ).toBeNull();
  f.facts.set("ithaca-chat", profileFacts("strict", { actualProfile: "strict" }));
  f.socket.receive({
    type: "session_info",
    sessionId: "ithaca-chat",
    isNew: true,
    draftId: sent.draftId,
    requestId: sent.requestId,
    backendId: "claude",
    workerProfile: profileFacts("strict", { actualProfile: "strict" }),
  });
  expect(ui!.stores.chat.getState().activeSessionId).toBe("ithaca-chat");
  flushSync(() => ui!.stores.chat.getState().setActiveSession(null));
  // The model picker keeps model and effort only. A second model makes it
  // reachable in a new chat, as a live chat's fixed model is not.
  flushSync(() =>
    ui!.stores.provider.setState({
      available: [
        { id: "claude", label: "Ithaca model", backendId: "claude" },
        { id: "claude-sail", label: "Sail model", backendId: "claude" },
      ] as never,
    }),
  );
  await expect
    .poll(() => host!.querySelector<HTMLElement>("[data-model-trigger]"), {
      message: "SESSION_PROFILE_PICKER_REACHABLE",
    })
    .not.toBeNull();
  host!.querySelector<HTMLElement>("[data-model-trigger]")!.focus();
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => [...host!.querySelectorAll("input[data-model]")].length)
    .toBeGreaterThan(0);
  expect(profile("governed"), "SESSION_PROFILE_NOT_IN_THE_MODEL_PICKER").toBeNull();
  expect(host!.textContent).not.toContain("Limits for this chat");
  await userEvent.keyboard("{Escape}");
});

test("mounted late save and read receipts cannot change another chat", async () => {
  const f = await mountComposer();
  profile("governed")!.focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.poll(() => f.calls.some((call) => call.method === "PUT")).toBe(true);
  flushSync(() => {
    ui!.stores.chat.getState().setActiveSession("harbor-chat");
    ui!.stores.chat.getState().setMessages("harbor-chat", []);
  });
  await expect.poll(() => profile("governed")?.checked).toBe(true);
  await expect.poll(() => profile("governed")?.getAttribute("aria-disabled")).toBeNull();
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  f.finishSave(profileFacts("strict"));
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  await expect.poll(() => profile("governed")?.checked).toBe(true);
  expect(profile("strict")!.checked, "SESSION_PROFILE_LATE_SAVE_SESSION_ISOLATION").toBe(false);
  f.delayRead("ogygia-chat");
  flushSync(() => {
    ui!.stores.chat.getState().setActiveSession("ogygia-chat");
    ui!.stores.chat.getState().setMessages("ogygia-chat", []);
  });
  await expect.poll(() => f.calls.some((call) => call.path.includes("ogygia-chat"))).toBe(true);
  flushSync(() => ui!.stores.chat.getState().setActiveSession("harbor-chat"));
  await expect.poll(() => profile("governed")?.checked).toBe(true);
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  f.finishRead(profileFacts("strict"));
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  await expect.poll(() => profile("governed")?.checked).toBe(true);
  expect(profile("strict")!.checked, "SESSION_PROFILE_LATE_READ_SESSION_ISOLATION").toBe(false);
});

test("mounted voice uses policy read-only while dictation remains interactive", async () => {
  const f = await mountComposer();
  await userEvent.keyboard("{Escape}");
  f.facts.set(
    "ithaca-chat",
    profileFacts("strict", {
      origin: "voice",
      policyProfile: "governed",
      actualProfile: "governed",
    }),
  );
  f.trigger().focus();
  await userEvent.keyboard("{Enter}");
  await f.openLimits();
  await expect.poll(() => host!.textContent).toContain("Voice uses this brain's policy");
  await expect.poll(() => profile("governed")!.disabled).toBe(true);
  expect(
    profile("governed")!.checked,
    "SESSION_PROFILE_VOICE_DISPLAYS_POLICY_NOT_INTERACTIVE_PREFERENCE",
  ).toBe(true);
  expect(host!.textContent).toContain("Voice uses this brain's policy");
  const writes = f.calls.filter((call) => call.method === "PUT").length;
  profile("strict")!.click();
  expect(f.calls.filter((call) => call.method === "PUT").length).toBe(writes);
  await userEvent.keyboard("{Escape}");
  f.facts.set("ithaca-chat", profileFacts());
  f.trigger().focus();
  await userEvent.keyboard("{Enter}");
  await f.openLimits();
  await expect.poll(() => profile("governed")!.disabled).toBe(false);
  flushSync(() => ui!.stores.voice.setState({ mode: "dictate" }));
  expect(profile("governed"), "SESSION_PROFILE_DICTATION_GROUP_REMAINS_PRESENT").not.toBeNull();
  expect(profile("governed")!.disabled).toBe(false);
});

test("mounted policy lock and offline reasons stay readable with honest unknown limits", async () => {
  const f = await mountComposer();
  await userEvent.keyboard("{Escape}");
  f.facts.set("ithaca-chat", profileFacts("governed", { policyProfile: "strict" }));
  f.trigger().focus();
  await userEvent.keyboard("{Enter}");
  await f.openLimits();
  await expect.poll(() => profile("strict")!.disabled).toBe(true);
  expect(profile("strict")!.checked).toBe(true);
  expect(host!.textContent).toContain("Set by this brain's policy");
  flushSync(() => ui!.stores.connection.getState().setWsStatus("disconnected"));
  expect(host!.textContent).toContain("Needs the host");
  expect(profile("strict")!.disabled).toBe(true);
  limits().focus();
  await userEvent.keyboard("{Enter}");
  expect(host!.textContent).toContain("Unknown");
  expect(f.calls.filter((call) => call.method === "PUT")).toEqual([]);
});

test("an expired save follows the existing auth lock without exposing old confirmed chat facts", async () => {
  const f = await mountComposer("ithaca-chat", 1280, "dark", true);
  f.expire();
  profile("governed")!.focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.poll(() => ui!.stores.chat.getState().activeSessionId).toBeNull();
  await expect.poll(() => profile("governed")).toBeNull();
  expect(profile("strict"), "SESSION_PROFILE_EXPIRED_AUTH_NO_OLD_SELECTION").toBeNull();
  expect(f.socket.chats()).toEqual([]);
});

/** A finished or running turn of the active chat whose write failed as read-only. */
function refusedTurn(
  session: string,
  options: {
    output?: string;
    failures?: number;
    turnId?: string;
    at?: number;
    /** After what the chat holds: the store keeps a drawn turn over a history without it. */
    append?: boolean;
  } = {},
) {
  const at = options.at ?? Date.now();
  const turnId = options.turnId ?? "turn-loom";
  const tools = Array.from({ length: options.failures ?? 1 }, (_, i) => ({
    id: `${turnId}-edit-${i}`,
    name: "Edit",
    input: { file_path: "workspaces/loom/tension.ts" },
    output: options.output ?? "EROFS: read-only file system, open 'workspaces/loom/tension.ts'",
    isError: true,
  }));
  flushSync(() =>
    ui!.stores.chat.getState().setMessages(session, [
      ...(options.append ? activeChat(ui!.stores.chat.getState()).messages : []),
      {
        id: `${turnId}-ask`,
        role: "user",
        content: "Mend the loom.",
        parts: [{ kind: "text", text: "Mend the loom." }],
        toolCalls: [],
        timestamp: at,
      },
      {
        id: `${turnId}-answer`,
        role: "assistant",
        content: "I could not.",
        parts: [
          ...tools.map((_, toolIndex) => ({ kind: "tool", toolIndex })),
          { kind: "text", text: "I could not." },
        ],
        toolCalls: tools,
        timestamp: at,
        turnId,
      },
    ] as never),
  );
  const drawn = ui!.stores.chat.getState().buffers[session]?.messages.at(-1);
  expect(drawn?.toolCalls[0]?.output, "REFUSED_TURN_IS_THE_LATEST").toBe(tools[0]?.output);
}
const offers = () => [...host!.querySelectorAll<HTMLElement>("[data-read-only-notice]")];
const allowButton = () =>
  [...(offers()[0]?.querySelectorAll<HTMLElement>("button") ?? [])].find((el) =>
    el.textContent?.includes("Allow changes"),
  );

for (const width of [320, 1280])
  test(`repositories stay read only until the host confirms the choice, ${width}`, async () => {
    const f = await mountComposer("ithaca-chat", width);
    await expect.poll(() => access("read")?.checked).toBe(true);
    expect(modelChip().textContent, "CODE_CHANGES_DEFAULT_SHOWS_NOTHING").not.toContain("code");
    f.deferCodeSaves();
    access("read")!.focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect
      .poll(() => f.codeCalls.filter((c) => c.method === "PUT"))
      .toEqual([{ id: "ithaca-chat", method: "PUT", enabled: true }]);
    expect(access("read")!.checked, "CODE_CHANGES_PENDING_KEEPS_CONFIRMED").toBe(true);
    expect(modelChip().textContent).not.toContain("changes code");
    f.codeSaves(500);
    f.finishCodeSave();
    await expect.poll(() => host!.textContent).toContain("Couldn't save. Try again.");
    expect(access("read")!.checked, "CODE_CHANGES_FAILED_SAVE_KEEPS_CONFIRMED").toBe(true);
    f.codeSaves(200);
    f.deferCodeSaves(false);
    await userEvent.keyboard(" ");
    await expect.poll(() => access("change")!.checked).toBe(true);
    expect(document.activeElement).toBe(access("change"));
    expect(modelChip().textContent, "CODE_CHANGES_TRIGGER_TEXT").toMatch(/· changes code$/);
    const suffix = modelChip().querySelector<HTMLElement>("[data-model-suffix]")!;
    const model = suffix.previousElementSibling!.getBoundingClientRect();
    expect(
      suffix.getBoundingClientRect().top >= model.bottom - 1,
      "CODE_CHANGES_WRAPS_ONLY_WHEN_NARROW",
    ).toBe(width === 320);
    expect(suffix.scrollWidth).toBeLessThanOrEqual(suffix.offsetWidth);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    expect(
      f.calls.filter((c) => c.method === "PUT"),
      "the profile is untouched",
    ).toEqual([]);
    expect(f.socket.chats()).toEqual([]);
  });

test("a late repositories save or read never reaches another chat, and the choice survives coming back", async () => {
  const f = await mountComposer();
  const open = (id: string) =>
    flushSync(() => {
      ui!.stores.chat.getState().setActiveSession(id);
      ui!.stores.chat.getState().setMessages(id, []);
    });
  f.deferCodeSaves();
  await expect.poll(() => access("read")?.checked).toBe(true);
  access("read")!.focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.poll(() => f.codeCalls.some((c) => c.method === "PUT")).toBe(true);
  open("harbor-chat");
  await expect.poll(() => access("read")?.disabled).toBe(false);
  f.finishCodeSave();
  await expect.poll(() => f.codeEnabled.get("ithaca-chat")).toBe(true);
  await settled();
  expect(access("read")!.checked, "CODE_CHANGES_LATE_SAVE_SESSION_ISOLATION").toBe(true);
  expect(modelChip().textContent).not.toContain("changes code");
  open("ithaca-chat");
  await expect
    .poll(() => access("change")?.checked, { message: "CODE_CHANGES_RESUMED" })
    .toBe(true);
  expect(modelChip().textContent).toContain("changes code");
});

test("a new chat's choice waits to be saved and is named on its first send", async () => {
  const f = await mountComposer(null);
  const draftId = ui!.stores.drafts.getState().idFor(null);
  await expect.poll(() => access("read")?.checked).toBe(true);
  f.deferCodeSaves();
  access("read")!.focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.poll(() => f.codeCalls.some((c) => c.method === "PUT")).toBe(true);
  await userEvent.keyboard("{Escape}");
  const field = host!.querySelector<HTMLTextAreaElement>("[data-composer] textarea")!;
  await userEvent.fill(field, "Mend the loom.");
  await userEvent.keyboard("{Enter}");
  await settled();
  expect(f.socket.chats(), "CODE_CHANGES_SEND_HELD_WHILE_SAVING").toEqual([]);
  f.finishCodeSave();
  await expect.poll(() => modelChip().textContent).toContain("changes code");
  await userEvent.click(field);
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => f.socket.chats().length).toBe(1);
  expect(f.socket.chats()[0].profileDraftId, "CODE_CHANGES_FIRST_SEND_NAMES_THE_DRAFT").toBe(
    draftId,
  );
});

test("while a turn runs the choice names what that turn keeps", async () => {
  const f = await mountComposer();
  await expect.poll(() => access("read")?.checked).toBe(true);
  flushSync(() => {
    const chat = ui!.stores.chat.getState();
    chat.setMessages("ithaca-chat", [
      {
        id: "turn-loom-ask",
        role: "user",
        content: "Mend the loom.",
        parts: [{ kind: "text", text: "Mend the loom." }],
        toolCalls: [],
        timestamp: Date.now(),
      },
    ] as never);
    chat.startAssistantMessage("ithaca-chat", "turn-loom");
  });
  await expect
    .poll(() => host!.textContent)
    .toContain("This turn keeps the access it started with.");
  await userEvent.keyboard("{Escape}");
  f.trigger().focus();
  await userEvent.keyboard("{Enter}");
  await f.openLimits();
  await expect
    .poll(() => host!.textContent, { message: "CODE_CHANGES_RUNNING_MODE_CONFIRMED" })
    .toContain("This turn stays read only. The change applies to your next message.");
  access("read")!.focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.poll(() => access("change")!.checked).toBe(true);
  expect(host!.textContent, "CODE_CHANGES_RUNNING_TURN_NEVER_CHANGES").toContain(
    "This turn stays read only. The change applies to your next message.",
  );
});

test("a read-only failure offers the switch once, for the next message", async () => {
  const f = await mountComposer();
  await userEvent.keyboard("{Escape}");
  refusedTurn("ithaca-chat", { failures: 3 });
  await expect.poll(() => offers().length, { message: "READ_ONLY_ONE_NOTICE_PER_TURN" }).toBe(1);
  expect(offers()[0]!.textContent).toContain("This chat can only read repositories");
  expect(offers()[0]!.textContent, "READ_ONLY_NAMES_NO_REPOSITORY").not.toContain("loom");
  expect(offers()[0]!.querySelectorAll('[role="button"], button')).toHaveLength(1);
  f.codeSaves(500);
  allowButton()!.focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => offers()[0]!.textContent).toContain("Couldn't save. Try again.");
  f.codeSaves(200);
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => offers()[0]!.querySelector('[role="status"]')!.textContent)
    .toBe("Changes allowed from your next message.");
  expect(allowButton()).toBeUndefined();
  expect(offers()[0]!.textContent).toContain("This answer stays as it is.");
  await expect
    .poll(() => document.activeElement, { message: "READ_ONLY_FOCUS_STAYS_ON_THE_NOTICE" })
    .toBe(offers()[0]);
  expect(modelChip().textContent).toContain("changes code");
  expect(f.socket.chats(), "READ_ONLY_SENDS_NOTHING").toEqual([]);
  await userEvent.click(
    [...offers()[0]!.querySelectorAll("button")].find((el) =>
      el.textContent?.includes("Change in chat settings"),
    )!,
  );
  await expect
    .poll(() => document.activeElement, { message: "READ_ONLY_SETTINGS_LINK_FOCUSES_THE_CHOICE" })
    .toBe(access("change"));
});

test("the notice stays away without a read-only failure or in a chat that may change code", async () => {
  const f = await mountComposer();
  await userEvent.keyboard("{Escape}");
  refusedTurn("ithaca-chat", { output: "ENOENT: no such file" });
  await settled();
  expect(offers(), "READ_ONLY_OTHER_FAILURES_SAY_NOTHING").toHaveLength(0);
  f.codeEnabled.set("harbor-chat", true);
  flushSync(() => ui!.stores.chat.getState().setActiveSession("harbor-chat"));
  await expect.poll(() => modelChip().textContent).toContain("changes code");
  refusedTurn("harbor-chat");
  await settled();
  expect(offers(), "READ_ONLY_CHANGE_MODE_SAYS_NOTHING").toHaveLength(0);
});

/** A turn that is asked and seen now, and fails a write once `refuse` runs. */
function runningTurn(session: string, askedAt = Date.now(), turnId = "turn-loom") {
  const ask = {
    id: `${turnId}-ask`,
    role: "user",
    content: "Mend the loom.",
    parts: [{ kind: "text", text: "Mend the loom." }],
    toolCalls: [],
    timestamp: askedAt,
  };
  flushSync(() => {
    const chat = ui!.stores.chat.getState();
    const before = chat.buffers[session]?.messages ?? [];
    chat.setMessages(session, [...before, ask] as never);
    chat.startAssistantMessage(session, turnId);
  });
  return (output?: string) => failRunning(session, output);
}
/** The active chat's running answer fails its write as read-only. */
function failRunning(session: string, output = "EROFS: read-only file system") {
  flushSync(() => {
    const chat = ui!.stores.chat.getState();
    chat.setMessages(
      session,
      activeChat(chat).messages.map((message) =>
        !message.isStreaming
          ? message
          : {
              ...message,
              isStreaming: false,
              parts: [{ kind: "tool" as const, toolIndex: 0 }],
              toolCalls: [
                {
                  id: `${message.turnId}-edit`,
                  name: "Edit",
                  input: {},
                  output,
                  isError: true,
                },
              ],
            },
      ) as never,
    );
    chat.finishAssistantMessage(session);
  });
}

test("a turn that could change code gets no offer, even once the chat is set to read only", async () => {
  const f = await mountComposer("harbor-chat");
  f.codeEnabled.set("ithaca-chat", true);
  flushSync(() => ui!.stores.chat.getState().setActiveSession("ithaca-chat"));
  await expect.poll(() => access("change")?.checked).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const refuse = runningTurn("ithaca-chat");
  await new Promise((resolve) => setTimeout(resolve, 5));
  access("change")!.focus();
  await userEvent.keyboard("{ArrowUp}");
  await expect.poll(() => access("read")!.checked).toBe(true);
  refuse();
  await settled();
  expect(offers(), "READ_ONLY_CHANGE_TURN_THEN_READ_SAYS_NOTHING").toHaveLength(0);
  // Another chat in between does not lose what is known about this turn.
  flushSync(() => ui!.stores.chat.getState().setActiveSession("harbor-chat"));
  await expect.poll(() => access("read")?.disabled).toBe(false);
  flushSync(() => ui!.stores.chat.getState().setActiveSession("ithaca-chat"));
  await expect.poll(() => access("read")?.disabled).toBe(false);
  await settled();
  expect(offers(), "READ_ONLY_TURN_ACCESS_SURVIVES_ANOTHER_CHAT").toHaveLength(0);
});

test("a read-only turn whose chat was already allowed says that the next message can change code", async () => {
  const f = await mountComposer();
  await expect.poll(() => access("read")?.checked).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const refuse = runningTurn("ithaca-chat");
  await new Promise((resolve) => setTimeout(resolve, 5));
  access("read")!.focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.poll(() => access("change")!.checked).toBe(true);
  refuse();
  await expect
    .poll(() => offers()[0]?.dataset.readOnlyNotice, {
      message: "READ_ONLY_READ_TURN_THEN_CHANGE_SAYS_ALLOWED",
    })
    .toBe("allowed");
  expect(allowButton()).toBeUndefined();
  expect(f.codeCalls.filter((c) => c.method === "PUT")).toHaveLength(1);
});

/** A failure that carries the host's guidance (`WORKSPACES_WRITE_REFUSAL`), as the host adds it or a tool prints it. */
const HOST_WORDS =
  "EROFS: read-only file system\n\nIf this write was under workspaces/, the checkout is read-only in this turn: switch on code changes for this session (applies from the next message) or use a managed worktree.";
const HOUR = 3_600_000;

for (const enabled of [false, true])
  test(`after a reload the setting now, ${enabled ? "changes allowed" : "read only"}, says nothing about an older turn`, async () => {
    const f = await mountComposer("harbor-chat");
    f.codeEnabled.set("ithaca-chat", enabled);
    flushSync(() => ui!.stores.chat.getState().setActiveSession("ithaca-chat"));
    await expect.poll(() => access(enabled ? "change" : "read")?.checked).toBe(true);
    refusedTurn("ithaca-chat", { at: Date.now() - HOUR });
    await settled();
    expect(offers(), "READ_ONLY_SETTING_NOW_IS_NO_EVIDENCE").toHaveLength(0);
    // Nor are the host's words in the failure: a tool can print them, and a
    // turn that was allowed changes gets them where the host kept its
    // repositories read-only.
    refusedTurn("ithaca-chat", {
      at: Date.now() - HOUR,
      turnId: "turn-told",
      output: HOST_WORDS,
      append: true,
    });
    await settled();
    expect(offers(), "READ_ONLY_HOST_WORDS_ARE_NO_EVIDENCE").toHaveLength(0);
    // A turn this page sees start is judged by the choice it started with, whatever its output says.
    const refuse = runningTurn("ithaca-chat", Date.now(), "turn-now");
    await new Promise((resolve) => setTimeout(resolve, 5));
    refuse(HOST_WORDS);
    await settled();
    if (enabled) {
      expect(offers(), "READ_ONLY_HOST_RESTRICTED_TURN_SAYS_NOTHING").toHaveLength(0);
      return;
    }
    await expect
      .poll(() => offers()[0]?.dataset.readOnlyNotice, {
        message: "READ_ONLY_FRESH_TURN_FOLLOWS_ITS_OWN_CHOICE",
      })
      .toBe("offered");
    await userEvent.click(allowButton()!);
    await expect
      .poll(() => offers()[0]?.dataset.readOnlyNotice, {
        message: "READ_ONLY_ALLOWING_IS_CONFIRMED",
      })
      .toBe("allowed");
    expect(f.codeEnabled.get("ithaca-chat")).toBe(true);
  });

test("a turn seen starting keeps its access past other chats and a reconnect, until it is evicted", async () => {
  const f = await mountComposer("harbor-chat");
  const visit = async (chat: string, turnId?: string) => {
    const reads = f.codeCalls.length;
    flushSync(() => ui!.stores.chat.getState().setActiveSession(chat));
    await expect.poll(() => f.codeCalls.length).toBeGreaterThan(reads);
    await expect.poll(() => access("read")?.disabled).toBe(false);
    if (!turnId) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
    runningTurn(chat, Date.now(), turnId)();
    await settled();
  };
  const at = Date.now();
  await visit("ithaca-chat", "turn-read");
  await expect.poll(() => offers().length).toBe(1);
  f.codeEnabled.set("scheria-chat", true);
  await visit("scheria-chat", "turn-change");
  expect(offers()).toHaveLength(0);
  // Both settings are the other way round from here on.
  f.codeEnabled.set("ithaca-chat", true);
  f.codeEnabled.set("scheria-chat", false);
  for (let i = 0; i < 9; i++) await visit(`island-${i}`);
  await visit("scheria-chat");
  refusedTurn("scheria-chat", { turnId: "turn-change", at });
  await settled();
  expect(offers(), "READ_ONLY_CHANGE_TURN_SURVIVES_EVICTION").toHaveLength(0);
  await visit("ithaca-chat");
  refusedTurn("ithaca-chat", { turnId: "turn-read", at });
  await expect
    .poll(() => offers()[0]?.dataset.readOnlyNotice, {
      message: "READ_ONLY_READ_TURN_SURVIVES_OTHER_CHATS",
    })
    .toBe("allowed");
  // A reconnect starts the setting's record again, not the turn's.
  flushSync(() => ui!.stores.connection.getState().setSessionProfiles(true));
  await expect
    .poll(() => offers()[0]?.dataset.readOnlyNotice, {
      message: "READ_ONLY_TURN_SURVIVES_A_RECONNECT",
    })
    .toBe("allowed");
  expect(offers()[0]?.dataset.readOnlyNotice, "READ_ONLY_TURN_SURVIVES_A_RECONNECT").toBe(
    "allowed",
  );
  for (let i = 0; i < 17; i++) await visit(`island-${i}`, `turn-island-${i}`);
  for (const chat of ["ithaca-chat", "scheria-chat"]) {
    await visit(chat);
    refusedTurn(chat, { turnId: chat === "ithaca-chat" ? "turn-read" : "turn-change", at });
    await settled();
    expect(offers(), "READ_ONLY_EVICTED_ACCESS_SAYS_NOTHING").toHaveLength(0);
  }
  refusedTurn("scheria-chat", { turnId: "turn-change", at, output: HOST_WORDS });
  await settled();
  expect(offers(), "READ_ONLY_HOST_WORDS_AFTER_EVICTION_SAY_NOTHING").toHaveLength(0);
});

test("a new chat's first read-only turn keeps its notice when the chat gets its session", async () => {
  const f = await mountComposer(null);
  await userEvent.keyboard("{Escape}");
  await new Promise((resolve) => setTimeout(resolve, 5));
  await userEvent.fill(
    host!.querySelector<HTMLTextAreaElement>("[data-composer] textarea")!,
    "Mend the loom.",
  );
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => f.socket.chats().length).toBe(1);
  await settled();
  const sent = f.socket.chats()[0];
  f.socket.receive({
    type: "session_info",
    sessionId: "ithaca-chat",
    isNew: true,
    draftId: sent.draftId,
    requestId: sent.requestId,
    turnId: "turn-first",
    backendId: "claude",
  });
  await expect.poll(() => ui!.stores.chat.getState().activeSessionId).toBe("ithaca-chat");
  await expect.poll(() => f.codeCalls.some((c) => c.id === "ithaca-chat")).toBe(true);
  failRunning("ithaca-chat");
  await expect
    .poll(() => offers()[0]?.dataset.readOnlyNotice, { message: "READ_ONLY_FIRST_TURN_IS_OFFERED" })
    .toBe("offered");
});

test("a retry of the same message is judged as its own turn", async () => {
  const f = await mountComposer();
  await new Promise((resolve) => setTimeout(resolve, 5));
  const asked = Date.now();
  runningTurn("ithaca-chat", asked)();
  await expect.poll(() => offers().length).toBe(1);
  allowButton()!.focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => f.codeEnabled.get("ithaca-chat")).toBe(true);
  await expect.poll(() => offers()[0]?.dataset.readOnlyNotice).toBe("allowed");
  await new Promise((resolve) => setTimeout(resolve, 5));
  refusedTurn("ithaca-chat", { turnId: "turn-loom", at: asked });
  flushSync(() => {
    const chat = ui!.stores.chat.getState();
    chat.setMessages("ithaca-chat", activeChat(chat).messages.slice(0, 1));
    chat.startAssistantMessage("ithaca-chat", "turn-retry");
  });
  failRunning("ithaca-chat");
  await settled();
  expect(offers(), "READ_ONLY_RETRY_IS_ANOTHER_TURN").toHaveLength(0);
});

test("a choice that moved while the turn was starting leaves its access unknown, and says nothing", async () => {
  await mountComposer();
  await expect.poll(() => access("read")?.checked).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const askedAt = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 5));
  access("read")!.focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.poll(() => access("change")!.checked).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 5));
  runningTurn("ithaca-chat", askedAt)();
  await settled();
  expect(offers(), "READ_ONLY_UNKNOWN_ACCESS_SAYS_NOTHING").toHaveLength(0);
});

test("where the choice is fixed the notice gives the reason, not the button", async () => {
  const f = await mountComposer();
  await userEvent.keyboard("{Escape}");
  f.facts.set("ithaca-chat", profileFacts("governed", { policyProfile: "strict" }));
  f.trigger().focus();
  await userEvent.keyboard("{Enter}");
  await f.openLimits();
  refusedTurn("ithaca-chat");
  await expect.poll(() => offers()[0]?.textContent).toContain("Set by this brain's policy.");
  expect(allowButton(), "READ_ONLY_FIXED_CHOICE_HAS_NO_BUTTON").toBeUndefined();
  expect(access("change")!.disabled).toBe(true);
  flushSync(() => ui!.stores.connection.getState().setWsStatus("disconnected"));
  await expect.poll(() => offers()[0]?.textContent).toContain("Needs the host.");
  expect(allowButton()).toBeUndefined();
});

/** The chat's stored history as the host sends it to a page that did not see the turn start. */
function storedTurn(
  f: Awaited<ReturnType<typeof mountComposer>>,
  session: string,
  facts: Record<string, unknown> | null,
  output = "EROFS: read-only file system",
) {
  f.socket.receive({
    type: "session_history",
    sessionId: session,
    messages: [
      { role: "user", content: "Mend the loom.", toolCalls: [] },
      {
        role: "assistant",
        content: "I could not.",
        toolCalls: [
          { id: "stored-edit", name: "Edit", input: { file_path: "a.ts" }, output, isError: true },
        ],
        turnId: "turn-stored",
        ...(facts && {
          journal: {
            state: "complete",
            changedFiles: 0,
            steeringFiles: 0,
            costUsd: null,
            costIsEstimate: null,
            profile: "governed",
            actor: "interactive",
            model: null,
            policyHash: null,
            sharedAttribution: false,
            observedAt: 1,
            ...facts,
          },
        }),
      },
    ],
  });
  const drawn = ui!.stores.chat.getState().buffers[session]?.messages.at(-1);
  expect(drawn?.toolCalls[0]?.output, "STORED_TURN_IS_THE_LATEST").toBe(output);
}
const READ = { codeChangesAllowed: false, workspacesWritable: false };

for (const enabled of [false, true])
  test(`a stored turn is judged by the host's record while the setting now is ${enabled ? "change" : "read"} (#6762)`, async () => {
    const f = await mountComposer("harbor-chat");
    f.codeEnabled.set("ithaca-chat", enabled);
    flushSync(() => ui!.stores.chat.getState().setActiveSession("ithaca-chat"));
    await expect.poll(() => access(enabled ? "change" : "read")?.checked).toBe(true);
    for (const [name, facts, output] of [
      ["no journal", null],
      ["an older host", {}],
      ["the choice alone", { codeChangesAllowed: false }],
      ["the access alone", { workspacesWritable: false }],
      ["a value it cannot read", { codeChangesAllowed: "no", workspacesWritable: 0 }],
      ["changes allowed", { codeChangesAllowed: true, workspacesWritable: true }],
      ["changes withheld by the host", { codeChangesAllowed: true, workspacesWritable: false }],
      ["words only", {}, HOST_WORDS],
      ["withheld, with the host's words", { ...READ, codeChangesAllowed: true }, HOST_WORDS],
    ] as [string, Record<string, unknown> | null, string?][]) {
      storedTurn(f, "ithaca-chat", facts, output);
      await settled();
      expect(offers(), `STORED_TURN_SAYS_NOTHING: ${name}`).toHaveLength(0);
    }
    storedTurn(f, "ithaca-chat", READ, "ENOENT: no such file");
    await settled();
    expect(offers(), "STORED_READ_TURN_NEEDS_A_READ_ONLY_FAILURE").toHaveLength(0);
    storedTurn(f, "ithaca-chat", READ);
    await expect
      .poll(() => offers()[0]?.dataset.readOnlyNotice, {
        message: "STORED_READ_TURN_RESTORES_THE_NOTICE",
      })
      .toBe(enabled ? "allowed" : "offered");
    if (enabled) return;
    // The existing switch, through the existing route: nothing was granted before it.
    expect(f.codeCalls.filter((c) => c.method === "PUT")).toEqual([]);
    allowButton()!.focus();
    await userEvent.keyboard("{Enter}");
    await expect
      .poll(() => offers()[0]?.dataset.readOnlyNotice, { message: "STORED_NOTICE_CONFIRMS" })
      .toBe("allowed");
    expect(f.codeCalls.filter((c) => c.method === "PUT")).toEqual([
      { id: "ithaca-chat", method: "PUT", enabled: true },
    ]);
  });

test("the host's record wins over what this page made of the turn's start (#6762)", async () => {
  const f = await mountComposer("ithaca-chat");
  await expect.poll(() => access("read")?.checked).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const refuse = runningTurn("ithaca-chat", Date.now(), "turn-stored");
  await new Promise((resolve) => setTimeout(resolve, 5));
  refuse();
  await expect.poll(() => offers().length).toBe(1);
  // Another device had allowed changes just before the turn; this page still showed the old choice.
  storedTurn(f, "ithaca-chat", { codeChangesAllowed: true, workspacesWritable: true });
  await settled();
  expect(offers(), "RECORDED_CHANGE_TURN_OVERRULES_A_STALE_PAGE").toHaveLength(0);
});

test("a request this page sent keeps its own time when an older host's replay brings the answer (#6762)", async () => {
  const f = await mountComposer("ithaca-chat");
  await expect.poll(() => access("read")?.checked).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 5));
  flushSync(() =>
    ui!.stores.chat.getState().setMessages("ithaca-chat", [
      {
        id: "own-ask",
        role: "user",
        content: "Mend the loom.",
        parts: [{ kind: "text", text: "Mend the loom." }],
        toolCalls: [],
        timestamp: Date.now(),
      },
    ] as never),
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  storedTurn(f, "ithaca-chat", null);
  await expect
    .poll(() => offers()[0]?.dataset.readOnlyNotice, { message: "OWN_REQUEST_KEEPS_ITS_TIME" })
    .toBe("offered");
});

const LOOM = "turn-loom";
const WINDS = "turn-winds";
/** The timeline row that holds an element, as the page draws it. */
const timelineRow = (el: Element | null | undefined) => el?.closest("[data-arrival-key]");
const turnPhases = () => [...host!.querySelectorAll<HTMLElement>("[data-turn-phase]")];
const drawnTurns = () =>
  activeChat(ui!.stores.chat.getState()).messages.map((m) =>
    m.role === "user" ? "prompt" : m.turnId,
  );
/** What the host sends for the loom's turn in `ithaca-chat`. */
function loomTurn(f: Awaited<ReturnType<typeof mountComposer>>) {
  const receive = (frame: object) =>
    f.socket.receive({ sessionId: "ithaca-chat", turnId: LOOM, ...frame });
  return {
    receive,
    refused: () =>
      receive({
        type: "tool_result",
        toolUseId: "loom-edit",
        output: "EROFS: read-only file system",
        isError: true,
      }),
    /** The answer is complete, and the backend with it. */
    answer: () => {
      receive({ type: "text_delta", text: "I could not." });
      receive({ type: "status", status: "idle" });
    },
    finishing: () => receive({ type: "status", status: "thinking", phase: "finishing" }),
    /** An earlier turn's question, sent again because it still awaits its answer. */
    earlierQuestion: () =>
      f.socket.receive({
        ...requestFrame("ask_user", "ask-winds", WINDS, "ithaca-chat"),
        awaiting: true,
      }),
  };
}
const EDIT = { toolName: "Edit", input: { file_path: "workspaces/loom/tension.ts" } };

/** A later prompt takes the notice and the host's last work off the reply before it. */
async function promptAgain() {
  flushSync(() => ui!.stores.chat.getState().addUserMessage("ithaca-chat", "And the sail?"));
  await expect.poll(() => offers().length, { message: "LATER_PROMPT_ENDS_THE_NOTICE" }).toBe(0);
  expect(turnPhases(), "LATER_PROMPT_ENDS_THE_LAST_WORK").toHaveLength(0);
}

for (const asked of [false, true])
  test(`a refused write keeps its notice and its access ${asked ? "above an earlier turn's waiting question" : "as the latest reply"} (#4311, #6762)`, async () => {
    const f = await mountComposer();
    await expect.poll(() => access("read")?.checked).toBe(true);
    await userEvent.keyboard("{Escape}");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const loom = loomTurn(f);
    flushSync(() => {
      const chat = ui!.stores.chat.getState();
      chat.addUserMessage("ithaca-chat", "Mend the loom.", undefined, undefined, {
        requestId: "req-loom",
      });
      chat.startAssistantMessage("ithaca-chat", undefined, "req-loom");
    });
    loom.receive({ type: "status", status: "thinking", requestId: "req-loom" });
    loom.receive({ type: "tool_use_start", toolUseId: "loom-edit", toolName: "Edit" });
    loom.receive({ type: "tool_use_complete", toolUseId: "loom-edit", ...EDIT });
    loom.refused();
    await expect.poll(() => offers()[0]?.dataset.readOnlyNotice).toBe("offered");
    // Allowed now, for the next message: only the turn's own start still says that it was read only.
    await new Promise((resolve) => setTimeout(resolve, 5));
    allowButton()!.focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => offers()[0]?.dataset.readOnlyNotice).toBe("allowed");
    await new Promise((resolve) => setTimeout(resolve, 5));
    loom.answer();
    if (asked) loom.earlierQuestion();
    expect(drawnTurns(), "TRAILING_ROWS_AS_ARRANGED").toEqual([
      "prompt",
      LOOM,
      ...(asked ? [WINDS] : []),
    ]);
    loom.finishing();
    await expect
      .poll(() => turnPhases().map((row) => row.dataset.turnPhase), {
        message: "FINISHING_IS_DRAWN_ONCE",
      })
      .toEqual(["finishing"]);
    expect(
      offers().map((notice) => notice.dataset.readOnlyNotice),
      "TRAILING_QUESTION_KEEPS_THE_NOTICE_AND_THE_ACCESS",
    ).toEqual(["allowed"]);
    expect(timelineRow(turnPhases()[0]), "FINISHING_STANDS_WITH_THE_REFUSED_TURN").toBe(
      timelineRow(offers()[0]),
    );
    await promptAgain();
  });

test("a refused write keeps its notice across an earlier turn's waiting question between its rows (#4311, #6762)", async () => {
  const f = await mountComposer();
  await userEvent.keyboard("{Escape}");
  const loom = loomTurn(f);
  // A page that opens the chat while the turn waits for an approval: approvals, then questions, then the status.
  f.socket.receive({
    type: "session_history",
    sessionId: "ithaca-chat",
    messages: [{ role: "user", content: "Mend the loom.", toolCalls: [] }],
  });
  loom.receive({ type: "tool_approval_request", toolUseId: "loom-edit", ...EDIT });
  loom.earlierQuestion();
  loom.receive({ type: "status", status: "thinking" });
  // The page did not see the turn start, so only the host's record can name its access.
  loom.receive({
    type: "turn_journal",
    journal: {
      state: "recording",
      changedFiles: 0,
      steeringFiles: 0,
      costUsd: null,
      costIsEstimate: null,
      profile: "governed",
      actor: "interactive",
      model: null,
      policyHash: null,
      sharedAttribution: false,
      observedAt: 1,
      ...READ,
    },
  });
  loom.refused();
  loom.answer();
  expect(drawnTurns(), "INTERPOSED_ROWS_AS_ARRANGED").toEqual(["prompt", LOOM, WINDS, LOOM]);
  loom.finishing();
  await expect
    .poll(() => offers().map((notice) => notice.dataset.readOnlyNotice), {
      message: "INTERPOSED_QUESTION_KEEPS_THE_NOTICE",
    })
    .toEqual(["offered"]);
  await expect
    .poll(() => turnPhases().map((row) => row.dataset.turnPhase), {
      message: "FINISHING_IS_DRAWN_ONCE",
    })
    .toEqual(["finishing"]);
  const [refusedRow, phaseRow] = [timelineRow(offers()[0])!, timelineRow(turnPhases()[0])!];
  expect(refusedRow.textContent, "NOTICE_STANDS_WITH_THE_REFUSED_TOOL").not.toContain(
    "I could not.",
  );
  expect(phaseRow.textContent, "FINISHING_STANDS_WITH_THE_ANSWER").toContain("I could not.");
  await promptAgain();
});
