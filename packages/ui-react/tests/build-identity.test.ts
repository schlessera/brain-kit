import { describe, expect, test } from "bun:test";

import { ApiRequestError } from "../src/lib/api-client.js";
import { buildCopy, hostBuild, hostBuildFailure } from "../src/lib/build-identity.js";

const COMMIT = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const tab = { release: "0.41.2", sourceCommit: COMMIT };
const host = (software: unknown) => hostBuild({ software });

describe("build identity (#1721)", () => {
  test("equal builds read as one line each and offer nothing", () => {
    expect(buildCopy(tab, host({ release: "0.41.2", sourceCommit: COMMIT }))).toEqual({
      tab: "this tab 0.41.2 · a1b2c3d",
      host: "host 0.41.2 · a1b2c3d",
      differs: false,
    });
  });

  test("another commit or another release differs, whichever is newer", () => {
    const other = "0f1e2d3c4b5a69788796a5b4c3d2e1f001234567";
    expect(buildCopy(tab, host({ release: "0.41.2", sourceCommit: other }))).toMatchObject({
      host: "host 0.41.2 · 0f1e2d3",
      differs: true,
    });
    for (const release of ["0.41.1", "0.42.0"])
      expect(buildCopy(tab, host({ release, sourceCommit: COMMIT })).differs).toBe(true);
  });

  test("a missing or development identity is named, and never a mismatch", () => {
    expect(buildCopy({ release: "0.41.2", sourceCommit: "" }, host(undefined))).toEqual({
      tab: "this tab 0.41.2 · commit not reported",
      host: "host version not reported",
      differs: false,
    });
    expect(buildCopy(tab, host({ release: "0.41.2", sourceCommit: "dev" }))).toMatchObject({
      host: "host 0.41.2 · commit not reported",
      differs: false,
    });
  });

  test("a host nobody signed in to, or that failed, gets no version", () => {
    expect(buildCopy(tab, hostBuildFailure(new ApiRequestError("Unauthorized", 401)))).toEqual({
      tab: "this tab 0.41.2 · a1b2c3d",
      host: "host version · sign in to see",
      differs: false,
    });
    for (const error of [new ApiRequestError("Forbidden", 403), new TypeError("Failed to fetch")])
      expect(buildCopy(tab, hostBuildFailure(error)).host).toBe("host version · not available");
  });

  test("only a release and a commit leave the status, and only when shaped like one", () => {
    const status = {
      version: "ithaca-secret-build",
      runtime: { workerHost: { detail: "/srv/ithaca/oikos" } },
      cronJobs: [{ name: "loom", lastStderr: "token=penelope" }],
      software: {
        release: "0.41.2",
        sourceCommit: COMMIT,
        path: "/srv/ithaca/oikos",
        origin: "https://ithaca.example",
      },
    };
    expect(hostBuild(status)).toEqual({
      state: "known",
      build: { release: "0.41.2", sourceCommit: COMMIT },
    });
    expect(
      hostBuild({
        ...status,
        software: { release: "https://ithaca.example/0.41.2", sourceCommit: "/srv/ithaca/oikos" },
      }),
    ).toEqual({ state: "known", build: { release: null, sourceCommit: null } });
  });
});
