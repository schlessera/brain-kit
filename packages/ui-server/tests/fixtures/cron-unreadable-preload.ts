/**
 * The cron child's copied input acquisition, with one directory locked in
 * every prepared maintenance view (#5700): `ODYSSEUS_LOCKED_DIRECTORY` names
 * it, relative to the brain. Maintenance execution stays real.
 */
import { spyOn } from "bun:test";
import * as output from "../../../host-runtime/src/server/worker-native-output.js";
import { prepareFixtureNativeWorkerOutput } from "../../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { replaceNativeStartupAcquisitionForFixture } from "../helpers/fixture-native-startup.js";
import { lockPreparedOutput } from "../helpers/unreadable-view.js";

const restore = replaceNativeStartupAcquisitionForFixture();
const locked = process.env.ODYSSEUS_LOCKED_DIRECTORY;
if (!locked) throw new Error("ODYSSEUS_LOCKED_DIRECTORY names the directory to lock");
const prepare = spyOn(output, "prepareNativeWorkerOutput").mockImplementation(
  async (brain, options) =>
    lockPreparedOutput(await prepareFixtureNativeWorkerOutput(brain, options), locked),
);
process.on("exit", () => {
  prepare.mockRestore();
  restore();
});
