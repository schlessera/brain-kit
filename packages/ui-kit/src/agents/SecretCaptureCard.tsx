import { useId, useRef, useState, type CSSProperties, type FormEvent } from "react";

import { Button } from "../primitives/Button.js";
import { Callout } from "../primitives/Callout.js";
import { Chip } from "../primitives/Chip.js";
import { Icon } from "../primitives/Icon.js";
import { accent, color, font, token } from "../var-tokens.js";

/**
 * The secret capture card (#5703): an agent asked the owner for a third-party
 * API token, and this is where the owner types it. Presentational: the caller
 * sends the value and closes the card; nothing here fetches or stores.
 *
 * - **Where it may go comes first.** The bound origins are the card's largest
 *   mono text, one per line, before the input: the owner reads where the value
 *   may be sent before typing it. The header it travels in is named under them.
 * - **The value stays in this card.** It lives in the input's own state, is
 *   handed to `onStore` and cleared once that settles. The input is masked,
 *   never autocompleted, spell-checked or capitalised, and nothing persists it.
 * - **A replaced secret says so.** When the host already holds one under the
 *   name, the card names the origins it is bound to now and says storing
 *   replaces them; the value is always entered again, so widening where a
 *   secret goes is never a click.
 * - **The agent's words are its own.** `purpose` is the agent's text, drawn
 *   as plain data under "Agent asks:".
 * - **A refusal keeps the card.** `onStore` rejecting with a message shows it
 *   in an alert under the input; the value stays so the owner can fix it.
 */
export interface SecretCaptureCardProps {
  /** The secret's name, as the agent and its scripts use it. */
  name: string;
  /** Why the agent asks, in its own words. */
  purpose: string;
  /** The exact https origins the secret will be bound to. */
  origins: readonly string[];
  /** The header placement: `bearer`, `token` or a header name. */
  placement: string;
  /** What the host holds under this name now, if anything. Never a value. */
  existing?: { origins: readonly string[]; placement: string } | null;
  /**
   * Store the value. Resolves once the host took it; rejects with the host's
   * words, which the card shows while it stays open.
   */
  onStore: (value: string) => Promise<void>;
  /** The owner declined; the caller closes the card. */
  onDecline: () => void;
}

/** How the host will send it, as the header line a reader recognises. */
export function secretPlacementLabel(placement: string): string {
  if (placement === "bearer") return "Authorization: Bearer …";
  if (placement === "token") return "Authorization: Token …";
  return `${placement}: …`;
}

const box: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 12,
  minWidth: 0,
  boxSizing: "border-box",
  width: "100%",
};
const head: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 7,
  font: `600 11.5px/1.3 ${font.mono}`,
  color: color.inkDim,
};
const secretName: CSSProperties = {
  margin: 0,
  font: `600 16px/1.3 ${font.mono}`,
  color: color.ink,
  overflowWrap: "anywhere",
};
const label: CSSProperties = {
  margin: 0,
  font: `600 10.5px/1.3 ${font.mono}`,
  letterSpacing: "0.04em",
  textTransform: "uppercase",
  color: color.inkMute,
};
const purposeText: CSSProperties = {
  margin: 0,
  font: `400 13px/1.5 ${font.body}`,
  color: color.ink,
  overflowWrap: "anywhere",
  whiteSpace: "pre-wrap",
};
const destinations: CSSProperties = {
  margin: 0,
  padding: "8px 10px",
  listStyle: "none",
  display: "flex",
  flexDirection: "column",
  gap: 4,
  border: `1px solid ${token("surface-border-amber")}`,
  background: token("surface-tint-amber"),
  borderRadius: 10,
};
const origin: CSSProperties = {
  font: `600 14px/1.4 ${font.mono}`,
  color: color.ink,
  overflowWrap: "anywhere",
};
const header: CSSProperties = {
  margin: 0,
  font: `400 12px/1.4 ${font.mono}`,
  color: color.inkDim,
  overflowWrap: "anywhere",
};
const input: CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  minHeight: 44,
  padding: "8px 10px",
  borderRadius: 10,
  border: `1px solid ${color.edge}`,
  background: color.canvas,
  color: color.ink,
  font: `400 14px/1.4 ${font.mono}`,
};
const assurance: CSSProperties = {
  margin: 0,
  font: `400 12px/1.5 ${font.body}`,
  color: color.inkDim,
};
const actions: CSSProperties = {
  display: "flex",
  justifyContent: "flex-end",
  flexWrap: "wrap",
  gap: 9,
};
const ACTION: CSSProperties = { flex: "0 0 auto", minWidth: 96, minHeight: 44, width: "auto" };

export function SecretCaptureCard(p: SecretCaptureCardProps) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const assuranceId = useId();
  const busyRef = useRef(false);
  const existing = p.existing ?? null;
  const widened =
    existing !== null &&
    (existing.placement !== p.placement ||
      p.origins.some((candidate) => !existing.origins.includes(candidate)));

  const store = () => {
    if (busyRef.current || value.length === 0) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    p.onStore(value).then(
      () => {
        // The caller closes the card; the value leaves this card's state now.
        setValue("");
        busyRef.current = false;
        setBusy(false);
      },
      (reason: unknown) => {
        busyRef.current = false;
        setBusy(false);
        setError(
          reason instanceof Error && reason.message ? reason.message : "The host did not store it.",
        );
      },
    );
  };

  return (
    <form
      style={box}
      data-secret-capture=""
      autoComplete="off"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        store();
      }}
    >
      <div style={head}>
        <Icon icon="capability" size={14} color={accent.amber.ink} />
        <span style={{ flex: 1, minWidth: 0 }}>Secret for the host</span>
        {existing ? <Chip label="replaces stored" tone="amber" variant="soft" mono /> : null}
      </div>
      <p style={secretName} data-secret-name="">
        {p.name}
      </p>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <p style={label}>Agent asks</p>
        <p style={purposeText} data-secret-purpose="">
          {p.purpose}
        </p>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <p style={label}>Sent only to</p>
        <ul style={destinations} aria-label="Sent only to" data-secret-origins="">
          {p.origins.map((entry) => (
            <li key={entry} style={origin}>
              {entry}
            </li>
          ))}
        </ul>
        <p style={header} data-secret-placement="">
          as {secretPlacementLabel(p.placement)}
        </p>
      </div>
      {existing ? (
        <div data-secret-existing="">
          <Callout
            tone="amber"
            variant="boxed"
            icon="fyi"
            text={`The host already holds ${p.name}, sent to ${existing.origins.join(", ")} as ${secretPlacementLabel(existing.placement)}. Storing replaces its value and where it may be sent${widened ? ", including destinations it does not have now" : ""}.`}
          />
        </div>
      ) : null}
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <label htmlFor={inputId} style={label}>
          Value
        </label>
        <input
          id={inputId}
          type="password"
          name="secret-value"
          value={value}
          disabled={busy}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          aria-describedby={assuranceId}
          aria-invalid={error ? true : undefined}
          data-secret-value=""
          onChange={(event) => setValue(event.target.value)}
          style={input}
        />
        <p id={assuranceId} style={assurance}>
          The value goes straight to the host. The agent, the chat and the brain see only the name.
        </p>
      </div>
      {error ? (
        <div role="alert" data-secret-error="">
          <Callout tone="red" variant="banner" icon="failed" text={error} />
        </div>
      ) : null}
      <div style={actions}>
        <Button
          label="Decline"
          tone="ghost"
          size="md"
          center
          block={false}
          style={ACTION}
          disabled={busy}
          onClick={p.onDecline}
        />
        <Button
          label={busy ? "Storing…" : "Store"}
          ariaLabel={`Store ${p.name}`}
          tone="primary"
          size="md"
          center
          block={false}
          style={ACTION}
          disabled={busy || value.length === 0}
          onClick={store}
        />
      </div>
    </form>
  );
}
