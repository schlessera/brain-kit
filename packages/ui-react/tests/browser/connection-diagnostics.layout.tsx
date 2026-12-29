import { afterEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";

import { DevicesAgentsTab } from "../../src/components/settings/devices-agents-tab.js";
import { CLIENT_RELEASE } from "../../src/lib/stats/software.js";
import {
  createTestRoot,
  expectNoAxeViolations,
  installConsumerStyles,
  mount,
  setDocumentTheme,
  sizeViewport,
} from "./harness.js";

installConsumerStyles();
afterEach(() => vi.restoreAllMocks());

const COMMIT = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const SECRET = "/srv/ithaca/oikos";

type Status = () => Response | Promise<Response>;
const status = (software: unknown) => () =>
  Response.json({ software, version: SECRET, cronJobs: [{ name: "loom", lastStderr: SECRET }] });

function diagnostics(answer: Status) {
  const asked: string[] = [];
  const root = createTestRoot({
    config: { sourceCommit: COMMIT },
    request: async (url) => {
      const path = String(url);
      asked.push(path);
      if (path.endsWith("/status")) return answer();
      if (path.endsWith("/principals"))
        return Response.json({
          principals: [
            {
              id: "raft",
              label: "Raft tablet",
              kind: "owner",
              is_own: true,
              created_at: Date.UTC(2026, 6, 12),
              last_seen_at: null,
              expires_at: Date.UTC(2026, 7, 12),
            },
          ],
        });
      return Response.json({ error: "Not configured" }, { status: 404 });
    },
  });
  const scene = mount({ root, style: "height: 780px", className: "bg-background" });
  scene.render(<DevicesAgentsTab active />);
  return { root, asked, host: scene.host, unmount: scene.unmount };
}

function expectNoOverflow(element: HTMLElement) {
  expect(document.documentElement.scrollWidth, "page overflow").toBeLessThanOrEqual(innerWidth);
  for (const node of [element, ...element.querySelectorAll<HTMLElement>("*")])
    expect(node.getBoundingClientRect().right, node.outerHTML.slice(0, 120)).toBeLessThanOrEqual(
      innerWidth + 0.5,
    );
}

for (const width of [320, 1280])
  for (const theme of ["dark", "light"] as const) {
    test(`the build line names both builds at ${width} ${theme}`, async () => {
      await sizeViewport(width, 800);
      setDocumentTheme(theme);
      const tab = `this tab ${CLIENT_RELEASE} · a1b2c3d`;
      const cases: Array<[string, Status, string, boolean]> = [
        [
          "equal",
          status({ release: CLIENT_RELEASE, sourceCommit: COMMIT, path: SECRET }),
          `host ${CLIENT_RELEASE} · a1b2c3d`,
          false,
        ],
        [
          "mismatched",
          status({ release: "0.41.2", sourceCommit: `0f1e2d3${COMMIT.slice(7)}` }),
          "host 0.41.2 · 0f1e2d3",
          true,
        ],
        [
          "unknown",
          status({ release: SECRET, sourceCommit: "dev" }),
          "host version not reported",
          false,
        ],
        [
          "signed out",
          () => Response.json({ error: "Unauthorized" }, { status: 401 }),
          "host version · sign in to see",
          false,
        ],
        [
          "failed",
          () => Promise.reject(new TypeError("Failed to fetch")),
          "host version · not available",
          false,
        ],
      ];
      for (const [name, answer, host, differs] of cases) {
        const scene = diagnostics(answer);
        const footer = () => scene.host.querySelector<HTMLElement>("[data-build-footer]")!;
        await expect
          .poll(() => footer().querySelector("p")!.textContent, { message: name })
          .toBe(`${tab} · ${host}`);
        expect(footer().textContent, name).not.toContain(SECRET);
        expect(footer().textContent!.includes("run different builds"), name).toBe(differs);
        expect(footer().querySelectorAll("button"), name).toHaveLength(differs ? 1 : 0);
        // The authenticated status is the only source asked for a version.
        expect(
          scene.asked.filter((path) => /health|status|version/.test(path)),
          name,
        ).toEqual([expect.stringMatching(/\/status$/)]);
        expectNoOverflow(footer());
        await expectNoAxeViolations(footer(), {}, name);
        scene.unmount();
      }
    });
  }

test("a host that comes back on another build is read once, when the socket opens", async () => {
  await sizeViewport(320, 800);
  let release = CLIENT_RELEASE;
  const scene = diagnostics(() => status({ release, sourceCommit: COMMIT })());
  await expect.element(page.getByText(`· host ${CLIENT_RELEASE} · a1b2c3d`)).toBeVisible();
  release = "0.41.2";
  scene.root.stores.connection.getState().noteSocketOpen();
  await expect.element(page.getByRole("button", { name: "Reload" })).toBeVisible();
  expect(scene.asked.filter((path) => path.endsWith("/status"))).toHaveLength(2);
});
