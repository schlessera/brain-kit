import { commands } from "vitest/browser";
import type { TestContext } from "vitest";

/** A timed-out test can resume after its cleanup hooks have already run.
 * Refuse that late spawn. If it times out during boot, the hook owns the
 * pending start and can still recover and stop its child (#5609). */
export async function startFixture<T extends { id: string }>(
  ctx: TestContext,
  start: () => Promise<T>,
  stop: (id: string) => Promise<unknown>,
) {
  ctx.signal.throwIfAborted();
  const pending = start();
  let stopped: Promise<void> | undefined;
  const close = () =>
    (stopped ??= pending.then(
      async ({ id }) => {
        await stop(id);
      },
      () => {}, // The caller reports the start failure. No fixture was returned.
    ));
  ctx.onTestFinished(close);
  const fixture = await pending;
  ctx.signal.throwIfAborted();
  return { ...fixture, close };
}

type ConversationStart = Extract<
  Parameters<typeof commands.conversationServer>[0],
  { op: "start" }
>;

export function startConversationFixture(
  ctx: TestContext,
  options: Omit<ConversationStart, "op"> = {},
) {
  return startFixture(
    ctx,
    () => commands.conversationServer({ op: "start", ...options }) as Promise<{ id: string }>,
    (id) => commands.conversationServer({ op: "stop", id }),
  );
}
