/**
 * Asking for a finished export's file through the real client, the real
 * routes and a real store (#2778). An answer to HEAD has a status and no
 * body, so the client has to find the name of the refusal itself.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import type { SessionExportCopyRefusal } from "@schlessera/brain-ui-sdk/protocol";
import { until } from "../../../tests/helpers/until";
import { createSessionExportRoutes } from "../../ui-server/src/routes/session-exports.js";
import type { SessionExports } from "../../ui-server/src/session-evidence/exports.js";
import {
  admitted,
  ExportsHost,
  opened,
  SETTINGS,
  TELEMACHUS,
} from "../../ui-server/tests/helpers/exports-fixture.js";
import { createBrainApi } from "../src/lib/api-client.js";
import {
  describeSessionExportFailure,
  downloadSessionExport,
  type SessionExportFailure,
} from "../src/lib/session-export.js";

const { sessionId } = TELEMACHUS;
let host: ExportsHost, service: SessionExports, answers: string[], down: boolean;
beforeEach(() => {
  host = new ExportsHost();
  service = host.service({}, { authorize: () => !host.refused.has("everyone") });
  answers = [];
  down = false;
});
afterEach(() => host.close());

const ask = (
  exportId: string,
  routes: Pick<Hono, "request"> = createSessionExportRoutes(service),
) =>
  downloadSessionExport(
    createBrainApi(
      () => "/api",
      async (url, init) => {
        if (down) {
          answers.push(`${init?.method ?? "GET"} unanswered`);
          throw new TypeError("Failed to fetch");
        }
        const response = await routes.request(url.replace(/^\/api/, ""), init);
        answers.push(`${init?.method ?? "GET"} ${response.status}`);
        return response;
      },
    ),
    sessionId,
    exportId,
  );
const refused = (
  code: SessionExportCopyRefusal["code"],
  retry: boolean,
  more: Partial<SessionExportCopyRefusal> = {},
): SessionExportFailure => ({ kind: "refused", refusal: { code, retry, ...more } });

describe("a download that would not start says why", () => {
  test("expired", async () => {
    const { id } = await host.finish(service);
    host.clock.advance(SETTINGS.ttlMs);
    const failure = await ask(id);
    expect(answers).toEqual(["HEAD 410", "GET 200"]);
    expect(failure).toEqual(refused("expired", false));
    expect(describeSessionExportFailure(failure!).text).toContain("Prepare a new one");
  });

  test("access that ended", async () => {
    const { id } = await host.finish(service);
    host.refused.add("everyone");
    expect(await ask(id)).toEqual(refused("not-permitted", false));
    expect(answers).toEqual(["HEAD 403", "GET 403"]);
  });

  test("an id this server does not know, unlike a server without exports", async () => {
    expect(await ask("0".repeat(32))).toEqual(refused("unknown-export", false));
    expect(await ask("0".repeat(32), new Hono())).toEqual({ kind: "unsupported" });
  });

  test("still being prepared", async () => {
    host.source.hold();
    const { id } = admitted(service.start(TELEMACHUS));
    await until(() => host.source.opened === 1, "the preparation to read");
    expect(await ask(id)).toEqual(refused("preparation-busy", true));
  });

  test("discarded, lost, and every download slot taken", async () => {
    const lost = await host.finish(service);
    rmSync(join(host.store, `${lost.id}.jsonl`));
    await service.open(TELEMACHUS, lost.id);
    expect(await ask(lost.id)).toEqual(refused("artifact-lost", true));
    const discarded = await host.finish(service);
    await service.cancel(TELEMACHUS, discarded.id);
    expect(await ask(discarded.id)).toEqual(refused("cancelled", true));
    const { id } = await host.finish(service);
    const held = [
      await opened(service.open(TELEMACHUS, id)),
      await opened(service.open(TELEMACHUS, id)),
    ];
    expect(await ask(id)).toEqual(refused("transfer-busy", true));
    for (const { stream } of held) await stream.cancel();
  });

  test("a store that cannot be used, and a server that does not answer or fails", async () => {
    const { id } = await host.finish(service);
    await service.close();
    expect(await ask(id)).toEqual(
      refused("store-unavailable", true, { reason: "closing" }) as never,
    );
    const failing = new Hono().all("*", (c) => c.text("Internal Server Error", 500));
    expect(await ask(id, failing)).toEqual({ kind: "unreachable" });
    down = true;
    answers = [];
    expect(await ask(id)).toEqual({ kind: "unreachable" });
    expect(answers, "a silent server is not asked again").toEqual(["HEAD unanswered"]);
  });

  test("a server that fails while the file is ready is not called busy", async () => {
    const { id } = await host.finish(service);
    const routes = new Hono()
      .use("*", async (c, next) => (c.req.path.endsWith("/file") ? c.body(null, 502) : next()))
      .route("/", createSessionExportRoutes(service));
    expect(await ask(id, routes)).toEqual({ kind: "unreachable" });
    expect(answers).toEqual(["HEAD 502", "GET 200"]);
  });
});
