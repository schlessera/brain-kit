/// <reference types="@vitest/browser-playwright" />
/**
 * Real-browser native button and single-activation proof for the #2586
 * migration. Every migrated control must render a native `<button type="button">`
 * with no explicit `role="button"`, no own `tabIndex` (unless roving), and no
 * hand-written Enter/Space handler: click, Enter and Space each fire once.
 */
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, test, vi } from "vitest";
import { userEvent } from "vitest/browser";

import { Composer } from "../../src/chrome/Composer.js";
import "../../src/styles.css";

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

function mount(node: React.ReactElement) {
  host = document.createElement("div");
  host.style.cssText = "padding:16px;max-width:420px;background:var(--bk-color-canvas)";
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root!.render(node));
  return host;
}

function expectNativeButton(el: HTMLElement | null, label: string, opts?: { roving?: boolean }) {
  expect(el, `${label}: control exists`).not.toBeNull();
  expect(el!.tagName, `${label}: renders native <button>`).toBe("BUTTON");
  expect(el!.getAttribute("type"), `${label}: type="button"`).toBe("button");
  expect(el!.hasAttribute("role"), `${label}: no redundant role="button"`).toBe(false);
  if (!opts?.roving) {
    expect(el!.hasAttribute("tabindex"), `${label}: no own tabIndex`).toBe(false);
  }
}

async function expectSingleActivation(
  el: HTMLElement,
  spy: ReturnType<typeof vi.fn>,
  label: string,
) {
  spy.mockClear();
  await userEvent.click(el);
  expect(spy, `${label}: click fires once`).toHaveBeenCalledTimes(1);

  el.focus();
  await userEvent.keyboard("{Enter}");
  expect(spy, `${label}: Enter fires once (no manual keydown double-fire)`).toHaveBeenCalledTimes(
    2,
  );

  el.focus();
  await userEvent.keyboard(" ");
  expect(spy, `${label}: Space fires once`).toHaveBeenCalledTimes(3);
}

describe("Composer native buttons (#2759)", () => {
  test("send, attach, mic, provider and recall-remove render native buttons with single activation", async () => {
    const onSend = vi.fn();
    const onAttach = vi.fn();
    const onMic = vi.fn();
    const onProvider = vi.fn();
    const onRecallRemove = vi.fn();

    const stage = mount(
      <Composer
        value="Check the raft"
        onChange={() => {}}
        onSend={onSend}
        onAttach={onAttach}
        onMic={onMic}
        provider="local · 8b"
        onProvider={onProvider}
        recall={[{ label: "circe.md", icon: "file", tone: "teal" }]}
        onRecallRemove={onRecallRemove}
      />,
    );

    const attach = stage.querySelector<HTMLElement>('[aria-label="Attach — photo, camera, files"]');
    const mic = stage.querySelector<HTMLElement>('[aria-label="Dictate"]');
    const send = stage.querySelector<HTMLElement>('[aria-label="Send"]');
    const provider = stage.querySelector<HTMLElement>("[data-model-trigger]");
    const remove = stage.querySelector<HTMLElement>('[aria-label="Remove circe.md"]');

    expectNativeButton(attach, "attach");
    expectNativeButton(mic, "mic");
    expectNativeButton(send, "send");
    expectNativeButton(provider, "provider");
    expectNativeButton(remove, "recall remove");

    await expectSingleActivation(attach!, onAttach, "attach");
    await expectSingleActivation(mic!, onMic, "mic");
    await expectSingleActivation(send!, onSend, "send");
    await expectSingleActivation(provider!, onProvider, "provider");
    await expectSingleActivation(remove!, onRecallRemove, "recall remove");
  });

  test("stop and voice hold-to-talk mic render native buttons with single activation", async () => {
    const onStop = vi.fn();
    const stageStop = mount(<Composer state="streaming" onStop={onStop} />);
    const stop = stageStop.querySelector<HTMLElement>('[aria-label="Stop generating"]');
    expectNativeButton(stop, "stop");
    await expectSingleActivation(stop!, onStop, "stop");

    flushSync(() => root!.unmount());
    host!.remove();

    const onMic = vi.fn();
    const stageVoice = mount(<Composer variant="voice" onMic={onMic} />);
    const voiceMic = stageVoice.querySelector<HTMLElement>('[aria-label="Hold to talk"]');
    expectNativeButton(voiceMic, "voice hold-to-talk mic");
    await expectSingleActivation(voiceMic!, onMic, "voice hold-to-talk mic");
  });

  test("unavailable send (offline and dictating) is Tab-focusable, announces its reason and ignores activation", async () => {
    for (const [state, expectedReason] of [
      ["offline", "needs the host · your draft is kept"],
      ["dictating", "Stop to review your words"],
    ] as const) {
      const onSend = vi.fn();
      const stage = mount(
        <Composer
          state={state}
          value="kept draft"
          onChange={() => {}}
          onSend={onSend}
          mic={false}
          attach={false}
        />,
      );
      const send = stage.querySelector<HTMLElement>('[aria-label="Send — unavailable"]');
      expectNativeButton(send, `send (${state})`);
      expect(send!.getAttribute("aria-disabled"), `${state}: aria-disabled`).toBe("true");
      expect(send!.hasAttribute("disabled"), `${state}: not natively disabled`).toBe(false);

      const describedBy = send!.getAttribute("aria-describedby");
      expect(describedBy, `${state}: aria-describedby set`).toBeTruthy();
      expect(
        document.getElementById(describedBy!)?.textContent,
        `${state}: announces reason`,
      ).toContain(expectedReason);

      // Reachable by Tab from the textarea.
      const field = stage.querySelector<HTMLTextAreaElement>("textarea")!;
      field.focus();
      await userEvent.tab();
      expect(document.activeElement, `${state}: Tab reaches unavailable Send`).toBe(send);

      // Click, Enter and Space all ignore activation.
      send!.click();
      await userEvent.keyboard("{Enter}");
      await userEvent.keyboard(" ");
      expect(onSend, `${state}: ignores activation`).not.toHaveBeenCalled();

      flushSync(() => root!.unmount());
      host!.remove();
      root = undefined;
      host = undefined;
    }
  });

  test("unavailable mic (send and voice) stays focusable, announces reason and ignores activation", async () => {
    const reason = "Dictation is not configured on this host.";
    for (const variant of ["send", "voice"] as const) {
      const onMic = vi.fn();
      const stage = mount(<Composer variant={variant} onMic={onMic} micUnavailable={reason} />);
      const mic = stage.querySelector<HTMLElement>('[aria-disabled="true"]');
      expectNativeButton(mic, `unavailable mic (${variant})`);
      expect(mic!.hasAttribute("disabled")).toBe(false);
      const describedBy = mic!.getAttribute("aria-describedby");
      expect(describedBy).toBeTruthy();
      expect(document.getElementById(describedBy!)?.textContent).toBe(reason);

      await userEvent.click(mic!, { force: true });
      mic!.click();
      mic!.focus();
      await userEvent.keyboard("{Enter}");
      await userEvent.keyboard(" ");
      expect(onMic, `${variant}: unavailable mic ignores activation`).not.toHaveBeenCalled();

      flushSync(() => root!.unmount());
      host!.remove();
      root = undefined;
      host = undefined;
    }
  });

  test("static composer with no handlers renders no buttons or roles", () => {
    const stage = mount(<Composer provider="local · 8b" recall={[{ label: "circe.md" }]} />);
    expect(stage.querySelectorAll("button")).toHaveLength(0);
    expect(stage.querySelectorAll('[role="button"]')).toHaveLength(0);
    expect(stage.querySelectorAll("[tabindex]")).toHaveLength(0);
  });
});
