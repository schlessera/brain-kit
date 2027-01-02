import { bridgeToolOf, type NamedTool } from "./tool-names.js";

const ELIDED = /\n…\[\d+ chars elided\]$/;

/**
 * Whether a saved tool input can be the input a request carries. The host
 * bounds history: a long string keeps its head, a long array its first
 * items, a large record its first keys. Only what is there can disagree.
 */
export function savedInputMatches(saved: unknown, live: unknown): boolean {
  if (typeof saved === "string" && typeof live === "string") {
    const elided = saved.match(ELIDED);
    return elided ? live.startsWith(saved.slice(0, elided.index)) : saved === live;
  }
  if (Array.isArray(saved) && Array.isArray(live))
    return saved.length <= live.length && saved.every((v, i) => savedInputMatches(v, live[i]));
  if (saved && live && typeof saved === "object" && typeof live === "object") {
    if (Array.isArray(saved) || Array.isArray(live)) return false;
    const other = live as Record<string, unknown>;
    return Object.entries(saved).every(
      ([key, value]) =>
        value === undefined || other[key] === undefined || savedInputMatches(value, other[key]),
    );
  }
  return saved === live;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * The card a host builds for a `brain_compute_run` call (`approvalCard`,
 * `packages/ui-server/src/brain/compute-host.ts`). It says what would be sent
 * in its own words, so each saved field is held against its counterpart: the
 * instance the call names as `provider`, the declared files the card lists
 * with their hashes, the variables it lists without their values. What the
 * call left out must be empty on the card. The lease, retention and byte caps
 * have defaults, so they only count where the call set them.
 */
function savedComputeRunMatches(
  saved: Record<string, unknown>,
  card: Record<string, unknown>,
  files: unknown[],
): boolean {
  // A host that could not fit the input sent none of it.
  if (Object.keys(saved).length === 0) return true;
  const source = list(saved.source);
  const artifacts = list(saved.artifacts);
  const cardArtifacts = list(card.artifacts);
  const envNames = list(card.env_names);
  const env = isRecord(saved.env) ? Object.keys(saved.env) : [];
  const set = (value: unknown, shown: unknown) => value === undefined || value === shown;
  return (
    saved.provider === card.instance &&
    savedInputMatches(saved.argv, card.argv) &&
    savedInputMatches(saved.cwd, card.cwd) &&
    set(saved.lease_seconds, card.lease_seconds) &&
    set(saved.retain, card.retain) &&
    source.length > 0 === files.length > 0 &&
    source.every((path) => files.some((f) => isRecord(f) && savedInputMatches(path, f.path))) &&
    env.length > 0 === envNames.length > 0 &&
    env.every((name) => envNames.includes(name)) &&
    artifacts.length > 0 === cardArtifacts.length > 0 &&
    artifacts.every((artifact, i) => {
      const shown = cardArtifacts[i];
      return (
        isRecord(artifact) &&
        isRecord(shown) &&
        savedInputMatches(artifact.path, shown.path) &&
        set(artifact.max_bytes, shown.maxBytes)
      );
    })
  );
}

/** Whether a saved call can be the one a request asks about. */
export function savedCallMatches(
  saved: NamedTool & { input: Record<string, unknown> },
  toolName: string,
  live: Record<string, unknown>,
): boolean {
  if (saved.name !== toolName) return false;
  // The call's own input is strict and names no instance: only the card does.
  if (
    typeof live.instance === "string" &&
    isRecord(live.source) &&
    Array.isArray(live.source.files) &&
    bridgeToolOf(saved) === "brain_compute_run"
  )
    return savedComputeRunMatches(saved.input, live, live.source.files);
  return savedInputMatches(saved.input, live);
}
