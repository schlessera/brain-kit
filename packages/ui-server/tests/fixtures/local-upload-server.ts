/** A trusted local server in a process of its own, for a test that kills it: prints its port, then serves. */
import { createApp } from "../../src/app";
import { testServerConfig } from "../helpers/test-config";

const [brain, db] = process.argv.slice(2) as [string, string];
const app = await createApp({
  config: testServerConfig(
    { brain, db },
    { BRAIN_UI_MODE: "local", BRAIN_UI_LOCAL_TRUST: brain },
  ),
});
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request, bun) => app.fetch(request, { server: bun }),
  websocket: app.websocket,
});
console.log(`port ${server.port}`);
