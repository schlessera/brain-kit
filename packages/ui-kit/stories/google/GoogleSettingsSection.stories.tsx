import preview from "#.storybook/preview";
import { expect, fn, userEvent, within } from "storybook/test";

import * as fx from "../../fixtures/google-settings.js";
import {
  GoogleApprovalList,
  GoogleDisconnectFlow,
  GooglePolicyControls,
  GoogleSettingsSection,
  GoogleTrainingConfirmations,
} from "../../src/index.js";
import { column, desktop, narrow, oneAccount } from "./_google.js";
import {
  blurActive,
  callsOf,
  controlNames,
  drawn,
  holdsTogether,
  unanswered,
} from "./_google-settings.js";

/**
 * Settings › Google (#4218): the account and what its grant allows, Google's
 * MCP endpoints, the restricted state after a revocation, and the section
 * assembled with the policy controls, the remembered approvals (#4212's list,
 * unchanged) and the training confirmations. Every story is drawn at the
 * 680px desktop column and, as `…Narrow`, at 320px.
 */
const meta = preview.meta({
  title: "Google/Settings/Section",
  component: GoogleSettingsSection,
  decorators: [column],
  args: {
    state: "ready" as const,
    account: fx.connected(),
    endpoints: fx.answering(),
    onCheckEndpoints: fn(),
    onOpenDisconnect: fn(),
  },
});

const section = (canvasElement: HTMLElement) => within(drawn(canvasElement));

/** The whole section: account, endpoints, policy, remembered approvals and confirmations. */
export const Assembled = meta.story({
  ...desktop,
  args: {
    children: (
      <>
        <GooglePolicyControls
          policy={fx.policy()}
          checkSendTo={fx.checkSendTo}
          checkHiddenLabel={fx.checkHiddenLabel}
          onPropose={unanswered()}
        />
        <GoogleApprovalList state="ready" accounts={oneAccount()} onRevoke={fn(async () => {})} />
        <GoogleTrainingConfirmations
          state="ready"
          confirmations={fx.confirmations()}
          onWithdraw={unanswered()}
          voice={{ account: fx.ODYSSEUS, providers: fx.VOICE_PROVIDERS }}
          onGiveVoice={unanswered()}
        />
      </>
    ),
  },
  play: async (context) => {
    await holdsTogether(context, { controls: 27 });
    const canvas = section(context.canvasElement);
    // The section is the drawn root itself, so it is found from the canvas: `within` searches only below its node.
    await expect(within(context.canvasElement).getByRole("region", { name: "Google" })).toBe(
      drawn(context.canvasElement),
    );
    // The outline a screen reader walks: the section, then each part one level down.
    await expect(
      canvas
        .getAllByRole("heading")
        .map((h) => `${h.getAttribute("aria-level") ?? h.tagName.slice(1)} ${h.textContent}`)
        .slice(0, 5),
    ).toEqual([
      "2 Google",
      "3 Google's MCP endpoints",
      "3 What Brain may do in Google Workspace",
      "3 Remembered Gmail approvals",
      "3 Doesn't train on your data",
    ]);
    await expect(canvas.getByRole("button", { name: `Disconnect ${fx.ODYSSEUS}…` })).toBeTruthy();
  },
});
export const AssembledNarrow = Assembled.extend({ ...narrow });

/** Connected, able to change mail as the policy allows; the endpoint answers. */
export const Connected = meta.story({
  ...desktop,
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    const root = drawn(context.canvasElement);
    await expect(root.querySelector("[data-google-account-email]")!.textContent).toBe(fx.ODYSSEUS);
    await expect(root.querySelector("[data-google-account-connected]")!.textContent).toBe(
      "Connected Mon 6 Jul",
    );
    await expect(
      [...root.querySelectorAll("[data-google-scope]")].map((li) =>
        li.getAttribute("data-google-scope"),
      ),
    ).toEqual(["granted", "granted", "granted", "granted"]);
    await expect(
      root.querySelector("[data-google-write]")!.textContent,
      "the line names the grant, not what is allowed",
    ).toBe(
      "Gmail write permission granted. Brain uses it only for the changes your policy allows.",
    );
    await expect(root.querySelector("[data-google-endpoint-state]")!.textContent).toBe(
      "Answering · checked 18:02",
    );
    const before = callsOf(context.args.onOpenDisconnect).length;
    await userEvent.click(
      section(context.canvasElement).getByRole("button", { name: `Disconnect ${fx.ODYSSEUS}…` }),
    );
    await expect(
      callsOf(context.args.onOpenDisconnect).length,
      "Disconnect… only opens the flow",
    ).toBe(before + 1);
    blurActive();
  },
});
export const ConnectedNarrow = Connected.extend({ ...narrow });

/** Read-only grant under a policy that allows changes: the missing scope and the command to fix it. */
export const ReadOnlyGrant = meta.story({
  ...desktop,
  args: { account: fx.readOnly() },
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    const root = drawn(context.canvasElement);
    await expect(
      root.querySelector("[data-google-scope='missing'] [data-google-scope-status]")!.textContent,
    ).toBe("Not granted · your policy needs it");
    await expect(root.querySelector("[data-google-write='read_only']")!.textContent).toContain(
      "brain google connect --write",
    );
  },
});
export const ReadOnlyGrantNarrow = ReadOnlyGrant.extend({ ...narrow });

/** A write grant the policy doesn't use: granted beyond what the policy needs. */
export const BroaderGrant = meta.story({
  ...desktop,
  args: { account: fx.broader() },
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    const root = drawn(context.canvasElement);
    await expect(
      root.querySelector("[data-google-scope='broader'] [data-google-scope-status]")!.textContent,
    ).toBe("Granted · your policy doesn't use it");
    await expect(root.querySelector("[data-google-write]")!.textContent).toBe(
      "Gmail write permission granted. Your policy allows no changes, so Brain doesn't use it.",
    );
  },
});
export const BroaderGrantNarrow = BroaderGrant.extend({ ...narrow });

/**
 * Google revoked access: the cause and date, no Google call runs, and the
 * section offers only the purge. Its one control opens the purge; the
 * endpoints can't be checked, and the rest of the section (here, the policy
 * controls the host passed) is not drawn.
 */
export const Restricted = meta.story({
  ...desktop,
  args: {
    account: fx.restricted(),
    children: (
      <GooglePolicyControls
        policy={fx.policy()}
        checkSendTo={fx.checkSendTo}
        checkHiddenLabel={fx.checkHiddenLabel}
        onPropose={unanswered()}
      />
    ),
  },
  play: async (context) => {
    await holdsTogether(context, { controls: 1 });
    await expect(
      controlNames(drawn(context.canvasElement)),
      "the purge is the one control: no Check again, no children",
    ).toEqual(["Purge and disconnect…"]);
    const canvas = section(context.canvasElement);
    await expect(canvas.getByText("Restricted")).toBeTruthy();
    const note = canvas.getByRole("note", { name: "Access revoked" });
    await expect(note.textContent).toContain("Google revoked Brain's access on Sat 11 Jul");
    await expect(note.textContent).toContain(
      "Google refused to renew Brain's access: it was revoked at Google.",
    );
    await expect(note.textContent).toContain("No Google call runs for this account.");
    await expect(
      canvas.queryByRole("button", { name: `Disconnect ${fx.ODYSSEUS}…` }),
      "the purge is the only way out offered",
    ).toBeNull();
    await expect(
      drawn(context.canvasElement).querySelector("[data-google-write], [data-google-scopes]"),
      "a revoked grant's permissions are not claimed",
    ).toBeNull();
    const before = callsOf(context.args.onOpenDisconnect).length;
    await userEvent.click(canvas.getByRole("button", { name: "Purge and disconnect…" }));
    await expect(
      callsOf(context.args.onOpenDisconnect).length,
      "it opens the flow, where the purge is confirmed",
    ).toBe(before + 1);
    blurActive();
  },
});
export const RestrictedNarrow = Restricted.extend({ ...narrow });

/** The kept record can't be read, and this restriction lives only in memory. Still only the purge. */
export const RestrictedUnreadable = meta.story({
  ...desktop,
  args: { account: fx.restrictedUnreadable() },
  play: async (context) => {
    await holdsTogether(context, { controls: 1 });
    const root = drawn(context.canvasElement);
    await expect(controlNames(root), "the purge is the one control").toEqual([
      "Purge and disconnect…",
    ]);
    await expect(root.querySelector("[data-google-restricted-cause]")!.textContent).toBe(
      "Brain kept a record that Google revoked its access, and can't read that record now.",
    );
    await expect(root.querySelector("[data-google-restricted-unkept]")).not.toBeNull();
  },
});
export const RestrictedUnreadableNarrow = RestrictedUnreadable.extend({ ...narrow });

/**
 * Restricted, with what takes consent back in the section's other slot, as
 * Settings draws it while no disconnect flow is open (#4218 review F6; #5599
 * item 34): the remembered approvals, each revocable, and the training
 * confirmations, each withdrawable. Neither sends Google anything, and
 * nothing here extends consent: no voice provider is offered.
 */
export const RestrictedTakesConsentBack = meta.story({
  ...desktop,
  args: {
    account: fx.restricted(),
    disconnect: (
      <>
        <GoogleApprovalList state="ready" accounts={oneAccount()} onRevoke={unanswered()} />
        <GoogleTrainingConfirmations
          state="ready"
          confirmations={[fx.claudeSubscription]}
          onWithdraw={unanswered()}
          policyAccount={fx.ODYSSEUS}
        />
      </>
    ),
  },
  play: async (context) => {
    // The purge, three remembered approvals and one Withdraw.
    await holdsTogether(context, { controls: 5 });
    const root = drawn(context.canvasElement);
    const names = controlNames(root);
    await expect(names[0], "the purge comes first").toBe("Purge and disconnect…");
    await expect(
      names.filter((name) => name.startsWith("Withdraw ")),
      "each confirmation keeps its Withdraw",
    ).toEqual([
      `Withdraw the confirmation for Anthropic (Claude · subscription) and ${fx.ODYSSEUS}`,
    ]);
    await expect(
      names.filter((name) => !/^(Purge and disconnect…|Revoke |Withdraw )/u.test(name)),
      "nothing else: no Check again, no policy, no voice confirmation",
    ).toEqual([]);
    await expect(
      within(root).getByRole("note", { name: "Access revoked" }).textContent,
      "still honest about the restriction",
    ).toContain("No Google call runs for this account.");
  },
});
export const RestrictedTakesConsentBackNarrow = RestrictedTakesConsentBack.extend({ ...narrow });

/** Restricted, with the purge open in the section's place: the open flow is the one thing drawn after the account. */
export const PurgeOpen = meta.story({
  ...desktop,
  args: {
    account: fx.restricted(),
    disconnect: (
      <GoogleDisconnectFlow
        state="preview"
        preview={fx.revokedPreview()}
        onConfirm={unanswered()}
        onCancel={fn()}
      />
    ),
  },
  play: async (context) => {
    // The purge, and the flow's three Keep switches, Continue and Cancel.
    await holdsTogether(context, { controls: 6 });
    const canvas = section(context.canvasElement);
    await expect(
      canvas.getByRole("heading", { name: `Purge ${fx.ODYSSEUS}'s Google data?` }),
    ).toBeTruthy();
    await expect(
      canvas.queryByRole("button", { name: "Check again" }),
      "no endpoint check while restricted",
    ).toBeNull();
  },
});
export const PurgeOpenNarrow = PurgeOpen.extend({ ...narrow });

/** Unavailable for another reason: the host's own detail and its reason code. */
export const Unavailable = meta.story({
  ...desktop,
  args: { account: fx.unavailable(), endpoints: fx.unchecked() },
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    const root = drawn(context.canvasElement);
    await expect(
      root.querySelector("[data-google-unavailable='token_key_mismatch']")!.textContent,
    ).toContain("BRAIN_UI_GOOGLE_TOKEN_KEY");
    await expect(root.querySelector("[data-google-endpoint-state]")!.textContent).toBe(
      "Not checked yet",
    );
  },
});
export const UnavailableNarrow = Unavailable.extend({ ...narrow });

/**
 * A disconnect kept on this host (#5571; #5599 item 36), as Settings reads it
 * after a restart: it began on Saturday and didn't finish, because Google
 * didn't take the revocation, so the host names the manual step. Disconnect…
 * finishes it. The chip says Disconnected, not Unavailable: it describes this
 * host, and the record under it says the disconnect didn't finish (#5599
 * item 44).
 */
export const DisconnectUnfinished = meta.story({
  ...desktop,
  args: {
    account: fx.disconnectUnfinished(),
    endpoints: fx.unchecked(),
    onCheckEndpoints: undefined,
  },
  play: async (context) => {
    await holdsTogether(context, { controls: 1 });
    const root = drawn(context.canvasElement);
    await expect(
      section(context.canvasElement).getByText("Disconnected"),
      "the chip names the owner's disconnect",
    ).toBeTruthy();
    await expect(root.textContent, "no Unavailable is drawn").not.toContain("Unavailable");
    await expect(
      root.querySelector("[data-google-unavailable='disconnected']"),
      "the host's own detail and reason stay",
    ).not.toBeNull();
    const record = root.querySelector<HTMLElement>("[data-google-disconnect-record]");
    await expect(record, "the kept disconnect is drawn").not.toBeNull();
    await expect(record).toHaveAttribute("data-google-disconnect-record", "started");
    await expect(
      [...record!.querySelectorAll("p")].map((p) => p.textContent),
      "its phase, its date and the step that did not finish",
    ).toEqual([
      "A disconnect began on Sat 11 Jul and didn't finish.",
      "Brain couldn't revoke its access at Google, so Google may still allow it.",
      fx.MANUAL_STEP,
      "Disconnect again to finish it.",
    ]);
    await expect(record!.querySelector("time")).toHaveAttribute("title", fx.SAT_11.full);
    const before = callsOf(context.args.onOpenDisconnect).length;
    await userEvent.click(within(root).getByRole("button", { name: `Disconnect ${fx.ODYSSEUS}…` }));
    await expect(
      callsOf(context.args.onOpenDisconnect).length,
      "Disconnect… is how it is finished",
    ).toBe(before + 1);
    blurActive();
  },
});
export const DisconnectUnfinishedNarrow = DisconnectUnfinished.extend({ ...narrow });

/** No account is connected: how to connect one, and no endpoint in use. */
export const NotConnected = meta.story({
  ...desktop,
  args: { account: fx.notConnected(), endpoints: [], onOpenDisconnect: undefined },
  play: async (context) => {
    await holdsTogether(context, { controls: 0 });
    const canvas = section(context.canvasElement);
    await expect(canvas.getByText("Not connected")).toBeTruthy();
    await expect(
      drawn(context.canvasElement).querySelector("[data-google-account-card='none']")!.textContent,
    ).toContain("brain google connect");
  },
});
export const NotConnectedNarrow = NotConnected.extend({ ...narrow });

/** A remote first connect has saved an attempt but has no token yet (#6031). */
export const PendingConnect = meta.story({
  ...desktop,
  args: { account: fx.notConnected(), endpoints: [] },
  play: async (context) => {
    await holdsTogether(context, { controls: 1 });
    const canvas = section(context.canvasElement);
    await expect(canvas.getByText("Disconnect to cancel the pending connection.")).toBeTruthy();
    const before = callsOf(context.args.onOpenDisconnect).length;
    await userEvent.click(canvas.getByRole("button", { name: "Disconnect Google…" }));
    await expect(callsOf(context.args.onOpenDisconnect).length).toBe(before + 1);
    blurActive();
  },
});
export const PendingConnectNarrow = PendingConnect.extend({ ...narrow });

/**
 * Google was never set up on this host (#6014): no Google home, so no token
 * and no connect. The card names the five steps in order, says once where the
 * token key lives, and links the set-up guide. The host passed Disconnect, an
 * endpoint and the policy controls; none is drawn.
 */
export const NotSetUp = meta.story({
  ...desktop,
  args: {
    account: fx.notSetUp(),
    endpoints: fx.unchecked(),
    setupGuide: fx.SETUP_GUIDE,
    children: (
      <GooglePolicyControls
        policy={fx.defaultPolicy()}
        checkSendTo={fx.checkSendTo}
        checkHiddenLabel={fx.checkHiddenLabel}
        onPropose={unanswered()}
      />
    ),
  },
  play: async (context) => {
    await holdsTogether(context, { controls: 1 });
    const root = drawn(context.canvasElement);
    await expect(controlNames(root), "NOT_SET_UP_ONLY_THE_GUIDE").toEqual([
      "Google set-up guide, opens in a new tab",
    ]);
    await expect(section(context.canvasElement).getByText("Not set up")).toBeTruthy();
    await expect(
      [...root.querySelectorAll("[data-google-setup-steps] > li")].map((li) => li.textContent),
      "NOT_SET_UP_STEPS_IN_ORDER",
    ).toEqual([
      "Set BRAIN_UI_GOOGLE_HOME and BRAIN_UI_GOOGLE_TOKEN_KEY in the server's environment.",
      "Create that home before the server starts: a directory of its own, mode 0700, owned by the user the server runs as.",
      "Restart the server.",
      "Connect your account from the host's shell: brain google connect <address>.",
      "Return here, choose Turn Gmail on and review the policy change.",
    ]);
    await expect(root.querySelector("[data-google-setup-guide]")).toHaveAttribute(
      "href",
      fx.SETUP_GUIDE,
    );
    await expect(
      root.querySelector(
        "[data-google-account-email], [data-google-scopes], [data-google-endpoints], [data-google-policy]",
      ),
      "NOT_SET_UP_NOTHING_ELSE",
    ).toBeNull();
  },
});
export const NotSetUpNarrow = NotSetUp.extend({ ...narrow });

/**
 * Connected, under a policy with no `google` block (#6014): the account card
 * stays, says Google is off and how to turn it on, and each scope says only
 * that it was granted. The policy controls stay where they are, held, with
 * the reason above them.
 */
export const OffInPolicy = meta.story({
  ...desktop,
  args: {
    account: fx.connectedOff(),
    enabled: false,
    endpoints: [],
    children: (
      <GooglePolicyControls
        policy={fx.defaultPolicy()}
        editable={false}
        enabled={false}
        readOnlyReason={fx.POLICY_OFF_REASON}
        checkSendTo={fx.checkSendTo}
        checkHiddenLabel={fx.checkHiddenLabel}
        onPropose={unanswered()}
      />
    ),
  },
  play: async (context) => {
    // Disconnect, Turn Gmail on, seven mode segments, the per-operation toggle, two fields and two Adds.
    await holdsTogether(context, { controls: 14 });
    const root = drawn(context.canvasElement);
    await expect(root.querySelector("[data-google-account-connected]")!.textContent).toBe(
      "Connected Mon 6 Jul",
    );
    await expect(root.querySelector("[data-google-account-email]")!.textContent).toBe(fx.ODYSSEUS);
    await expect(
      section(context.canvasElement).getByRole("button", { name: "Turn Gmail on" }),
    ).toBeTruthy();
    const off = root.querySelector<HTMLElement>("[data-google-policy-off]");
    await expect(off, "OFF_SAYS_SO").not.toBeNull();
    await expect(off!.textContent).toContain("Google is off in your policy.");
    await expect(off!.textContent, "OFF_NAMES_THE_HOSTED_ROUTE").toContain(
      "sync the brain, and approve the incoming policy change.",
    );
    await expect(root.textContent, "OFF_NO_ALLOWS_NO_CHANGES").not.toContain("allows no changes");
    await expect(root.textContent, "OFF_NO_DOESNT_USE_IT").not.toContain("doesn't use it");
    await expect(
      [...root.querySelectorAll("[data-google-scope-status]")].map((s) => s.textContent),
      "OFF_SCOPES_SAY_GRANTED",
    ).toEqual(["Granted", "Granted", "Granted", "Granted"]);
    await expect(
      root.querySelector("[data-google-policy-readonly]")!.textContent,
      "OFF_ONE_REASON_ABOVE_THE_CONTROLS",
    ).toBe(fx.POLICY_OFF_REASON);
    await expect(
      [...root.querySelectorAll("[data-google-policy] [role='radio']")].every(
        (radio) => radio.getAttribute("aria-disabled") === "true",
      ),
      "OFF_CONTROLS_HELD",
    ).toBe(true);
  },
});
export const OffInPolicyNarrow = OffInPolicy.extend({ ...narrow });

/**
 * The policy just turned Gmail on (#6014): the host started the endpoint
 * check by itself, so the endpoint is not checked yet and Check again holds
 * as Checking… until the check settles. The policy controls are live.
 */
export const JustEnabled = meta.story({
  ...desktop,
  args: {
    endpoints: fx.unchecked(),
    checking: true,
    children: (
      <GooglePolicyControls
        policy={fx.policy()}
        enabled
        checkSendTo={fx.checkSendTo}
        checkHiddenLabel={fx.checkHiddenLabel}
        onPropose={unanswered()}
      />
    ),
  },
  play: async (context) => {
    await holdsTogether(context, { controls: 15 });
    const root = drawn(context.canvasElement);
    await expect(
      section(context.canvasElement).getByRole("button", { name: "Turn Google off" }),
    ).toBeTruthy();
    await expect(root.querySelector("[data-google-endpoint-state]")!.textContent).toBe(
      "Not checked yet",
    );
    const checking = section(context.canvasElement).getByRole("button", { name: "Checking…" });
    await expect(checking, "JUST_ENABLED_CHECK_RUNS").toHaveAttribute("aria-disabled", "true");
    await expect(root.querySelector("[data-google-policy-off]"), "JUST_ENABLED_NOT_OFF").toBeNull();
    await expect(
      [...root.querySelectorAll("[data-google-policy] [role='radio']")].some(
        (radio) => radio.getAttribute("aria-disabled") === "true",
      ),
      "JUST_ENABLED_CONTROLS_LIVE",
    ).toBe(false);
  },
});
export const JustEnabledNarrow = JustEnabled.extend({ ...narrow });

/** The endpoint didn't answer, and a check is on its way: Checking…, pressed once. */
export const EndpointDown = meta.story({
  ...desktop,
  args: { endpoints: fx.notAnswering(), checking: true },
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    const canvas = section(context.canvasElement);
    await expect(
      drawn(context.canvasElement).querySelector("[data-google-endpoint-state]")!.textContent,
    ).toBe("Not answering · checked 18:02");
    const checking = canvas.getByRole("button", { name: "Checking…" });
    await expect(checking).toHaveAttribute("aria-disabled", "true");
    const before = callsOf(context.args.onCheckEndpoints).length;
    await userEvent.click(checking);
    await expect(
      callsOf(context.args.onCheckEndpoints).length,
      "a check in flight is not asked again",
    ).toBe(before);
    blurActive();
  },
});
export const EndpointDownNarrow = EndpointDown.extend({ ...narrow });

/**
 * Check again holds from the first press (#5599 item 19), before the host
 * draws its check as running: a second press asks nothing, and the control
 * reads Checking… until the request settles.
 */
export const CheckHeldFromPress = meta.story({
  ...desktop,
  args: { endpoints: fx.notAnswering(), onCheckEndpoints: unanswered() },
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    const canvas = section(context.canvasElement);
    const before = callsOf(context.args.onCheckEndpoints).length;
    const check = canvas.getByRole("button", { name: "Check again" });
    await userEvent.click(check);
    await expect(callsOf(context.args.onCheckEndpoints).length).toBe(before + 1);
    await expect(check.textContent, "held from the press").toBe("Checking…");
    await expect(check).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(check);
    await expect(
      callsOf(context.args.onCheckEndpoints).length,
      "a second press before the request settles asks nothing",
    ).toBe(before + 1);
    blurActive();
  },
});
export const CheckHeldFromPressNarrow = CheckHeldFromPress.extend({ ...narrow });

/** The endpoint refused the check's request (#4218 wiring): told apart from one that didn't answer. */
export const EndpointRefused = meta.story({
  ...desktop,
  args: { endpoints: fx.refusedEndpoint() },
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    const root = drawn(context.canvasElement);
    await expect(root.querySelector("[data-google-endpoint]")).toHaveAttribute(
      "data-google-endpoint",
      "refused",
    );
    await expect(root.querySelector("[data-google-endpoint-state]")!.textContent).toBe(
      "Refused Brain's request · checked 18:02",
    );
    await expect(
      section(context.canvasElement).getByRole("button", { name: "Check again" }),
    ).toBeTruthy();
  },
});
export const EndpointRefusedNarrow = EndpointRefused.extend({ ...narrow });

/**
 * The endpoint answered, but its catalog no longer offers two tools Brain
 * uses (#5599 item 33): it still reads Answering, and a line under its name
 * and state names the tools.
 */
export const EndpointMissingTools = meta.story({
  ...desktop,
  args: { endpoints: fx.answeringWithoutTools() },
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    const root = drawn(context.canvasElement);
    const row = root.querySelector<HTMLElement>("[data-google-endpoint]")!;
    await expect(row).toHaveAttribute("data-google-endpoint", "answering");
    const missing = row.querySelector<HTMLElement>("[data-google-endpoint-missing]");
    await expect(missing, "the line is inside its endpoint's row").not.toBeNull();
    await expect(missing!.textContent).toBe(
      "Doesn't offer 2 tools Brain uses: get_draft, send_message. The calls that need them fail.",
    );
    const state = row.querySelector("[data-google-endpoint-state]")!.getBoundingClientRect();
    const line = missing!.getBoundingClientRect();
    await expect(line.top, "under the endpoint's state, on its own line").toBeGreaterThanOrEqual(
      state.bottom - 1,
    );
    await expect(
      line.left >= row.getBoundingClientRect().left &&
        line.right <= row.getBoundingClientRect().right,
      "inside the row",
    ).toBe(true);
  },
});
export const EndpointMissingToolsNarrow = EndpointMissingTools.extend({ ...narrow });

/**
 * The endpoint answered, but it no longer offers one tool Brain uses and
 * changed another so Brain's calls no longer fit (#5604 item 39): each has
 * its own line under the endpoint's name and state, the missing one first.
 * A tool Google lists that Brain does not use is never shown.
 */
export const EndpointChangedTools = meta.story({
  ...desktop,
  args: { endpoints: fx.answeringWithChangedTools() },
  play: async (context) => {
    await holdsTogether(context, { controls: 2 });
    const root = drawn(context.canvasElement);
    const row = root.querySelector<HTMLElement>("[data-google-endpoint]")!;
    await expect(row, "ENDPOINT_CHANGED_STILL_ANSWERING").toHaveAttribute(
      "data-google-endpoint",
      "answering",
    );
    const missing = row.querySelector<HTMLElement>("[data-google-endpoint-missing]");
    const changed = row.querySelector<HTMLElement>("[data-google-endpoint-changed]");
    await expect(changed, "ENDPOINT_CHANGED_LINE_IN_ITS_ROW").not.toBeNull();
    await expect(missing!.textContent, "ENDPOINT_CHANGED_MISSING_LINE").toBe(
      "Doesn't offer a tool Brain uses: get_draft. The calls that need it fail.",
    );
    await expect(changed!.textContent, "ENDPOINT_CHANGED_LINE").toBe(
      "Changed a tool Brain uses: send_message. The calls that need it fail.",
    );
    const state = row.querySelector("[data-google-endpoint-state]")!.getBoundingClientRect();
    const first = missing!.getBoundingClientRect(),
      second = changed!.getBoundingClientRect(),
      box = row.getBoundingClientRect();
    await expect(
      first.top >= state.bottom - 1 && second.top >= first.bottom - 1,
      "ENDPOINT_CHANGED_UNDER_THE_MISSING_LINE",
    ).toBe(true);
    await expect(
      [first, second].every((line) => line.left >= box.left && line.right <= box.right),
      "ENDPOINT_CHANGED_INSIDE_THE_ROW",
    ).toBe(true);
    await expect(getComputedStyle(changed!).color, "ENDPOINT_CHANGED_INK_AS_MISSING").toBe(
      getComputedStyle(missing!).color,
    );
  },
});
export const EndpointChangedToolsNarrow = EndpointChangedTools.extend({ ...narrow });

/** Loading, and a read that failed. */
export const Loading = meta.story({
  ...desktop,
  args: { state: "loading" as const },
  play: async (context) => {
    await holdsTogether(context, { controls: 0 });
    await expect(drawn(context.canvasElement).querySelector("[aria-busy='true']")).not.toBeNull();
  },
});
export const LoadingNarrow = Loading.extend({ ...narrow });

export const Failed = meta.story({
  ...desktop,
  args: { state: "failed" as const, onRetry: fn() },
  play: async (context) => {
    await holdsTogether(context, { controls: 1 });
    await expect(section(context.canvasElement).getByRole("alert").textContent).toBe(
      "Couldn't load Google settings. Nothing has changed.",
    );
  },
});
export const FailedNarrow = Failed.extend({ ...narrow });
