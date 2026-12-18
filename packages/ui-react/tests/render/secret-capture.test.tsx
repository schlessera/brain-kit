// `request_secret` in the app (#5703): the frame opens a masked card that shows
// where the value may go, the value is posted to the host's route rather than
// sent on the socket and is never written to browser storage, the host's
// closing frame closes the card, and the transcript shows the name and the
// outcome, never a value.
import { registerSecretCaptureDom, unregisterSecretCaptureDom } from "./secret-capture-dom.js";
registerSecretCaptureDom();

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ServerSecretRequest } from "@schlessera/brain-ui-sdk/protocol";
import type { ToolCallView } from "@schlessera/brain-ui-sdk/client";

import { resolveToolRenderer } from "../../../ui-sdk/src/client/renderers.js";
import { registerBuiltinRenderers, GENERIC_RENDERER } from "../../src/components/chat/renderers";
import {
  SecretCaptureHost,
  submitSecretValue,
} from "../../src/components/secrets/secret-capture.js";
import { dispatchServerMessage } from "../../src/hooks/websocket-handlers/index.js";
import type { DispatchContext } from "../../src/hooks/websocket-handlers/types.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import type { SecretRequest } from "../../src/stores/secret-request-state.js";

afterEach(cleanup);
afterAll(unregisterSecretCaptureDom);
beforeAll(() => registerBuiltinRenderers());

const SENTINEL = "odysseus-sentinel-card-9d4b2a61";
const request: SecretRequest = {
  requestId: "secret-6a7f0c52-1d8e-4b2a-9e3f-0c1d2e3f4a5b",
  name: "ITHACA_HARBOUR",
  purpose: "The harbour skill reads tomorrow's berths.",
  origins: ["https://api.ithaca.invalid", "https://berths.ithaca.invalid"],
  placement: "bearer",
  existing: null,
  submitPath: "/secret-requests/secret-6a7f0c52-1d8e-4b2a-9e3f-0c1d2e3f4a5b",
  declinePath: "/secret-requests/secret-6a7f0c52-1d8e-4b2a-9e3f-0c1d2e3f4a5b/decline",
  turnId: "harbour-turn",
};
const frame: ServerSecretRequest = { type: "secret_request", ...request, sessionId: "s1" };

/**
 * Under happy-dom, React's change plugin falls back to polling the focused
 * field's value on key events, as it would for an old browser.
 */
function typeInto(field: HTMLInputElement, value: string): void {
  act(() => field.focus());
  fireEvent.change(field, { target: { value } });
  fireEvent.keyUp(field, { key: value.at(-1) });
}

/** Every value in every Web Storage area, and every IndexedDB database name. */
async function storedEverywhere(): Promise<string> {
  const areas = [globalThis.localStorage, globalThis.sessionStorage].filter(Boolean);
  const values = areas.flatMap((area) =>
    Array.from({ length: area.length }, (_, i) => `${area.key(i)}=${area.getItem(area.key(i)!)}`),
  );
  const databases =
    typeof indexedDB !== "undefined" && "databases" in indexedDB
      ? ((await indexedDB.databases()) ?? []).map((db) => db.name ?? "")
      : [];
  return JSON.stringify([values, databases]);
}

describe("the secret capture card", () => {
  test("a secret_request opens a masked card that names the destinations; Store posts the value to the request's route and nowhere else", async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    const root = createBrainUiRoot({
      storage: null,
      request: async (url, init) => {
        seen.push({ url, init });
        return Response.json({ stored: true, name: request.name, created: true });
      },
    });
    dispatchServerMessage(frame, { stores: root.stores } as unknown as DispatchContext);
    expect(root.stores.secrets.getState().request).toMatchObject({
      requestId: request.requestId,
      turnId: "harbour-turn",
    });
    const view = render(
      <BrainUiProvider root={root}>
        <SecretCaptureHost />
      </BrainUiProvider>,
    );
    const input = (await view.findByLabelText("Value")) as HTMLInputElement;
    expect(input.type, "SECRET_INPUT_MASKED").toBe("password");
    expect(input.getAttribute("autocomplete")).toBe("off");
    for (const origin of request.origins) expect(view.getByText(origin)).toBeTruthy();
    expect(view.getByText("as Authorization: Bearer …")).toBeTruthy();
    expect(view.getByText(request.purpose)).toBeTruthy();
    typeInto(input, SENTINEL);
    const storeButton = view.getByRole("button", { name: `Store ${request.name}` });
    await act(async () => {
      fireEvent.click(storeButton);
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`/api${request.submitPath}?turnId=harbour-turn`);
    expect(seen[0]!.init?.method).toBe("POST");
    expect(JSON.parse(seen[0]!.init?.body as string)).toEqual({ value: SENTINEL });
    expect(root.stores.secrets.getState().request, "the card closes once stored").toBeNull();
    expect(JSON.stringify(root.stores.secrets.getState()), "SECRET_NOT_IN_STORE").not.toContain(
      SENTINEL,
    );
    expect(await storedEverywhere(), "SECRET_NOT_IN_BROWSER_STORAGE").not.toContain(SENTINEL);
  });

  test("a refused value keeps the card open with the host's words", async () => {
    const root = createBrainUiRoot({
      storage: null,
      request: async () =>
        Response.json(
          { error: "The value contains a line break.", reason: "value_line_break" },
          { status: 400 },
        ),
    });
    root.stores.secrets.getState().open(request);
    const view = render(
      <BrainUiProvider root={root}>
        <SecretCaptureHost />
      </BrainUiProvider>,
    );
    typeInto((await view.findByLabelText("Value")) as HTMLInputElement, SENTINEL);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: `Store ${request.name}` }));
    });
    expect((await view.findByRole("alert")).textContent).toContain(
      "The value contains a line break.",
    );
    expect(root.stores.secrets.getState().request?.requestId).toBe(request.requestId);
  });

  test("Decline posts to the decline route and closes; the host's closing frame closes a card too", async () => {
    const seen: string[] = [];
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        seen.push(url);
        return Response.json({ declined: true });
      },
    });
    root.stores.secrets.getState().open(request);
    const view = render(
      <BrainUiProvider root={root}>
        <SecretCaptureHost />
      </BrainUiProvider>,
    );
    await act(async () => {
      fireEvent.click(await view.findByRole("button", { name: "Decline" }));
    });
    expect(seen).toEqual([`/api${request.declinePath}?turnId=harbour-turn`]);
    expect(root.stores.secrets.getState().request).toBeNull();
    // Answered elsewhere, or withdrawn with its turn: the host says so and the card closes.
    root.stores.secrets.getState().open(request);
    dispatchServerMessage(
      { type: "secret_request_closed", requestId: request.requestId, outcome: "withdrawn" },
      { stores: root.stores } as unknown as DispatchContext,
    );
    expect(root.stores.secrets.getState().request).toBeNull();
  });

  test("a secret already held under the name is named with where it goes now", async () => {
    const root = createBrainUiRoot({ storage: null, request: async () => Response.json({}) });
    root.stores.secrets.getState().open({
      ...request,
      existing: {
        origins: ["https://api.ithaca.invalid"],
        placement: "x-api-key",
        updatedAt: "2026-07-12T09:00:00.000Z",
      },
    });
    const view = render(
      <BrainUiProvider root={root}>
        <SecretCaptureHost />
      </BrainUiProvider>,
    );
    await view.findByLabelText("Value");
    expect(view.getByText("replaces stored")).toBeTruthy();
    expect(document.querySelector("[data-secret-existing]")?.textContent).toContain(
      "sent to https://api.ithaca.invalid as x-api-key: …",
    );
  });

  test("an offline post rejects so the card can say so", async () => {
    await expect(
      submitSecretValue(
        {
          apiBase: () => "/api",
          request: async () => {
            throw new TypeError("network");
          },
        },
        request,
        SENTINEL,
      ),
    ).rejects.toThrow("could not be sent");
  });
});

describe("request_secret renderer", () => {
  const call = (name: string, extra: Partial<ToolCallView> = {}): ToolCallView => ({
    id: "s1",
    name,
    input: { name: request.name, purpose: request.purpose, origins: request.origins },
    output: JSON.stringify({ name: request.name, stored: true }),
    ...extra,
  });
  test.each([
    ["request_secret", "pi"],
    ["mcp__brain-ui__request_secret", "claude"],
  ])("%s on %s resolves to the secret receipt", (name, backend) => {
    const renderer = resolveToolRenderer(call(name), backend);
    expect(renderer).not.toBe(GENERIC_RENDERER);
    expect(renderer?.label).toBe("Secret");
    expect(renderer?.summary?.(call(name))).toBe(request.name);
    expect(renderer?.meta?.(call(name))).toBe("stored on the host");
    const declined = call(name, {
      output: JSON.stringify({ name: request.name, stored: false, reason: "declined" }),
    });
    expect(renderer?.meta?.(declined)).toBe("declined");
  });
});
