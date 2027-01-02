import { useId } from "react";
import { Callout } from "../primitives/Callout.js";
import { IconButton } from "../primitives/IconButton.js";
import { TextButton } from "../primitives/TextButton.js";
import { VoiceMeter } from "./VoiceMeter.js";

export interface VoicePreviewService {
  id: string;
  name: string;
  defaultVoice: string;
  voices: readonly { id: string }[];
  personaInstructionBytes: number;
}

export type VoicePreviewState =
  | { kind: "idle" | "loading" | "stopped" | "ended" | "truncated" }
  | { kind: "playing"; seconds: number; level?: number }
  | { kind: "error"; text: string }
  | { kind: "rate-limited"; retrySeconds: number };

export interface VoicePreviewButtonProps {
  /** Match the panel's disclosureId and pass the explicitly selected service, or null. */
  disclosureId: string;
  service: VoicePreviewService | null;
  name: string;
  /** Absent means the named service default. An unknown voice never falls back. */
  voice?: string;
  instructionBytes: number;
  unavailable?: string;
  state?: VoicePreviewState;
  onPreview: () => void;
  onStop: () => void;
  draft?: { phrase: string; defaultPhrase: string; onChange: (value: string) => void };
}

export interface VoicePreviewPanelProps {
  services: readonly VoicePreviewService[];
  /** A preview-only choice, initially the saved default. Never infer one from order. */
  selected: string | null;
  disclosureId: string;
  onChoose: (id: string) => void;
}

/** One picker shared by the list, or above the draft. Changing it never starts playback. */
export function VoicePreviewPanel(p: VoicePreviewPanelProps) {
  const selected = p.services.find((service) => service.id === p.selected);
  return (
    <div className="bk-live-service-stack bk-preview">
      <label className="bk-preview-line">
        Hear on
        <select
          value={selected?.id ?? ""}
          disabled={!p.services.length}
          onChange={(event) => p.onChoose(event.target.value)}
          aria-describedby={p.disclosureId}
        >
          <option value="" disabled>
            Choose a service
          </option>
          {p.services.map((service) => (
            <option key={service.id} value={service.id}>
              {service.name}
            </option>
          ))}
        </select>
      </label>
      <p id={p.disclosureId} className="bk-live-service-note">
        {selected
          ? `Preview sends this persona’s phrase, voice and “How it speaks” to ${selected.name}. No microphone or chat history. Billed by ${selected.name}. The model may paraphrase or vary the delivery.`
          : !p.services.length
            ? "No preview service is available."
            : p.selected
              ? "The saved service is unavailable. Choose a service for previews."
              : "Choose a service for previews."}{" "}
        This won’t change your live service.
      </p>
    </div>
  );
}

function previewReason(p: VoicePreviewButtonProps, bytes: number) {
  const service = p.service;
  if (bytes > 500) return "Shorten the preview phrase to 500 bytes.";
  if (p.unavailable) return p.unavailable;
  if (!service) return "Choose an available service to preview.";
  if (p.voice && !service.voices.some((voice) => voice.id === p.voice))
    return `Voice “${p.voice}” isn’t offered by ${service.name} any more. Pick a voice to preview.`;
  if (p.instructionBytes > service.personaInstructionBytes)
    return `How it speaks is too long for ${service.name} (${p.instructionBytes} / ${service.personaInstructionBytes} bytes).`;
  if (p.state?.kind === "rate-limited")
    return `Preview limit reached. Try again in ${p.state.retrySeconds} s.`;
  return "";
}

/** In a list the caller supplies each row's saved voice. Only drafts have phrase controls. */
export function VoicePreviewButton(p: VoicePreviewButtonProps) {
  const id = useId();
  const { draft, state, service } = p;
  const bytes = new TextEncoder().encode(draft?.phrase.trim() ?? "").byteLength;
  const reason = previewReason(p, bytes);
  const active = state?.kind === "playing" || state?.kind === "loading";
  const name = active ? "Stop preview" : draft ? "Preview draft" : `Preview ${p.name}’s voice`;
  const status =
    state?.kind === "loading"
      ? "Preparing preview…"
      : state?.kind === "playing"
        ? "Playing preview"
        : state?.kind === "truncated"
          ? "Preview stopped at the 30-second limit."
          : state?.kind === "ended"
            ? "Preview ended"
            : state?.kind === "stopped"
              ? "Preview stopped"
              : "";
  const action = {
    disabled: !active && !!reason,
    onClick: active ? p.onStop : p.onPreview,
    "aria-describedby": `${p.disclosureId} ${id}-detail`,
    icon: active ? ("interrupt" as const) : ("run" as const),
  };
  return (
    <div className="bk-live-service-stack bk-preview">
      {draft && (
        <>
          <label className="bk-live-service-stack">
            Preview phrase
            <textarea
              rows={3}
              value={draft.phrase}
              placeholder={draft.defaultPhrase}
              aria-invalid={bytes > 500 || undefined}
              aria-describedby={`${id}-count ${id}-detail`}
              onChange={(event) => draft.onChange(event.target.value)}
            />
          </label>
          <div className="bk-preview-line">
            <span id={`${id}-count`} className="bk-live-service-note">
              {bytes} / 500 bytes{!bytes ? " · Using the default phrase" : ""}
            </span>
            <TextButton
              label="Reset"
              ariaLabel="Reset preview phrase"
              onClick={() => draft.onChange(draft.defaultPhrase)}
            />
          </div>
          <p className="bk-live-service-note">Hear unsaved changes without saving them.</p>
        </>
      )}
      <div className="bk-preview-line">
        <div className="bk-live-service-note" id={`${id}-detail`}>
          {service && (p.voice ? `Voice ${p.voice}` : `Default voice (${service.defaultVoice})`)}
          <div role="status">{reason || status}</div>
          {state?.kind === "playing" && (
            <div className="bk-preview-playing bk-voice-tone" data-tone="brain" aria-hidden="true">
              <VoiceMeter level={state.level} bars={12} />
              <span>0:{String(Math.floor(state.seconds)).padStart(2, "0")}</span>
            </div>
          )}
        </div>
        {draft ? <TextButton label={name} {...action} /> : <IconButton name={name} {...action} />}
      </div>
      {state?.kind === "error" && (
        <div role="alert">
          <Callout tone="red" variant="banner" icon="failed" text={state.text} />
        </div>
      )}
    </div>
  );
}
