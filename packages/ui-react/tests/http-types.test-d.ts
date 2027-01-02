/**
 * The server and the client read one declaration of each shared HTTP payload
 * (#2533). A copy on either side that drifts fails to compile here, and so
 * does an SDK declaration that no longer matches what the CLI prints.
 */

import type { BrainStats as CliStats, SearchResult as CliSearchResult } from "@schlessera/brain";
import type {
  BrainSearchResult,
  BrainStats,
  BrainStatsHistory,
  PiAuthProviderStatus,
  PiLoginFlow,
} from "@schlessera/brain-ui-sdk/http";
import type { PiAuth } from "@schlessera/brain-backend-pi";
import type { StatsHistory as CliStatsHistory } from "../../core/src/lib/stats-history.js";
import type { BrainClient } from "../../ui-server/src/brain/client.js";
import type { BrainApi } from "../src/lib/api-client.js";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;
type Extends<A, B> = A extends B ? true : false;
type Answer<F extends (...args: never[]) => Promise<unknown>> = Awaited<ReturnType<F>>;

export type ServerAndClientAgree = [
  Assert<Equal<Answer<BrainClient["search"]>, Answer<BrainApi["brainSearch"]>>>,
  Assert<Equal<Answer<BrainClient["stats"]>, Answer<BrainApi["brainStats"]>>>,
  Assert<Equal<Answer<BrainClient["statsHistory"]>, Answer<BrainApi["brainStatsHistory"]>>>,
];

/** The CLI owns these shapes; the SDK cannot import them, so it is checked against them. */
export type SdkMatchesCli = [
  Assert<Extends<CliStats, BrainStats>>,
  Assert<Extends<BrainStats, CliStats>>,
  Assert<Equal<keyof CliStats, keyof BrainStats>>,
  Assert<Extends<CliStatsHistory, BrainStatsHistory>>,
  Assert<Extends<CliSearchResult, BrainSearchResult>>,
];

/** pi declares its own public sign-in types; the host passes them through. */
export type SdkMatchesPi = [
  Assert<Extends<Answer<PiAuth["status"]>[number], PiAuthProviderStatus>>,
  Assert<Extends<Answer<PiAuth["startLogin"]>, PiLoginFlow>>,
];
