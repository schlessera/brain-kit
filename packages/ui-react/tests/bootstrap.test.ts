import { expect, test } from "bun:test";
import { createBrainUiRoot } from "../src/root.js";

const voice = {
  providers: [],
  dictation: {
    saved: null,
    savedUsable: false,
    host: null,
    effective: null,
    source: "none" as const,
    smart: false,
    revision: "1",
  },
};

test("simultaneous cold reads share bootstrap, keep successes and fall back only for missing sections", async () => {
  for (const mode of ["success", "partial", "legacy", "html", "auth"]) {
    const paths: string[] = [];
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        const path = new URL(url, "http://localhost").pathname;
        paths.push(path);
        if (path === "/api/bootstrap") {
          if (mode === "legacy") return new Response(null, { status: 404 });
          if (mode === "html")
            return new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } });
          if (mode === "auth") return new Response(null, { status: 403 });
          return Response.json({
            sections: {
              voiceProviders: { status: 200, body: voice },
              ...(mode === "success"
                ? { providers: { status: 200, body: { providers: [] } } }
                : {}),
            },
          });
        }
        return Response.json(path === "/api/voice/providers" ? voice : { providers: [] });
      },
    });
    try {
      const read = Promise.all([root.api.voiceProviders(), root.api.providers()]);
      if (mode === "auth") await expect(read).rejects.toMatchObject({ status: 403 });
      else expect(await read).toEqual([voice, { providers: [] }]);
      expect(paths).toEqual([
        "/api/bootstrap",
        ...(mode === "success" || mode === "auth"
          ? []
          : mode === "partial"
            ? ["/api/providers"]
            : ["/api/voice/providers", "/api/providers"]),
      ]);
    } finally {
      root.dispose();
    }
  }
});

test("session history reuses only complete matching details and reads the remaining run on older hosts", async () => {
  for (const legacy of [false, true]) {
    const paths: string[] = [];
    const detail = (id: string) => ({
      runId: id,
      detailPruned: false,
      events: [],
      spans: [
        {
          spanId: id,
          runId: id,
          name: "Voyage",
          kind: "turn",
          origin: "session",
          startedAt: 1,
          outcome: "success",
        },
      ],
      highWaterSeq: 5,
    });
    const root = createBrainUiRoot({
      storage: null,
      request: async (url) => {
        paths.push(url);
        if (url.includes("/runs?"))
          return Response.json({
            history: [
              { runId: "ship" },
              { runId: "sea" },
              { runId: "harbour", detailPruned: true },
            ],
            live: [],
            ...(legacy ? {} : { details: [detail("ship")], omittedRunIds: ["sea"] }),
          });
        return Response.json(detail(url.split("/runs/")[1]!.split("?")[0]!));
      },
    });
    try {
      await root.stores.activity.loadSessionActivityHistory("ithaca");
      expect(root.stores.activity.getState().highWater).toEqual({ ship: 5, sea: 5 });
      expect(paths[0]).toContain("include=spans");
      expect(paths.length).toBe(legacy ? 3 : 2);
      expect(paths.at(-1)).toContain("/runs/sea?");
    } finally {
      root.dispose();
    }
  }
});

test("a context change during a bootstrap read discards the reply without issuing fallback reads", async () => {
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const paths: string[] = [];
  const root = createBrainUiRoot({
    storage: null,
    request: async (url) => {
      if (url.endsWith("/status")) return Response.json({ contentRenderers: [] });
      paths.push(url);
      started.resolve();
      return pending.promise;
    },
  });
  try {
    root.stores.connection.setState({ vpnStatus: "connected", accountKey: "ithaca" });
    const reads = Promise.allSettled([root.api.voiceProviders(), root.api.providers()]);
    await started.promise;
    await root.authLock.expire();
    pending.resolve(new Response(null, { status: 404 }));
    expect((await reads).map((read) => read.status)).toEqual(["rejected", "rejected"]);
    expect(paths.length).toBe(1);
  } finally {
    root.dispose();
  }
});

test("an older host's real static fallback never replaces the sessions or provider list", async () => {
  const { httpContractApp } = await import("../../ui-server/tests/helpers/http-contract-app.js");
  const host = await httpContractApp({ staticRoot: true });
  const paths: string[] = [];
  const root = createBrainUiRoot({
    storage: null,
    request: async (url) => {
      paths.push(url);
      if (url.includes("/bootstrap?")) {
        const html = await host.fetch("/api/unknown-bootstrap");
        expect(html.status).toBe(200);
        expect(html.headers.get("content-type")).toContain("text/html");
        return html;
      }
      return host.fetch(url);
    },
  });
  try {
    const [list, providers] = await Promise.all([
      root.api.sessions(),
      root.api.providers(),
      root.api.voiceProviders(),
    ]);
    expect(list.sessions).toEqual(
      (await (await host.fetch("/api/sessions?includeRetainedConversations=true")).json()).sessions,
    );
    expect(providers.providers).toEqual(
      (await (await host.fetch("/api/providers")).json()).providers,
    );
    expect(paths.length).toBe(4);
  } finally {
    root.dispose();
    await host.close();
  }
});

test("the session list is usable while optional cold reads are still blocked", async () => {
  const started = Promise.withResolvers<string>();
  const pending = Promise.withResolvers<Response>();
  const root = createBrainUiRoot({
    storage: null,
    request: async (url) => {
      if (url.includes("/bootstrap?")) {
        started.resolve(url);
        return pending.promise;
      }
      return Response.json({ sessions: [{ id: "ithaca", title: "Voyage" }] });
    },
  });
  const list = root.stores.sessions.getState().refresh();
  const options = Promise.all([root.api.providers(), root.api.voiceProviders()]);
  try {
    const url = await started.promise;
    await Bun.sleep(0);
    expect(root.stores.sessions.getState()).toMatchObject({
      loaded: true,
      loading: false,
      sessions: [{ id: "ithaca", title: "Voyage" }],
    });
    expect(url).not.toContain("sessions");
  } finally {
    pending.resolve(
      Response.json({
        sections: {
          providers: { status: 200, body: { providers: [] } },
          voiceProviders: { status: 200, body: voice },
        },
      }),
    );
    await Promise.all([list, options]);
    root.dispose();
  }
});
