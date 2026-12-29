import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentType,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { PolicyDisc, chatPolicyTitle } from "@schlessera/brain-ui-kit";
import { eagerLazyChunk } from "../../lib/lazy-chunk.js";
import { LazyChunkBoundary } from "../layout/lazy-chunk-boundary.js";
import {
  useChatPolicyFacts,
  useChatProfileSlot,
  type ChatPolicyControlProps,
  type ChatPolicyFactsResult,
  type ChatProfileSlot,
} from "./chat-policy-state.js";

export interface ChatPolicySheetProps extends ChatPolicyControlProps {
  factsResult: ChatPolicyFactsResult;
  navigation: {
    request: string;
    scope: string;
    targetKey: string;
    /** Opened for the chat's own settings: its Limits view, on the repositories' choice. */
    limits?: boolean;
  } | null;
  panelId: string;
  profile: ChatProfileSlot | null;
  disc: RefObject<HTMLButtonElement | null>;
  announced: string;
  say: (text: string) => void;
}

const LazyChatPolicySheet = eagerLazyChunk(() =>
  import("./chat-policy.js").then((m) => ({ default: m.ChatPolicySheet })),
);

/**
 * Lightweight chat policy disc + live region shell. The heavy policy panel,
 * host rules, safety reviewer and overview/detail views load only once the
 * panel is first opened (or synchronously when a caller passes `Sheet`).
 */
export function ChatPolicyDisc({
  Sheet = LazyChatPolicySheet,
  ...p
}: ChatPolicyControlProps & { Sheet?: ComponentType<ChatPolicySheetProps> }) {
  const factsResult = useChatPolicyFacts();
  const panelId = useId();
  const { facts, auth } = factsResult;
  const profile = useChatProfileSlot()?.value ?? null;
  const strict = profile?.chat.profile === "strict";
  const disc = useRef<HTMLButtonElement>(null);
  const { open, target, targetScope } = p.controller;
  // The sheet may still be loading. Once a request crosses histories its
  // selection is gone, even if the original history returns before mount.
  const [navigation, setNavigation] = useState<ChatPolicySheetProps["navigation"]>(null);
  const requested = target?.join(" ") ?? "";
  const request = `${p.controller.request ?? 0}\0${requested}`;
  const { scope } = factsResult;
  if (!open && navigation) setNavigation(null);
  else if (open && (navigation?.request !== request || navigation.scope !== scope))
    setNavigation({
      request,
      scope,
      targetKey:
        navigation?.request !== request && (targetScope ?? scope) === scope ? requested : "",
      // A chat switch with the panel open is not that request again.
      limits: navigation?.request !== request && p.controller.limits,
    });
  const [everOpened, setEverOpened] = useState(open);
  const [loadFailed, setLoadFailed] = useState(false);
  if (open && !everOpened) {
    setEverOpened(true);
    if (loadFailed) setLoadFailed(false);
  } else if (!open && loadFailed) {
    setLoadFailed(false);
    setEverOpened(false);
  }

  const [announced, setAnnounced] = useState("");
  // An event's words: the region empties first, so the same words said again
  // ("Rule removed" for a second host) are a change it announces (#5987 review).
  // Called only from settled async work, never while React renders.
  const say = useCallback((text: string) => {
    flushSync(() => setAnnounced(""));
    setAnnounced(text);
  }, []);

  useEffect(() => {
    if (open) profile?.refresh();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- refresh profile facts only when the policy panel opens, not on every profile object update.
  }, [open]);
  useEffect(() => {
    if (auth !== "active") p.controller.close();
  }, [auth, p.controller]);

  // One polite announcement per settled state: a refresh that passes through
  // "unknown" for a moment says nothing.
  const title = chatPolicyTitle(facts.state, { count: facts.count, strict });
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const timer = setTimeout(() => setAnnounced(`Chat policy: ${title}`), 700);
    return () => clearTimeout(timer);
  }, [title]);

  const fallbackLive = (
    <p role="status" aria-live="polite" className="sr-only" data-chat-policy-live="">
      {announced}
    </p>
  );

  return (
    <>
      <PolicyDisc
        ref={disc}
        state={facts.state}
        count={facts.count}
        strict={strict}
        expanded={open}
        controls={panelId}
        onClick={() => (open ? p.controller.close() : p.controller.openAt())}
        style={p.style}
      />
      {everOpened ? (
        <>
          {loadFailed ? fallbackLive : null}
          <LazyChunkBoundary
            label="chat-policy"
            variant="dialog"
            title="Chat policy"
            message="Couldn’t load chat policy controls. Retry when back online."
            resetKeys={[open]}
            onError={() => setLoadFailed(true)}
            onReset={() => setLoadFailed(false)}
            onDismiss={() => {
              setLoadFailed(false);
              setEverOpened(false);
              p.controller.close();
            }}
          >
            <Sheet
              {...p}
              factsResult={factsResult}
              navigation={navigation}
              panelId={panelId}
              profile={profile}
              disc={disc}
              announced={announced}
              say={say}
            />
          </LazyChunkBoundary>
        </>
      ) : (
        fallbackLive
      )}
    </>
  );
}
