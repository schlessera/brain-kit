/**
 * What a transcript message says, in short: a replay rebuilds messages with
 * new ids, so the anchor is a place in the transcript checked against this,
 * and a place that now holds another message is looked for by it.
 */
export function messageFingerprint(m: { role: string; content: string }): string {
  let h = 5381;
  const text = m.content.slice(0, 400);
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return `${m.role}:${text.length}:${h.toString(36)}`;
}
