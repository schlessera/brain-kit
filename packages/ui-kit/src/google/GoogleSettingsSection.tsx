import { useId, type CSSProperties, type ReactNode } from "react";

import { Button } from "../primitives/Button.js";
import { Callout } from "../primitives/Callout.js";
import { Chip } from "../primitives/Chip.js";
import { Icon } from "../primitives/Icon.js";
import { StatusDot } from "../primitives/StatusDot.js";
import { Surface } from "../primitives/Surface.js";
import { Placeholder } from "../states/Placeholder.js";
import { accent, color, font } from "../var-tokens.js";
import {
  scopeWords,
  serviceWords,
  type GoogleAccountView,
  type GoogleDisconnectRecordView,
  type GoogleEndpointView,
  type GoogleScopeView,
} from "./google-settings.js";
import { CAPS, Command, useRequestHold } from "./shared.js";

/**
 * Settings › Google (#4218; plan §9 "Settings"): the connected account and
 * what its grant allows, the Workspace MCP endpoints and whether they answer,
 * the restricted state after Google revoked access, and, as `children`, the
 * rest of the section (policy controls, remembered approvals, training
 * confirmations). The disconnect flow, while it is open, comes as
 * `disconnect` and is drawn in their place.
 *
 * - **The account** names the address and when it was connected, then every
 *   scope the grant holds or the policy needs: granted, missing although the
 *   policy needs it, or granted beyond what the policy uses. A separate line
 *   names the grant's write permission (granted, or read only) and what that
 *   means for the policy; it never says a change is allowed, which is the
 *   policy's to say.
 * - **Restricted** (#5124): when Google refused the grant as revoked, a red
 *   notice says so, with its cause and date, that no Google call runs and
 *   that the data stays until the owner confirms the purge. The section then
 *   offers only the purge: "Purge and disconnect…" is its one control, and it
 *   opens the disconnect flow (`disconnect`), which is where the purge is
 *   confirmed. Neither Check again, which would contact Google, nor
 *   `children` is drawn. A revoked grant's scopes and write permission are
 *   not claimed.
 * - **Unavailable** for any other reason shows the host's own detail, which
 *   names the setting to fix, and its reason code. The chip says
 *   "Disconnected" when that reason is the owner's disconnect
 *   (`disconnected`), "Unavailable" for every other one.
 * - **Not set up** (#6014) when the host has no Google home
 *   (`home_unset`) and so no token and no connect: the card names the steps
 *   that set Google up (the two settings, the home, a restart, connect, the
 *   policy), says once that the token key lives only in the server's
 *   environment, and links the set-up guide (`setupGuide`). Nothing else is
 *   drawn: no account, no scopes, no Disconnect, no endpoints and no
 *   `children`.
 * - **Off in the policy** (#6014) when `enabled` is false: the policy has no
 *   `google` block, or its `enabled` is not true. The account card stays, and
 *   in place of what the policy allows it says Google is off and how to turn
 *   it on; each scope says only whether it was granted.
 * - **Not connected** only when the host found no token. Restricted and
 *   unavailable are drawn first, so an address the host can't read (a
 *   revoked account whose token doesn't open) is never called not connected.
 * - **A disconnect kept on this host** (#5571; #5599 item 36) is drawn under
 *   the restriction or the unavailable notice, so after a restart the owner
 *   still sees that it began and did not finish, or ended, when, and which
 *   step did not finish; one that began is finished by disconnecting again.
 * - **An endpoint that answered without some of the tools Brain uses**
 *   names them (#5599 item 33): Brain can't make the calls that need them.
 *
 * Words never rest on colour: the state chip, each scope's status and each
 * endpoint's state are written out. Presentational only: no fetch, no store;
 * the host checks the endpoints and formats every time.
 */
export interface GoogleSettingsSectionProps {
  state: "ready" | "loading" | "failed";
  /** Ready only. */
  account?: GoogleAccountView | null;
  /**
   * Whether the policy turns Google on (#6014). False when it has no `google`
   * block or its `enabled` is not true: the account card says Google is off
   * and how to turn it on. Absent reads as true.
   */
  enabled?: boolean;
  /** The set-up guide's address, linked from the not-set-up card. Absent: no link. */
  setupGuide?: string;
  endpoints?: readonly GoogleEndpointView[];
  /**
   * Check the endpoints again. Absent: no control. Check again holds from
   * the press (`useRequestHold`), before `checking` is drawn, until the
   * promise it returns settles, fulfilled or rejected (#5599 item 19); any
   * other return releases it at once, leaving the hold to `checking`. Typed
   * `unknown` so every callback a `() => void` accepted still fits.
   */
  onCheckEndpoints?: () => unknown;
  /** An endpoint check is in flight. */
  checking?: boolean;
  /** Opens the disconnect flow. Absent: no disconnect control. */
  onOpenDisconnect?: () => void;
  /** Failed only: read again. */
  onRetry?: () => void;
  /** The section's title level. Defaults to 2. */
  headingLevel?: 2 | 3 | 4;
  /** The rest of the section: policy controls, remembered approvals, training confirmations. Never drawn while restricted. */
  children?: ReactNode;
  /**
   * The disconnect flow while it is open (`GoogleDisconnectFlow`), drawn in
   * place of `children`; while restricted, it is how the purge is confirmed.
   * While restricted and no flow is open, the host draws here only what takes
   * consent back and sends Google nothing: the remembered approvals' Revoke
   * and the training confirmations' Withdraw (#4218 review F6; #5599 item 34).
   */
  disconnect?: ReactNode;
}

const text: CSSProperties = {
  margin: 0,
  font: `400 12.5px/1.55 ${font.body}`,
  color: color.ink,
  overflowWrap: "anywhere",
};
const note: CSSProperties = {
  margin: 0,
  font: `400 11.5px/1.5 ${font.body}`,
  color: color.inkMute,
  overflowWrap: "anywhere",
};
const mono: CSSProperties = {
  font: `500 11px/1.45 ${font.mono}`,
  color: color.inkDim,
  overflowWrap: "anywhere",
};
const sub: CSSProperties = { margin: 0, font: `600 12.5px/1.35 ${font.body}`, color: color.ink };

type Status = { label: string; tone: "teal" | "red" | "gold" | "neutral" };

function statusOf(account: GoogleAccountView): Status {
  if (account.revocation) return { label: "Restricted", tone: "red" };
  if (account.state === "available") return { label: "Connected", tone: "teal" };
  if (notSetUp(account)) return { label: "Not set up", tone: "neutral" };
  if (account.reason === "token_missing") return { label: "Not connected", tone: "neutral" };
  // The owner's disconnect closed Google on this host: said as such, not as a fault (#5599 item 44).
  if (account.reason === "disconnected") return { label: "Disconnected", tone: "gold" };
  return { label: "Unavailable", tone: "gold" };
}

const CAUSE_WORDS: Record<NonNullable<GoogleAccountView["revocation"]>["cause"], string> = {
  refresh_refused: "Google refused to renew Brain's access: it was revoked at Google.",
  record_unreadable:
    "Brain kept a record that Google revoked its access, and can't read that record now.",
};

export function GoogleSettingsSection(p: GoogleSettingsSectionProps) {
  const id = useId();
  const Title = `h${p.headingLevel ?? 2}` as "h2";
  const account = p.state === "ready" ? (p.account ?? null) : null;
  const status = account ? statusOf(account) : null;
  // Restricted offers only the purge: no endpoint check, no children.
  const restricted = Boolean(account?.revocation);
  return (
    <section
      aria-labelledby={`${id}-title`}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 18,
        boxSizing: "border-box",
        width: "100%",
        minWidth: 0,
      }}
      data-google-settings={p.state}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
        <Icon icon="mail" size={16} color={accent.amber.ink} />
        <Title
          id={`${id}-title`}
          style={{
            margin: 0,
            flex: 1,
            minWidth: 0,
            font: `600 16px/1.3 ${font.body}`,
            color: color.ink,
          }}
        >
          Google
        </Title>
        {status ? (
          <Chip label={status.label} tone={status.tone} variant="soft" mono={false} />
        ) : null}
      </div>

      {p.state === "loading" ? <Placeholder variant="loading" lines={3} /> : null}
      {p.state === "failed" ? (
        <div
          style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 8 }}
          data-google-settings-failed=""
        >
          <div role="alert" style={{ alignSelf: "stretch" }}>
            <Callout
              tone="red"
              variant="banner"
              icon="failed"
              text="Couldn't load Google settings. Nothing has changed."
            />
          </div>
          {p.onRetry ? (
            <Button
              label="Try again"
              icon="retry"
              tone="ghost"
              size="sm"
              block={false}
              reach
              onClick={p.onRetry}
            />
          ) : null}
        </div>
      ) : null}

      {p.state === "ready" && account && notSetUp(account) ? (
        // Nothing to disconnect, check or change yet: only the steps that set Google up.
        <NotSetUpCard setupGuide={p.setupGuide} />
      ) : p.state === "ready" ? (
        <>
          <AccountCard
            account={account}
            showGmailWrite={
              !p.endpoints?.length || p.endpoints.some(({ service }) => service === "gmail")
            }
            off={p.enabled === false}
            onOpenDisconnect={p.onOpenDisconnect}
          />
          <Endpoints
            level={((p.headingLevel ?? 2) + 1) as 3 | 4 | 5}
            endpoints={p.endpoints ?? []}
            checking={p.checking === true}
            onCheck={restricted ? undefined : p.onCheckEndpoints}
          />
          {p.disconnect || (restricted ? null : p.children)}
        </>
      ) : null}
    </section>
  );
}

/** No token at all: the one state that means no account is connected. A revocation or any other reason is drawn as itself. */
const notConnected = (account: GoogleAccountView): boolean =>
  !account.revocation && account.state === "unavailable" && account.reason === "token_missing";

/**
 * No Google home on this host (#6014), so no token, no connect and no kept
 * record: Google was never set up here. A revocation, an address or a kept
 * disconnect is drawn as itself.
 */
function notSetUp(account: GoogleAccountView): boolean {
  return (
    !account.revocation &&
    !account.disconnect &&
    account.email === null &&
    account.state === "unavailable" &&
    account.reason === "home_unset"
  );
}

const steps: CSSProperties = {
  margin: 0,
  paddingInlineStart: 20,
  display: "flex",
  flexDirection: "column",
  gap: 6,
  font: `400 12.5px/1.55 ${font.body}`,
  color: color.ink,
  overflowWrap: "anywhere",
};

/**
 * Google not set up on this host: the five steps in the order they are done,
 * the token key's one rule, and the set-up guide. No control but the link.
 */
function NotSetUpCard({ setupGuide }: { setupGuide?: string }) {
  return (
    <Surface emphasis="hairline" pad={13}>
      <div
        style={{ display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}
        data-google-account-card="not_set_up"
      >
        <p style={{ ...text, fontWeight: 600 }}>Google isn't set up on this host.</p>
        <ol style={steps} data-google-setup-steps="">
          <li>
            Set <Command>BRAIN_UI_GOOGLE_HOME</Command> and{" "}
            <Command>BRAIN_UI_GOOGLE_TOKEN_KEY</Command> in the server's environment.
          </li>
          <li>
            Create that home before the server starts: a directory of its own, mode 0700, owned by
            the user the server runs as.
          </li>
          <li>Restart the server.</li>
          <li>
            Connect your account from the host's shell:{" "}
            <Command>{"brain google connect <address>"}</Command>.
          </li>
          <li>
            Turn Google on in your policy: add a <Command>google</Command> block to{" "}
            <Command>context/policies/governance.md</Command>.
          </li>
        </ol>
        <p style={note} data-google-setup-key="">
          The token key lives only in the server's environment. If you lose it, you connect the
          account again.
        </p>
        {setupGuide ? (
          <div>
            <a
              className="bk-text-btn"
              href={setupGuide}
              target="_blank"
              rel="noopener noreferrer"
              referrerPolicy="no-referrer"
              aria-label="Google set-up guide, opens in a new tab"
              data-google-setup-guide=""
            >
              Google set-up guide
              <span aria-hidden="true"> ↗</span>
            </a>
          </div>
        ) : null}
      </div>
    </Surface>
  );
}

function AccountCard({
  account,
  showGmailWrite,
  off,
  onOpenDisconnect,
}: {
  account: GoogleAccountView | null;
  showGmailWrite: boolean;
  /** The policy turns Google off: the card says so instead of what the policy allows. */
  off: boolean;
  onOpenDisconnect?: () => void;
}) {
  const disconnectButton = onOpenDisconnect ? (
    <div>
      <Button
        label="Disconnect…"
        tone="quiet"
        size="sm"
        block={false}
        reach
        ariaLabel={`Disconnect ${account?.email ?? "Google"}…`}
        onClick={onOpenDisconnect}
      />
    </div>
  ) : null;
  if (!account || notConnected(account)) {
    return (
      <Surface emphasis="hairline" pad={13}>
        <div
          style={{ display: "flex", flexDirection: "column", gap: 6 }}
          data-google-account-card="none"
        >
          <p style={text}>No Google account is connected.</p>
          <p style={note}>
            Connect one on the host with <Command>brain google connect</Command>, then name it in
            your policy.
          </p>
          {account && disconnectButton ? (
            <>
              <p style={note}>Disconnect to cancel the pending connection.</p>
              {disconnectButton}
            </>
          ) : null}
          {account?.detail ? (
            <p style={note} data-google-account-detail="">
              {account.detail}
            </p>
          ) : null}
        </div>
      </Surface>
    );
  }
  const restricted = account.revocation;
  return (
    <Surface emphasis="hairline" pad={13}>
      <div
        style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}
        data-google-account-card={restricted ? "restricted" : account.state}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
          <span style={{ ...CAPS, display: "block" }}>Account</span>
          {account.email !== null ? (
            <span
              style={{
                font: `600 13.5px/1.4 ${font.mono}`,
                color: color.ink,
                overflowWrap: "anywhere",
              }}
              data-google-account-email=""
            >
              {account.email}
            </span>
          ) : (
            <span style={text} data-google-account-unknown="">
              Brain can't tell which account this is.
            </span>
          )}
          {account.connectedAt ? (
            <span style={note} data-google-account-connected="">
              Connected <time title={account.connectedAt.full}>{account.connectedAt.short}</time>
            </span>
          ) : null}
        </div>

        {restricted ? (
          <div
            role="note"
            aria-label="Access revoked"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 8,
              padding: 12,
              borderRadius: 10,
              border: `1px solid ${accent.red.ink}`,
            }}
            data-google-restricted={restricted.cause}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 7,
                font: `600 12.5px/1.4 ${font.body}`,
                color: accent.red.ink,
              }}
            >
              <Icon icon="policy-restricted" size={14} color={accent.red.ink} />
              <span>
                Google revoked Brain's access
                {restricted.at ? (
                  <>
                    {" "}
                    on <time title={restricted.at.full}>{restricted.at.short}</time>
                  </>
                ) : null}
              </span>
            </div>
            <p style={text} data-google-restricted-cause="">
              {CAUSE_WORDS[restricted.cause]}
            </p>
            <p style={text}>
              No Google call runs for this account. Its data stays on this host until you confirm
              the purge. Reconnecting clears this.
            </p>
            {!restricted.kept ? (
              <p style={note} data-google-restricted-unkept="">
                Brain couldn't save this record, so after a restart it learns it from Google again.
              </p>
            ) : null}
            {onOpenDisconnect ? (
              <div>
                <Button
                  label="Purge and disconnect…"
                  tone="danger"
                  size="sm"
                  block={false}
                  reach
                  onClick={onOpenDisconnect}
                />
              </div>
            ) : null}
          </div>
        ) : account.state === "unavailable" ? (
          <div data-google-unavailable={account.reason ?? ""}>
            <Callout tone="gold" variant="boxed" icon="unverified">
              <span style={{ display: "block" }}>
                {account.detail ?? "Google can't be used on this host right now."}
              </span>
              {account.reason ? (
                <span style={{ ...mono, display: "block", marginTop: 2 }}>{account.reason}</span>
              ) : null}
            </Callout>
          </div>
        ) : null}

        {account.disconnect ? (
          <DisconnectRecord record={account.disconnect} canFinish={Boolean(onOpenDisconnect)} />
        ) : null}

        {!restricted && account.scopes ? <Scopes scopes={account.scopes} off={off} /> : null}
        {restricted ? null : off ? (
          <PolicyOff />
        ) : (
          showGmailWrite && <WriteLine write={account.write} policyWrites={account.policyWrites} />
        )}

        {!restricted && disconnectButton}
      </div>
    </Surface>
  );
}

const DISCONNECT_CAUSE_WORDS: Record<"revocation_failed" | "token_not_removed", string> = {
  revocation_failed: "Brain couldn't revoke its access at Google, so Google may still allow it.",
  token_not_removed: "Brain couldn't remove the token from this host.",
};

/**
 * The owner's disconnect kept on this host: whether it began and didn't
 * finish, or closed Google here, when, and the step that did not finish. An
 * ended record proves only the Google home's steps, not the purge of the
 * host's stores and chats after them, so it never reads as a finished
 * disconnect. A grant Brain couldn't revoke names the host's manual step. A
 * record Brain can't read says only that. `canFinish`: the section offers
 * Disconnect.
 */
function DisconnectRecord({
  record,
  canFinish,
}: {
  record: GoogleDisconnectRecordView;
  canFinish: boolean;
}) {
  const unreadable = record.phase === null || record.cause === "record_unreadable";
  const when = record.at ? (
    <>
      {" "}
      on <time title={record.at.full}>{record.at.short}</time>
    </>
  ) : null;
  const cause =
    !unreadable && record.cause !== null && record.cause !== "record_unreadable"
      ? DISCONNECT_CAUSE_WORDS[record.cause]
      : null;
  return (
    <div
      style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}
      data-google-disconnect-record={unreadable ? "unreadable" : record.phase}
    >
      <p style={{ ...text, fontWeight: 600 }}>
        {unreadable ? (
          "Brain kept a record of a disconnect and can't read it now."
        ) : record.phase === "started" ? (
          <>A disconnect began{when} and didn't finish.</>
        ) : (
          <>A disconnect closed Google on this host{when}.</>
        )}
      </p>
      {cause ? <p style={text}>{cause}</p> : null}
      {!unreadable && record.cause === "revocation_failed" && record.manualStep ? (
        <p style={text} data-google-disconnect-manual-step="">
          {record.manualStep}
        </p>
      ) : null}
      {!unreadable && canFinish ? (
        <p style={note}>
          {record.phase === "started"
            ? "Disconnect again to finish it."
            : "If a step on this host didn't finish, Disconnect again repeats it."}
        </p>
      ) : null}
    </div>
  );
}

/**
 * A scope's status. While the policy turns Google off (`off`) nothing is
 * needed or unused, so a scope says only whether it was granted (#6014).
 */
function scopeStatus(
  scope: GoogleScopeView,
  off: boolean,
): { words: string; color: string; weight: number } {
  if (off)
    return scope.granted
      ? { words: "Granted", color: color.inkDim, weight: 500 }
      : { words: "Not granted", color: color.inkMute, weight: 400 };
  if (!scope.granted)
    return scope.needed
      ? { words: "Not granted · your policy needs it", color: accent.red.ink, weight: 600 }
      : { words: "Not granted", color: color.inkMute, weight: 400 };
  return scope.needed
    ? { words: "Granted", color: accent.teal.ink, weight: 600 }
    : { words: "Granted · your policy doesn't use it", color: color.inkMute, weight: 400 };
}

/** A scope's row as a test or a style finds it: what the grant holds against what the policy needs, or, off, the grant alone. */
function scopeKind(scope: GoogleScopeView, off: boolean): string {
  if (off) return scope.granted ? "granted" : "absent";
  if (scope.granted) return scope.needed ? "granted" : "broader";
  return scope.needed ? "missing" : "absent";
}

/**
 * Google is off in the policy (#6014): Brain doesn't use the account, and
 * how to turn it on, by the hosted route. Settings cannot write the first
 * `google` block, so this offers no control.
 */
function PolicyOff() {
  return (
    <div
      style={{ ...text, display: "flex", gap: 7, alignItems: "flex-start", color: color.inkDim }}
      data-google-policy-off=""
    >
      <span aria-hidden="true" style={{ flex: "none", display: "inline-flex", paddingTop: 3 }}>
        <Icon icon="policy" size={12} color={color.inkDim} />
      </span>
      <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
        <p style={{ ...text, color: "inherit" }}>
          <span style={{ fontWeight: 600 }}>Google is off in your policy. </span>
          Brain doesn't use this account until your policy turns it on.
        </p>
        <p style={note}>
          To turn it on, commit a <Command>google</Command> block with{" "}
          <Command>enabled: true</Command> to <Command>context/policies/governance.md</Command> in
          your brain's repository, sync the brain, and approve the incoming policy change.
        </p>
        {/* #6015: Settings' own way to turn Gmail on goes here, under the words. */}
      </div>
    </div>
  );
}

function Scopes({ scopes, off }: { scopes: readonly GoogleScopeView[]; off: boolean }) {
  const id = useId();
  return (
    <div
      style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}
      data-google-scopes=""
    >
      <span id={`${id}-title`} style={{ ...CAPS, display: "block" }}>
        Access
      </span>
      <ul
        role="list"
        aria-labelledby={`${id}-title`}
        style={{
          margin: 0,
          padding: 0,
          listStyle: "none",
          display: "flex",
          flexDirection: "column",
          gap: 6,
        }}
      >
        {scopes.map((scope) => {
          const words = scopeWords(scope.scope);
          const status = scopeStatus(scope, off);
          return (
            <li
              key={scope.scope}
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "baseline",
                columnGap: 10,
                rowGap: 1,
                minWidth: 0,
              }}
              data-google-scope={scopeKind(scope, off)}
            >
              <span
                style={{
                  flex: "999 1 160px",
                  minWidth: 0,
                  display: "flex",
                  flexDirection: "column",
                }}
              >
                <span
                  style={{
                    font: `500 12.5px/1.4 ${font.body}`,
                    color: color.ink,
                    overflowWrap: "anywhere",
                  }}
                  data-google-scope-name=""
                >
                  {words ?? scope.scope}
                </span>
                {words ? <span style={mono}>{scope.scope}</span> : null}
              </span>
              <span
                style={{
                  flex: "1 1 auto",
                  font: `${status.weight} 11.5px/1.4 ${font.body}`,
                  color: status.color,
                }}
                data-google-scope-status=""
              >
                {status.words}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * The grant's write permission, named as the grant holds it: whether a change
 * is allowed is the policy's to say, and the line only says what the grant
 * means for it.
 */
function WriteLine({ write, policyWrites }: { write: boolean | null; policyWrites: boolean }) {
  if (write === null) return null;
  let words: ReactNode;
  let tone: string = color.inkDim;
  if (write) {
    words = policyWrites
      ? "Brain uses it only for the changes your policy allows."
      : "Your policy allows no changes, so Brain doesn't use it.";
  } else if (policyWrites) {
    tone = accent.gold.ink;
    words = (
      <>
        Without write permission, every change your policy allows is refused. Reconnect with{" "}
        <Command>brain google connect --write</Command> to grant it.
      </>
    );
  } else {
    words = "Your policy allows no changes, so nothing is missing.";
  }
  return (
    <p
      style={{ ...text, display: "flex", gap: 7, alignItems: "flex-start", color: tone }}
      data-google-write={write ? "granted" : "read_only"}
    >
      <span aria-hidden="true" style={{ flex: "none", display: "inline-flex", paddingTop: 3 }}>
        <Icon icon={write ? "edit" : "secure"} size={12} color={tone} />
      </span>
      <span style={{ minWidth: 0 }}>
        <span style={{ fontWeight: 600 }}>
          {write ? "Gmail write permission granted. " : "Gmail is read only. "}
        </span>
        {words}
      </span>
    </p>
  );
}

const ENDPOINT_WORDS: Record<
  GoogleEndpointView["state"],
  { words: string; tone: "teal" | "red" | "gold" | "neutral" }
> = {
  answering: { words: "Answering", tone: "teal" },
  not_answering: { words: "Not answering", tone: "red" },
  refused: { words: "Refused Brain's request", tone: "gold" },
  unchecked: { words: "Not checked yet", tone: "neutral" },
};

/**
 * A line under an endpoint that answered, naming the tools Brain uses that it
 * no longer offers (#5599 item 33) or changed (#5604 item 39): "Doesn't offer
 * 2 tools Brain uses: get_draft, send_message. The calls that need them
 * fail." or "Changed a tool Brain uses: send_message. The calls that need it
 * fail."
 */
function EndpointTools({
  tools,
  change,
}: {
  tools: readonly string[];
  change: "missing" | "changed";
}) {
  const one = tools.length === 1;
  return (
    <p
      style={{ ...note, flex: "1 1 100%", color: accent.gold.ink }}
      data-google-endpoint-missing={change === "missing" ? "" : undefined}
      data-google-endpoint-changed={change === "changed" ? "" : undefined}
    >
      {change === "missing" ? "Doesn't offer" : "Changed"}{" "}
      {one ? "a tool" : `${tools.length} tools`} Brain uses:{" "}
      {tools.map((tool, i) => (
        <span key={tool}>
          {i > 0 ? ", " : null}
          <span style={{ ...mono, color: "inherit" }}>{tool}</span>
        </span>
      ))}
      . The calls that need {one ? "it" : "them"} fail.
    </p>
  );
}

function Endpoints({
  level,
  endpoints,
  checking,
  onCheck,
}: {
  level: 3 | 4 | 5;
  endpoints: readonly GoogleEndpointView[];
  checking: boolean;
  onCheck?: () => unknown;
}) {
  const id = useId();
  const Heading = `h${level}` as "h3";
  // Held from the press, so a second press before `checking` is drawn sends nothing.
  const request = useRequestHold<true>();
  const held = checking || request.held !== null;
  return (
    <div
      style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}
      data-google-endpoints=""
    >
      <Heading id={`${id}-title`} style={sub}>
        Google's MCP endpoints
      </Heading>
      <p style={note}>
        The Google services Brain calls from this host, and whether each answered its last check.
      </p>
      {endpoints.length === 0 ? (
        <p style={{ ...note, color: color.inkDim }}>
          No endpoint is in use: no Google service is turned on in your policy.
        </p>
      ) : (
        <Surface pad={0}>
          <ul className="bk-google-list" role="list" aria-labelledby={`${id}-title`}>
            {endpoints.map((endpoint, i) => {
              const state = ENDPOINT_WORDS[endpoint.state];
              return (
                <li
                  key={endpoint.url}
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    columnGap: 12,
                    rowGap: 4,
                    padding: "11px 13px",
                    borderBottom: i === endpoints.length - 1 ? "none" : `1px solid ${color.line}`,
                    minWidth: 0,
                  }}
                  data-google-endpoint={endpoint.state}
                >
                  <span
                    style={{
                      flex: "999 1 200px",
                      minWidth: 0,
                      display: "flex",
                      flexDirection: "column",
                      gap: 1,
                    }}
                  >
                    <span style={{ font: `600 12.5px/1.35 ${font.body}`, color: color.ink }}>
                      {serviceWords(endpoint.service)}
                    </span>
                    <span style={mono}>{endpoint.url}</span>
                  </span>
                  <span
                    style={{
                      flex: "1 1 auto",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      font: `500 11.5px/1.4 ${font.body}`,
                      color: accent[state.tone].ink,
                    }}
                    data-google-endpoint-state=""
                  >
                    <StatusDot tone={state.tone} />
                    <span>
                      {state.words}
                      {endpoint.checkedAt ? (
                        <span style={{ color: color.inkMute, fontWeight: 400 }}>
                          {" · checked "}
                          <time title={endpoint.checkedAt.full}>{endpoint.checkedAt.short}</time>
                        </span>
                      ) : null}
                    </span>
                  </span>
                  {endpoint.missingTools && endpoint.missingTools.length > 0 ? (
                    <EndpointTools tools={endpoint.missingTools} change="missing" />
                  ) : null}
                  {endpoint.incompatibleTools && endpoint.incompatibleTools.length > 0 ? (
                    <EndpointTools tools={endpoint.incompatibleTools} change="changed" />
                  ) : null}
                </li>
              );
            })}
          </ul>
        </Surface>
      )}
      {onCheck && endpoints.length > 0 ? (
        <div>
          <Button
            label={held ? "Checking…" : "Check again"}
            icon="retry"
            tone="ghost"
            size="sm"
            block={false}
            reach
            ariaDisabled={held}
            onClick={() => {
              if (!held) request.hold(true, () => Promise.resolve(onCheck()).then(() => undefined));
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
