/**
 * A client frame, with what it carries as frames of their own: the requests of
 * a hello (#6278) and the message of a combined save and send (#6281). A test
 * that counts requests or messages sees each once, whichever way it was sent.
 */
export function carriedFrames<T extends { type: string }>(raw: unknown): T[] {
  const frame = JSON.parse(String(raw)) as T & {
    bootstrap?: { requests?: T[] };
    message?: T;
  };
  return [
    frame,
    ...(frame.type === "client_hello" ? (frame.bootstrap?.requests ?? []) : []),
    ...(frame.type === "draft_save_and_send" && frame.message ? [frame.message] : []),
  ];
}
