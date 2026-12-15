import preview from "#.storybook/preview";
import { expect, fn, userEvent, within } from "storybook/test";

import * as fx from "../../fixtures/google-settings.js";
import { GoogleTrainingConfirmations } from "../../src/index.js";
import { column, desktop, narrow } from "./_google.js";
import {
  announces,
  blurActive,
  callsOf,
  drawn,
  holdsTogether,
  unanswered,
} from "./_google-settings.js";

/**
 * Settings › Google: the "does not train on your data" confirmations (#4218,
 * #5127). Each with its recipient, how it receives the data, the Google
 * account, the date it was given, and Withdraw; and the on-screen
 * confirmation a voice provider can only get here. No story's host answers a
 * request, so once a story withdraws or confirms, every Withdraw and Confirm
 * holds, busy, as it does while a real host's request runs. Every story is
 * drawn at the 680px desktop column and, as `…Narrow`, at 320px.
 */
const meta = preview.meta({
  title: "Google/Settings/Training confirmations",
  component: GoogleTrainingConfirmations,
  decorators: [column],
  args: {
    state: "ready" as const,
    confirmations: fx.confirmations(),
    busy: null,
    error: null,
    onWithdraw: unanswered(),
  },
});

/**
 * The text before each line break inside `el`, measured where the browser laid
 * it out: one entry per break, each the text so far.
 */
function textBeforeBreaks(el: HTMLElement): string[] {
  const out: string[] = [];
  let so = "",
    top: number | null = null;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent ?? "";
    for (let i = 0; i < text.length; i++) {
      const range = document.createRange();
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const at = range.getBoundingClientRect().top;
      if (top !== null && at > top + 1) out.push(so);
      top = at;
      so += text[i];
    }
  }
  return out;
}

const WITHDRAW = {
  claude: `Withdraw the confirmation for Anthropic (Claude · subscription) and ${fx.ODYSSEUS}`,
  openai: `Withdraw the confirmation for OpenAI (Pi · API key) and ${fx.ODYSSEUS}`,
  gateway: `Withdraw the confirmation for inference-gateway.harbour-of-phorcys.ithaca.example:8443 (Pi) and ${fx.ODYSSEUS}`,
  gemini: `Withdraw the confirmation for Gemini Live (Voice) and ${fx.ODYSSEUS}`,
};

/** Three model providers: a subscription, an API key and a gateway Brain names by its host. Withdraw holds the list until it settles. */
export const Confirmed = meta.story({
  ...desktop,
  play: async (context) => {
    await holdsTogether(context, { controls: 3 });
    const canvas = within(drawn(context.canvasElement));
    await expect(canvas.getByRole("heading", { name: "Doesn't train on your data" })).toBeTruthy();
    await expect(canvas.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      WITHDRAW.claude,
      WITHDRAW.openai,
      WITHDRAW.gateway,
    ]);
    await expect(canvas.getByRole("button", { name: WITHDRAW.claude })).toHaveAccessibleDescription(
      "Confirmed Wednesday 8 July 2026 at 19:22",
    );
    await expect(canvas.getAllByRole("listitem")).toHaveLength(3);
    const before = callsOf(context.args.onWithdraw).length;
    await userEvent.click(canvas.getByRole("button", { name: WITHDRAW.openai }));
    await expect(callsOf(context.args.onWithdraw).length).toBe(before + 1);
    await expect(callsOf(context.args.onWithdraw).at(-1), "exactly that confirmation's id").toEqual(
      ["conf-pi-openai"],
    );
    // Held while the withdrawal runs: the list busy, every Withdraw unavailable, the pressed one Withdrawing…, announced once.
    await announces(drawn(context.canvasElement), "Withdrawing…");
    await expect(canvas.getByRole("button", { name: WITHDRAW.openai }).textContent).toBe(
      "Withdrawing…",
    );
    for (const name of [WITHDRAW.claude, WITHDRAW.openai, WITHDRAW.gateway])
      await expect(canvas.getByRole("button", { name })).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(canvas.getByRole("button", { name: WITHDRAW.claude }));
    await expect(callsOf(context.args.onWithdraw).length, "one withdrawal at a time").toBe(
      before + 1,
    );
    blurActive();
  },
});
export const ConfirmedNarrow = Confirmed.extend({ ...narrow });

/** The host says a withdrawal is on its way: Withdrawing…, still focusable, and no Withdraw sends anything meanwhile. */
export const Withdrawing = meta.story({
  ...desktop,
  args: { busy: "conf-claude" },
  play: async (context) => {
    await holdsTogether(context, { controls: 3 });
    const canvas = within(drawn(context.canvasElement));
    const busy = canvas.getByRole("button", { name: WITHDRAW.claude });
    await expect(busy.textContent).toContain("Withdrawing…");
    await expect(busy).toHaveAttribute("aria-disabled", "true");
    await expect(
      canvas.getByRole("button", { name: WITHDRAW.openai }),
      "one withdrawal at a time",
    ).toHaveAttribute("aria-disabled", "true");
    await announces(drawn(context.canvasElement), "Withdrawing…");
    const before = callsOf(context.args.onWithdraw).length;
    await userEvent.click(busy);
    await userEvent.click(canvas.getByRole("button", { name: WITHDRAW.openai }));
    await expect(callsOf(context.args.onWithdraw).length).toBe(before);
    blurActive();
  },
});
export const WithdrawingNarrow = Withdrawing.extend({ ...narrow });

/** A voice provider is confirmed and one is not: the unconfirmed one is offered for the policy's account. */
export const Voice = meta.story({
  ...desktop,
  args: {
    confirmations: [fx.claudeSubscription, fx.geminiLive],
    voice: { account: fx.ODYSSEUS, providers: fx.VOICE_PROVIDERS },
    onGiveVoice: unanswered(),
  },
  play: async (context) => {
    await holdsTogether(context, { controls: 3 });
    const root = drawn(context.canvasElement);
    const canvas = within(root);
    await expect(canvas.getByRole("button", { name: WITHDRAW.gemini })).toBeTruthy();
    await expect(
      [...root.querySelectorAll("[data-google-voice-provider]")].map((row) =>
        row.getAttribute("data-google-voice-provider"),
      ),
    ).toEqual(["gpt-live"]);
    await expect(canvas.getByRole("list", { name: "Voice" })).toBeTruthy();
    await expect(
      canvas.getByRole("button", { name: `Confirm GPT-Live for ${fx.ODYSSEUS}…` }),
    ).toBeTruthy();
  },
});
export const VoiceNarrow = Voice.extend({ ...narrow });

/** Confirm… opens the warning's words in place and gives nothing; Confirm gives exactly that provider and account, once, and reads Confirming… until it settles; Cancel returns focus. */
export const VoiceQuestion = meta.story({
  ...desktop,
  args: {
    confirmations: [fx.claudeSubscription],
    voice: { account: fx.ODYSSEUS, providers: fx.VOICE_PROVIDERS },
    onGiveVoice: unanswered(),
  },
  play: async (context) => {
    const root = drawn(context.canvasElement);
    const canvas = within(root);
    const before = callsOf(context.args.onGiveVoice).length;
    await userEvent.click(
      canvas.getByRole("button", { name: `Confirm GPT-Live for ${fx.ODYSSEUS}…` }),
    );
    await expect(
      callsOf(context.args.onGiveVoice).length,
      "opening the question gives nothing",
    ).toBe(before);
    const question = canvas.getByRole("heading", { name: "Send your Google results to GPT-Live?" });
    await expect(document.activeElement, "focus moves to the question").toBe(question);
    await expect(
      canvas.getByRole("group", { name: "Send your Google results to GPT-Live?" }).textContent,
    ).toContain("Brain can't check that setting for you.");
    await userEvent.click(canvas.getByRole("button", { name: "Cancel" }));
    await expect(callsOf(context.args.onGiveVoice).length, "Cancel gives nothing").toBe(before);
    await expect(document.activeElement, "focus returns to Confirm…").toBe(
      canvas.getByRole("button", { name: `Confirm GPT-Live for ${fx.ODYSSEUS}…` }),
    );
    await userEvent.click(
      canvas.getByRole("button", { name: `Confirm Gemini Live for ${fx.ODYSSEUS}…` }),
    );
    const confirm = canvas.getByRole("button", {
      name: "Confirm: Gemini Live does not train on my data",
    });
    await userEvent.click(confirm);
    await expect(callsOf(context.args.onGiveVoice).at(-1)).toEqual([
      { provider: "gemini-live", account: fx.ODYSSEUS },
    ]);
    const given = callsOf(context.args.onGiveVoice).length;
    await expect(confirm.textContent, "held while it runs").toBe("Confirming…");
    await expect(confirm).toHaveAttribute("aria-disabled", "true");
    await announces(root, "Confirming…");
    await userEvent.click(confirm);
    await expect(
      callsOf(context.args.onGiveVoice).length,
      "a second press before the request settles gives nothing",
    ).toBe(given);
    // Claude's Withdraw, the open question's Confirm and Cancel, and GPT-Live's Confirm….
    await holdsTogether(context, { controls: 4 });
    blurActive();
  },
});
export const VoiceQuestionNarrow = VoiceQuestion.extend({ ...narrow });

/**
 * A long Odysseus address (#5599 item 43): the voice explainer and the open
 * question's Google account break only after a separator, never inside a
 * part, and each still reads as the address.
 */
export const VoiceLongAccount = meta.story({
  ...desktop,
  args: {
    confirmations: [],
    voice: { account: fx.ODYSSEUS_LONG, providers: fx.VOICE_PROVIDERS },
    onGiveVoice: unanswered(),
  },
  play: async (context) => {
    const root = drawn(context.canvasElement);
    const canvas = within(root);
    await userEvent.click(
      canvas.getByRole("button", { name: `Confirm GPT-Live for ${fx.ODYSSEUS_LONG}…` }),
    );
    // GPT-Live's Confirm and Cancel, and Gemini Live's Confirm….
    await holdsTogether(context, { controls: 3 });
    const accounts = [...root.querySelectorAll<HTMLElement>("[data-google-voice-account]")];
    await expect(
      accounts.map((el) => el.textContent),
      "the explainer and the question each name the account as itself",
    ).toEqual([fx.ODYSSEUS_LONG, fx.ODYSSEUS_LONG]);
    await expect(
      accounts.flatMap((el) => textBeforeBreaks(el)).filter((before) => !/[.@:/]$/u.test(before)),
      "every account breaks only after a separator",
    ).toEqual([]);
    if (context.parameters.googleWidth === 320)
      await expect(
        accounts.map((el) => textBeforeBreaks(el).length > 0),
        "at 320px both accounts do wrap, so the check above measured a break",
      ).toEqual([true, true]);
    blurActive();
  },
});
export const VoiceLongAccountNarrow = VoiceLongAccount.extend({ ...narrow });

/**
 * A confirmation for an account the policy no longer names (#5599 item 20):
 * listed until it is withdrawn or that account is disconnected, marked with
 * its account, and still withdrawable.
 */
export const OtherAccount = meta.story({
  ...desktop,
  args: {
    confirmations: [fx.claudeSubscription, fx.claudeForPenelope],
    policyAccount: fx.ODYSSEUS,
  },
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    const root = drawn(context.canvasElement);
    const canvas = within(root);
    await expect(
      [...root.querySelectorAll("[data-google-training-other-account]")].map(
        (marker) => marker.textContent,
      ),
      "only the other account's row is marked, naming that account",
    ).toEqual([`For ${fx.PENELOPE}, not the account your policy names`]);
    const withdraw = canvas.getByRole("button", {
      name: `Withdraw the confirmation for Anthropic (Claude · subscription) and ${fx.PENELOPE}`,
    });
    await expect(withdraw).toHaveAccessibleDescription(
      `Confirmed Monday 6 July 2026 at 07:30 For ${fx.PENELOPE}, not the account your policy names`,
    );
    const before = callsOf(context.args.onWithdraw).length;
    await userEvent.click(withdraw);
    await expect(callsOf(context.args.onWithdraw).at(-1), "its Withdraw stays").toEqual([
      "conf-claude-penelope",
    ]);
    await expect(callsOf(context.args.onWithdraw).length).toBe(before + 1);
    // Withdrawing… is wider than Withdraw: each address still breaks only after a separator (#5599 item 38).
    await expect(withdraw.textContent).toBe("Withdrawing…");
    const breaks = [
      ...root.querySelectorAll<HTMLElement>(
        "[data-google-training-origin], [data-google-training-row] [data-google-address]",
      ),
    ].flatMap((el) => textBeforeBreaks(el));
    await expect(
      breaks.filter((before) => !/[.@:/]$/u.test(before)),
      "every address breaks only after a separator",
    ).toEqual([]);
    if (context.parameters.googleWidth === 320)
      await expect(
        textBeforeBreaks(
          root.querySelector<HTMLElement>(
            "[data-google-target='conf-claude-penelope'] [data-google-training-origin]",
          )!,
        ).length,
        "at 320px the withdrawing row's address does wrap, so the check above measured a break",
      ).toBeGreaterThan(0);
    blurActive();
  },
});
export const OtherAccountNarrow = OtherAccount.extend({ ...narrow });

/** None yet: the first warning card is where a model provider is confirmed. */
export const Empty = meta.story({
  ...desktop,
  args: { confirmations: [] },
  play: async (context) => {
    await holdsTogether(context, { controls: 0 });
    await expect(drawn(context.canvasElement).textContent).toContain(
      "None yet. Brain asks the first time a Google result would reach a model provider.",
    );
  },
});
export const EmptyNarrow = Empty.extend({ ...narrow });

/** The list didn't load: it says so, claims nothing, and offers Try again. */
export const Failed = meta.story({
  ...desktop,
  args: { state: "failed" as const, onRetry: fn() },
  play: async (context) => {
    await holdsTogether(context, { controls: 1 });
    const root = drawn(context.canvasElement);
    await expect(root.querySelector("[data-google-status]")!.textContent).toBe(
      "Couldn't load your confirmations.Brain still checks them before every Google result.",
    );
    await announces(root, null);
    await expect(root.textContent).not.toContain("None yet");
  },
});
export const FailedNarrow = Failed.extend({ ...narrow });

/** A withdrawal failed: the rows stay, and a red banner says why. */
export const WithdrawError = meta.story({
  ...desktop,
  args: {
    error: "Couldn't withdraw OpenAI. Brain didn't answer, so the confirmation may still apply.",
  },
  play: async (context) => {
    await holdsTogether(context, { controls: 3 });
    await expect(within(drawn(context.canvasElement)).getByRole("alert").textContent).toContain(
      "Couldn't withdraw OpenAI.",
    );
  },
});
export const WithdrawErrorNarrow = WithdrawError.extend({ ...narrow });
