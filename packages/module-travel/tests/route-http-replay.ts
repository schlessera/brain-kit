/** Child-process transport replay. No fixture request reaches DNS or the network. */
import { appendFileSync, readFileSync } from "node:fs";

type Reply = {
  status?: number;
  body?: string;
  location?: string;
  /** The code of a connection failure, before any response. */
  error?: string;
  /** The code of a failure after the headers and `body` arrived. */
  bodyError?: string;
  /** How the name lookup right after this request fails, before the next one. */
  nextLookup?: "unresolved" | "private";
};
const replay: { replies: Record<string, Reply>; privateHosts?: string[]; log: string } = JSON.parse(
  readFileSync(process.env.ROUTE_REPLAY!, "utf8"),
);
// Bun's node:dns/promises facade uses this transport. mock.module on that
// builtin leaves its native resolver live in Bun 1.3.14.
let nextLookup: Reply["nextLookup"];
Bun.dns.lookup = async (host: string) => {
  const outcome = nextLookup;
  nextLookup = undefined;
  if (outcome === "unresolved")
    throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
  const hidden = outcome === "private" || replay.privateHosts?.includes(host);
  return [{ address: hidden ? "10.0.0.1" : "93.184.215.14", family: 4, ttl: 60 }];
};
globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const request = new Request(input, init);
  // scrape's "public-only" policy connects to the address it checked and keeps
  // the host name in the Host header and TLS server name. Replies are keyed by
  // the host name; the log also records the address actually connected to.
  const named = new URL(request.url),
    host = request.headers.get("host");
  if (host) named.host = host;
  const url = named.href;
  appendFileSync(
    replay.log,
    JSON.stringify({
      url,
      connectedTo: request.url,
      method: request.method,
      headers: Object.fromEntries(request.headers),
    }) + "\n",
  );
  const reply = replay.replies[url];
  if (!reply) throw new Error(`Unscripted offline route request: ${url}`);
  nextLookup = reply.nextLookup;
  const failure = (code: string) => Object.assign(new TypeError("Offline failure"), { code });
  if (reply.error) throw failure(reply.error);
  let sent = false;
  const cutOff =
    reply.bodyError &&
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) controller.error(failure(reply.bodyError!));
        else controller.enqueue(new TextEncoder().encode(reply.body || "Hold"));
        sent = true;
      },
    });
  return new Response(cutOff || reply.body || "", {
    status: reply.status ?? 200,
    headers: reply.location ? { location: reply.location } : undefined,
  });
}, globalThis.fetch);
