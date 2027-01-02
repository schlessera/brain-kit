import { retireDictation } from "../voice/dictation-capture.js";
import type { BrainUiServices } from "../root.js";
import { revokeAttachmentUrls } from "../stores/chat-slices/buffers.js";
import { retireFiles } from "./draft-files.js";
import { retirePhotos } from "./draft-photos.js";
import { retireTracks } from "./draft-tracks.js";

/** Only keys proven to belong to the chat are discarded. Independent
 * Activity, Inbox, recordings, saved files and handoff destinations survive. */
export function purgeChat(
  root: BrainUiServices,
  key: string,
  local: boolean,
  confirmed: boolean,
  /** The open view is this chat's: its session, or a voice chat that has none yet. */
  active: boolean,
  /** The ids its drafts had: a new chat's draft can be the chat's by another device's save. */
  gone: ReadonlySet<string> = new Set(),
) {
  const { chat, trackers, followUp, handoff, attachmentReads, sessions, deletions } = root.stores;
  const without = <T>(map: Record<string, T>) => {
    if (!Object.hasOwn(map, key)) return map;
    const { [key]: _gone, ...kept } = map;
    return kept;
  };
  const unbound = <T extends { sessionId?: string | null }>(map: Record<string, T>) =>
    Object.fromEntries(Object.entries(map).filter(([, v]) => v.sessionId !== key));
  retireDictation(root.stores, key, confirmed);
  if (handoff.getState().sheet?.sourceSessionId === key) handoff.getState().close();
  handoff.getState().setRetryOutcome(key, null);
  const rows = deletions.visible(sessions.getState().sessions);
  sessions.setState({ sessions: rows });
  handoff.getState().setLinks(rows);
  // Frames are discarded while the operation is unresolved. Even a
  // positive listing cannot make this transcript current again. Evict it
  // like an inactive buffer, retaining the owner needed for the next read.
  const messages = chat.getState().buffers[key]?.messages;
  if (messages) revokeAttachmentUrls(messages);
  const transcript = (s: ReturnType<typeof chat.getState>) => ({
    buffers: without(s.buffers),
    historyLoads: without(s.historyLoads),
    historySettles: without(s.historySettles),
    historyReplaying: without(s.historyReplaying),
    restoreFailures: without(s.restoreFailures),
  });
  if (!confirmed) {
    // Leave the bound work in place until the host settles the request.
    // Detach its view and remove every navigation path to the content.
    if (active) {
      chat.getState().clearMessages();
      chat.setState({ composerInsert: null });
      deletions.setState({ closedKey: key, closedView: "unconfirmed" });
    }
    chat.setState(transcript);
    return;
  }
  if (key.startsWith("dialogue:")) root.stores.safety.getState().retire(undefined, [key.slice(9)]);
  else root.stores.safety.getState().retire(key);
  if (chat.getState().turnRetries[key]) chat.getState().setTurnRetry(key, null);
  chat.setState((s) => ({
    ...transcript(s),
    historyOwners: without(s.historyOwners),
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
    deletions.setState({
      closedKey: key,
      closedView: local ? "closed" : "other",
    });
  }
  trackers.getState().retire(key);
  followUp.getState().retire(key);
  attachmentReads.setState((s) => ({ reads: without(s.reads), loaded: without(s.loaded) }));
  retireFiles(root, key, gone);
  retirePhotos(root, key);
  retireTracks(root, key, gone);
}
