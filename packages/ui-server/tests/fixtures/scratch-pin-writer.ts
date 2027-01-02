/** One local server's pin store in a process of its own: records `count` chats as fast as it can. */
import { createStaticBackendRegistry } from "../../src/agent/backend";
import { createScratchPins } from "../../src/cron/scratch-pins";
import { makeFakeBackend } from "../helpers/fake-backend";

const [brain, name, count] = process.argv.slice(2) as [string, string, string];
const pins = createScratchPins(brain, createStaticBackendRegistry([makeFakeBackend({ id: "fake" })]), {
  instanceId: name,
  origin: name,
  alive: () => true,
});
console.log("ready");
await Bun.stdin.text();
for (let n = 0; n < Number(count); n++)
  pins.record(`${name}-${n}`, "fake", [
    { role: "assistant", content: `.brain/scratch/${name}-${n}.pdf`, toolCalls: [] },
  ]);
pins.close();
