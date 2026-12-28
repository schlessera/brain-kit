import type { BootstrapSection } from "@schlessera/brain-ui-sdk/protocol";
import { bootstrapResponseSchema } from "@schlessera/brain-ui-sdk/schemas";
import type { ProgressRequestInit } from "./upload-request.js";

type Transport = (url: string, init?: ProgressRequestInit) => Promise<Response>;
const reads = new Map<
  string,
  Extract<BootstrapSection, "sessions" | "providers" | "voiceProviders" | "wikilinks" | "inbox">
>([
  ["/sessions?includeRetainedConversations=true", "sessions"],
  ["/providers", "providers"],
  ["/voice/providers", "voiceProviders"],
  ["/files/wikilinks", "wikilinks"],
  ["/activity/inbox", "inbox"],
]);

/** Aggregate just the independent reads actually requested together by
 * this root. Keep the VPN probe, renderer lookup, abortable reads and
 * the zone-ordered digest visit on their original lifetimes. */
export function bootstrapTransport(
  request: Transport,
  base: () => string,
  scope: () => string | null,
): Transport {
  type Batch = { base: string; scope: string | null; keys: Set<BootstrapSection> };
  let pending: (Batch & { response: ReturnType<typeof send> }) | undefined;
  const check = (batch: Batch) => {
    if (batch.scope !== scope() || batch.base !== base())
      throw new DOMException("Account context changed", "AbortError");
  };
  async function send(batch: Batch) {
    await Promise.resolve();
    if (pending?.keys === batch.keys) pending = undefined;
    check(batch);
    if (batch.keys.size === 1) return;
    const response = await request(batch.base + "/bootstrap?include=" + [...batch.keys].join(","), {
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
    });
    if (
      response.status === 404 ||
      (response.ok && response.headers.get("content-type")?.includes("text/html"))
    )
      return;
    if (!response.ok) return { error: response };
    const parsed = bootstrapResponseSchema.safeParse(await response.json().catch(() => null));
    return parsed.success ? parsed.data : undefined;
  }
  return async (url, init) => {
    const prefix = base();
    const key = url.startsWith(prefix) ? reads.get(url.slice(prefix.length)) : undefined;
    if (
      !key ||
      scope() === null ||
      init?.signal ||
      init?.body ||
      (init?.method ?? "GET") !== "GET" ||
      init?.credentials ||
      init?.cache ||
      (init?.headers &&
        [...new Headers(init.headers)].some(
          ([name, value]) => name !== "content-type" || value !== "application/json",
        ))
    )
      return request(url, init);
    if (!pending || pending.base !== prefix || pending.scope !== scope()) {
      const batch = { base: prefix, scope: scope(), keys: new Set<BootstrapSection>() };
      pending = { ...batch, response: send(batch) };
    }
    const group = pending;
    group.keys.add(key);
    const answer = await group.response;
    check(group);
    if (answer && "error" in answer) return answer.error.clone();
    const section = answer?.sections[key];
    if (!section) return request(url, init);
    if (section.status === 200) {
      const field = {
        sessions: "sessions",
        providers: "providers",
        voiceProviders: "providers",
        wikilinks: "slugs",
        inbox: "intents",
      }[key];
      const body = section.body as Record<string, unknown> | null;
      if (
        field === "slugs"
          ? !body?.slugs || typeof body.slugs !== "object"
          : !Array.isArray(body?.[field])
      )
        return request(url, init);
    }
    return Response.json(section.body, { status: section.status });
  };
}
