/**
 * What a turn did on the network, as one line at the turn (#6570).
 */
import { useLayoutEffect, useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { NetworkTurnSummary } from "@schlessera/brain-ui-kit";
import type { NetworkTurnTally } from "@schlessera/brain-ui-sdk/protocol";
import { mergeTallies, outcomesFull, shownTally, sitesFull } from "../../lib/network-turns.js";
import { activeChat, useChatStore } from "../../stores/chat-store.js";

/** How a line keeps the transcript still around it. Absent where nothing scrolls. */
export interface NetworkTurnScroll {
  /** Called once per line, before paint, with the line in place. */
  appeared(line: HTMLElement): void;
  /** Called before paint when a line opened or closed: the pressed row stays where it is. */
  toggled(): void;
}

/** `turnId` "" is the shared line of the requests no turn in the transcript can carry. */
function NetworkTurnLine({
  turnId,
  tally,
  counted,
  scroll,
}: {
  turnId: string;
  tally: NetworkTurnTally;
  /** The host's tallies `tally` stands for. */
  counted: readonly NetworkTurnTally[];
  scroll?: NetworkTurnScroll;
}) {
  const open = useChatStore((s) => activeChat(s).networkTurns?.open[turnId] === true);
  const setOpen = useChatStore((s) => s.setNetworkTurnOpen);
  const chatKey = useChatStore((s) => s.activeSessionId);
  const line = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);

  useLayoutEffect(() => {
    if (line.current) scroll?.appeared(line.current);
  }, [scroll]);
  useLayoutEffect(() => {
    if (!pressed.current) return;
    pressed.current = false;
    scroll?.toggled();
  }, [open, scroll]);

  return (
    <div ref={line} data-network-turn-id={turnId}>
      <NetworkTurnSummary
        sites={tally.sites}
        unreported={tally.unreported}
        sitesFull={counted.some(sitesFull)}
        exceptions={tally.exceptions}
        outcomesFull={counted.some(outcomesFull)}
        incomplete={tally.incomplete}
        turnReported={turnId !== ""}
        open={open}
        onOpenChange={(next) => {
          pressed.current = true;
          setOpen(chatKey, turnId, next);
        }}
      />
    </div>
  );
}

export function NetworkTurn({ turnId, scroll }: { turnId: string; scroll?: NetworkTurnScroll }) {
  const host = useChatStore((s) => activeChat(s).networkTurns?.host[turnId]);
  const live = useChatStore((s) => activeChat(s).networkTurns?.live[turnId]);
  const tally = useMemo(() => shownTally(host, live), [host, live]);
  if (!tally) return null;
  return <NetworkTurnLine turnId={turnId} tally={tally} counted={[tally]} scroll={scroll} />;
}

/** One line for all of `turnIds`, never one each. */
export function UnplacedNetworkTurns({
  turnIds,
  scroll,
}: {
  turnIds: readonly string[];
  scroll?: NetworkTurnScroll;
}) {
  const tallies = useChatStore(
    useShallow((s) => {
      const turns = activeChat(s).networkTurns;
      return turnIds.flatMap((id) => [turns?.host[id], turns?.live[id]]);
    }),
  );
  const counted = useMemo(
    () =>
      turnIds
        .map((_, i) => shownTally(tallies[i * 2], tallies[i * 2 + 1]))
        .filter((t): t is NetworkTurnTally => !!t),
    [turnIds, tallies],
  );
  const tally = useMemo(() => mergeTallies(counted), [counted]);
  return <NetworkTurnLine turnId="" tally={tally} counted={counted} scroll={scroll} />;
}
