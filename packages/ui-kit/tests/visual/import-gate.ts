/// <reference types="@vitest/browser-playwright" />
import type { BrowserCommandContext } from "vitest/node";
import { watchdogMs } from "../../../../scripts/test-deadlines.ts";
import { until } from "../../../../tests/helpers/until.ts";

/** One held module: the browser commands that prove a cold lazy load each install one. */
export interface ImportGate {
  readonly owner: string;
  /** The module's file name without its extension. */
  readonly module: string;
  /** Requests for the module that reached the gate. */
  requests: number;
  /** The test document's own clock when the hold took effect. */
  since: number;
  /** When the hold and the wait for the request end together, on this process's clock. */
  readonly deadline: number;
  release(): void;
  finished: Promise<void>;
  route: Parameters<GateContext["page"]["route"]>[1];
  timer?: ReturnType<typeof setTimeout>;
}

type GateContext = Pick<BrowserCommandContext, "page" | "frame" | "project">;
/** The one gate a page may have, by page. Each command keeps its own. */
export type ImportGates = WeakMap<object, ImportGate>;

const pattern = (module: string) => `**/${module}.*`;
const timeLeft = (gate: ImportGate) => Math.max(1, Math.ceil(gate.deadline - performance.now()));

/**
 * Holds every request for `module` until the gate is released.
 *
 * `page.route()` can return before the test document's requests pass through
 * it. A chunk asked for in the task in which it returned can then skip the
 * gate, and the test waits for a request that never comes (#5921). So the hold
 * is confirmed first: it returns once a request of that document was routed.
 *
 * The page has its gate from the first step on, so a second hold is refused
 * and a `stop` ends one that is still being confirmed. Register the `stop`
 * before the hold: a test can time out in here.
 *
 * `ms` is one watchdog for the hold and `importArrived` together, so that both
 * say what went wrong before the test's own 15 s are over. It grows with those
 * in a run under deliberate load.
 */
export async function holdImport(
  ctx: GateContext,
  gates: ImportGates,
  owner: string,
  module: string,
  ms = 10_000,
): Promise<ImportGate> {
  const other = gates.get(ctx.page);
  if (other) throw new Error(`An import gate is already installed by ${other.owner}`);
  let release!: () => void;
  let finished!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const check = `/import-gate-check/${module}.check`;
  const gate: ImportGate = {
    owner,
    module,
    requests: 0,
    since: 0,
    deadline: performance.now() + watchdogMs(ms, ctx.project.config.env),
    release: () => release(),
    finished: new Promise<void>((resolve) => {
      finished = resolve;
    }),
    route: async (route) => {
      if (new URL(route.request().url()).pathname === check) {
        await route.fulfill({ status: 204, headers: { "x-import-gate": "routed" } });
        return;
      }
      gate.requests++;
      try {
        await held;
        await route.continue();
      } finally {
        finished();
      }
    },
  };
  gates.set(ctx.page, gate);
  try {
    await ctx.page.route(pattern(module), gate.route);
    const frame = await ctx.frame();
    do {
      const routed = await frame.evaluate(
        async ([path, limit]) => {
          const answer = await fetch(path, {
            cache: "no-store",
            signal: AbortSignal.timeout(limit),
          });
          return answer.headers.has("x-import-gate") ? performance.now() : null;
        },
        [check, timeLeft(gate)] as const,
      );
      if (gates.get(ctx.page) !== gate)
        throw new Error(`The import gate for ${module} was stopped before it took effect`);
      if (routed !== null) {
        gate.since = routed;
        return gate;
      }
    } while (performance.now() < gate.deadline);
    throw new Error(`The import gate never took effect: ${module} would not be held`);
  } catch (error) {
    await stopImport(ctx, gates, gate);
    throw error;
  }
}

/**
 * Waits until the held request is there. A document asks for a module once, so
 * a module that loaded without the gate can never reach it: that fails at once
 * and says when it was asked for. One nobody asks for ends the wait at the
 * gate's deadline.
 */
export async function importArrived(ctx: GateContext, gate: ImportGate): Promise<void> {
  let loaded: number | undefined;
  // It stays pending while the module is held, and ends with the document.
  void (await ctx.frame())
    .evaluate(
      (name) =>
        new Promise<number>((resolve) => {
          const file = new RegExp(`/${name}\\.[cm]?[jt]sx?$`);
          new PerformanceObserver((list, observer) => {
            const entry = list.getEntries().find((e) => file.test(new URL(e.name).pathname));
            if (!entry) return;
            observer.disconnect();
            resolve(entry.startTime);
          }).observe({ type: "resource", buffered: true });
        }),
      gate.module,
    )
    .then(
      (at) => {
        loaded = at;
      },
      () => {},
    );
  await until(
    () => gate.requests > 0 || loaded !== undefined,
    `a request for ${gate.module}`,
    timeLeft(gate),
    { env: {} }, // The deadline is scaled already.
  );
  if (gate.requests > 0) return;
  const after = Math.round(loaded! - gate.since);
  throw new Error(
    `The import gate held nothing: ${gate.module} has loaded, requested ` +
      (after < 0 ? `${-after} ms before the hold` : `${after} ms after the hold, past the gate`),
  );
}

/**
 * Lets the module through after 1200 ms. That is a fixture hold, not a
 * settling wait: a test that forgets to await the import must fail its 1000 ms
 * poll even on an idle Vite server with a warm cache.
 */
export function releaseImport(gate: ImportGate): void {
  gate.timer = setTimeout(gate.release, 1200);
}

/** Lets the module through now and removes the gate. */
export async function stopImport(
  ctx: GateContext,
  gates: ImportGates,
  gate: ImportGate,
): Promise<void> {
  // First, so that a hold still being confirmed cannot succeed meanwhile.
  if (gates.get(ctx.page) === gate) gates.delete(ctx.page);
  clearTimeout(gate.timer);
  gate.release();
  if (gate.requests) await gate.finished;
  await ctx.page.unroute(pattern(gate.module), gate.route);
}
