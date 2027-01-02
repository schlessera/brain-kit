/**
 * Every browser project except endurance, in one Vitest process. ui-react owns
 * its projects and ui-kit its own; `scripts/visual.mjs` and the spec listings
 * run both through this config, so `--shard` balances one combined file list
 * and a mixed selection needs one server. It lives here because ui-react
 * depends on ui-kit and never the reverse.
 */
import kit from "../ui-kit/vitest.config.ts";
import { suiteConfig } from "../ui-kit/tests/visual/browser-suite.ts";
import consumer from "./vitest.config.ts";

export default suiteConfig([...consumer.test.projects, ...kit.test.projects]);
