/**
 * Settings › Google (#4218) as a live tree: each control's exact callback
 * payload (the proposed policy edit, the disconnect `{ reviewed, keep }`, the
 * withdrawn id, the voice confirmation), that nothing reaches a write
 * callback without its confirmation step, that held and read-only controls
 * propose nothing, that a request holds its component's controls until its
 * promise settles and nothing else does (#5569), and where focus goes after
 * each action. What only a browser can answer (both widths, both themes, real
 * targets, the a11y gate) is the stories' in `stories/google/`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test, type Mock } from "bun:test";
import { Window } from "happy-dom";
import { readFileSync } from "node:fs";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import * as fx from "../fixtures/google-settings.js";
import { GoogleApprovalList } from "../src/google/GoogleApprovalList.js";
import {
  GoogleDisconnectFlow,
  type GoogleDisconnectFlowProps,
} from "../src/google/GoogleDisconnectFlow.js";
import {
  GooglePolicyControls,
  type GooglePolicyControlsProps,
} from "../src/google/GooglePolicyControls.js";
import {
  GoogleSettingsSection,
  type GoogleSettingsSectionProps,
} from "../src/google/GoogleSettingsSection.js";

// Compile-time (`bun run typecheck`): Check again's callback accepts every callback a `() => void` did,
// value-returning and async ones included (#5599 part B review F2).
const VALUE_RETURNING_CHECK: GoogleSettingsSectionProps["onCheckEndpoints"] = async () => 1;
void VALUE_RETURNING_CHECK;
import {
  GoogleTrainingConfirmations,
  type GoogleTrainingConfirmationsProps,
} from "../src/google/GoogleTrainingConfirmations.js";
import type { GoogleDisconnectChoice, GooglePolicyEdit } from "../src/google/google-settings.js";
import * as shared from "../src/google/shared.js";
// What each status region says, and how a screen reader meets it: exposed, and outside any busy subtree.
import { spoken } from "./_status-region.js";

const saved = new Map<string, PropertyDescriptor | undefined>();
let win: Window;
let root: Root | undefined;
let host: HTMLDivElement;
beforeAll(() => {
  win = new Window();
  for (const [key, value] of Object.entries({
    window: win,
    document: win.document,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  win.document.body.innerHTML = "";
});
afterAll(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

async function render(element: ReactElement) {
  if (!root) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  await act(async () => root!.render(element));
}

const $ = <T extends HTMLElement = HTMLElement>(selector: string, scope: ParentNode = document) => {
  const found = scope.querySelector<T>(selector);
  if (!found) throw new Error(`nothing matches ${selector}`);
  return found;
};
const $$ = <T extends HTMLElement = HTMLElement>(
  selector: string,
  scope: ParentNode = document,
) => [...scope.querySelectorAll<T>(selector)];
/** The control whose accessible name is `name`: its aria-label, else its text. */
function named(name: string, scope: ParentNode = document): HTMLElement {
  const found = $$("button, [role='button'], [role='radio'], [role='switch'], input", scope).find(
    (el) => (el.getAttribute("aria-label") ?? el.textContent?.trim()) === name,
  );
  if (!found) throw new Error(`no control named ${name}`);
  return found;
}
async function click(el: HTMLElement) {
  await act(async () => el.click());
}
async function key(el: HTMLElement, key: string) {
  await act(async () => {
    el.dispatchEvent(
      new win.KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
      }) as unknown as Event,
    );
  });
}
/**
 * What the owner typed. The entry field is uncontrolled and read when an
 * entry is added, so setting its value is typing as far as the component
 * reads it. (React's change events never fire here: react-dom loads before
 * the test installs a DOM, so it takes its no-DOM input path.)
 */
async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    input.value = value;
  });
}
const calls = (fn: unknown) => (fn as ReturnType<typeof mock>).mock.calls;

/** A host request callback: a spy whose every call returns a promise the test settles, as the host's request finishing would. */
type HostRequest<A extends unknown[]> = Mock<(...args: A) => Promise<void>> & {
  /** Settles the oldest unsettled request: done, or refused (rejected), as the host answers. */
  settle(how?: "done" | "refused"): Promise<void>;
};
function hostRequest<A extends unknown[]>(): HostRequest<A> {
  const unsettled: { resolve(): void; reject(error: Error): void }[] = [];
  const spy = mock((..._args: A) => {
    const promise = new Promise<void>((resolve, reject) => unsettled.push({ resolve, reject }));
    // Heard here too, so a refusal no component listens to is never an unhandled rejection.
    promise.catch(() => {});
    return promise;
  });
  return Object.assign(spy, {
    async settle(how: "done" | "refused" = "done") {
      const next = unsettled.shift();
      if (!next) throw new Error("no request is waiting to settle");
      await act(async () => (how === "done" ? next.resolve() : next.reject(new Error("refused"))));
    },
  });
}
/**
 * An element as a failure prints it, never the whole DOM: its place in the
 * document (so two alike are never equal), its tag, its name and its row.
 */
function who(el: Element | null | undefined): string {
  if (!el) return String(el);
  const at = el.isConnected
    ? `#${[...el.ownerDocument.querySelectorAll("*")].indexOf(el)}`
    : "(detached)";
  const row = el.closest("[data-google-target]")?.getAttribute("data-google-target");
  return `${at} <${el.tagName.toLowerCase()}> ${el.getAttribute("aria-label") ?? el.textContent?.trim() ?? ""}${row ? ` in ${row}` : ""}`;
}
/** The kit's stylesheet, as a page that imports it holds it: the published `tokens.css` is the tokens followed by the component rules. */
const KIT_CSS = ["tokens.css", "components.css"]
  .map((file) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"))
  .join("\n");
/**
 * The rendered element's computed `min-height` with the kit's stylesheet in
 * the document: what it gets from its own classes and from every rule that
 * matches it, an overriding one included, never what the CSS text says.
 */
function minHeightOf(el: Element): string {
  const sheet = document.createElement("style");
  sheet.textContent = KIT_CSS;
  document.head.append(sheet);
  try {
    return win.getComputedStyle(el as unknown as Parameters<Window["getComputedStyle"]>[0])
      .minHeight;
  } finally {
    sheet.remove();
  }
}
/** Every control in `scope`, by the name a screen reader gives it. */
const controlNames = (scope: ParentNode) =>
  $$("button, [role='button'], [role='switch'], [role='radio'], input, a[href]", scope).map(
    (el) => el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "",
  );
/** The name a screen reader gives a control: its aria-label, else its text. */
const nameOf = (el: Element) => el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "";
/** Inside a subtree marked busy, whose changes a screen reader may hold back. */
const inBusy = (el: Element) => el.closest("[aria-busy='true']") !== null;

/* ── The request hold ───────────────────────────────────────────────────── */

describe("useRequestHold", () => {
  test("a second request before any render is refused: the hold is taken synchronously", async () => {
    const seen: { hold?: (what: string, call: () => Promise<void>) => boolean } = {};
    function Probe() {
      seen.hold = shared.useRequestHold<string>().hold;
      return null;
    }
    await render(<Probe />);
    const ran: string[] = [];
    const call = (what: string) => () => {
      ran.push(what);
      return new Promise<void>(() => {});
    };
    let answers: boolean[] = [];
    await act(async () => {
      answers = [seen.hold!("first", call("first")), seen.hold!("second", call("second"))];
    });
    expect([answers, ran], "HOLD_REFUSES_WHILE_UNSETTLED").toEqual([[true, false], ["first"]]);
  });

  test("a call that throws instead of returning a promise releases at once, and the error goes on", async () => {
    const seen: {
      hold?: (what: string, call: () => Promise<void>) => boolean;
      held?: string | null;
    } = {};
    function Probe() {
      const request = shared.useRequestHold<string>();
      seen.hold = request.hold;
      seen.held = request.held;
      return null;
    }
    await render(<Probe />);
    let thrown: unknown = null;
    await act(async () => {
      try {
        seen.hold!("first", () => {
          throw new Error("the host broke");
        });
      } catch (error) {
        thrown = error;
      }
    });
    expect((thrown as Error | null)?.message, "the error goes on").toBe("the host broke");
    expect(seen.held, "HOLD_THROW_RELEASES").toBeNull();
    let ran = false;
    await act(async () => {
      seen.hold!("second", () => {
        ran = true;
        return new Promise<void>(() => {});
      });
    });
    expect([ran, seen.held], "HOLD_THROW_RELEASES_NEXT_RUNS").toEqual([true, "second"]);
  });
});

/* ── Policy controls ────────────────────────────────────────────────────── */

type PolicyProps = GooglePolicyControlsProps & { onPropose: HostRequest<[GooglePolicyEdit]> };
function policyProps(over: Partial<GooglePolicyControlsProps> = {}): PolicyProps {
  return {
    policy: fx.policy(),
    checkSendTo: fx.checkSendTo,
    checkHiddenLabel: fx.checkHiddenLabel,
    onPropose: hostRequest<[GooglePolicyEdit]>(),
    ...over,
  } as PolicyProps;
}
const group = (effect: string) => $(`[data-google-class="${effect}"] [role="radiogroup"]`);
const radios = (scope: HTMLElement) => $$<HTMLButtonElement>("[role='radio']", scope);
const proposed = (p: GooglePolicyControlsProps) =>
  calls(p.onPropose).map((call) => call[0] as GooglePolicyEdit);

async function openOperations() {
  await click($("[data-google-operations-toggle]"));
}

describe("GooglePolicyControls: reviewed enable and disable (#6015)", () => {
  for (const enabled of [false, true]) {
    test(`only proposes ${enabled ? "turning Google off" : "turning Gmail on"} and holds during review`, async () => {
      const props = policyProps({ editable: enabled, enabled });
      await render(<GooglePolicyControls {...props} />);
      const button = named(enabled ? "Turn Google off" : "Turn Gmail on");
      await click(button);
      await click(button);
      await click(named("Deny", group("read")));
      expect(proposed(props), "GOOGLE_SWITCH_ONE_BOOLEAN_ONLY").toEqual([{ enabled: !enabled }]);
      await render(
        <GooglePolicyControls {...props} pending="enabled" review={<p>Review this change</p>} />,
      );
      expect($("[data-google-policy-pending=enabled]").textContent).toContain("Review this change");
      expect(button.getAttribute("aria-disabled")).toBe("true");
    });
  }
});

describe("GooglePolicyControls: modes", () => {
  test("Calendar and Gmail share the default read control", async () => {
    await render(<GooglePolicyControls {...policyProps()} />);
    const words = $("[data-google-class='read']").textContent;
    expect(words, "GOOGLE_POLICY_NAMES_BOTH_SERVICES").toContain("Gmail and Calendar");
    expect(words).toContain("enabled services");
    expect(words).toContain("Google may still ask for approval");
    expect($("[data-google-policy]").textContent).toContain(
      "What Brain may do in Google Workspace",
    );
  });

  test("each class offers only the modes its policy allows", async () => {
    await render(<GooglePolicyControls {...policyProps()} />);
    const words = (effect: string) => radios(group(effect)).map((radio) => radio.textContent);
    expect(words("read"), "POLICY_CLASS_CHOICES read").toEqual(["Deny", "Allow"]);
    expect(words("reversible"), "POLICY_CLASS_CHOICES reversible").toEqual([
      "Deny",
      "Ask",
      "Allow",
    ]);
    expect(words("irreversible"), "POLICY_CLASS_CHOICES irreversible").toEqual(["Deny", "Ask"]);
  });

  test("choosing a mode proposes the complete modes object and leaves the host's value checked", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await click(named("Allow", group("reversible")));
    expect(proposed(p), "POLICY_MODES_EDIT").toEqual([
      { modes: { read: "allow", reversible: "allow", irreversible: "ask" } },
    ]);
    expect(
      radios(group("reversible")).map((radio) => radio.getAttribute("aria-checked")),
      "POLICY_HOST_VALUE_STAYS",
    ).toEqual(["false", "true", "false"]);
    await p.onPropose.settle();
    await click(named("Deny", group("irreversible")));
    expect(proposed(p)[1], "POLICY_NEXT_MODE_AFTER_SETTLE").toEqual({
      modes: { read: "allow", reversible: "ask", irreversible: "deny" },
    });
  });

  test("one gesture, one proposal: every control holds until the proposal settles, whatever the host renders meanwhile", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await click(named("Allow", group("reversible")));
    await click(named("Allow", group("reversible")));
    expect(calls(p.onPropose), "POLICY_HOLD_DOUBLE_MODE").toHaveLength(1);
    // The host draws the same props again before it answers: still one.
    await render(<GooglePolicyControls {...p} />);
    await click(named("Deny", group("irreversible")));
    expect(calls(p.onPropose), "POLICY_HOLD_ACROSS_RENDERS").toHaveLength(1);
    // The host marks the proposal pending and clears it again: a prop change, not the request settling.
    await render(<GooglePolicyControls {...p} pending="modes" />);
    await render(<GooglePolicyControls {...p} pending={null} />);
    await click(named("Deny", group("irreversible")));
    expect(calls(p.onPropose), "POLICY_PROPS_RELEASE_NOTHING").toHaveLength(1);
    await p.onPropose.settle();
    await click(named("Deny", group("irreversible")));
    expect(proposed(p), "POLICY_HOLD_RELEASES_ON_SETTLE").toEqual([
      { modes: { read: "allow", reversible: "allow", irreversible: "ask" } },
      { modes: { read: "allow", reversible: "ask", irreversible: "deny" } },
    ]);
  });

  test("two presses in one frame, before the controls redraw as held, still propose once", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    const allow = named("Allow", group("reversible"));
    const deny = named("Deny", group("irreversible"));
    await act(async () => {
      allow.click();
      deny.click();
    });
    expect(proposed(p), "POLICY_SAME_FRAME_ONCE").toEqual([
      { modes: { read: "allow", reversible: "allow", irreversible: "ask" } },
    ]);
  });

  test("an approved policy arriving releases nothing; once the proposal settles, the next gesture proposes from it", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await click(named("Allow", group("reversible")));
    const approved = {
      ...fx.policy(),
      modes: { read: "allow", reversible: "allow", irreversible: "ask" },
    } as const;
    await render(<GooglePolicyControls {...p} policy={approved} />);
    await click(named("Deny", group("irreversible")));
    expect(calls(p.onPropose), "POLICY_NEW_POLICY_HOLDS").toHaveLength(1);
    await p.onPropose.settle();
    await click(named("Deny", group("irreversible")));
    expect(proposed(p)[1], "POLICY_PROPOSES_FROM_NEW_POLICY").toEqual({
      modes: { read: "allow", reversible: "allow", irreversible: "deny" },
    });
  });

  test("a refused proposal settles it: with an equal policy drawn again, every control proposes again", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await click(named("Allow", group("reversible")));
    await p.onPropose.settle("refused");
    // The host draws what it has again: an equal policy, a new object.
    await render(<GooglePolicyControls {...p} policy={fx.policy()} />);
    await click(named("Deny", group("irreversible")));
    expect(calls(p.onPropose), "POLICY_REFUSAL_REARMS_MODES").toHaveLength(2);
    await p.onPropose.settle("refused");
    await openOperations();
    await click(named("Allow", $("[data-google-operation='gmail.draft.save']")));
    expect(calls(p.onPropose), "POLICY_REFUSAL_REARMS_OPERATIONS").toHaveLength(3);
    await p.onPropose.settle("refused");
    await type(field("send_to"), "telemachus@example.com");
    await click(named("Add recipient"));
    expect(calls(p.onPropose), "POLICY_REFUSAL_REARMS_ADD").toHaveLength(4);
    await p.onPropose.settle("refused");
    await click(named("Unhide Label_7"));
    expect(calls(p.onPropose), "POLICY_REFUSAL_REARMS_REMOVE").toHaveLength(5);
    await p.onPropose.settle("refused");
    expect(
      $$("[aria-disabled='true']", $("[data-google-policy]")).map(who),
      "POLICY_REFUSAL_LEAVES_NOTHING_HELD",
    ).toEqual([]);
  });

  test("a pending flag set and cleared in one batch leaves the hold to the proposal settling", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await click(named("Allow", group("reversible")));
    await act(async () => {
      root!.render(<GooglePolicyControls {...p} pending="modes" />);
      root!.render(<GooglePolicyControls {...p} pending={null} />);
    });
    await p.onPropose.settle();
    await click(named("Deny", group("irreversible")));
    expect(calls(p.onPropose), "POLICY_BATCHED_ANSWER_REARMS").toHaveLength(2);
  });

  test("a held control is busy: unavailable, inside a busy subtree, with Proposing… under its key, announced once by the controls' one status region; a refusal re-arms it", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    const policy = $("[data-google-policy]");
    const regions = $$("[role='status']", policy);
    await click(named("Allow", group("reversible")));
    expect(
      $$("[role='radiogroup']", policy).map((g) => g.getAttribute("aria-disabled")),
      "POLICY_HELD_IS_UNAVAILABLE",
    ).toEqual(["true", "true", "true"]);
    expect(named("Remove self").getAttribute("aria-disabled"), "POLICY_HELD_IS_UNAVAILABLE").toBe(
      "true",
    );
    expect(
      $$("[data-google-policy-proposing]", policy).map((el) => [
        el.getAttribute("data-google-policy-proposing"),
        el.textContent,
      ]),
      "POLICY_HELD_SHOWS_PROPOSING",
    ).toEqual([["modes", "Proposing…"]]);
    // One region, there before the press, outside the busy subtree: never a second region for the same words.
    expect(spoken(policy), "POLICY_HELD_ANNOUNCED").toEqual([["Proposing…", "announced"]]);
    expect(
      [regions.length, $$("[role='status']", policy)[0] === regions[0]],
      "POLICY_STATUS_PERSISTS",
    ).toEqual([1, true]);
    expect(inBusy(named("Remove self")), "POLICY_HELD_IS_BUSY").toBe(true);
    await p.onPropose.settle("refused");
    expect(
      [
        inBusy(named("Remove self")),
        $$("[aria-disabled='true']", policy).length,
        $$("[data-google-policy-proposing]", policy).length,
        spoken(policy),
      ],
      "POLICY_REJECTED_REARMS",
    ).toEqual([false, 0, 0, []]);
  });

  test("the checked mode proposes nothing; the arrows move focus and propose nothing", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    const [deny, ask, allow] = radios(group("reversible")) as [
      HTMLButtonElement,
      HTMLButtonElement,
      HTMLButtonElement,
    ];
    await click(ask);
    expect(calls(p.onPropose), "POLICY_CHECKED_IS_INERT").toHaveLength(0);
    expect(
      [deny.tabIndex, ask.tabIndex, allow.tabIndex],
      "one tab stop, on the checked mode",
    ).toEqual([-1, 0, -1]);
    await act(async () => ask.focus());
    await key(ask, "ArrowRight");
    expect(who(document.activeElement), "→ moves focus").toBe(who(allow));
    await key(allow, "ArrowRight");
    expect(who(document.activeElement), "→ wraps").toBe(who(deny));
    await key(deny, "End");
    expect(who(document.activeElement)).toBe(who(allow));
    expect(calls(p.onPropose), "POLICY_ARROWS_DONT_PROPOSE").toHaveLength(0);
  });
});

describe("GooglePolicyControls: per operation", () => {
  test("an override proposes the complete map; Default removes the operation's override", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await openOperations();
    const row = (id: string) => $(`[data-google-operation="${id}"]`);
    expect(
      radios(row("gmail.draft.send")).map((radio) => radio.textContent),
      "an irreversible operation is never offered Allow",
    ).toEqual(["Default", "Deny", "Ask"]);
    expect(
      radios(row("gmail.search")).map((radio) => radio.textContent),
      "a read is never offered Ask",
    ).toEqual(["Default", "Deny", "Allow"]);
    expect($("[data-google-operation-now]", row("gmail.modify")).textContent).toBe(
      "Now: Allow, set here",
    );
    expect($("[data-google-operation-now]", row("gmail.draft.save")).textContent).toBe(
      "Now: Ask, from its class",
    );
    await click(named("Allow", row("gmail.draft.save")));
    await p.onPropose.settle();
    await click(named("Default: Ask, as its class", row("gmail.trash")));
    expect(proposed(p), "POLICY_OPERATIONS_EDIT").toEqual([
      {
        operations: { "gmail.modify": "allow", "gmail.trash": "deny", "gmail.draft.save": "allow" },
      },
      { operations: { "gmail.modify": "allow" } },
    ]);
  });
});

const field = (list: string) => $<HTMLInputElement>(`[data-google-entries="${list}"] input`);
const refusal = (list: string) => $(`[data-google-entries="${list}"] [data-google-refusal]`);

describe("GooglePolicyControls: lists", () => {
  test("adding a recipient proposes the whole new list, trimmed", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await type(field("send_to"), "  telemachus@example.com ");
    await click(named("Add recipient"));
    expect(proposed(p), "POLICY_SEND_TO_ADD").toEqual([
      { send_to: ["self", "*@ithaca.example", "penelope@example.com", "telemachus@example.com"] },
    ]);
  });

  // Enter in the field is the story's (`GooglePolicyControls.stories.tsx`,
  // AddByEnter): react-dom here never sees a text input's keydown.
  test("hiding a label proposes the whole new list", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await type(field("hidden_labels"), "Label_40");
    await click(named("Hide label"));
    expect(proposed(p), "POLICY_HIDDEN_LABELS_ADD").toEqual([
      { hidden_labels: ["Label_7", "Label_31", "Label_40"] },
    ]);
  });

  test("invalid, duplicate and empty input is refused in place: the text stays, the field says why, nothing is proposed", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    const input = field("send_to");
    for (const [text, why] of [
      [
        "Telemachus <telemachus@example.com>",
        "Use self, *@domain for exactly one domain, or one plain address.",
      ],
      ["penelope@example.com", "Already on the list."],
      ["   ", "Type self, *@domain or one address."],
    ] as const) {
      await type(input, text);
      await click(named("Add recipient"));
      expect(calls(p.onPropose), "POLICY_INVALID_PROPOSES_NOTHING").toHaveLength(0);
      expect(refusal("send_to").textContent, `POLICY_REFUSED_IN_PLACE ${text}`).toBe(why);
      expect(refusal("send_to").getAttribute("role")).toBe("alert");
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(input.getAttribute("aria-describedby")).toBe(refusal("send_to").id);
      expect(input.value, "the typed text stays").toBe(text);
      expect(who(document.activeElement), "POLICY_REFUSAL_FOCUS").toBe(who(input));
    }
    await type(field("hidden_labels"), "Suitors");
    await click(named("Hide label"));
    expect(refusal("hidden_labels").textContent).toBe(
      "Use a Gmail label id (INBOX, Label_123, …), never a label name.",
    );
    expect(calls(p.onPropose), "POLICY_INVALID_PROPOSES_NOTHING").toHaveLength(0);
  });

  test("the container's check sees the entry and the host's list", async () => {
    const check = mock(
      (_entry: string, _list: readonly string[]) => "No more room." as string | null,
    );
    const p = policyProps({ checkSendTo: check });
    await render(<GooglePolicyControls {...p} />);
    await type(field("send_to"), "telemachus@example.com");
    await click(named("Add recipient"));
    expect(calls(check)[0], "POLICY_CHECK_ARGS").toEqual([
      "telemachus@example.com",
      ["self", "*@ithaca.example", "penelope@example.com"],
    ]);
    expect(refusal("send_to").textContent).toBe("No more room.");
    expect(calls(p.onPropose), "POLICY_CHECK_REFUSAL_PROPOSES_NOTHING").toHaveLength(0);
  });

  test("Remove and Unhide propose the list without the entry", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await click(named("Remove *@ithaca.example"));
    await p.onPropose.settle();
    await click(named("Unhide Label_7"));
    expect(proposed(p), "POLICY_LIST_REMOVE").toEqual([
      { send_to: ["self", "penelope@example.com"] },
      { hidden_labels: ["Label_31"] },
    ]);
  });

  test("Add and Remove pressed twice before the host answers propose once", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await type(field("send_to"), "telemachus@example.com");
    await click(named("Add recipient"));
    await click(named("Add recipient"));
    expect(calls(p.onPropose), "POLICY_HOLD_DOUBLE_ADD").toHaveLength(1);
    const q = policyProps();
    await render(<GooglePolicyControls key="remount" {...q} />);
    await click(named("Remove self"));
    await click(named("Remove self"));
    expect(proposed(q), "POLICY_HOLD_DOUBLE_REMOVE").toEqual([
      { send_to: ["*@ithaca.example", "penelope@example.com"] },
    ]);
  });

  test("each entry field, as rendered, is the kit's 44px input", async () => {
    await render(<GooglePolicyControls {...policyProps()} />);
    expect(
      [minHeightOf(field("send_to")), minHeightOf(field("hidden_labels"))],
      "POLICY_INPUT_REACHES_44",
    ).toEqual(["44px", "44px"]);
  });

  test("what was typed stays while proposed and empties once the host's list holds it, unless the owner typed something else", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    await type(field("send_to"), "telemachus@example.com");
    await click(named("Add recipient"));
    await p.onPropose.settle();
    await render(<GooglePolicyControls {...p} pending="send_to" />);
    expect(field("send_to").value, "kept while the owner reviews").toBe("telemachus@example.com");
    await render(
      <GooglePolicyControls
        {...p}
        pending={null}
        policy={{ ...fx.policy(), sendTo: [...fx.policy().sendTo, "telemachus@example.com"] }}
      />,
    );
    expect(field("send_to").value, "POLICY_DRAFT_CLEARS_ON_APPROVAL").toBe("");
    // The owner typed something else while the proposal waited: the approval leaves it.
    await type(field("send_to"), "argos@example.com");
    await click(named("Add recipient"));
    await p.onPropose.settle();
    await type(field("send_to"), "eumaeus@example.com");
    await render(
      <GooglePolicyControls
        {...p}
        policy={{
          ...fx.policy(),
          sendTo: [...fx.policy().sendTo, "telemachus@example.com", "argos@example.com"],
        }}
      />,
    );
    expect(field("send_to").value, "POLICY_NEW_TEXT_STAYS").toBe("eumaeus@example.com");
  });

  test("an approved removal hands focus to the next entry's Remove, else the heading", async () => {
    const p = policyProps();
    await render(<GooglePolicyControls {...p} />);
    const remove = named("Remove *@ithaca.example");
    await act(async () => remove.focus());
    await render(
      <GooglePolicyControls
        {...p}
        policy={{ ...fx.policy(), sendTo: ["self", "penelope@example.com"] }}
      />,
    );
    expect(who(document.activeElement), "POLICY_FOCUS_NEXT_ENTRY").toBe(
      who(named("Remove penelope@example.com")),
    );
    // The last entry goes: focus has nowhere left in the list but its heading.
    await act(async () => named("Unhide Label_31").focus());
    await render(
      <GooglePolicyControls
        {...p}
        policy={{
          ...fx.policy(),
          sendTo: ["self", "penelope@example.com"],
          hiddenLabels: ["Label_7"],
        }}
      />,
    );
    expect(who(document.activeElement), "POLICY_FOCUS_PREVIOUS_ENTRY").toBe(
      who(named("Unhide Label_7")),
    );
    await render(
      <GooglePolicyControls
        {...p}
        policy={{ ...fx.policy(), sendTo: ["self", "penelope@example.com"], hiddenLabels: [] }}
      />,
    );
    expect(document.activeElement?.textContent, "POLICY_FOCUS_HEADING_WHEN_EMPTY").toBe(
      "Hidden labels",
    );
    expect(who(document.activeElement), "the list's own heading").toBe(
      who($("[data-google-entries='hidden_labels'] > span[tabindex='-1']")),
    );
  });
});

describe("GooglePolicyControls: one proposal at a time", () => {
  test("while a proposal is pending, no control proposes, and the review is drawn under its key", async () => {
    const p = policyProps({
      pending: "modes",
      review: <div data-test-review="">the exact diff</div>,
    });
    await render(<GooglePolicyControls {...p} />);
    expect(
      $("[data-google-policy-pending='modes'] [data-test-review]").textContent,
      "POLICY_REVIEW_UNDER_KEY",
    ).toBe("the exact diff");
    expect($("[data-google-policy-pending='modes'] [role='status']").textContent).toBe(
      "Proposed. Nothing changes until you approve it.",
    );
    await click(named("Allow", group("reversible")));
    await click(named("Remove self"));
    await type(field("send_to"), "telemachus@example.com");
    await click(named("Add recipient"));
    await openOperations();
    await click(named("Allow", $("[data-google-operation='gmail.draft.save']")));
    expect(calls(p.onPropose), "POLICY_HELD_WHILE_PENDING").toHaveLength(0);
    expect(
      radios(group("reversible")).every((radio) => radio.getAttribute("aria-disabled") === "true"),
      "held segments say so",
    ).toBe(true);
    expect(named("Remove self").getAttribute("aria-disabled")).toBe("true");
  });

  test("Google list entries cannot be typed while the policy is off or invalid (#6031)", async () => {
    for (const readOnlyReason of [fx.POLICY_OFF_REASON, "Invalid policy"]) {
      const props = policyProps({
        policy: { ...fx.policy(), invite: [] },
        editable: false,
        readOnlyReason,
      });
      await render(<GooglePolicyControls {...props} />);
      expect(
        ["send_to", "invite", "hidden_labels"].map((key) => field(key).readOnly),
        "GOOGLE_LISTS_HELD",
      ).toEqual([true, true, true]);
    }
  });

  test("read-only: nothing proposes, and the reason is shown", async () => {
    const p = policyProps({
      editable: false,
      readOnlyReason: "Your policy file has errors. Fix it, then change these here.",
    });
    await render(<GooglePolicyControls {...p} />);
    expect($("[data-google-policy-readonly]").textContent).toContain(
      "Your policy file has errors.",
    );
    await click(named("Deny", group("read")));
    await click(named("Unhide Label_31"));
    expect(calls(p.onPropose), "POLICY_READ_ONLY_PROPOSES_NOTHING").toHaveLength(0);
  });
});

/* ── Training confirmations ─────────────────────────────────────────────── */

type VoiceChoice = { provider: string; account: string };
type TrainingProps = GoogleTrainingConfirmationsProps & { onWithdraw: HostRequest<[string]> };
function trainingProps(over: Partial<GoogleTrainingConfirmationsProps> = {}): TrainingProps {
  return {
    state: "ready",
    confirmations: fx.confirmations(),
    onWithdraw: hostRequest<[string]>(),
    ...over,
  } as TrainingProps;
}
const WITHDRAW = {
  claude: `Withdraw the confirmation for Anthropic (Claude · subscription) and ${fx.ODYSSEUS}`,
  openai: `Withdraw the confirmation for OpenAI (Pi · API key) and ${fx.ODYSSEUS}`,
  gateway: `Withdraw the confirmation for inference-gateway.harbour-of-phorcys.ithaca.example:8443 (Pi) and ${fx.ODYSSEUS}`,
};
const GEMINI_CONFIRM = "Confirm: Gemini Live does not train on my data";

describe("GoogleTrainingConfirmations", () => {
  test("each row names the recipient as the warning does, how it receives the data, the account and the date", async () => {
    await render(
      <GoogleTrainingConfirmations
        {...trainingProps({ confirmations: [...fx.confirmations(), fx.geminiLive] })}
      />,
    );
    const rows = $$("[data-google-training-row]");
    expect(
      rows.map((row) => $("[data-google-title]", row).textContent),
      "TRAINING_RECIPIENT_WORDS",
    ).toEqual([
      "Anthropic",
      "OpenAI",
      "inference-gateway.harbour-of-phorcys.ithaca.example:8443",
      "Gemini Live",
    ]);
    expect(rows.map((row) => $("[data-google-training-route]", row).textContent)).toEqual([
      "Claude · subscription",
      "Pi · API key",
      "Pi",
      "Voice",
    ]);
    expect(rows[0]!.textContent).toContain("https://api.anthropic.com");
    expect(rows[0]!.textContent).toContain(fx.ODYSSEUS);
    expect(rows[0]!.textContent).toContain("Confirmed Wed 8 Jul");
    expect(
      named(`Withdraw the confirmation for Gemini Live (Voice) and ${fx.ODYSSEUS}`).textContent,
    ).toBe("Withdraw");
  });

  test("Withdraw sends exactly that confirmation's id; while the host says one runs, every Withdraw sends nothing", async () => {
    const p = trainingProps({ busy: "conf-claude" });
    await render(<GoogleTrainingConfirmations {...p} />);
    // Nothing has been pressed here: only `busy` can hold these.
    await click(named(WITHDRAW.claude));
    expect(calls(p.onWithdraw), "TRAINING_WITHDRAW_BUSY_SENDS_NOTHING").toEqual([]);
    expect(named(WITHDRAW.claude).textContent, "the busy row reads Withdrawing…").toBe(
      "Withdrawing…",
    );
    expect(spoken($("[data-google-training-confirmations]")), "TRAINING_BUSY_ANNOUNCED").toEqual([
      ["Withdrawing…", "announced"],
    ]);
    await click(named(WITHDRAW.openai));
    expect(calls(p.onWithdraw), "TRAINING_BUSY_HOLDS_EVERY_WITHDRAW").toEqual([]);
    await render(<GoogleTrainingConfirmations {...p} busy={null} />);
    await click(named(WITHDRAW.openai));
    expect(calls(p.onWithdraw), "TRAINING_WITHDRAW_ID").toEqual([["conf-pi-openai"]]);
  });

  test("Withdraw pressed twice sends its id once, and holds until the withdrawal settles, whatever the host draws meanwhile", async () => {
    const p = trainingProps();
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(WITHDRAW.openai));
    await click(named(WITHDRAW.openai));
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(WITHDRAW.openai));
    expect(calls(p.onWithdraw), "TRAINING_WITHDRAW_ONCE").toEqual([["conf-pi-openai"]]);
    // The host draws an error before the request settles: a prop, not the request finishing.
    await render(<GoogleTrainingConfirmations {...p} error="Couldn't withdraw OpenAI." />);
    await click(named(WITHDRAW.openai));
    expect(calls(p.onWithdraw), "TRAINING_PROPS_RELEASE_NOTHING").toHaveLength(1);
    await p.onWithdraw.settle("refused");
    await click(named(WITHDRAW.openai));
    expect(calls(p.onWithdraw), "TRAINING_WITHDRAW_RELEASES_ON_SETTLE").toEqual([
      ["conf-pi-openai"],
      ["conf-pi-openai"],
    ]);
  });

  test("the same refusal twice: each settled withdrawal lets the next press through", async () => {
    const p = trainingProps();
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(WITHDRAW.openai));
    await p.onWithdraw.settle("refused");
    await render(<GoogleTrainingConfirmations {...p} error="refused" />);
    await click(named(WITHDRAW.openai));
    expect(calls(p.onWithdraw), "TRAINING_REFUSAL_REARMS_ONCE").toHaveLength(2);
    await p.onWithdraw.settle("refused");
    // The host answers with the identical error: nothing about the props changes.
    await render(<GoogleTrainingConfirmations {...p} error="refused" />);
    await click(named(WITHDRAW.openai));
    expect(calls(p.onWithdraw), "TRAINING_REPEATED_REFUSAL_REARMS").toHaveLength(3);
  });

  test("a confirmation arriving for another account releases nothing", async () => {
    const p = trainingProps();
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(WITHDRAW.openai));
    const penelopes = {
      ...fx.claudeSubscription,
      id: "conf-claude-penelope",
      account: "penelope@example.com",
    };
    await render(
      <GoogleTrainingConfirmations {...p} confirmations={[...fx.confirmations(), penelopes]} />,
    );
    await click(named(WITHDRAW.openai));
    expect(calls(p.onWithdraw), "TRAINING_ROW_ARRIVING_HOLDS").toHaveLength(1);
    await p.onWithdraw.settle();
    await click(named(WITHDRAW.openai));
    expect(calls(p.onWithdraw), "one more per settled request").toHaveLength(2);
  });

  test("one withdrawal at a time: Withdraw A, the host says A runs, Withdraw B, the host says B runs, Withdraw A sends A only", async () => {
    const p = trainingProps();
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(WITHDRAW.claude));
    await render(<GoogleTrainingConfirmations {...p} busy="conf-claude" />);
    await click(named(WITHDRAW.openai));
    await render(<GoogleTrainingConfirmations {...p} busy="conf-pi-openai" />);
    await click(named(WITHDRAW.claude));
    expect(calls(p.onWithdraw), "TRAINING_ONE_WITHDRAW_AT_A_TIME").toEqual([["conf-claude"]]);
    await p.onWithdraw.settle();
    await render(<GoogleTrainingConfirmations {...p} busy={null} />);
    await click(named(WITHDRAW.openai));
    expect(calls(p.onWithdraw), "the next one once the first settled").toEqual([
      ["conf-claude"],
      ["conf-pi-openai"],
    ]);
  });

  test("Withdraw and the voice Confirm share one hold: neither sends while the other's request runs", async () => {
    const onGiveVoice = hostRequest<[VoiceChoice]>();
    const p = trainingProps({
      voice: { account: fx.ODYSSEUS, providers: fx.VOICE_PROVIDERS },
      onGiveVoice,
    });
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(WITHDRAW.openai));
    await click(named(`Confirm Gemini Live for ${fx.ODYSSEUS}…`));
    await click(named(GEMINI_CONFIRM));
    expect(calls(onGiveVoice), "TRAINING_WITHDRAW_HOLDS_GIVE").toHaveLength(0);
    await p.onWithdraw.settle();
    await click(named(GEMINI_CONFIRM));
    expect(calls(onGiveVoice), "the Confirm once the withdrawal settled").toHaveLength(1);
    await click(named(WITHDRAW.gateway));
    expect(calls(p.onWithdraw), "TRAINING_GIVE_HOLDS_WITHDRAW").toHaveLength(1);
  });

  test("a held Withdraw is busy: unavailable, inside a busy subtree, reading Withdrawing…, announced once, its name unchanged; a refusal re-arms it", async () => {
    const p = trainingProps();
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(WITHDRAW.openai));
    const list = $("[data-google-training-confirmations]");
    expect(named(WITHDRAW.openai).textContent, "TRAINING_HELD_SHOWS_WITHDRAWING").toBe(
      "Withdrawing…",
    );
    expect(
      [WITHDRAW.claude, WITHDRAW.openai, WITHDRAW.gateway].map((name) =>
        named(name).getAttribute("aria-disabled"),
      ),
      "TRAINING_HELD_IS_UNAVAILABLE",
    ).toEqual(["true", "true", "true"]);
    expect(spoken(list), "TRAINING_HELD_ANNOUNCED").toEqual([["Withdrawing…", "announced"]]);
    expect(inBusy(named(WITHDRAW.openai)), "TRAINING_HELD_IS_BUSY").toBe(true);
    await p.onWithdraw.settle("refused");
    expect(
      [
        named(WITHDRAW.openai).textContent,
        $$("[aria-disabled='true']", list).length,
        inBusy(named(WITHDRAW.openai)),
        spoken(list),
      ],
      "TRAINING_REJECTED_REARMS",
    ).toEqual(["Withdraw", 0, false, []]);
  });

  test("a remount starts with no request of its own, and the host's busy still holds every Withdraw", async () => {
    const p = trainingProps();
    await render(<GoogleTrainingConfirmations key="first" {...p} />);
    await click(named(WITHDRAW.openai));
    await render(<GoogleTrainingConfirmations key="second" {...p} busy="conf-pi-openai" />);
    await click(named(WITHDRAW.openai));
    await click(named(WITHDRAW.claude));
    expect(calls(p.onWithdraw), "TRAINING_REMOUNT_HELD_BY_BUSY").toEqual([["conf-pi-openai"]]);
  });

  test("a withdrawn row's focus goes to the next row's Withdraw", async () => {
    const p = trainingProps();
    await render(<GoogleTrainingConfirmations {...p} />);
    await act(async () =>
      named(`Withdraw the confirmation for OpenAI (Pi · API key) and ${fx.ODYSSEUS}`).focus(),
    );
    await render(
      <GoogleTrainingConfirmations {...p} confirmations={[fx.claudeSubscription, fx.piGateway]} />,
    );
    expect(who(document.activeElement), "TRAINING_FOCUS_NEXT").toBe(
      who($("[data-google-target='conf-pi-gateway'] [role='button']")),
    );
  });

  test("a voice provider is confirmed only through its own question: Confirm… asks, Confirm gives, Cancel returns", async () => {
    const onGiveVoice = hostRequest<[VoiceChoice]>();
    const p = trainingProps({
      voice: { account: fx.ODYSSEUS, providers: fx.VOICE_PROVIDERS },
      onGiveVoice,
    });
    await render(<GoogleTrainingConfirmations {...p} />);
    const opener = named(`Confirm GPT-Live for ${fx.ODYSSEUS}…`);
    await click(opener);
    expect(calls(onGiveVoice), "TRAINING_VOICE_NEEDS_QUESTION").toHaveLength(0);
    const question = $("[data-google-voice-question]");
    expect(question.closest('[role="group"]')?.textContent, "VOICE_COVERS_CALENDAR").toContain(
      "Gmail and Calendar",
    );
    expect(question.textContent).toBe("Send your Google results to GPT-Live?");
    expect(who(document.activeElement), "the question takes focus").toBe(who(question));
    expect(
      named(`Confirm Gemini Live for ${fx.ODYSSEUS}…`).getAttribute("aria-disabled"),
      "one question at a time",
    ).toBe("true");
    await click(named("Cancel"));
    expect(calls(onGiveVoice), "TRAINING_VOICE_CANCEL_GIVES_NOTHING").toHaveLength(0);
    expect(who(document.activeElement), "TRAINING_VOICE_CANCEL_FOCUS").toBe(
      who(named(`Confirm GPT-Live for ${fx.ODYSSEUS}…`)),
    );
    await click(named(`Confirm GPT-Live for ${fx.ODYSSEUS}…`));
    await click(named("Confirm: GPT-Live does not train on my data"));
    expect(calls(onGiveVoice), "TRAINING_VOICE_PAYLOAD").toEqual([
      [{ provider: "gpt-live", account: fx.ODYSSEUS }],
    ]);
  });

  test("the question is answered once: a second press before the host answers gives nothing; once recorded, focus goes to the new row's Withdraw", async () => {
    const onGiveVoice = hostRequest<[VoiceChoice]>();
    const p = trainingProps({
      voice: { account: fx.ODYSSEUS, providers: fx.VOICE_PROVIDERS },
      onGiveVoice,
    });
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(`Confirm Gemini Live for ${fx.ODYSSEUS}…`));
    const confirm = named(GEMINI_CONFIRM);
    await click(confirm);
    await click(confirm);
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(GEMINI_CONFIRM));
    expect(calls(onGiveVoice), "TRAINING_VOICE_ONCE").toHaveLength(1);
    expect(
      [
        named(GEMINI_CONFIRM).textContent,
        named(GEMINI_CONFIRM).getAttribute("aria-disabled"),
        named("Cancel").getAttribute("aria-disabled"),
      ],
      "TRAINING_VOICE_HELD_SHOWS_CONFIRMING",
    ).toEqual(["Confirming…", "true", "true"]);
    expect(
      spoken($("[data-google-training-confirmations]")),
      "TRAINING_VOICE_HELD_ANNOUNCED",
    ).toEqual([["Confirming…", "announced"]]);
    // The request settled, and the host still says it records: `giving` alone holds the question.
    await onGiveVoice.settle();
    await render(<GoogleTrainingConfirmations {...p} giving="gemini-live" />);
    await click(named(GEMINI_CONFIRM));
    expect(calls(onGiveVoice), "TRAINING_VOICE_ONCE_WHILE_GIVING").toHaveLength(1);
    expect(spoken($("[data-google-training-confirmations]")), "TRAINING_GIVING_ANNOUNCED").toEqual([
      ["Confirming…", "announced"],
    ]);
    await act(async () => named("Confirm: Gemini Live does not train on my data").focus());
    await render(
      <GoogleTrainingConfirmations
        {...p}
        giving={null}
        confirmations={[...fx.confirmations(), fx.geminiLive]}
      />,
    );
    expect(
      $$("[data-google-voice-provider]").map((row) =>
        row.getAttribute("data-google-voice-provider"),
      ),
      "a confirmed provider is no longer offered",
    ).toEqual(["gpt-live"]);
    expect(who(document.activeElement), "TRAINING_VOICE_FOCUS_NEW_ROW").toBe(
      who($("[data-google-training-provider='gemini-live'] [role='button']")),
    );
  });

  test("focus after a voice confirmation lands goes to the Withdraw of that provider for that account, not another account's", async () => {
    const onGiveVoice = hostRequest<[VoiceChoice]>();
    const penelopes = {
      ...fx.geminiLive,
      id: "conf-gemini-penelope",
      account: "penelope@example.com",
    };
    const p = trainingProps({
      confirmations: [penelopes, fx.claudeSubscription],
      voice: { account: fx.ODYSSEUS, providers: fx.VOICE_PROVIDERS },
      onGiveVoice,
    });
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(`Confirm Gemini Live for ${fx.ODYSSEUS}…`));
    await click(named("Confirm: Gemini Live does not train on my data"));
    await render(<GoogleTrainingConfirmations {...p} giving="gemini-live" />);
    await act(async () => named("Confirm: Gemini Live does not train on my data").focus());
    await render(
      <GoogleTrainingConfirmations
        {...p}
        giving={null}
        confirmations={[penelopes, fx.claudeSubscription, fx.geminiLive]}
      />,
    );
    expect(who(document.activeElement), "TRAINING_VOICE_FOCUS_MATCHES_ACCOUNT").toBe(
      who($("[data-google-target='conf-gemini-live'] [role='button']")),
    );
  });

  test("the question is bound to the provider and the account it names: a new account closes it, gives nothing and returns focus", async () => {
    const onGiveVoice = hostRequest<[VoiceChoice]>();
    const p = trainingProps({
      voice: { account: fx.ODYSSEUS, providers: fx.VOICE_PROVIDERS },
      onGiveVoice,
    });
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(`Confirm Gemini Live for ${fx.ODYSSEUS}…`));
    expect($("[data-google-voice-question]").closest("[role='group']")!.textContent).toContain(
      fx.ODYSSEUS,
    );
    await act(async () => named("Confirm: Gemini Live does not train on my data").focus());
    const penelope = "penelope@example.com";
    await render(
      <GoogleTrainingConfirmations
        {...p}
        voice={{ account: penelope, providers: fx.VOICE_PROVIDERS }}
      />,
    );
    expect($$("[data-google-voice-question]"), "TRAINING_VOICE_ACCOUNT_CLOSES").toHaveLength(0);
    expect(who(document.activeElement), "TRAINING_VOICE_ACCOUNT_FOCUS_OPENER").toBe(
      who(named(`Confirm Gemini Live for ${penelope}…`)),
    );
    expect(calls(onGiveVoice), "TRAINING_VOICE_ACCOUNT_GIVES_NOTHING").toHaveLength(0);
    // The policy's account comes back: the question it closed stays closed.
    await render(<GoogleTrainingConfirmations {...p} />);
    expect($$("[data-google-voice-question]"), "TRAINING_VOICE_STAYS_CLOSED").toHaveLength(0);
    // Asked again, for the account on screen, it names that account.
    await render(
      <GoogleTrainingConfirmations
        {...p}
        voice={{ account: penelope, providers: fx.VOICE_PROVIDERS }}
      />,
    );
    await click(named(`Confirm Gemini Live for ${penelope}…`));
    await click(named("Confirm: Gemini Live does not train on my data"));
    expect(calls(onGiveVoice), "TRAINING_VOICE_NAMES_SHOWN_ACCOUNT").toEqual([
      [{ provider: "gemini-live", account: penelope }],
    ]);
  });

  test("a provider the host stops offering closes its question and gives nothing", async () => {
    const onGiveVoice = hostRequest<[VoiceChoice]>();
    const p = trainingProps({
      voice: { account: fx.ODYSSEUS, providers: fx.VOICE_PROVIDERS },
      onGiveVoice,
    });
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(`Confirm Gemini Live for ${fx.ODYSSEUS}…`));
    await render(
      <GoogleTrainingConfirmations
        {...p}
        voice={{ account: fx.ODYSSEUS, providers: ["gpt-live"] }}
      />,
    );
    await render(<GoogleTrainingConfirmations {...p} />);
    expect($$("[data-google-voice-question]"), "TRAINING_VOICE_PROVIDER_CLOSES").toHaveLength(0);
    expect(calls(onGiveVoice)).toHaveLength(0);
  });

  test("the offered providers reordering releases nothing: Confirm, reorder, Confirm gives once", async () => {
    const onGiveVoice = hostRequest<[VoiceChoice]>();
    const p = trainingProps({
      confirmations: [fx.claudeSubscription],
      voice: { account: fx.ODYSSEUS, providers: fx.VOICE_PROVIDERS },
      onGiveVoice,
    });
    await render(<GoogleTrainingConfirmations {...p} />);
    await click(named(`Confirm Gemini Live for ${fx.ODYSSEUS}…`));
    await click(named(GEMINI_CONFIRM));
    await render(
      <GoogleTrainingConfirmations
        {...p}
        voice={{ account: fx.ODYSSEUS, providers: [...fx.VOICE_PROVIDERS].reverse() }}
      />,
    );
    await click(named(GEMINI_CONFIRM));
    expect(calls(onGiveVoice), "TRAINING_VOICE_REORDER_HOLDS").toHaveLength(1);
    await onGiveVoice.settle("refused");
    await click(named(GEMINI_CONFIRM));
    expect(calls(onGiveVoice), "TRAINING_VOICE_RELEASES_ON_SETTLE").toEqual([
      [{ provider: "gemini-live", account: fx.ODYSSEUS }],
      [{ provider: "gemini-live", account: fx.ODYSSEUS }],
    ]);
  });

  test("a voice provider confirmed for another account is still offered for the policy's", async () => {
    const other = { ...fx.geminiLive, id: "conf-other", account: "penelope@example.com" };
    await render(
      <GoogleTrainingConfirmations
        {...trainingProps({
          confirmations: [other],
          voice: { account: fx.ODYSSEUS, providers: ["gemini-live"] },
          onGiveVoice: hostRequest<[VoiceChoice]>(),
        })}
      />,
    );
    expect(
      $$("[data-google-voice-provider]").map((row) =>
        row.getAttribute("data-google-voice-provider"),
      ),
      "TRAINING_VOICE_PER_ACCOUNT",
    ).toEqual(["gemini-live"]);
  });

  test("a confirmation for an account other than the policy's is marked with that account, and its Withdraw stays (#5599 item 20)", async () => {
    const p = trainingProps({
      confirmations: [fx.claudeSubscription, fx.claudeForPenelope],
      policyAccount: fx.ODYSSEUS,
    });
    await render(<GoogleTrainingConfirmations {...p} />);
    expect(
      $$("[data-google-training-row]").map((row) => [
        row.getAttribute("data-google-target"),
        row.querySelector("[data-google-training-other-account]")?.textContent ?? null,
      ]),
      "TRAINING_OTHER_ACCOUNT_MARKED",
    ).toEqual([
      ["conf-claude", null],
      ["conf-claude-penelope", `For ${fx.PENELOPE}, not the account your policy names`],
    ]);
    const withdraw = named(
      `Withdraw the confirmation for Anthropic (Claude · subscription) and ${fx.PENELOPE}`,
    );
    expect(
      withdraw
        .getAttribute("aria-describedby")
        ?.split(" ")
        .map((id) => {
          const el = document.getElementById(id);
          return el?.textContent ?? null;
        }),
      "TRAINING_OTHER_ACCOUNT_DESCRIBED",
    ).toEqual([
      "Confirmed Monday 6 July 2026 at 07:30",
      `For ${fx.PENELOPE}, not the account your policy names`,
    ]);
    await click(withdraw);
    expect(calls(p.onWithdraw), "TRAINING_OTHER_ACCOUNT_WITHDRAWABLE").toEqual([
      ["conf-claude-penelope"],
    ]);
    // No policy account known: nothing is marked.
    await render(
      <GoogleTrainingConfirmations
        {...trainingProps({ confirmations: [fx.claudeSubscription, fx.claudeForPenelope] })}
      />,
    );
    expect(
      $$("[data-google-training-other-account]"),
      "TRAINING_NO_POLICY_ACCOUNT_NO_MARK",
    ).toHaveLength(0);
  });

  test("a row's address and account break only after their separators (#5599 item 38)", async () => {
    await render(
      <GoogleTrainingConfirmations
        {...trainingProps({
          confirmations: [fx.piGateway, fx.claudeForPenelope],
          policyAccount: fx.ODYSSEUS,
        })}
      />,
    );
    /** An element's text in the parts its `<wbr>`s separate: where a line may break. */
    const parts = (el: Element) => {
      const out = [""];
      for (const node of el.childNodes)
        if (node.nodeName === "WBR") out.push("");
        else out[out.length - 1] += node.textContent ?? "";
      return out;
    };
    const origins = $$("[data-google-training-origin]");
    expect(origins.map(parts), "TRAINING_ORIGIN_BREAKS_AT_SEPARATORS").toEqual([
      ["https://", "inference-gateway.", "harbour-of-phorcys.", "ithaca.", "example:", "8443"],
      ["https://", "api.", "anthropic.", "com"],
    ]);
    expect(
      origins.map((el) => el.textContent),
      "each address still reads as itself",
    ).toEqual([
      "https://inference-gateway.harbour-of-phorcys.ithaca.example:8443",
      "https://api.anthropic.com",
    ]);
    expect(
      $$("[data-google-training-row] [data-google-address]").map(parts),
      "TRAINING_ACCOUNT_BREAKS_AT_SEPARATORS",
    ).toEqual([
      ["odysseus@", "example.", "com"],
      ["penelope@", "example.", "com"],
    ]);
  });

  test("the voice explainer and the voice question break the account only after its separators (#5599 item 43)", async () => {
    await render(
      <GoogleTrainingConfirmations
        {...trainingProps({
          confirmations: [],
          voice: { account: fx.ODYSSEUS_LONG, providers: fx.VOICE_PROVIDERS },
          onGiveVoice: hostRequest<[VoiceChoice]>(),
        })}
      />,
    );
    await click(named(`Confirm GPT-Live for ${fx.ODYSSEUS_LONG}…`));
    /** An element's text in the parts its `<wbr>`s separate: where a line may break. */
    const parts = (el: Element | undefined) => {
      if (!el) return null;
      const out = [""];
      for (const node of el.childNodes)
        if (node.nodeName === "WBR") out.push("");
        else out[out.length - 1] += node.textContent ?? "";
      return out;
    };
    const PARTS = [
      "odysseus.",
      "laertiades.",
      "king.",
      "of.",
      "ithaca@",
      "palace.",
      "household.",
      "ithaca.",
      "example",
    ];
    expect(
      parts($$("[data-google-voice-give] > p [data-google-voice-account]")[0]),
      "VOICE_EXPLAINER_ACCOUNT_BREAKS_AT_SEPARATORS",
    ).toEqual(PARTS);
    expect(
      parts($$("[data-google-voice-give] dl [data-google-voice-account]")[0]),
      "VOICE_QUESTION_ACCOUNT_BREAKS_AT_SEPARATORS",
    ).toEqual(PARTS);
    expect(
      $$("[data-google-voice-account]").map((el) => el.textContent),
      "each account still reads as itself",
    ).toEqual([fx.ODYSSEUS_LONG, fx.ODYSSEUS_LONG]);
  });

  test("empty, loading and failed", async () => {
    await render(<GoogleTrainingConfirmations {...trainingProps({ confirmations: [] })} />);
    expect(document.body.textContent).toContain(
      "None yet. Brain asks the first time a Google result would reach a model provider.",
    );
    await render(<GoogleTrainingConfirmations {...trainingProps({ state: "loading" })} />);
    expect(
      $$("[data-google-training-confirmations='loading'] [aria-busy='true']"),
      "TRAINING_LOADING",
    ).toHaveLength(1);
    expect($$("[data-google-training-row]"), "loading draws no rows").toHaveLength(0);
    expect(document.body.textContent, "loading claims nothing").not.toContain("None yet");
    await render(
      <GoogleTrainingConfirmations {...trainingProps({ state: "failed", onRetry: () => {} })} />,
    );
    expect($("[data-google-failed]").textContent).toContain("Couldn't load your confirmations.");
    expect($$("[data-google-training-row]"), "a failed read draws no rows").toHaveLength(0);
  });
});

/* ── Disconnect ─────────────────────────────────────────────────────────── */

type FlowProps = GoogleDisconnectFlowProps & { onConfirm: HostRequest<[GoogleDisconnectChoice]> };
function flowProps(over: Partial<GoogleDisconnectFlowProps> = {}): FlowProps {
  return {
    state: "preview",
    preview: fx.preview(),
    onConfirm: hostRequest<[GoogleDisconnectChoice]>(),
    onCancel: mock(() => {}),
    onRetry: mock(() => {}),
    onClose: mock(() => {}),
    ...over,
  } as FlowProps;
}
const keepSwitch = (title: string) => named(`Keep “${title}”`);
const heading = () => $("[data-google-disconnect-heading]");
/** The confirmation step's Disconnect: its first button, whatever it reads. */
const disconnectButton = () => $$("[role='button']", $("[data-google-disconnect='confirm']"))[0]!;

describe("GoogleDisconnectFlow", () => {
  test("Continue never disconnects; only the confirmation step's button does, with every listed chat and none kept", async () => {
    const p = flowProps();
    await render(<GoogleDisconnectFlow {...p} />);
    expect(heading().textContent).toBe(`Disconnect ${fx.ODYSSEUS}?`);
    expect(who(document.activeElement), "the review's heading takes focus").toBe(who(heading()));
    await click(named("Continue"));
    expect(calls(p.onConfirm), "DISCONNECT_NEEDS_CONFIRM_STEP").toHaveLength(0);
    expect(heading().textContent).toBe(`Disconnect ${fx.ODYSSEUS} now?`);
    expect(who(document.activeElement), "the confirmation's heading takes focus").toBe(
      who(heading()),
    );
    expect($("[data-google-disconnect-deletes]").textContent).toBe("Deletes 3 chats.");
    await click(named("Disconnect and delete 3 chats"));
    expect(calls(p.onConfirm), "DISCONNECT_CHOICE_DEFAULT_DELETE").toEqual([
      [{ reviewed: ["chat-suitors", "chat-loom", "chat-phaeacia"], keep: [] }],
    ]);
  });

  test("Disconnect pressed twice disconnects once, and holds until the request settles: drawing the same props again releases nothing", async () => {
    const p = flowProps();
    await render(<GoogleDisconnectFlow {...p} />);
    await click(named("Continue"));
    const disconnect = disconnectButton();
    await click(disconnect);
    await click(disconnect);
    await render(<GoogleDisconnectFlow {...p} />);
    await click(disconnectButton());
    expect(calls(p.onConfirm), "DISCONNECT_CONFIRM_ONCE").toHaveLength(1);
    await p.onConfirm.settle("refused");
    await click(disconnectButton());
    expect(calls(p.onConfirm), "DISCONNECT_RELEASES_ON_SETTLE").toHaveLength(2);
  });

  test("a submitted disconnect can't be edited: Back holds, and the confirmation keeps showing what was sent, a new preview included", async () => {
    const p = flowProps();
    await render(<GoogleDisconnectFlow {...p} />);
    await click(keepSwitch("Reply to Penelope about the loom"));
    await click(named("Continue"));
    await click(disconnectButton());
    const drawn = () => ({
      step: $("[data-google-disconnect]").getAttribute("data-google-disconnect"),
      keepSwitches: $$("[role='switch']").length,
      deletes: $$("[data-google-disconnect-deletes]").map((li) => li.textContent),
      keeps: $$("[data-google-disconnect-keeps]").map((li) => li.textContent),
    });
    const sent = {
      step: "confirm",
      keepSwitches: 0,
      deletes: ["Deletes 2 chats."],
      keeps: [
        "Keeps 1 chat, which still holds its Google data: “Reply to Penelope about the loom”",
      ],
    };
    expect(named("Back").getAttribute("aria-disabled"), "DISCONNECT_HELD_BACK_UNAVAILABLE").toBe(
      "true",
    );
    await click(named("Back"));
    // No way back to the Keep switches: the choice that was sent stays the one drawn.
    expect(drawn(), "DISCONNECT_HELD_BACK_HOLDS").toEqual(sent);
    await render(<GoogleDisconnectFlow {...p} preview={fx.longTitlePreview()} />);
    expect(drawn(), "DISCONNECT_HELD_SHOWS_WHAT_WAS_SENT").toEqual(sent);
    await render(<GoogleDisconnectFlow {...p} preview={null} />);
    expect(drawn(), "DISCONNECT_HELD_SHOWS_WHAT_WAS_SENT_WITHOUT_PREVIEW").toEqual(sent);
    await render(<GoogleDisconnectFlow {...p} preview={fx.longTitlePreview()} />);
    // Settled: the preview that arrived meanwhile starts a new review.
    await p.onConfirm.settle("refused");
    expect(
      [
        heading().textContent,
        keepSwitch("Reply to Penelope about the loom").getAttribute("aria-checked"),
        $$("[role='switch']").length,
      ],
      "DISCONNECT_SETTLED_NEW_PREVIEW_REVIEWS",
    ).toEqual([`Disconnect ${fx.ODYSSEUS}?`, "false", 4]);
  });

  test("Cancel holds while a submitted disconnect runs, and leaves once it settled", async () => {
    const p = flowProps();
    await render(<GoogleDisconnectFlow {...p} />);
    await click(named("Continue"));
    await click(disconnectButton());
    // The host draws the refusal before the request it refused has settled.
    await render(
      <GoogleDisconnectFlow
        {...p}
        state="failed"
        error="A chat was marked since the preview. Preview again."
      />,
    );
    expect(
      named("Cancel").getAttribute("aria-disabled"),
      "DISCONNECT_HELD_CANCEL_UNAVAILABLE",
    ).toBe("true");
    await click(named("Cancel"));
    expect(calls(p.onCancel), "DISCONNECT_HELD_CANCEL_HOLDS").toHaveLength(0);
    await p.onConfirm.settle("refused");
    await click(named("Cancel"));
    expect(
      [named("Cancel").getAttribute("aria-disabled"), calls(p.onCancel).length],
      "DISCONNECT_CANCEL_AFTER_SETTLE",
    ).toEqual([null, 1]);
  });

  test("a held Disconnect is busy: unavailable, inside a busy subtree, reading Disconnecting…, announced once, its name unchanged; a refusal re-arms it", async () => {
    const p = flowProps();
    await render(<GoogleDisconnectFlow {...p} />);
    await click(named("Continue"));
    await click(disconnectButton());
    const flow = $("[data-google-disconnect]");
    expect(disconnectButton().textContent, "DISCONNECT_HELD_SHOWS_DISCONNECTING").toBe(
      "Disconnecting…",
    );
    expect(nameOf(disconnectButton()), "DISCONNECT_HELD_KEEPS_NAME").toBe(
      "Disconnect and delete 3 chats",
    );
    expect(disconnectButton().getAttribute("aria-disabled"), "DISCONNECT_HELD_IS_UNAVAILABLE").toBe(
      "true",
    );
    expect(spoken(flow), "DISCONNECT_HELD_ANNOUNCED").toEqual([["Disconnecting…", "announced"]]);
    expect(inBusy(disconnectButton()), "DISCONNECT_HELD_IS_BUSY").toBe(true);
    await p.onConfirm.settle("refused");
    expect(
      [
        disconnectButton().textContent,
        disconnectButton().getAttribute("aria-disabled"),
        inBusy(disconnectButton()),
        spoken(flow),
      ],
      "DISCONNECT_REJECTED_REARMS",
    ).toEqual(["Disconnect and delete 3 chats", null, false, []]);
  });

  test("a token that couldn't be removed is drawn once, though #5124's answer also names its file among the home's failures", async () => {
    const p = flowProps({ state: "done" });
    const drawn = () => ({
      outcomes: $$("[data-google-disconnect-outcomes] li").map((li) => li.textContent),
      unfinished: $$("[data-google-disconnect-retry] li").map((li) => li.textContent),
    });
    const outcomes = (token: string, home: string) => [
      "Brain's access was revoked at Google.",
      token,
      home,
      "Emptied 5 stores.",
      "Deleted 2 chats.",
    ];
    await render(<GoogleDisconnectFlow {...p} answer={fx.tokenFailed()} />);
    expect(drawn(), "DISCONNECT_FIXTURE_AS_5124").toEqual({
      outcomes: outcomes(
        "The token couldn't be removed.",
        "The account's other Google files are gone from this host.",
      ),
      unfinished: ["The token"],
    });
    // Another file that failed is still drawn as itself, beside the token.
    const generation = { name: "connection-generation", code: "EACCES" };
    await render(
      <GoogleDisconnectFlow
        {...p}
        answer={{
          ...fx.tokenFailed(),
          home: { removed: [], failed: [...fx.tokenFailed().home.failed, generation] },
        }}
      />,
    );
    expect(drawn(), "DISCONNECT_OTHER_FAILED_FILE_DRAWN").toEqual({
      outcomes: outcomes(
        "The token couldn't be removed.",
        "1 Google file on this host couldn't be removed.",
      ),
      unfinished: ["The token", "A Google file on this host connection-generation (EACCES)"],
    });
    // Only a failed token stands for its file: an answer that says the token went never hides a file that failed.
    await render(
      <GoogleDisconnectFlow {...p} answer={{ ...fx.tokenFailed(), token: "removed" }} />,
    );
    expect(drawn(), "DISCONNECT_TOKEN_FILE_DRAWN_UNLESS_TOKEN_FAILED").toEqual({
      outcomes: outcomes(
        "The token is gone from this host.",
        "1 Google file on this host couldn't be removed.",
      ),
      unfinished: ["A Google file on this host token.enc (EBUSY)"],
    });
  });

  test("the confirmation counts the stores apart from the token and the account's other files, as the answer does", async () => {
    const p = flowProps();
    await render(<GoogleDisconnectFlow {...p} />);
    await click(named("Continue"));
    const summary = $$("[data-google-disconnect-summary] li").map((li) => li.textContent);
    expect(summary[1], "DISCONNECT_STORES_COUNTED_APART").toBe(
      "Removes the token and the account's other Google files, and empties 5 stores on this host.",
    );
    await render(<GoogleDisconnectFlow {...p} state="done" answer={fx.complete()} />);
    expect(
      $$("[data-google-disconnect-outcomes] li").map((li) => li.textContent),
      "DISCONNECT_ANSWER_COUNTS_AGREE",
    ).toEqual([
      "Brain's access was revoked at Google.",
      "The token is gone from this host.",
      "The account's other Google files are gone from this host.",
      "Emptied 5 stores.",
      "Deleted 2 chats.",
    ]);
  });

  test("each Keep switch is a full target: a 44px button, not the 22px switch it draws", async () => {
    await render(<GoogleDisconnectFlow {...flowProps()} />);
    const toggle = keepSwitch("Sort the suitors' letters");
    expect(
      [toggle.tagName, toggle.getAttribute("role"), toggle.classList.contains("bk-google-keep")],
      "DISCONNECT_KEEP_IS_A_TARGET",
    ).toEqual(["BUTTON", "switch", true]);
    expect(minHeightOf(toggle), "DISCONNECT_KEEP_REACHES_44").toBe("44px");
    expect(
      $$("[role='switch'] [role='switch']", $("[data-google-disconnect-chats]")),
      "the switch it draws is not a second control",
    ).toHaveLength(0);
  });

  test("kept chats go in keep, in the preview's order, and Back keeps every choice", async () => {
    const p = flowProps();
    await render(<GoogleDisconnectFlow {...p} />);
    await click(keepSwitch("Voyage receipts from Phaeacia"));
    await click(keepSwitch("Sort the suitors' letters"));
    await click(keepSwitch("Reply to Penelope about the loom"));
    await click(keepSwitch("Reply to Penelope about the loom"));
    expect(keepSwitch("Sort the suitors' letters").getAttribute("aria-checked")).toBe("true");
    expect(
      $("[data-google-disconnect-chat='chat-loom'] [data-google-disconnect-fate]").textContent,
    ).toBe("deleted");
    await click(named("Continue"));
    expect($("[data-google-disconnect-keeps]").textContent).toContain(
      "Keeps 2 chats, which still hold their Google data",
    );
    await click(named("Back"));
    expect(
      keepSwitch("Voyage receipts from Phaeacia").getAttribute("aria-checked"),
      "DISCONNECT_BACK_KEEPS_CHOICES",
    ).toBe("true");
    await click(named("Continue"));
    await click(named("Disconnect and delete 1 chat"));
    expect(calls(p.onConfirm), "DISCONNECT_CHOICE_KEEP").toEqual([
      [
        {
          reviewed: ["chat-suitors", "chat-loom", "chat-phaeacia"],
          keep: ["chat-suitors", "chat-phaeacia"],
        },
      ],
    ]);
  });

  test("Cancel leaves without disconnecting", async () => {
    const p = flowProps();
    await render(<GoogleDisconnectFlow {...p} />);
    await click(named("Cancel"));
    expect(calls(p.onCancel)).toHaveLength(1);
    expect(calls(p.onConfirm), "DISCONNECT_CANCEL_CONFIRMS_NOTHING").toHaveLength(0);
  });

  test("a new preview starts a new review: no chat kept, the first step", async () => {
    const p = flowProps();
    await render(<GoogleDisconnectFlow {...p} />);
    await click(keepSwitch("Reply to Penelope about the loom"));
    await click(named("Continue"));
    await render(<GoogleDisconnectFlow {...p} preview={fx.longTitlePreview()} />);
    expect(heading().textContent, "DISCONNECT_NEW_PREVIEW_RESETS").toBe(
      `Disconnect ${fx.ODYSSEUS}?`,
    );
    expect(keepSwitch("Reply to Penelope about the loom").getAttribute("aria-checked")).toBe(
      "false",
    );
    await click(named("Continue"));
    await click(named("Disconnect and delete 4 chats"));
    expect(calls(p.onConfirm)[0]).toEqual([
      { reviewed: ["chat-suitors", "chat-loom", "chat-phaeacia", "chat-accounts"], keep: [] },
    ]);
  });

  test("after a revocation, the flow purges and says nothing is sent to Google", async () => {
    await render(<GoogleDisconnectFlow {...flowProps({ preview: fx.revokedPreview() })} />);
    expect(heading().textContent).toBe(`Purge ${fx.ODYSSEUS}'s Google data?`);
    expect($("[data-google-disconnect-intro]").textContent).toContain("nothing is sent to Google");
  });

  test("the review lists what Brain removes and what it can't reach", async () => {
    const preview = fx.preview();
    const props = flowProps({
      preview: { ...preview, purges: [...preview.purges, "google_write_receipts"] },
    });
    await render(<GoogleDisconnectFlow {...props} />);
    expect($$("[data-google-disconnect-purges] li").map((li) => li.textContent)).toEqual([
      "The token and the account's other Google files on this host",
      "Chats' read grants",
      "Google read and Calendar write confirmations",
      "Mail details kept to name read requests",
      "Notes of where those details are incomplete",
      "The record of each Google call",
      "Google write receipts in chats you delete",
    ]);
    expect(
      $$("[data-google-disconnect-unreachable] li").map((li) => li.textContent),
      "DISCONNECT_UNREACHABLE_LISTED",
    ).toEqual([
      "Copies your model and voice providers hold",
      "Backups of this host",
      "Exports you made",
      "Notes in your brain's git history",
      "Other tools' calls listed in Activity",
      "Google write receipts in kept chats",
      "Turn journals",
      "Chats on devices that were offline",
      "Always choices saved on your Google account",
    ]);
  });

  test("running offers nothing to press, and the flow's one status region announces it", async () => {
    await render(<GoogleDisconnectFlow {...flowProps({ state: "running" })} />);
    expect($$("button, [role='button'], [role='switch']"), "DISCONNECT_RUNNING_INERT").toHaveLength(
      0,
    );
    expect(spoken($("[data-google-disconnect]")), "DISCONNECT_RUNNING_ANNOUNCED").toEqual([
      ["Disconnecting…", "announced"],
    ]);
    expect(inBusy($("[data-google-disconnect-running]")), "DISCONNECT_RUNNING_IS_BUSY").toBe(true);
  });

  test("the answers: complete, revocation failed with its manual step, partial with what to retry", async () => {
    const p = flowProps({ state: "done", answer: fx.complete() });
    await render(<GoogleDisconnectFlow {...p} />);
    expect(heading().textContent).toBe(`Disconnected ${fx.ODYSSEUS}`);
    expect($("[data-google-disconnect-kept]").textContent, "DISCONNECT_KEPT_HOLDS_DATA").toContain(
      "Kept 1 chat. Each still holds its Google data.Reply to Penelope about the loom",
    );
    await click(named("Done"));
    expect(calls(p.onClose)).toHaveLength(1);

    await render(<GoogleDisconnectFlow {...p} answer={fx.revocationFailed()} />);
    expect(heading().textContent).toBe("Disconnected here, but Google may still allow access");
    expect($("[data-google-disconnect-manual]").textContent, "DISCONNECT_MANUAL_STEP").toContain(
      "Remove brain-kit's access by hand at https://myaccount.google.com/connections.",
    );
    expect($$("[data-google-disconnect-retry]")).toHaveLength(0);

    await render(<GoogleDisconnectFlow {...p} answer={fx.partial()} />);
    expect(heading().textContent).toBe("Disconnect didn't finish");
    expect(
      $$("[data-google-disconnect-retry] li").map((li) => li.textContent),
      "DISCONNECT_PARTIAL_NAMES_WHAT_FAILED",
    ).toEqual(["The record of each Google call", "“Voyage receipts from Phaeacia” · busy"]);
    await click(named("Preview again"));
    expect(calls(p.onRetry)).toHaveLength(1);
    expect(calls(p.onConfirm), "DISCONNECT_ANSWER_CONFIRMS_NOTHING").toHaveLength(0);
  });

  test("cancelled Google writes that may have reached Google are named under what didn't finish (#5599 item 35)", async () => {
    await render(
      <GoogleDisconnectFlow {...flowProps({ state: "done", answer: fx.unrecordedWrites() })} />,
    );
    expect(heading().textContent, "every other step finished").toBe(`Disconnected ${fx.ODYSSEUS}`);
    expect(
      $$("[data-google-disconnect-retry] li").map((li) => li.textContent),
      "DISCONNECT_UNRECORDED_WRITES_NAMED",
    ).toEqual([
      "Google may have received 2 changes before disconnect. Their outcomes are unknown. No audit entries were kept.",
    ]);
    expect(
      document.body.textContent,
      "nothing is left to preview again when every other step finished",
    ).not.toContain("Preview again");
    await render(
      <GoogleDisconnectFlow
        {...flowProps({ state: "done", answer: { ...fx.partial(), unrecordedWrites: 1 } })}
      />,
    );
    expect(
      $$("[data-google-disconnect-retry] li").map((li) => li.textContent),
      "DISCONNECT_UNRECORDED_WRITE_BESIDE_PARTIAL",
    ).toEqual([
      "Google may have received 1 change before disconnect. Its outcome is unknown. No audit entry was kept.",
      "The record of each Google call",
      "“Voyage receipts from Phaeacia” · busy",
    ]);
    // Every local step done but Google didn't take the revocation (#5599 item 46): the writes are still named.
    await render(
      <GoogleDisconnectFlow
        {...flowProps({
          state: "done",
          answer: { ...fx.revocationFailed(), unrecordedWrites: 2 },
        })}
      />,
    );
    expect(heading().textContent).toBe("Disconnected here, but Google may still allow access");
    expect(
      $$("[data-google-disconnect-retry] li").map((li) => li.textContent),
      "DISCONNECT_UNRECORDED_WRITES_BESIDE_REVOCATION_FAILED",
    ).toEqual([
      "Google may have received 2 changes before disconnect. Their outcomes are unknown. No audit entries were kept.",
    ]);
    expect(
      $("[data-google-disconnect-manual]").textContent,
      "the manual step stays beside them",
    ).toContain("https://myaccount.google.com/connections");
    expect(document.body.textContent, "nothing to preview again").not.toContain("Preview again");
    await render(
      <GoogleDisconnectFlow
        {...flowProps({ state: "done", answer: { ...fx.complete(), unrecordedWrites: 0 } })}
      />,
    );
    expect(
      $$("[data-google-disconnect-retry]"),
      "DISCONNECT_NO_UNRECORDED_WRITES_SAYS_NOTHING",
    ).toHaveLength(0);
  });

  test("an earlier disconnect's unfinished deletions are named in the review and the confirmation, and need no review (#5599 item 8)", async () => {
    const p = flowProps({ preview: fx.unfinishedPreview() });
    await render(<GoogleDisconnectFlow {...p} />);
    expect(
      $$("[data-google-disconnect-chats] [data-google-disconnect-unfinished]").map(
        (el) => el.textContent,
      ),
      "DISCONNECT_UNFINISHED_REVIEWED",
    ).toEqual(["Brain also tries again to delete 2 chats an earlier disconnect started."]);
    await click(named("Continue"));
    expect(
      $$("[data-google-disconnect-summary] [data-google-disconnect-unfinished]").map(
        (el) => el.textContent,
      ),
      "DISCONNECT_UNFINISHED_CONFIRMED",
    ).toEqual(["Tries again to delete 2 chats an earlier disconnect started."]);
    await click(named("Disconnect and delete 3 chats"));
    expect(calls(p.onConfirm), "DISCONNECT_UNFINISHED_NOT_REVIEWED").toEqual([
      [{ reviewed: ["chat-suitors", "chat-loom", "chat-phaeacia"], keep: [] }],
    ]);
    // None unfinished, in a flow of its own (the one above holds what it sent): no line.
    await render(<div />);
    await render(<GoogleDisconnectFlow {...flowProps()} />);
    await click(named("Continue"));
    expect($$("[data-google-disconnect-unfinished]"), "DISCONNECT_NONE_UNFINISHED").toHaveLength(0);
  });

  test("an unfinished deletion that still didn't finish is named as an earlier disconnect's chat, never by its id (#5599 item 8)", async () => {
    await render(
      <GoogleDisconnectFlow
        {...flowProps({
          state: "done",
          preview: fx.unfinishedPreview(),
          answer: fx.unfinishedStillRunning(),
        })}
      />,
    );
    expect(
      $$("[data-google-disconnect-retry] li").map((li) => li.textContent),
      "DISCONNECT_UNFINISHED_ANSWER_NAMED",
    ).toEqual(["A chat an earlier disconnect started deleting · cleanup still running"]);
  });

  test("a disconnect record that couldn't be kept is a step that didn't finish (#5599 items 8, 28)", async () => {
    await render(
      <GoogleDisconnectFlow {...flowProps({ state: "done", answer: fx.recordFailed() })} />,
    );
    expect(heading().textContent).toBe("Disconnect didn't finish");
    expect(
      $$("[data-google-disconnect-retry] li").map((li) => li.textContent),
      "DISCONNECT_RECORD_FAILED_UNFINISHED",
    ).toEqual(["Brain's record of this disconnect, which keeps Google closed after a restart"]);
    // Kept: nothing about the record.
    await render(
      <GoogleDisconnectFlow
        {...flowProps({ state: "done", answer: { ...fx.partial(), intent: "kept" } })}
      />,
    );
    expect(
      $$("[data-google-disconnect-retry] li").map((li) => li.textContent),
      "DISCONNECT_RECORD_KEPT_NOT_LISTED",
    ).toEqual(["The record of each Google call", "“Voyage receipts from Phaeacia” · busy"]);
  });

  test("a revocation record Brain can't read promises nothing: the purge still tries to revoke the grant (#5599 item 27)", async () => {
    await render(
      <GoogleDisconnectFlow {...flowProps({ preview: fx.unreadableRecordPreview() })} />,
    );
    expect(heading().textContent, "DISCONNECT_UNREADABLE_IS_A_PURGE").toBe(
      `Purge ${fx.ODYSSEUS}'s Google data?`,
    );
    const intro = $("[data-google-disconnect-intro]").textContent ?? "";
    expect(intro, "DISCONNECT_UNREADABLE_NO_PROMISE").not.toContain("nothing is sent to Google");
    expect(intro, "DISCONNECT_UNREADABLE_STILL_REVOKES").toBe(
      "Brain can't read its record that Google revoked its access, so it still tries to revoke the grant at Google. Then it removes what it holds from this account on this host, even if Google doesn't answer.",
    );
    await click(named("Continue"));
    expect(
      $$("[data-google-disconnect-summary] li")[0]!.textContent,
      "DISCONNECT_UNREADABLE_CONFIRM_STILL_REVOKES",
    ).toBe(
      "Still tries to revoke Brain's access at Google: its record of the revocation can't be read.",
    );
    await render(
      <GoogleDisconnectFlow
        {...flowProps({ state: "running", preview: fx.unreadableRecordPreview() })}
      />,
    );
    expect(
      $("[data-google-disconnect-running] p").textContent,
      "DISCONNECT_UNREADABLE_RUNNING_REVOKES",
    ).toContain("Revoking access at Google");
  });

  test("the manual step shows whenever the revocation failed, even when cleanup is partial too", async () => {
    const both = { ...fx.partial(), revocation: fx.revocationFailed().revocation };
    await render(<GoogleDisconnectFlow {...flowProps({ state: "done", answer: both })} />);
    expect(
      $$("[data-google-disconnect-manual]").map((el) => el.textContent),
      "DISCONNECT_MANUAL_STEP_WHEN_REVOCATION_FAILED",
    ).toEqual([
      "End Brain's access yourselfRemove brain-kit's access by hand at https://myaccount.google.com/connections.",
    ]);
    expect($$("[data-google-disconnect-retry]"), "and what didn't finish").toHaveLength(1);
    await render(<GoogleDisconnectFlow {...flowProps({ state: "done", answer: fx.partial() })} />);
    expect(
      $$("[data-google-disconnect-manual]"),
      "no manual step when Google revoked",
    ).toHaveLength(0);
  });

  test("an answer that arrives after done takes focus as its heading appears", async () => {
    const p = flowProps({ state: "done", answer: null });
    await render(<GoogleDisconnectFlow {...p} />);
    expect($$("[data-google-disconnect-heading]"), "nothing to land on yet").toHaveLength(0);
    await render(<GoogleDisconnectFlow {...p} answer={fx.complete()} />);
    expect(who(document.activeElement), "DISCONNECT_LATE_ANSWER_FOCUS").toBe(who(heading()));
  });

  test("a refused preview says why and offers Try again and Cancel", async () => {
    const p = flowProps({
      state: "failed",
      error: "A chat was marked since the preview. Preview again.",
    });
    await render(<GoogleDisconnectFlow {...p} />);
    expect($("[role='alert']").textContent).toBe(
      "A chat was marked since the preview. Preview again.",
    );
    await click(named("Try again"));
    expect(calls(p.onRetry)).toHaveLength(1);
    expect(calls(p.onConfirm)).toHaveLength(0);
  });
});

/* ── The section ────────────────────────────────────────────────────────── */

describe("GoogleSettingsSection", () => {
  test("the restricted state shows its cause and date, and its one control opens disconnect", async () => {
    const onOpenDisconnect = mock(() => {});
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.restricted()}
        endpoints={fx.answering()}
        onOpenDisconnect={onOpenDisconnect}
      />,
    );
    const notice = $("[data-google-restricted='refresh_refused']");
    expect(notice.textContent, "SECTION_RESTRICTED_CAUSE").toContain(
      "Google revoked Brain's access on Sat 11 Jul",
    );
    expect($("[data-google-restricted-cause]").textContent).toBe(
      "Google refused to renew Brain's access: it was revoked at Google.",
    );
    expect(notice.textContent).toContain(
      "Its data stays on this host until you confirm the purge.",
    );
    expect(
      $$("[data-google-settings] [role='button']").map((button) => button.textContent),
      "no plain Disconnect beside the purge",
    ).not.toContain("Disconnect…");
    await click(named("Purge and disconnect…"));
    expect(calls(onOpenDisconnect), "SECTION_RESTRICTED_OPENS_DISCONNECT").toHaveLength(1);
    await render(
      <GoogleSettingsSection state="ready" account={fx.restrictedUnreadable()} endpoints={[]} />,
    );
    expect($("[data-google-restricted-cause]").textContent).toContain("can't read that record now");
    expect($$("[data-google-restricted-unkept]")).toHaveLength(1);
  });

  test("every restricted combination offers exactly one control, the purge: no Check again, no children", async () => {
    const children = <GooglePolicyControls {...policyProps()} />;
    const drawn: string[] = [];
    for (const revocation of [fx.restricted().revocation, fx.restrictedUnreadable().revocation]) {
      for (const email of [fx.ODYSSEUS, null]) {
        for (const availability of [
          { state: "available", reason: null },
          { state: "unavailable", reason: "revoked" },
          { state: "unavailable", reason: "token_key_mismatch" },
          { state: "unavailable", reason: "token_missing" },
        ] as const) {
          const account = { ...fx.connected(), ...availability, email, revocation };
          await render(
            <GoogleSettingsSection
              state="ready"
              account={account}
              endpoints={fx.notAnswering()}
              onCheckEndpoints={() => {}}
              onOpenDisconnect={() => {}}
            >
              {children}
            </GoogleSettingsSection>,
          );
          const section = $("[data-google-settings]");
          drawn.push(
            `${revocation!.cause} ${email ?? "no address"} ${availability.reason ?? "available"}: ${controlNames(section).join(", ")}${$$("[data-google-policy]", section).length > 0 ? " + children" : ""}`,
          );
        }
      }
    }
    expect(drawn, "SECTION_RESTRICTED_ONLY_PURGE").toEqual(
      drawn.map((line) => `${line.slice(0, line.indexOf(":"))}: Purge and disconnect…`),
    );
  });

  test("the open disconnect flow is drawn in place of children, and while restricted it is how the purge is confirmed", async () => {
    const flow = <GoogleDisconnectFlow {...flowProps({ preview: fx.revokedPreview() })} />;
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.restricted()}
        endpoints={fx.answering()}
        onOpenDisconnect={() => {}}
        disconnect={flow}
      >
        <GooglePolicyControls {...policyProps()} />
      </GoogleSettingsSection>,
    );
    expect(
      [
        $$("[data-google-settings] [data-google-disconnect]").length,
        $$("[data-google-settings] [data-google-policy]").length,
      ],
      "SECTION_RESTRICTED_DRAWS_OPEN_FLOW",
    ).toEqual([1, 0]);
    expect(heading().textContent).toBe(`Purge ${fx.ODYSSEUS}'s Google data?`);
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.connected()}
        endpoints={fx.answering()}
        onOpenDisconnect={() => {}}
        disconnect={<GoogleDisconnectFlow {...flowProps()} />}
      >
        <GooglePolicyControls {...policyProps()} />
      </GoogleSettingsSection>,
    );
    expect(
      [
        $$("[data-google-settings] [data-google-disconnect]").length,
        $$("[data-google-settings] [data-google-policy]").length,
      ],
      "SECTION_DISCONNECT_REPLACES_CHILDREN",
    ).toEqual([1, 0]);
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.connected()}
        endpoints={fx.answering()}
        disconnect={null}
      >
        <GooglePolicyControls {...policyProps()} />
      </GoogleSettingsSection>,
    );
    expect(
      $$("[data-google-settings] [data-google-policy]"),
      "closed, the children are back",
    ).toHaveLength(1);
  });

  test("restricted and unavailable are drawn before an unknown address can mean nothing is connected", async () => {
    const onOpenDisconnect = mock(() => {});
    await render(
      <GoogleSettingsSection
        state="ready"
        account={{ ...fx.restricted(), email: null }}
        endpoints={fx.answering()}
        onOpenDisconnect={onOpenDisconnect}
      />,
    );
    expect(
      $$("[data-google-restricted='refresh_refused']"),
      "SECTION_RESTRICTED_WITHOUT_ADDRESS",
    ).toHaveLength(1);
    expect(
      $$("[data-google-account-card='none']"),
      "a revoked account is never called not connected",
    ).toHaveLength(0);
    expect($("[data-google-account-unknown]").textContent).toBe(
      "Brain can't tell which account this is.",
    );
    await click(named("Purge and disconnect…"));
    expect(calls(onOpenDisconnect), "SECTION_PURGE_WITHOUT_ADDRESS").toHaveLength(1);
    await render(
      <GoogleSettingsSection
        state="ready"
        account={{ ...fx.unavailable(), email: null }}
        endpoints={fx.unchecked()}
      />,
    );
    expect(
      $$("[data-google-unavailable='token_key_mismatch']"),
      "SECTION_UNAVAILABLE_WITHOUT_ADDRESS",
    ).toHaveLength(1);
    expect(document.body.textContent).not.toContain("No Google account is connected.");
    await render(
      <GoogleSettingsSection state="ready" account={fx.notConnected()} endpoints={[]} />,
    );
    expect($$("[data-google-account-card='none']"), "no token is still not connected").toHaveLength(
      1,
    );
  });

  test("Calendar grants never inherit Gmail's write status", async () => {
    const calendar = {
      service: "calendar",
      url: "https://calendarmcp.googleapis.com/mcp/v1",
      state: "answering" as const,
    };
    const scope = {
      scope: "https://www.googleapis.com/auth/calendar",
      granted: true,
      needed: true,
    };
    await render(
      <GoogleSettingsSection
        state="ready"
        account={{ ...fx.connected(), scopes: [scope], write: false, policyWrites: false }}
        endpoints={[calendar]}
      />,
    );
    expect($("[data-google-scope-name]").textContent).toContain("Manage calendars and events");
    expect($$("[data-google-write]"), "CALENDAR_NO_GMAIL_WRITE_CLAIM").toHaveLength(0);
    for (const account of [fx.readOnly(), fx.connected()]) {
      await render(
        <GoogleSettingsSection
          state="ready"
          account={{ ...account, scopes: [...account.scopes!, scope] }}
          endpoints={[...fx.answering(), calendar]}
        />,
      );
      expect($("[data-google-write]").textContent, "GMAIL_WRITE_ONLY").toContain(
        account.write ? "Gmail write permission granted" : "Gmail is read only",
      );
    }
  });

  test("the account row says whether the grant allows writes, against what the policy needs", async () => {
    await render(
      <GoogleSettingsSection state="ready" account={fx.readOnly()} endpoints={fx.answering()} />,
    );
    expect(
      $("[data-google-write]").getAttribute("data-google-write"),
      "SECTION_WRITE_READ_ONLY",
    ).toBe("read_only");
    expect($("[data-google-write]").textContent).toContain("brain google connect --write");
    expect($$("[data-google-scope]").map((li) => li.getAttribute("data-google-scope"))).toEqual([
      "granted",
      "missing",
      "granted",
      "granted",
    ]);
    expect(
      $("[data-google-scope='missing'] [data-google-scope-status]").textContent,
      "SECTION_SCOPE_MISSING",
    ).toBe("Not granted · your policy needs it");
    await render(
      <GoogleSettingsSection state="ready" account={fx.connected()} endpoints={fx.answering()} />,
    );
    expect(
      $("[data-google-write]").getAttribute("data-google-write"),
      "SECTION_WRITE_GRANTED",
    ).toBe("granted");
    await render(
      <GoogleSettingsSection state="ready" account={fx.broader()} endpoints={fx.answering()} />,
    );
    expect(
      $$("[data-google-scope]").map((li) => li.getAttribute("data-google-scope")),
      "SECTION_SCOPE_BROADER",
    ).toEqual(["granted", "broader", "granted", "granted"]);
  });

  test("the write line names what the grant holds, never that changes are allowed", async () => {
    const line = async (account: Parameters<typeof GoogleSettingsSection>[0]["account"]) => {
      await render(
        <GoogleSettingsSection state="ready" account={account} endpoints={fx.answering()} />,
      );
      return $("[data-google-write]").textContent;
    };
    const words = [
      await line(fx.connected()),
      await line(fx.broader()),
      await line(fx.readOnly()),
      await line({ ...fx.readOnly(), policyWrites: false }),
    ];
    expect(words, "SECTION_WRITE_NAMES_GRANT").toEqual([
      "Gmail write permission granted. Brain uses it only for the changes your policy allows.",
      "Gmail write permission granted. Your policy allows no changes, so Brain doesn't use it.",
      "Gmail is read only. Without write permission, every change your policy allows is refused. Reconnect with brain google connect --write to grant it.",
      "Gmail is read only. Your policy allows no changes, so nothing is missing.",
    ]);
    // Google revoked the grant: nothing it held is claimed, the notice says what holds.
    await render(
      <GoogleSettingsSection state="ready" account={fx.restricted()} endpoints={fx.answering()} />,
    );
    expect(
      [$$("[data-google-write]").length, $$("[data-google-scopes]").length],
      "SECTION_RESTRICTED_CLAIMS_NO_GRANT",
    ).toEqual([0, 0]);
  });

  test("the endpoints say only what the section shows", async () => {
    await render(
      <GoogleSettingsSection state="ready" account={fx.connected()} endpoints={fx.answering()} />,
    );
    expect(
      $("[data-google-endpoints] > p").textContent,
      "SECTION_ENDPOINTS_SAY_WHAT_THEY_SHOW",
    ).toBe(
      "The Google services Brain calls from this host, and whether each answered its last check.",
    );
  });

  test("an account, a scope or an operation the kit has no words for wraps anywhere at 320px", async () => {
    const odd =
      "https://www.googleapis.com/auth/gmail.settings.sharing.delegated-mailboxes-of-the-household";
    await render(
      <GoogleSettingsSection
        state="ready"
        account={{ ...fx.connected(), scopes: [{ scope: odd, granted: true, needed: false }] }}
        endpoints={fx.answering()}
      />,
    );
    expect($("[data-google-scope-name]").style.overflowWrap, "OVERFLOW_UNKNOWN_SCOPE").toBe(
      "anywhere",
    );
    await render(
      <GooglePolicyControls
        {...policyProps({
          policy: {
            ...fx.policy(),
            operations: [
              {
                id: "gmail.settings.delegates.create-for-the-household",
                base: "reversible",
                override: null,
              },
            ],
          },
        })}
      />,
    );
    await openOperations();
    expect($("[data-google-operation-name]").style.overflowWrap, "OVERFLOW_UNKNOWN_OPERATION").toBe(
      "anywhere",
    );
    await render(
      <GoogleTrainingConfirmations
        {...trainingProps({
          voice: { account: fx.ODYSSEUS, providers: ["gemini-live"] },
          onGiveVoice: hostRequest<[VoiceChoice]>(),
        })}
      />,
    );
    expect($("[data-google-voice-give] > p").style.overflowWrap, "OVERFLOW_VOICE_ACCOUNT").toBe(
      "anywhere",
    );
  });

  test("an endpoint that answered without some of Brain's tools names them (#5599 item 33)", async () => {
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.connected()}
        endpoints={fx.answeringWithoutTools()}
      />,
    );
    expect($("[data-google-endpoint]").getAttribute("data-google-endpoint"), "it answered").toBe(
      "answering",
    );
    expect(
      $$("[data-google-endpoint-missing]").map((el) => el.textContent),
      "SECTION_ENDPOINT_NAMES_MISSING_TOOLS",
    ).toEqual([
      "Doesn't offer 2 tools Brain uses: get_draft, send_message. The calls that need them fail.",
    ]);
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.connected()}
        endpoints={[{ ...fx.answering()[0]!, missingTools: ["get_draft"] }]}
      />,
    );
    expect(
      $$("[data-google-endpoint-missing]").map((el) => el.textContent),
      "SECTION_ENDPOINT_NAMES_ONE_MISSING_TOOL",
    ).toEqual(["Doesn't offer a tool Brain uses: get_draft. The calls that need it fail."]);
    for (const missingTools of [[], null, undefined]) {
      await render(
        <GoogleSettingsSection
          state="ready"
          account={fx.connected()}
          endpoints={[{ ...fx.answering()[0]!, missingTools }]}
        />,
      );
      expect(
        $$("[data-google-endpoint-missing]"),
        `SECTION_ENDPOINT_EVERY_TOOL_SAYS_NOTHING ${JSON.stringify(missingTools)}`,
      ).toHaveLength(0);
    }
  });

  test("an endpoint that answered with changed tools names them on their own line, after the missing ones (#5604 item 39)", async () => {
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.connected()}
        endpoints={fx.answeringWithChangedTools()}
      />,
    );
    const row = $("[data-google-endpoint]");
    expect(row.getAttribute("data-google-endpoint"), "it answered").toBe("answering");
    expect(
      [
        ...row.querySelectorAll("[data-google-endpoint-missing], [data-google-endpoint-changed]"),
      ].map((el) => [
        el.hasAttribute("data-google-endpoint-changed") ? "changed" : "missing",
        el.textContent,
      ]),
      "SECTION_ENDPOINT_NAMES_CHANGED_TOOLS",
    ).toEqual([
      ["missing", "Doesn't offer a tool Brain uses: get_draft. The calls that need it fail."],
      ["changed", "Changed a tool Brain uses: send_message. The calls that need it fail."],
    ]);
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.connected()}
        endpoints={[{ ...fx.answering()[0]!, incompatibleTools: ["get_thread", "send_message"] }]}
      />,
    );
    expect(
      $$("[data-google-endpoint-changed]").map((el) => el.textContent),
      "SECTION_ENDPOINT_NAMES_TWO_CHANGED_TOOLS",
    ).toEqual([
      "Changed 2 tools Brain uses: get_thread, send_message. The calls that need them fail.",
    ]);
    expect(
      $$("[data-google-endpoint-missing]"),
      "SECTION_ENDPOINT_CHANGED_IS_NOT_MISSING",
    ).toHaveLength(0);
    for (const incompatibleTools of [[], null, undefined]) {
      await render(
        <GoogleSettingsSection
          state="ready"
          account={fx.connected()}
          endpoints={[{ ...fx.answering()[0]!, incompatibleTools }]}
        />,
      );
      expect(
        $$("[data-google-endpoint-changed]"),
        `SECTION_ENDPOINT_NO_CHANGE_SAYS_NOTHING ${JSON.stringify(incompatibleTools)}`,
      ).toHaveLength(0);
    }
  });

  test("a disconnect kept on this host is drawn with its phase, its cause and its date (#5599 item 36)", async () => {
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.disconnectUnfinished()}
        endpoints={fx.unchecked()}
        onOpenDisconnect={mock(() => {})}
      />,
    );
    const lines = (selector: string) =>
      $$(selector).flatMap((record) => $$("p", record).map((p) => p.textContent));
    expect(
      lines("[data-google-disconnect-record='started']"),
      "SECTION_DISCONNECT_STARTED_DRAWN",
    ).toEqual([
      "A disconnect began on Sat 11 Jul and didn't finish.",
      "Brain couldn't revoke its access at Google, so Google may still allow it.",
      fx.MANUAL_STEP,
      "Disconnect again to finish it.",
    ]);
    expect($("[data-google-disconnect-record] time").getAttribute("title")).toBe(fx.SAT_11.full);
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.disconnectEnded()}
        endpoints={fx.unchecked()}
      />,
    );
    expect(
      lines("[data-google-disconnect-record='ended']"),
      "SECTION_DISCONNECT_ENDED_DRAWN",
    ).toEqual([
      "A disconnect closed Google on this host on Sat 11 Jul.",
      "Brain couldn't remove the token from this host.",
    ]);
    // An ended record proves only the Google home's steps, never a finished disconnect (#5599 part C, review F1).
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.disconnectEndedUnrevoked()}
        endpoints={fx.unchecked()}
        onOpenDisconnect={mock(() => {})}
      />,
    );
    expect(
      lines("[data-google-disconnect-record='ended']"),
      "SECTION_DISCONNECT_ENDED_UNREVOKED_DRAWN",
    ).toEqual([
      "A disconnect closed Google on this host on Sat 11 Jul.",
      "Brain couldn't revoke its access at Google, so Google may still allow it.",
      fx.MANUAL_STEP,
      "If a step on this host didn't finish, Disconnect again repeats it.",
    ]);
    // The manual step is the host's words: without them, none is invented.
    await render(
      <GoogleSettingsSection
        state="ready"
        account={{
          ...fx.disconnectEndedUnrevoked(),
          disconnect: { ...fx.disconnectEndedUnrevoked().disconnect!, manualStep: null },
        }}
        endpoints={fx.unchecked()}
      />,
    );
    expect(
      $$("[data-google-disconnect-manual-step]"),
      "SECTION_DISCONNECT_NO_MANUAL_STEP_INVENTED",
    ).toHaveLength(0);
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.disconnectUnreadable()}
        endpoints={fx.unchecked()}
      />,
    );
    expect(
      lines("[data-google-disconnect-record='unreadable']"),
      "SECTION_DISCONNECT_UNREADABLE_DRAWN",
    ).toEqual(["Brain kept a record of a disconnect and can't read it now."]);
    // Restricted too: the record is drawn beside the restriction, and the purge stays the one control.
    await render(
      <GoogleSettingsSection
        state="ready"
        account={{ ...fx.restricted(), disconnect: fx.disconnectUnfinished().disconnect }}
        endpoints={fx.unchecked()}
        onOpenDisconnect={mock(() => {})}
      />,
    );
    expect(
      $$("[data-google-disconnect-record='started']"),
      "SECTION_DISCONNECT_RECORD_WHILE_RESTRICTED",
    ).toHaveLength(1);
    expect(controlNames(document)).toEqual(["Purge and disconnect…"]);
    await render(
      <GoogleSettingsSection state="ready" account={fx.connected()} endpoints={fx.answering()} />,
    );
    expect($$("[data-google-disconnect-record]"), "SECTION_NO_DISCONNECT_RECORD").toHaveLength(0);
  });

  test("endpoints say whether they answer; Check again asks the host, once", async () => {
    const onCheckEndpoints = mock(() => {});
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.connected()}
        endpoints={fx.notAnswering()}
        onCheckEndpoints={onCheckEndpoints}
      />,
    );
    expect($("[data-google-endpoint-state]").textContent).toBe("Not answering · checked 18:02");
    await click(named("Check again"));
    expect(calls(onCheckEndpoints), "SECTION_CHECK_ENDPOINTS").toHaveLength(1);
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.connected()}
        endpoints={fx.notAnswering()}
        onCheckEndpoints={onCheckEndpoints}
        checking
      />,
    );
    await click(named("Checking…"));
    expect(calls(onCheckEndpoints), "SECTION_CHECKING_IS_INERT").toHaveLength(1);
  });

  test("Check again holds from the first press, before checking renders: a second press sends nothing (#5599 item 19)", async () => {
    const onCheckEndpoints = hostRequest<[]>();
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.connected()}
        endpoints={fx.notAnswering()}
        onCheckEndpoints={onCheckEndpoints}
      />,
    );
    const check = named("Check again");
    // Two presses in one frame, before the host draws `checking`.
    await act(async () => {
      check.click();
      check.click();
    });
    expect(calls(onCheckEndpoints), "SECTION_CHECK_HOLDS_FIRST_PRESS").toHaveLength(1);
    expect(
      [check.textContent, check.getAttribute("aria-disabled")],
      "SECTION_CHECK_HELD_SHOWS_CHECKING",
    ).toEqual(["Checking…", "true"]);
    // Released when the request settles, refused included; then it asks again.
    await onCheckEndpoints.settle("refused");
    await click(named("Check again"));
    expect(calls(onCheckEndpoints), "SECTION_CHECK_RELEASED_ON_SETTLE").toHaveLength(2);
  });

  test("an endpoint that refused the check reads apart from one that didn't answer (#4218 wiring)", async () => {
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.connected()}
        endpoints={fx.refusedEndpoint()}
      />,
    );
    expect($("[data-google-endpoint]").getAttribute("data-google-endpoint")).toBe("refused");
    expect($("[data-google-endpoint-state]").textContent, "SECTION_ENDPOINT_REFUSED").toBe(
      "Refused Brain's request · checked 18:02",
    );
  });

  test("unavailable shows the host's detail and reason; no account says how to connect", async () => {
    await render(
      <GoogleSettingsSection state="ready" account={fx.unavailable()} endpoints={fx.unchecked()} />,
    );
    expect($("[data-google-unavailable='token_key_mismatch']").textContent).toContain(
      "BRAIN_UI_GOOGLE_TOKEN_KEY",
    );
    expect($$("[data-google-write]"), "an unknown grant says nothing about writes").toHaveLength(0);
    await render(
      <GoogleSettingsSection state="ready" account={fx.notConnected()} endpoints={[]} />,
    );
    expect($("[data-google-account-card='none']").textContent).toContain("brain google connect");
  });

  test("the chip says Disconnected after the owner's disconnect, whatever its kept record's phase; every other unavailable reason stays Unavailable (#5599 item 44)", async () => {
    const chip = () => $("[data-google-settings] h2").nextElementSibling?.textContent ?? null;
    // The chip describes this host; the account card under it says whether the disconnect finished.
    for (const [account, phase] of [
      [fx.disconnectUnfinished(), "started"],
      [fx.disconnectEnded(), "ended"],
      [fx.disconnectEndedUnrevoked(), "ended_unrevoked"],
      [fx.disconnectUnreadable(), "unreadable"],
    ] as const) {
      await render(
        <GoogleSettingsSection state="ready" account={account} endpoints={fx.unchecked()} />,
      );
      expect(chip(), `SECTION_CHIP_DISCONNECTED_${phase}`).toBe("Disconnected");
      expect(
        document.body.textContent,
        `SECTION_CHIP_DISCONNECTED_NO_UNAVAILABLE_${phase}`,
      ).not.toContain("Unavailable");
    }
    for (const reason of ["token_key_mismatch", "connect_incomplete", "probe_failed"]) {
      await render(
        <GoogleSettingsSection
          state="ready"
          account={{ ...fx.unavailable(), reason }}
          endpoints={fx.unchecked()}
        />,
      );
      expect(chip(), `SECTION_CHIP_UNAVAILABLE_${reason}`).toBe("Unavailable");
    }
  });

  test("not set up: the five steps, the token key's rule and the guide; no account, Disconnect, endpoint or control (#6014)", async () => {
    const onOpenDisconnect = mock(() => {});
    const onCheckEndpoints = mock(() => {});
    // The host offers everything it could: Disconnect, a check, an endpoint and the policy controls.
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.notSetUp()}
        endpoints={fx.unchecked()}
        setupGuide={fx.SETUP_GUIDE}
        onOpenDisconnect={onOpenDisconnect}
        onCheckEndpoints={onCheckEndpoints}
      >
        <GooglePolicyControls {...policyProps()} />
      </GoogleSettingsSection>,
    );
    const section = $("[data-google-settings]");
    expect(
      $("[data-google-settings] h2").nextElementSibling?.textContent,
      "SECTION_NOT_SET_UP_CHIP",
    ).toBe("Not set up");
    expect(controlNames(section), "SECTION_NOT_SET_UP_NO_DISCONNECT").toEqual([
      "Google set-up guide, opens in a new tab",
    ]);
    expect(
      [
        $$("[data-google-account-email], [data-google-scopes], [data-google-write]", section)
          .length,
        $$("[data-google-endpoints]", section).length,
        $$("[data-google-policy]", section).length,
      ],
      "SECTION_NOT_SET_UP_NOTHING_ELSE",
    ).toEqual([0, 0, 0]);
    const steps = $$("[data-google-setup-steps] > li").map((li) => li.textContent);
    expect(steps, "SECTION_NOT_SET_UP_STEPS").toEqual([
      "Set BRAIN_UI_GOOGLE_HOME and BRAIN_UI_GOOGLE_TOKEN_KEY in the server's environment.",
      "Create that home before the server starts: a directory of its own, mode 0700, owned by the user the server runs as.",
      "Restart the server.",
      "Connect your account from the host's shell: brain google connect <address>.",
      "Return here, choose Turn Gmail on and review the policy change.",
    ]);
    expect($("[data-google-setup-key]").textContent, "SECTION_NOT_SET_UP_KEY").toBe(
      "The token key lives only in the server's environment. If you lose it, you connect the account again.",
    );
    const guide = $<HTMLAnchorElement>("[data-google-setup-guide]");
    expect(
      [guide.getAttribute("href"), guide.getAttribute("target"), guide.getAttribute("rel")],
      "SECTION_NOT_SET_UP_GUIDE",
    ).toEqual([fx.SETUP_GUIDE, "_blank", "noopener noreferrer"]);
    // Without a guide the card draws no link, and still nothing to press.
    await render(<GoogleSettingsSection state="ready" account={fx.notSetUp()} endpoints={[]} />);
    expect(controlNames($("[data-google-settings]"))).toEqual([]);
  });

  test("only a host with no home and nothing in it is not set up; every other unavailable reason keeps its account card (#6014)", async () => {
    for (const [label, account] of [
      [
        "overlap",
        {
          ...fx.notConnected(),
          reason: "home_overlaps_database",
          detail: "BRAIN_UI_GOOGLE_HOME is inside the UI database's directory.",
        },
      ],
      [
        "missing",
        {
          ...fx.notConnected(),
          reason: "home_missing",
          detail: "BRAIN_UI_GOOGLE_HOME does not exist.",
        },
      ],
      [
        "key",
        {
          ...fx.notConnected(),
          reason: "token_key_unset",
          detail: "BRAIN_UI_GOOGLE_TOKEN_KEY is not set.",
        },
      ],
      ["revoked", { ...fx.notSetUp(), revocation: fx.restricted().revocation }],
      [
        "kept disconnect",
        { ...fx.notSetUp(), disconnect: { phase: "ended", cause: null, at: fx.SAT_11 } },
      ],
    ] as const) {
      await render(
        <GoogleSettingsSection
          state="ready"
          account={account}
          endpoints={fx.unchecked()}
          onOpenDisconnect={() => {}}
        />,
      );
      expect(
        [$$("[data-google-setup-steps]").length, $$("[data-google-account-card]").length],
        `SECTION_NOT_SET_UP_ONLY_HOME_UNSET ${label}`,
      ).toEqual([0, 1]);
    }
  });

  test("off in the policy: the account stays, says Google is off and how to turn it on, scopes say only what was granted, and the held controls keep their place (#6014)", async () => {
    const p = policyProps({ editable: false, readOnlyReason: fx.POLICY_OFF_REASON });
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.connectedOff()}
        enabled={false}
        endpoints={[]}
        onOpenDisconnect={() => {}}
      >
        <GooglePolicyControls {...p} />
      </GoogleSettingsSection>,
    );
    const section = $("[data-google-settings]");
    expect($("[data-google-account-email]").textContent, "SECTION_OFF_ACCOUNT_STAYS").toBe(
      fx.ODYSSEUS,
    );
    expect(
      $$("[data-google-policy-off]").map((notice) => notice.textContent),
      "SECTION_OFF_COPY",
    ).toEqual([
      "Google is off in your policy. Brain doesn't use this account until your policy turns it on.Once connected, choose Turn Gmail on below to review the change. You can also commit a google block with enabled: true to context/policies/governance.md in your brain's repository, sync the brain, and approve the incoming policy change.",
    ]);
    expect(
      [
        section.textContent?.includes("allows no changes"),
        section.textContent?.includes("doesn't use it"),
      ],
      "SECTION_OFF_NO_OLD_COPY",
    ).toEqual([false, false]);
    expect($$("[data-google-write]"), "SECTION_OFF_NO_WRITE_LINE").toHaveLength(0);
    expect(
      $$("[data-google-scope]").map(
        (li) =>
          `${li.getAttribute("data-google-scope")} ${$("[data-google-scope-status]", li).textContent}`,
      ),
      "SECTION_OFF_SCOPES_PLAIN",
    ).toEqual(["granted Granted", "granted Granted", "granted Granted", "granted Granted"]);
    // The controls stay where they are, held, with one reason above them, and propose nothing.
    expect(
      [$$("[data-google-policy]", section).length, $("[data-google-policy-readonly]").textContent],
      "SECTION_OFF_CONTROLS_STAY",
    ).toEqual([1, fx.POLICY_OFF_REASON]);
    await click(named("Deny", group("read")));
    expect(calls(p.onPropose), "SECTION_OFF_CONTROLS_PROPOSE_NOTHING").toHaveLength(0);
    expect(named(`Disconnect ${fx.ODYSSEUS}…`), "SECTION_OFF_DISCONNECT_STAYS").toBeTruthy();
    // On again, the same grant reads as before: a policy that allows no changes still says so.
    await render(
      <GoogleSettingsSection state="ready" account={fx.broader()} enabled endpoints={[]} />,
    );
    expect(
      [$$("[data-google-policy-off]").length, $("[data-google-write]").textContent],
      "SECTION_ON_ALLOWS_NO_CHANGES_STAYS",
    ).toEqual([
      0,
      "Gmail write permission granted. Your policy allows no changes, so Brain doesn't use it.",
    ]);
  });

  test("just enabled: the host's own check runs, so the endpoint reads not checked yet beside a held Checking…; nothing says off (#6014)", async () => {
    const onCheckEndpoints = mock(() => {});
    await render(
      <GoogleSettingsSection
        state="ready"
        account={fx.connected()}
        endpoints={fx.unchecked()}
        checking
        onCheckEndpoints={onCheckEndpoints}
      >
        <GooglePolicyControls {...policyProps()} />
      </GoogleSettingsSection>,
    );
    expect($("[data-google-endpoint-state]").textContent, "SECTION_JUST_ENABLED_UNCHECKED").toBe(
      "Not checked yet",
    );
    const checking = named("Checking…");
    expect(checking.getAttribute("aria-disabled"), "SECTION_JUST_ENABLED_CHECK_HELD").toBe("true");
    await click(checking);
    expect(calls(onCheckEndpoints), "SECTION_JUST_ENABLED_ASKS_NOTHING").toHaveLength(0);
    expect(
      [
        $$("[data-google-policy-off]").length,
        radios(group("read")).some((radio) => radio.getAttribute("aria-disabled") === "true"),
      ],
      "SECTION_JUST_ENABLED_LIVE",
    ).toEqual([0, false]);
  });

  test("the section composes the remembered approvals list unchanged: its Revoke reaches the container", async () => {
    const onRevoke = hostRequest<[string]>();
    await render(
      <GoogleSettingsSection state="ready" account={fx.connected()} endpoints={fx.answering()}>
        <GoogleApprovalList
          state="ready"
          accounts={[
            {
              address: fx.ODYSSEUS,
              approvals: [{ id: "appr-archive", action: { kind: "archive" }, since: fx.SAT_11 }],
            },
          ]}
          onRevoke={onRevoke}
        />
      </GoogleSettingsSection>,
    );
    await click(named(`Revoke Archive for ${fx.ODYSSEUS}`));
    expect(calls(onRevoke), "SECTION_COMPOSES_APPROVALS").toEqual([["appr-archive"]]);
  });
});

/* ── Remembered approvals: Revoke ───────────────────────────────────────── */

describe("GoogleApprovalList: one revoke at a time", () => {
  const accounts = () => [
    {
      address: fx.ODYSSEUS,
      approvals: [
        { id: "appr-archive", action: { kind: "archive" as const }, since: fx.SAT_11 },
        { id: "appr-drafts", action: { kind: "drafts" as const }, since: fx.FRI_10 },
      ],
    },
  ];
  const ARCHIVE = `Revoke Archive for ${fx.ODYSSEUS}`;
  const DRAFTS = `Revoke Save drafts for ${fx.ODYSSEUS}`;

  test("a click and then Enter revoke once; every Revoke holds until that request settles, whatever the props do, and a refusal re-arms them", async () => {
    const onRevoke = hostRequest<[string]>();
    await render(<GoogleApprovalList state="ready" accounts={accounts()} onRevoke={onRevoke} />);
    await click(named(ARCHIVE));
    await key(named(ARCHIVE), "Enter");
    expect(calls(onRevoke), "APPROVALS_REVOKE_ONCE").toEqual([["appr-archive"]]);
    await click(named(DRAFTS));
    await key(named(DRAFTS), " ");
    expect(calls(onRevoke), "APPROVALS_ONE_REVOKE_AT_A_TIME").toEqual([["appr-archive"]]);
    expect(
      [ARCHIVE, DRAFTS].map((name) => named(name).getAttribute("aria-disabled")),
      "APPROVALS_HELD_IS_UNAVAILABLE",
    ).toEqual(["true", "true"]);
    expect(
      [ARCHIVE, DRAFTS].map((name) => named(name).textContent?.includes("Revoking…")),
      "APPROVALS_HELD_SHOWS_REVOKING",
    ).toEqual([true, false]);
    // An error drawn meanwhile is not the request settling.
    await render(
      <GoogleApprovalList
        state="ready"
        accounts={accounts()}
        error="Couldn't revoke Archive."
        onRevoke={onRevoke}
      />,
    );
    await key(named(ARCHIVE), "Enter");
    expect(calls(onRevoke), "APPROVALS_PROPS_RELEASE_NOTHING").toHaveLength(1);
    await onRevoke.settle("refused");
    expect(
      [ARCHIVE, DRAFTS].map((name) => named(name).getAttribute("aria-disabled")),
      "APPROVALS_REFUSAL_RELEASES",
    ).toEqual([null, null]);
    await key(named(ARCHIVE), "Enter");
    expect(calls(onRevoke), "APPROVALS_REVOKE_REARMS").toEqual([
      ["appr-archive"],
      ["appr-archive"],
    ]);
  });

  test("while the host says a revoke runs, every Revoke holds, a remounted list included", async () => {
    const onRevoke = hostRequest<[string]>();
    await render(
      <GoogleApprovalList key="first" state="ready" accounts={accounts()} onRevoke={onRevoke} />,
    );
    await click(named(ARCHIVE));
    await render(
      <GoogleApprovalList
        key="second"
        state="ready"
        accounts={accounts()}
        busy="appr-archive"
        onRevoke={onRevoke}
      />,
    );
    await click(named(DRAFTS));
    expect(calls(onRevoke), "APPROVALS_BUSY_HOLDS_EVERY_REVOKE").toEqual([["appr-archive"]]);
    expect(
      [ARCHIVE, DRAFTS].map((name) => named(name).getAttribute("aria-disabled")),
      "APPROVALS_BUSY_IS_UNAVAILABLE",
    ).toEqual(["true", "true"]);
  });
});
