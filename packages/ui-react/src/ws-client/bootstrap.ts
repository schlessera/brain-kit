import {
  type BootstrapRequest,
  type ClientBootstrap,
  type ServerHello,
} from "@schlessera/brain-ui-sdk/protocol";
import type { BrainUiServices } from "../root.js";
import { restorationOf } from "../stores/chat-state.js";
import type { AccountServices } from "./account.js";
import type { HistoryPages } from "./history-pages.js";
import type { HistoryReplay } from "./history-replay.js";
import type { ReconnectHealing } from "./reconnect.js";
import { sessionActivity } from "./session-activity.js";
import { hasConnectionGate, keepsAccount, verifiedLogin } from "./startup.js";

/**
 * What a connection asks for in its own hello (#6278), so the answers arrive
 * with the host's greeting instead of a round trip after it.
 *
 * This only predicts. Restoration, healing, the inbox, activity and safety
 * each still make their request when it is due, and the SDK's client sends the
 * ones the host has not answered. A wrong prediction costs a repeated answer.
 */
export function createBootstrap(
  root: BrainUiServices,
  deps: {
    historyOwnerFor: (sessionId: string) => string | undefined;
    healing: Pick<ReconnectHealing, "resumes">;
    history: Pick<HistoryReplay, "inHello">;
    pages: Pick<HistoryPages, "inHello">;
    services: AccountServices;
  },
) {
  /** The newest greeting on this root, for what its host offers. */
  let greeting: ServerHello | null = null;

  /** The chat this page resumes as soon as a socket is usable. */
  function resumes(): string | null {
    const sessionId =
      restorationOf(root.stores.chat.getState())?.sessionId ?? deps.healing.resumes();
    return sessionId && !deps.historyOwnerFor(sessionId) && !root.stores.deletions.hidden(sessionId)
      ? sessionId
      : null;
  }

  /** The login this connection must have, once the account is settled. */
  function principal(): string | null {
    if (!hasConnectionGate(root)) return greeting?.principalKey ?? null;
    const login = verifiedLogin(root);
    return login && keepsAccount(root, login.account) ? login.principal : null;
  }

  function inbox(hello: ServerHello): BootstrapRequest[] {
    if (hello.capabilities?.inbox !== true) return [];
    const { continuation } = root.stores.inbox.getState();
    // A host that reads this at all reads a cursor in it.
    return (["actions", "queue"] as const).map((view) => ({
      type: "inbox_subscribe",
      view,
      ...continuation(view),
    }));
  }

  return {
    resumes,
    greeted(hello: ServerHello): void {
      greeting = hello;
    },
    clear(): void {
      greeting = null;
    },
    offer(): ClientBootstrap | null {
      const principalKey = principal();
      if (!principalKey) return null;
      const requests: BootstrapRequest[] = [];
      const resumed = resumes();
      if (resumed)
        requests.push(
          deps.pages.inHello(resumed) ??
            deps.history.inHello({ type: "session_resume", sessionId: resumed }, principalKey),
        );
      // Subscriptions only as this login's last host offered them.
      if (greeting?.principalKey === principalKey) {
        const active = root.stores.chat.getState().activeSessionId;
        // As the outbound path: while a chat is checked for deletion, only its history is asked for.
        const { deletions } = root.stores;
        const open =
          active && !deletions.hidden(active) && !deletions.getState().validating.has(active);
        if (greeting.capabilities?.activity === true && open)
          requests.push(sessionActivity(active));
        requests.push(...inbox(greeting));
        const safety = open ? deps.services.safety.inHello(greeting) : null;
        if (safety) requests.push(safety);
      }
      return requests.length > 0 ? { principalKey, requests } : null;
    },
  };
}
