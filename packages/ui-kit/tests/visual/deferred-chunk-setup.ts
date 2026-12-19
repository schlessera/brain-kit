import { beforeAll } from "vitest";
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import { preloadDeferredChunks } from "../../../ui-react/tests/browser/deferred-chunks.ts";

// Before the first test of every browser file, load every deferred ui-react
// surface the file's modules registered, so no wait meets a cold chunk
// (#6552). The watchdog only stops a hang: the first file on a fresh dev
// server transforms every chunk module.
beforeAll(() => preloadDeferredChunks(), watchdogMs(60_000));
