import type { BrainUiServices } from "../root.js";
import { revokeAttachmentUrls } from "../stores/chat-slices/buffers.js";
import { retireFiles } from "./draft-files.js";
import { retireTracks } from "./draft-tracks.js";

/** Only keys proven to belong to the chat are discarded. Independent
 * Activity, Inbox, recordings, saved files and handoff destinations survive. */
export function purgeChat(root: BrainUiServices, key: string, local: boolean, confirmed: boolean) {
  const { chat, trackers, followUp, handoff, attachmentReads, sessions, deletions, voice } =
    root.stores;
  const without = <T>(map: Record<string, T>) => {
    if (!Object.hasOwn(map, key)) return map;
    const { [key]: _gone, ...kept } = map;
    return kept;
  };
  const unbound = <T extends { sessionId?: string | null }>(map: Record<string, T>) =>
    Object.fromEntries(Object.entries(map).filter(([, v]) => v.sessionId !== key));
  const active = chat.getState().activeSessionId === key;
  if (key.startsWith("dialogue:")) root.stores.safety.getState().retire(undefined, [key.slice(9)]);
  else root.stores.safety.getState().retire(key);
  const messages = chat.getState().buffers[key]?.messages;
  if (messages) revokeAttachmentUrls(messages);
  if (chat.getState().turnRetries[key]) chat.getState().setTurnRetry(key, null);
  chat.setState((s) => ({
    buffers: without(s.buffers),
    historyOwners: without(s.historyOwners),
    historyLoads: without(s.historyLoads),
    historySettles: without(s.historySettles),
    historyReplaying: without(s.historyReplaying),
    restoreFailures: without(s.restoreFailures),
    backendIds: without(s.backendIds),
    profileIds: without(s.profileIds),
    runStates: without(s.runStates),
    queueNotes: without(s.queueNotes),
    stateRoomAnnouncements: without(s.stateRoomAnnouncements),
    longChatAnnouncements: without(s.longChatAnnouncements),
    stateRooms: without(s.stateRooms),
    contextSizes: without(s.contextSizes),
    networkGrants: without(s.networkGrants),
    googleReadGrants: without(s.googleReadGrants),
    deliveries: unbound(s.deliveries),
    chatReceipts: unbound(s.chatReceipts),
    ...(active ? { composerInsert: null } : {}),
  }));
  if (active) {
    chat.getState().clearMessages();
    voice.getState().setReviewText("");
    deletions.setState({
      closedKey: key,
      closedView: !confirmed ? "unconfirmed" : local ? "closed" : "other",
    });
  }
  trackers.getState().retire(key);
  followUp.setState((s) => ({
    reported: without(s.reported),
    local: without(s.local),
    pending: without(s.pending),
    moving: without(s.moving),
    notices: without(s.notices),
    edits: without(s.edits),
    waiting: without(s.waiting),
    removing: unbound(s.removing),
    announcement: s.announcement?.sessionId === key ? null : s.announcement,
  }));
  attachmentReads.setState((s) => ({ reads: without(s.reads), loaded: without(s.loaded) }));
  if (handoff.getState().sheet?.sourceSessionId === key) handoff.getState().close();
  handoff.getState().setRetryOutcome(key, null);
  const rows = deletions.visible(sessions.getState().sessions);
  sessions.setState({ sessions: rows });
  handoff.getState().setLinks(rows);
  retireFiles(root, key);
  retireTracks(root, key);
}
