/**
 * Internal dependency-edge table.
 *
 * Which package may depend on which is an architecture decision, but until now
 * it lived nowhere a test could read — so `backend-claude` became a hard
 * dependency of `ui-server` simply by being written first, and every install
 * pulled the Anthropic Agent SDK even with AGENT_BACKEND=pi. The table
 * (tests/allowed-edges.ts) is the explicit statement: every allowed internal
 * edge, and of what kind. An edge outside it is not a lint nit — it is an
 * undecided architecture change.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "fs";
import { builtinModules } from "node:module";
import { join, resolve } from "path";

const ROOT = resolve(import.meta.dir, "..");
const PACKAGES_DIR = join(ROOT, "packages");

interface Manifest {
  name: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  optionalDependencies?: Record<string, string>;
}

// The table itself lives in tests/allowed-edges.ts so the release-order guard
// in tests/release-manifest.test.ts can consume the same edges. Widening it is
// a deliberate decision with a review trail, not a fix-the-test reflex — see
// the failure messages below.
import { ALLOWED_EDGES } from "./allowed-edges";
import { ALLOWED_TEST_EDGES } from "./allowed-test-edges";
import { moduleSpecifiers } from "./helpers/module-specifiers";
import {
  compareEdges,
  importsLeaving,
  pairOf,
  testFiles,
  type EdgeDirection,
  type TestEdgeTable,
} from "./helpers/test-edges";

function publishablePackages(): { dir: string; manifest: Manifest }[] {
  return readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => ({
      dir: e.name,
      manifest: JSON.parse(
        readFileSync(join(PACKAGES_DIR, e.name, "package.json"), "utf8"),
      ) as Manifest,
    }))
    .filter((p) => !p.manifest.private);
}

const packages = publishablePackages();
const internalNames = new Set(packages.map((p) => p.manifest.name));

/** `@scope/name/sub` → `@scope/name`; `name/sub` → `name`. */
function packageNameOf(specifier: string): string {
  const segments = specifier.split("/");
  return segments.slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
}

const DECIDE =
  "This edge is not in the ALLOWED_EDGES table in tests/allowed-edges.ts. " +
  "Do not widen the table to make the test pass — decide whether the edge should " +
  "exist at all, and if so whether it must be a hard dependency or an optional " +
  "peer, then record the decision in the table with a comment saying why.";

describe("internal dependency edges", () => {
  test("the table and the workspace agree on what exists", () => {
    // A package missing from the table has no declared edge policy; a table
    // row without a package is a leftover that would silently allow edges.
    const tabled = Object.keys(ALLOWED_EDGES).sort();
    expect(tabled).toEqual([...internalNames].sort());
  });

  for (const { manifest } of packages) {
    const allowed = ALLOWED_EDGES[manifest.name] ?? { dependencies: [], optionalPeers: [] };

    test(`${manifest.name}: internal hard dependencies are exactly the decided ones`, () => {
      const internal = Object.keys(manifest.dependencies ?? {}).filter((d) => internalNames.has(d));
      const undecided = internal.filter((d) => !allowed.dependencies.includes(d));
      expect(undecided, DECIDE).toEqual([]);
    });

    test(`${manifest.name}: internal peers are decided AND marked optional`, () => {
      const internal = Object.keys(manifest.peerDependencies ?? {}).filter((d) =>
        internalNames.has(d),
      );
      const undecided = internal.filter((d) => !allowed.optionalPeers.includes(d));
      expect(undecided, DECIDE).toEqual([]);
      // A peer that is not optional:true still hard-fails a plain `npm install`
      // for consumers who do not want it — which defeats the point of the peer.
      const notOptional = internal.filter(
        (d) => manifest.peerDependenciesMeta?.[d]?.optional !== true,
      );
      expect(notOptional).toEqual([]);
    });

    test(`${manifest.name}: nothing the table wants optional is a hard dependency`, () => {
      // The exact regression that motivated this file: an optional-peer edge
      // quietly (re)appearing in `dependencies`, so every consumer installs it.
      const hardened = allowed.optionalPeers.filter((d) => manifest.dependencies?.[d]);
      expect(hardened).toEqual([]);
    });
  }
});

// TypeScript project references (`tsc -b`) must form a DAG, and a package's
// references follow every workspace manifest edge, dev dependencies included.
// ui-kit dev-depends on ui-sdk, so ui-sdk must never reach ui-kit (#5254).
describe("workspace graph", () => {
  const FIELDS = [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
    "devDependencies",
  ] as const;
  const edges = new Map(
    packages.map(({ manifest }) => {
      const all = manifest as Manifest & { devDependencies?: Record<string, string> };
      return [
        manifest.name,
        FIELDS.flatMap((field) => Object.keys(all[field] ?? {})).filter(
          (d) => internalNames.has(d) && d !== manifest.name,
        ),
      ];
    }),
  );
  const reaches = (from: string, to: string) => {
    const seen = new Set<string>(),
      stack = [from];
    while (stack.length) {
      for (const next of edges.get(stack.pop()!) ?? []) {
        if (next === to) return true;
        if (!seen.has(next)) {
          seen.add(next);
          stack.push(next);
        }
      }
    }
    return false;
  };

  for (const name of ["@schlessera/brain-ui-sdk", "@schlessera/brain-ui-kit"]) {
    test(`${name} is on no workspace dependency cycle`, () => {
      expect(edges.has(name)).toBe(true);
      const cyclic = [...edges.keys()].filter(
        (other) => reaches(name, other) && reaches(other, name),
      );
      expect(
        cyclic,
        `${name} and these packages depend on each other through some chain of manifest fields`,
      ).toEqual([]);
    });
  }
});

// Companion: the manifests must agree with the source. A specifier used but
// not declared works in the monorepo (hoisting) and breaks for the npm
// consumer; a declared internal dep that nothing imports is a stale edge that
// keeps installing (and keeps looking load-bearing) for no reason.
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return; // package without src/
    }
    for (const entry of entries) {
      const full = join(d, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry)) out.push(full);
    }
  };
  walk(join(PACKAGES_DIR, dir, "src"));
  return out;
}

describe("internal specifiers match declared edges", () => {
  // Import syntax, plus any whole string literal that IS an internal
  // specifier: ui-server's lazy backend loading keeps its optional-peer
  // specifiers in a plain object literal and feeds them to a non-literal
  // `import()` (see the declaration-surface guard for why), and those
  // references must still count as "imported somewhere".
  const SPECIFIER =
    /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["'](@schlessera\/[^"']+)["']|["'](@schlessera\/[\w./-]*[a-z0-9])["']/gm;

  for (const { dir, manifest } of packages) {
    const declared = new Set(
      [
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.peerDependencies ?? {}),
      ].filter((d) => internalNames.has(d)),
    );

    const used = new Set<string>();
    for (const file of sourceFiles(dir)) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(SPECIFIER)) {
        used.add((match[1] ?? match[2]).split("/").slice(0, 2).join("/"));
      }
    }

    test(`${manifest.name}: every internal specifier in src/ is declared`, () => {
      const undeclared = [...used].filter((u) => !declared.has(u) && u !== manifest.name);
      expect(undeclared).toEqual([]);
    });

    test(`${manifest.name}: every declared internal dep is imported somewhere`, () => {
      const unused = [...declared].filter((d) => !used.has(d));
      expect(unused).toEqual([]);
    });
  }
});

// Companion, widened to EVERY external package: a bare specifier used in src/
// but declared nowhere resolves in the monorepo through hoisting and breaks —
// or silently floats to whatever version happens to be hoisted — for the npm
// consumer. Exactly how @earendil-works/pi-agent-core rode into
// ui-backend-pi's public .d.ts undeclared: the internal check above only
// matched @schlessera/*. Tests may lean on devDependencies; src may not.
describe("external specifiers are declared dependencies", () => {
  // Static string specifiers only — template-literal dynamic imports carry no
  // resolvable name, and the lazy-backend specifiers live in a plain object
  // literal (declared as optional peers, asserted by the edge table above).
  const BUILTINS = new Set(builtinModules);

  function isRuntimeProvided(specifier: string): boolean {
    return (
      specifier.startsWith("node:") ||
      specifier.startsWith("bun:") ||
      specifier === "bun" ||
      BUILTINS.has(packageNameOf(specifier))
    );
  }

  /** The packages `text` imports that neither the runtime nor `declared` provides. */
  function undeclaredIn(file: string, text: string, declared: ReadonlySet<string>): string[] {
    return moduleSpecifiers(file, text)
      .filter((specifier) => !specifier.startsWith(".") && !isRuntimeProvided(specifier))
      .map(packageNameOf)
      .filter((name) => !declared.has(name));
  }

  test("only imports count: a specifier in a comment or in prose does not", () => {
    const fixture = [
      '// "Jan 5" from "Sep"',
      '/* import raft from "ogygia"; */',
      'const prose = \'he sailed home from "troy" and wrote import("scylla")\';',
      'import x from "left-pad";',
      'export type { Oar } from "oar-types";',
      'type Sail = import("sail-types").Sail;',
      'const lazy = () => import("lazy-mast");',
      'const cjs = require("cjs-hull");',
      'import "side-effect";',
    ].join("\n");
    expect(undeclaredIn("fixture.ts", fixture, new Set())).toEqual([
      "left-pad",
      "oar-types",
      "sail-types",
      "lazy-mast",
      "cjs-hull",
      "side-effect",
    ]);
    expect(undeclaredIn("fixture.ts", 'import x from "left-pad";', new Set(["left-pad"]))).toEqual(
      [],
    );
  });

  for (const { dir, manifest } of packages) {
    const declared = new Set([
      manifest.name,
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
    ]);

    test(`${manifest.name}: every bare specifier in src/ is a declared dependency`, () => {
      const undeclared = new Set(
        sourceFiles(dir).flatMap((file) =>
          undeclaredIn(file, readFileSync(file, "utf8"), declared),
        ),
      );
      expect(
        [...undeclared].sort(),
        `${manifest.name} imports these in src/ without declaring them in ` +
          "dependencies/peerDependencies/optionalDependencies. In the monorepo they " +
          "resolve through hoisting; for the npm consumer they are missing or an " +
          "unpinned lottery. Declare each one (and decide hard vs peer) — do not " +
          "widen this test.",
      ).toEqual([]);
    });
  }
});

// Test-time code answers to its own rules, apart from the `src/` ones above: a
// devDependency satisfies it, and a relative import that leaves the package is
// allowed only when tests/allowed-test-edges.ts lists its exact files (#2532).
describe("tests, fixtures and stories import only declared packages and listed files", () => {
  const PROVIDED = new Set(builtinModules);
  /** Runtime built-ins, and `#alias` specifiers, which the package's own `imports` map resolves. */
  const isProvided = (specifier: string) =>
    /^(?:node:|bun:|#)/.test(specifier) ||
    specifier === "bun" ||
    PROVIDED.has(packageNameOf(specifier));
  const undeclaredIn = (
    bare: readonly { file: string; specifier: string }[],
    declared: ReadonlySet<string>,
  ) =>
    bare
      .filter(({ specifier }) => !isProvided(specifier) && !declared.has(packageNameOf(specifier)))
      .map(({ file, specifier }) => `${file} -> ${specifier}`);
  const UNLISTED =
    "These test-time imports reach a file in another package by relative path and are not in " +
    "ALLOWED_TEST_EDGES (tests/allowed-test-edges.ts). Import the package's public entry, or " +
    "move the shared code. If neither fits, add the importing file and its target to the table.";
  const STALE =
    "ALLOWED_TEST_EDGES (tests/allowed-test-edges.ts) lists these imports, but no file makes " +
    "them any more. Delete the entries.";

  const importer = "packages/ui-kit/tests/odyssey.test.ts";
  const target = "packages/ui-react/src/index.ts";
  const other = "packages/ui-react/src/lib/api-client.ts";
  const table: TestEdgeTable = {
    "ui-kit -> ui-react": { direction: "against", imports: { [importer]: [target] } },
  };

  test("a new file pair is unlisted even when its package pair is listed", () => {
    const { leaving } = importsLeaving(
      ROOT,
      "ui-kit",
      importer,
      [
        'import { a } from "../../ui-react/src/index";',
        'import type { B } from "../../ui-react/src/lib/api-client.js";',
        'import own from "../src/index";',
        '// import c from "../../ui-react/src/main";',
      ].join("\n"),
    );
    expect(leaving).toEqual([
      { file: importer, target },
      { file: importer, target: other },
    ]);
    expect(compareEdges(leaving, table)).toEqual({
      unlisted: [`[ui-kit -> ui-react] ${importer} -> ${other}`],
      stale: [],
    });
  });

  test("an entry whose import is gone is stale", () => {
    expect(compareEdges([], table)).toEqual({
      unlisted: [],
      stale: [`[ui-kit -> ui-react] ${importer} -> ${target}`],
    });
  });

  test("a bare specifier needs a declaration, and a relative build output keeps its written path", () => {
    const { bare, leaving } = importsLeaving(
      ROOT,
      "ui-kit",
      importer,
      [
        'import "left-pad/raft";',
        'import "node:fs";',
        'import "#.storybook/preview";',
        'import "../../ui-react/dist/none.js";',
      ].join("\n"),
    );
    expect(undeclaredIn(bare, new Set())).toEqual([`${importer} -> left-pad/raft`]);
    expect(undeclaredIn(bare, new Set(["left-pad"]))).toEqual([]);
    expect(leaving).toEqual([{ file: importer, target: "packages/ui-react/dist/none.js" }]);
  });

  const dirs = readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  for (const dir of dirs) {
    test(`${dir}: test-time imports are declared or listed`, () => {
      const manifest = JSON.parse(
        readFileSync(join(PACKAGES_DIR, dir, "package.json"), "utf8"),
      ) as Manifest & { devDependencies?: Record<string, string> };
      const declared = new Set([
        manifest.name,
        ...Object.keys({
          ...manifest.dependencies,
          ...manifest.devDependencies,
          ...manifest.peerDependencies,
          ...manifest.optionalDependencies,
        }),
      ]);
      const found = testFiles(ROOT, dir).map((file) => importsLeaving(ROOT, dir, file));
      expect(
        undeclaredIn(
          found.flatMap((imports) => imports.bare),
          declared,
        ),
        `packages/${dir}/package.json declares none of these in any dependency field. Add each to ` +
          "devDependencies. If that would close a manifest cycle, the import runs against the " +
          "production direction: use a relative path and list it in tests/allowed-test-edges.ts.",
      ).toEqual([]);
      const listed = Object.fromEntries(
        Object.entries(ALLOWED_TEST_EDGES).filter(([pair]) => pair.startsWith(`${dir} -> `)),
      );
      const { unlisted, stale } = compareEdges(
        found.flatMap((imports) => imports.leaving),
        listed,
      );
      expect(unlisted, UNLISTED).toEqual([]);
      expect(stale, STALE).toEqual([]);
    });
  }

  test("every table pair names its files and states its production direction", () => {
    const dirByName = new Map(packages.map((p) => [p.manifest.name, p.dir]));
    const production = new Map(
      packages.map(({ dir, manifest }) => [
        dir,
        Object.keys({
          ...manifest.dependencies,
          ...manifest.optionalDependencies,
          ...manifest.peerDependencies,
        }).flatMap((name) => dirByName.get(name) ?? []),
      ]),
    );
    const reaches = (from: string, to: string) => {
      const seen = new Set([from]);
      for (const at of seen) for (const next of production.get(at) ?? []) seen.add(next);
      return from !== to && seen.has(to);
    };
    const expected: Record<string, EdgeDirection> = {};
    const actual: Record<string, EdgeDirection> = {};
    for (const [pair, { direction, imports }] of Object.entries(ALLOWED_TEST_EDGES)) {
      const [from, to] = pair.split(" -> ");
      expect(dirs, `${pair} starts at a package`).toContain(from);
      actual[pair] = direction;
      expected[pair] = !dirs.includes(to)
        ? "shared"
        : reaches(from, to)
          ? "with"
          : reaches(to, from)
            ? "against"
            : "unrelated";
      for (const [file, targets] of Object.entries(imports))
        for (const target of targets) expect(pairOf(file, target)).toBe(pair);
    }
    expect(actual).toEqual(expected);
  });
});

// A type package checks code against the API of one major. Paired with a
// runtime dependency of another major, a call that exists only in the typed
// major type-checks and fails at run time (#4676).
describe("type packages match their runtime major", () => {
  const majorOf = (range: string) => range.match(/\d+/)?.[0];
  for (const { manifest } of packages) {
    const full = manifest as Manifest & { devDependencies?: Record<string, string> };
    const all = {
      ...full.devDependencies,
      ...full.peerDependencies,
      ...full.optionalDependencies,
      ...full.dependencies,
    };
    test(`${manifest.name}: each @types/X admits the major of X`, () => {
      const mismatched: string[] = [];
      for (const [name, range] of Object.entries(full.dependencies ?? {})) {
        const types = all[`@types/${name.replace(/^@([^/]+)\//, "$1__")}`];
        const runtime = majorOf(range),
          typed = types && majorOf(types);
        if (runtime && typed && runtime !== typed)
          mismatched.push(`${name} ${range} with @types ${types}`);
      }
      expect(mismatched, `${manifest.name} types a dependency against a different major`).toEqual(
        [],
      );
    });
  }
});

// scripts/ resolves packages through the root install. A bare specifier no
// manifest declares works only while another package happens to pull it in
// (#4676). Real imports only, read from the syntax tree, so a specifier in a
// comment or in generated source text is not a use.
describe("scripts/ imports only declared packages", () => {
  test("every static bare specifier under scripts/ is declared by the root or a workspace manifest", () => {
    const run = Bun.spawnSync(["git", "ls-files", "-z", "--", "scripts"], { cwd: ROOT });
    expect(run.exitCode).toBe(0);
    const files = run.stdout
      .toString()
      .split("\0")
      .filter(
        (file) =>
          /\.(?:[cm]?tsx?|[cm]?jsx?)$/.test(file) &&
          !file.endsWith(".d.ts") &&
          !file.endsWith(".d.mts"),
      );
    expect(files.length).toBeGreaterThan(100);
    const manifests = [
      JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")),
      ...packages.map((p) => p.manifest),
    ] as Array<Record<string, Record<string, string> | undefined>>;
    const declared = new Set([
      ...internalNames,
      ...manifests.flatMap((m) =>
        ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap(
          (key) => Object.keys(m[key] ?? {}),
        ),
      ),
    ]);
    const builtins = new Set(builtinModules);
    const undeclared: string[] = [];
    for (const file of files) {
      for (const specifier of moduleSpecifiers(file, readFileSync(join(ROOT, file), "utf8"))) {
        if (
          specifier.startsWith(".") ||
          specifier.startsWith("/") ||
          specifier.startsWith("node:") ||
          specifier.startsWith("bun:") ||
          specifier === "bun"
        )
          continue;
        const name = packageNameOf(specifier);
        if (!builtins.has(name) && !declared.has(name)) undeclared.push(`${file}: ${specifier}`);
      }
    }
    expect(undeclared, "declare each package in the root package.json devDependencies").toEqual([]);
  });
});
