/**
 * What prompt composition says about web search. Which providers a deployment
 * has, and how they are configured, belong to the backend that runs them.
 */

/** A pi-web-access feature the host web tools do not offer, and why. */
export interface WebToolUnavailableFeature {
  id: string;
  /** Lower-case noun phrase, for "… is not available". */
  label: string;
  /**
   * `deferred`: a workflow the rulings of 2026-10-15 on #1863 leave for later
   * work. `excluded`: a credential mode those rulings rule out.
   */
  kind: "deferred" | "excluded";
}

/**
 * The one list the Settings card, the system-prompt brief and the executor's
 * configuration agree on (#3686). A call that asks for one answers
 * `unsupported`; the executor's copy of `web-search.json` turns each off.
 */
export const WEB_TOOL_UNAVAILABLE_FEATURES: readonly WebToolUnavailableFeature[] = Object.freeze([
  { id: "workflows", label: "curator review and automatic summaries", kind: "deferred" },
  { id: "answer-mode", label: "page answers (fetch_content answer mode)", kind: "deferred" },
  { id: "media", label: "image, video and YouTube analysis", kind: "deferred" },
  { id: "github-clone", label: "GitHub repository cloning", kind: "deferred" },
  { id: "commands", label: "the extension's commands and shortcuts", kind: "deferred" },
  {
    id: "browser-cookies",
    label: "browser-cookie, browser-profile and keyring sign-in",
    kind: "excluded",
  },
  {
    id: "credential-commands",
    label: "credential commands (a key written as `!command`)",
    kind: "excluded",
  },
] as const satisfies readonly WebToolUnavailableFeature[]);

/** What the model is told about web search. */
export interface WebSearchBrief {
  /** Runtime name of the search tool, so the brief names what it can call. */
  toolName: string;
  /**
   * The providers actually reachable, in the order they are tried. Empty when
   * nothing is configured — the extension then picks on its own.
   */
  providers: Array<{ id: string; label: string; blurb: string; paid: boolean }>;
}
