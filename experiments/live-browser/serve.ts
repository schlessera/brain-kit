/**
 * Serves the prototype viewer on loopback. Run it as a script to hold a
 * session open for a person; see README.md.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { startFixture } from "./fixture.js";
import { LiveSession, VIEWPORTS, type Viewer, type ViewerMessage } from "./session.js";

const html = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,interactive-widget=resizes-content">
<title>Live browser prototype</title><style>body{margin:0;background:#14181f;color:#eee;font:15px sans-serif}
canvas{display:block;width:100%;touch-action:none}#keys{position:fixed;top:0;left:0;width:1px;height:1px;opacity:.01;font-size:16px}
nav{display:flex;flex-wrap:wrap;gap:8px;padding:8px}button{min-height:44px;padding:0 14px}pre{padding:8px;white-space:pre-wrap}</style>
<canvas id=view></canvas><textarea id=keys autocapitalize=off autocomplete=off autocorrect=off></textarea>
<nav><button id=take>Take over</button><button id=back>Hand back</button><button id=type>Keyboard</button>
<button id=full>Full view</button><button id=thumb>Thumbnail</button><button id=stills>Stills</button><button id=measure>Measure 10 s</button></nav>
<pre id=status></pre><script src=/viewer.js></script>`;

export async function serveSession(
  session: LiveSession,
  viewerScript: string,
  report?: (value: unknown) => void,
) {
  const token = randomBytes(24).toString("base64url");
  const expected = Buffer.from(token);
  const server = Bun.serve<{ viewer: Viewer | null }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname === "/live") {
        // Same-origin pages only, then the token arrives as the first message.
        const origin = request.headers.get("origin");
        if (!origin || new URL(origin).host !== request.headers.get("host"))
          return new Response("Forbidden", { status: 403 });
        return server.upgrade(request, { data: { viewer: null } })
          ? undefined
          : new Response("Upgrade required", { status: 426 });
      }
      if (url.pathname === "/viewer.js")
        return new Response(viewerScript, { headers: { "content-type": "text/javascript" } });
      if (url.pathname === "/")
        return new Response(html, {
          headers: { "content-type": "text/html", "referrer-policy": "no-referrer" },
        });
      return new Response("Not found", { status: 404 });
    },
    websocket: {
      maxPayloadLength: 64 * 1024,
      async message(socket, raw) {
        const message = JSON.parse(String(raw)) as
          | ViewerMessage
          | { type: "hello"; token: string }
          | { type: "report"; value: unknown };
        const viewer = socket.data.viewer;
        if (!viewer) {
          const given = Buffer.from(message.type === "hello" ? message.token : "");
          if (given.length !== expected.length || !timingSafeEqual(given, expected))
            return socket.close(4401, "Unauthorized");
          socket.data.viewer = { id: crypto.randomUUID(), send: (data) => void socket.send(data) };
          return session.attach(socket.data.viewer);
        }
        if (message.type === "report") return report?.(message.value);
        if (message.type !== "hello") await session.receive(viewer, message);
      },
      async close(socket) {
        if (socket.data.viewer) await session.detach(socket.data.viewer);
      },
    },
  });
  return { port: server.port!, token, stop: () => server.stop(true) };
}

if (import.meta.main) {
  const viewport = process.argv[2] === "mobile" ? "mobile" : "desktop";
  const scene = process.argv[3] ?? "tap";
  const fixture = startFixture();
  const session = await LiveSession.open(
    `${fixture.origin}/${scene === "form" ? "form" : `stream?scene=${scene}`}`,
    viewport,
  );
  // `run.sh` bundles the viewer beside this script; a checkout builds it here.
  const bundled = Bun.file(new URL("./viewer.js", import.meta.url));
  const viewer = (await bundled.exists())
    ? bundled
    : (
        await Bun.build({
          entrypoints: [new URL("./viewer.ts", import.meta.url).pathname],
          target: "browser",
        })
      ).outputs[0]!;
  const served = await serveSession(session, await viewer.text(), (value) =>
    console.log(JSON.stringify({ viewport, scene, size: VIEWPORTS[viewport], value })),
  );
  console.log(`http://127.0.0.1:${served.port}/#${served.token}`);
  process.once("SIGTERM", () => void session.dispose().then(() => process.exit(0)));
}
