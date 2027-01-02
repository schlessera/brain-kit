import type { MessagePart } from "../stores/chat-state.js";

/**
 * The host sends a long row without some of its calls, and with a text that counts
 * them. The page marks that text, so that it is not taken for text of the reply,
 * which can read the same. The mark is never sent.
 */
type Marked = MessagePart & { cutNotice?: true };

export const isCutNotice = (part: MessagePart): boolean => !!(part as Marked).cutNotice;

export const cutNotice = (text: string): MessagePart => {
  const part: Marked = { kind: "text", text, cutNotice: true };
  return part;
};
