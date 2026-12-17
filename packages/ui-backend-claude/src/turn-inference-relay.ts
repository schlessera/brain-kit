import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { existsSync, linkSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import { BackendRequestError } from "@schlessera/brain-ui-sdk/server";
import {
  ANTHROPIC_INFERENCE_ROUTES,
  InferenceRefusalEvidence,
  startInferenceRelay,
  type InferenceRelay,
  type InferenceRelayEvent,
  type InferenceRelayForwarding,
} from "@schlessera/brain-host-runtime/internal";

import { apiKeyRelayCredential, type ApiKeyRelayCredential } from "./api-key-relay.js";
import type { RelayRefusal } from "./host-refusal.js";
import { RelayRefusalLog } from "./relay-refusal-log.js";
import { resolveEnv } from "./config/env.js";
import { authorizeDestination, resolveClaudeHostOAuth } from "./host-oauth.js";
import type { retainNativeRouteInputs } from "./native-route-inputs.js";
import type { BackendLogFn } from "./options.js";
import type { InferenceProfile } from "./profiles.js";
import type { StreamAdapterOptions } from "./stream-adapter.js";
import { selectedInferenceUpstream } from "./sdk-options.js";
import { settingsRefusal, type CliSettingsReport } from "./subscription.js";

/** The host's stored Claude login: masked in a relayed worker, or refused when the brain itself holds it. */
export function hostLoginFile(
  configDirectory: string,
  brainPath: string,
): { mask: string[]; inBrain: boolean } {
  const file = join(configDirectory, ".credentials.json");
  if (!existsSync(file)) return { mask: [], inBrain: false };
  const real = realpathSync(file),
    brain = realpathSync(brainPath);
  return isWithin(brain, real) ? { mask: [], inBrain: true } : { mask: [real], inBrain: false };
}

/** The same endpoint: canonical origin and base path, nothing else. */
export function sameRoute(value: unknown, selected: string): boolean {
  try {
    const url = new URL(String(value)),
      expected = new URL(selected);
    return (
      typeof value === "string" &&
      url.origin === expected.origin &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname.replace(/\/+$/, "") === expected.pathname.replace(/\/+$/, "")
    );
  } catch {
    return false;
  }
}

type Environment = Record<string, string | undefined>;

/** What marks an Anthropic login token: a subscription credential wherever it travels (#5573). */
const ANTHROPIC_LOGIN = "sk-ant-oat";
/**
 * The billing class of a profile's own credential as the relay sends it
 * (#5573), header by header: one that carries an Anthropic login token is a
 * subscription credential, any other is a key. Headers of both classes have
 * no class (null).
 */
function profileCredentialBilling(
  headers: Readonly<Record<string, string>>,
): "subscription" | "api" | null {
  const classes = new Set(
    Object.values(headers).map((value) =>
      value.includes(ANTHROPIC_LOGIN) ? ("subscription" as const) : ("api" as const),
    ),
  );
  return classes.size === 1 ? [...classes][0]! : null;
}

/**
 * Every stream adapter option that reads one turn's relay evidence (#5690 review): the turn's failure and the host's
 * marker on a tool result that repeats a relay refusal. `relay` is read at each call, since the relay starts after the
 * adapter exists. Wired as one, so a turn gets all of them or, without a relay, none.
 */
export function relayAdapterOptions(
  relay: () => TurnInferenceRelay | undefined,
): Pick<StreamAdapterOptions, "claimRelayRefusal" | "claimRelayStop" | "relayRefusalDuring"> {
  return {
    claimRelayRefusal: (text, requestId) => relay()?.claimRefusal(text, requestId),
    claimRelayStop: () => relay()?.claimStop(),
    relayRefusalDuring: (since, text, alone) => relay()?.refusalDuring(since, text, alone),
  };
}

/**
 * The host inference relay of one interactive turn whose host prepared its
 * egress: the relay holds the credential, the worker reaches it through a
 * socket in its egress directory, and no credential leaves the relay until
 * the prompt gate has qualified the CLI's native settings.
 */
export class TurnInferenceRelay {
  /** The host-prepared egress; without it the turn runs no relay. */
  readonly egress: NonNullable<StartTurnRequest["workerSandbox"]>["egress"] | undefined;
  /** An API-billed profile's own key: declared by the host together with its route. */
  readonly apiCredential: ApiKeyRelayCredential | undefined;
  readonly hostLogin: { mask: string[]; inBrain: boolean } | undefined;
  readonly selectedUpstream: string;
  /** The worker's base URL: the relay's socket, at the selected route's path. */
  baseUrl = "http://localhost";
  /** What this turn's relay refused and forwarded, as its runtime's failures are bound to it (#5612 item 63). */
  readonly #evidence = new InferenceRefusalEvidence();
  /**
   * The refusal a live turn's runtime error explains, handed over once (#5612 items 50, 55, 63 and 78): the evidence a
   * runtime error needs to be the host's refusal, since the relay's text is a provider's too. `text` is the error as
   * the runtime reported it and `requestId` the request identifier it reported with it: one that repeats a refusal's
   * identity is that refusal's, and one that repeats none is bound by order, the rule pi shares
   * (`InferenceRefusalEvidence`, `packages/host-runtime/src/server/inference-relay.ts`). Each call spends what it
   * explains, so a later failure needs another refusal.
   */
  claimRefusal(text: string, requestId?: string): RelayRefusal | undefined {
    const refusal = this.#evidence.claim(text, requestId);
    return refusal ? { reason: refusal.reason } : undefined;
  }

  /**
   * The relay's own stop of a forwarded stream that a runtime error worded as a lost connection explains, handed over
   * once and spent (#5612 item 77): the runtime never reads the stop's words, only a broken stream.
   */
  claimStop(): RelayRefusal | undefined {
    const stop = this.#evidence.claimStop();
    return stop ? { reason: stop.reason } : undefined;
  }

  /** Every refusal this relay answered, read without spending it, to bind a tool's result to one (#5690). */
  readonly #refusals = new RelayRefusalLog();

  /** The refusal this relay answered at or after `since` that a tool's result `text` repeats (`RelayRefusalLog`). */
  refusalDuring(
    since: number,
    text: string,
    alone?: (at: number) => boolean,
  ): RelayRefusal | undefined {
    return this.#refusals.during(since, text, alone);
  }

  /** Causes already logged as refused before their audit line settled (#5612 item 47): one WARN per cause. */
  readonly #unsettled = new Set<string>();
  readonly #log: BackendLogFn | undefined;
  routeInputs: Awaited<ReturnType<typeof retainNativeRouteInputs>> | undefined;
  #relay: InferenceRelay | undefined;
  #link: string | undefined;
  #authorized = false;
  readonly #startupTiming: StartTurnRequest["startupTiming"];
  readonly #configDirectory: string;
  readonly #turnEnvironment: Environment | undefined;
  readonly #authorizedOrigins: ReturnType<typeof resolveEnv>["claudeOAuthOrigins"];
  readonly #recipient:
    | NonNullable<StartTurnRequest["workerSandbox"]>["inferenceRecipient"]
    | undefined;
  readonly #reportOrigin: StartTurnRequest["inferenceRelayOrigin"];
  /**
   * The class of what every request sends (#5573), null when the profile's
   * credential has none, such as a login token and an API key together: the
   * turn runs, and the host names no Google training recipient for it. The
   * profile's credential is read once, when the relay is built, so each
   * request carries the same headers; the host login is a login on every
   * request.
   */
  readonly #billing: "subscription" | "api" | null;

  /** Selects the route and credential; starts nothing (see `start`). */
  constructor(inputs: {
    req: StartTurnRequest;
    profile: InferenceProfile;
    turnEnvironment: Environment | undefined;
    brainPath: string;
    log?: BackendLogFn;
  }) {
    const { req, profile, turnEnvironment } = inputs;
    this.#log = inputs.log;
    this.#startupTiming = req.startupTiming;
    this.#turnEnvironment = turnEnvironment;
    this.egress = !req.autonomous ? req.workerSandbox?.egress : undefined;
    // Only what the profile itself declares: an ambient credential never rides along.
    this.apiCredential =
      this.egress && profile.billing === "api"
        ? apiKeyRelayCredential(profile.id, profile.buildEnv())
        : undefined;
    // What the relay sends, not what the profile declares (#5573): a login token through ANTHROPIC_AUTH_TOKEN is a
    // login. A profile that sends a login token and a key together has no class, which is reported, not refused.
    this.#billing = this.apiCredential
      ? profileCredentialBilling(this.apiCredential.headers)
      : "subscription";
    this.#configDirectory = resolve(
      turnEnvironment?.CLAUDE_CONFIG_DIR || join(turnEnvironment?.HOME || homedir(), ".claude"),
    );
    this.hostLogin = this.egress
      ? hostLoginFile(this.#configDirectory, inputs.brainPath)
      : undefined;
    // The server selects the route: the profile's baseUrl, else the host's
    // ANTHROPIC_BASE_URL. Only the host's explicit list authorizes a custom
    // origin to receive the login (docs/decisions/claude-code-runtime.md).
    this.selectedUpstream = selectedInferenceUpstream(turnEnvironment);
    // Provider folders admitted for a proven recipient (#2695): only its relay may carry this turn.
    this.#recipient = !req.autonomous ? req.workerSandbox?.inferenceRecipient : undefined;
    if (this.#recipient && !this.egress)
      throw new BackendRequestError(
        "This turn's provider folders were admitted for a recipient, but it has no inference relay to hold it to.",
      );
    this.#reportOrigin = !req.autonomous ? req.inferenceRelayOrigin : undefined;
    this.#authorizedOrigins = resolveEnv().claudeOAuthOrigins;
  }

  /**
   * Start the relay and link its socket into the egress directory. Each
   * handle is owned as soon as it exists, so `stop` and `unlink` release a
   * relay whose start failed part way.
   */
  start(): void {
    const egress = this.egress;
    if (!egress) return;
    this.#relay = startInferenceRelay({
      upstream: this.selectedUpstream,
      routes: ANTHROPIC_INFERENCE_ROUTES,
      egress,
      received: (path) => {
        if (!path.endsWith("/count_tokens")) this.#startupTiming?.received();
      },
      ...(this.#recipient ? { recipientOrigin: this.#recipient.origin } : {}),
      observe: (event) => this.observe(event),
      forwarding: (sent) => this.forwarding(sent),
      credentials: async (signal, target) => {
        if (!this.#authorized) throw new Error("Native inference has not passed its prompt gate");
        this.routeInputs?.assertUnchanged();
        if (this.apiCredential) return this.apiCredential.headers;
        return {
          authorization: (
            await resolveClaudeHostOAuth(
              this.#configDirectory,
              this.#turnEnvironment ?? {},
              { origin: target.origin, authorizedOrigins: this.#authorizedOrigins },
              signal,
            )
          ).authorization,
        };
      },
    });
    this.baseUrl = `http://localhost${new URL(this.selectedUpstream).pathname.replace(/\/+$/, "")}`;
    this.#link = join(egress.dir, "inference.sock");
    linkSync(this.#relay.socketPath, this.#link);
    // The one origin this relay forwards to, whatever the provider folders, and the class of what it
    // sends: the profile's own credential as its headers carry it, else the host login (#5573), or none.
    // The host names the turn's Google training recipient from them (#5550). A report that fails names nothing.
    try {
      this.#reportOrigin?.(new URL(this.selectedUpstream).origin, this.#billing);
    } catch {
      /* The host names no recipient. */
    }
  }

  /**
   * The relay's observer, for each request it forwards, refuses or whose forwarded stream fails (#5612 items 17, 47
   * and 63): a refusal is the evidence a live turn's failure needs to be the host's (item 50) and its cause names it,
   * until the failure it explains spends it (`claimRefusal`); and one answered before what it recorded settled
   * (`recording: "unsettled"`, its Google audit line) is logged at WARN once per cause, by its code alone, since that
   * line may be missing. A restricted autonomous turn's relay reports here too.
   */
  observe(event: InferenceRelayEvent): void {
    this.#evidence.observe(event);
    this.#refusals.observe(event);
    if (event.outcome !== "refused") return;
    const code = event.denialReason ?? "unknown";
    if (event.recording !== "unsettled" || this.#unsettled.has(code)) return;
    this.#unsettled.add(code);
    try {
      this.#log?.(
        "warn",
        `A model request was refused (${code}) before its audit line was recorded; the audit line may be missing.`,
        { reason: code },
      );
    } catch {
      /* Observability must not fail the observed turn. */
    }
  }

  /**
   * Each request the relay sends upstream, before it leaves (#5612 F1 review F1): a refusal identity it carries to the
   * provider can no longer bind a failure, since a provider error could repeat it. A restricted autonomous turn's relay
   * hands its requests here too.
   */
  forwarding(sent: InferenceRelayForwarding): void {
    this.#evidence.forwarding(sent);
  }

  /**
   * Qualify the CLI's native settings for this prepared transport. The
   * server's route must be authorized for the host login, and native
   * settings may repeat that route but never replace it. Returns why the
   * transport is refused, or undefined once the relay may hand out its
   * credential.
   */
  qualify(
    settings: CliSettingsReport | undefined,
    subscriptionOnly: boolean,
    pinnedSettingsEnv: Readonly<Record<string, string>> | undefined,
  ): string | undefined {
    try {
      this.routeInputs?.assertUnchanged();
    } catch {
      return "native inference settings changed during startup";
    }
    if (
      !Array.isArray(settings?.sources) ||
      settings.sources.some(
        (source) =>
          !["projectSettings", "flagSettings", "policySettings"].includes(source.source ?? ""),
      )
    ) {
      return "the native inference settings sources are not qualified for this prepared transport";
    }
    if (this.hostLogin?.inBrain)
      return "the host's Claude login is inside the brain, where the worker can read it; move the Claude config directory out of the brain";
    // A settings credential or helper would stand in for the relay's placeholder.
    const credentialConflict = subscriptionOnly
      ? null
      : settingsRefusal(settings, pinnedSettingsEnv);
    if (credentialConflict) return credentialConflict;
    try {
      if (!this.apiCredential)
        authorizeDestination({
          origin: new URL(this.selectedUpstream).origin,
          authorizedOrigins: this.#authorizedOrigins,
        });
    } catch {
      return "the selected inference origin is not authorized to receive the host Claude login; list its exact origin in BRAIN_UI_CLAUDE_OAUTH_ORIGINS";
    }
    for (const source of settings?.sources ?? []) {
      const value = source.settings?.env?.ANTHROPIC_BASE_URL;
      // Native settings may repeat the server's route, never replace it.
      if (
        value !== undefined &&
        value !== "" &&
        !(source.source === "flagSettings" && value === this.baseUrl) &&
        !sameRoute(value, this.selectedUpstream)
      ) {
        return "the native inference source selects a destination not qualified for this prepared transport";
      }
    }
    if (settings?.effective?.env?.ANTHROPIC_BASE_URL !== this.baseUrl) {
      return "native settings refused the prepared inference transport";
    }
    const discovery = pinnedSettingsEnv?.ENABLE_TOOL_SEARCH;
    if (discovery !== undefined && settings?.effective?.env?.ENABLE_TOOL_SEARCH !== discovery)
      return "native settings refused the retained tool-search selection";
    this.#authorized = true;
    return undefined;
  }

  stop(): unknown {
    return this.#relay?.stop();
  }

  unlink(): void {
    if (this.#link) rmSync(this.#link, { force: true });
  }
}
