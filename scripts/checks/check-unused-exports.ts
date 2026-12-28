// Reports an exported declaration in a scanned package's `src/` that no other
// file in the repository imports (#2536).
//
// Why a gate: the api-report (tests/api-surface.test.ts) governs only names a
// package entry point reaches. A module-level `export` that no entry re-exports
// and no other file imports passed every gate, and a 2026-10-22 review found
// more than 200 of them in the three ui packages. A hand clean-up regrows.
//
// What counts as a use is read from the import graph, not from a name grep: the
// TypeScript compiler API parses every tracked source file in the repository,
// and each import, re-export, `import("…")` type and dynamic import is resolved
// to the file it names. A name is used when another file imports it from the
// declaring file directly, or through any chain of re-exports. A namespace
// import, `export *` from an entry, a dynamic `import()` or a `require()` of a
// file marks every export of that file used, because which names it reads is
// not visible syntactically. So does loading a file by path (`new URL(…,
// import.meta.url)`, `Bun.resolveSync`, `import.meta.resolve`), and so does a
// file that publishes its own `const url = import.meta.url` for a loader.
//
// What is never reported, by rule rather than by allowlist entry:
//
//   - a package entry point's own exports (the package.json `exports` targets):
//     tests/api-surface.test.ts governs those, and their re-exports count as
//     uses of the declarations they forward;
//   - a declaration the package's `api-report/<package>.txt` records in its
//     signatures section: a type reachable from a public signature is public
//     with it (docs/decisions/public-export-boundary.md, "Public");
//   - test, spec and story files under `src/`, whose exports a runner reads.
//
// A second pass finds code that only tests reach (#4677). The graph is
// propagated again with every test file (`isTestFile`) removed from the
// importing side, and a value declaration (a function, class, enum or
// variable) is reported as `test-only` when it was used in the first pass, has
// no use in the second, and its own file never references it: no production
// path can execute it. `evals/` counts as a test file here, so an eval's import
// is not a use. Type-only declarations, re-exports and `export { a }` names
// not declared in their own file are not reported by this pass; a declaration
// its own file also uses is production code with an extra test importer.
//
// Anything else that must stay exported needs an ALLOWLIST entry below with a
// one-line reason. A stale entry fails the gate, so the list cannot outlive the
// export it excuses. An entry excuses one finding kind: a `test-only` entry
// does not excuse the same name once it loses its last test importer, it goes
// stale instead. An entry that waits for another issue to delete or wire its
// name records that issue as its `owner`.
//
// The scanned package list is explicit. Other workspace packages are not
// scanned: adding one is a reviewed change to SCANNED_PACKAGES.
//
// REPORTED_ROOTS are scanned by the same rules, report-only (#4706): their
// findings are printed and listed in the `--json` report's `reportOnly`
// section, and never fail the gate. A script that a workflow, a package.json
// script or `Bun.spawn` runs by path is a program, not an importer's target:
// the gate reads names, so such a file is never a finding by itself, only an
// export in it that no file imports.
//
//   bun scripts/checks/check-unused-exports.ts [root] [--json]

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import {
  getCachedParse,
  hasAsciiUnicodeEscape,
  hasImportDeclarationHead,
  hasReexportHead,
  leadingImportsEnd,
  listTree,
  parseShallow,
} from "../lib/source";

/** The packages (directory names under packages/) whose `src/` is scanned. */
export const SCANNED_PACKAGES = [
  "apify",
  "common",
  "compute-boat",
  "core",
  "geo",
  "host-runtime",
  "module-diagrams",
  "module-finance",
  "module-images",
  "module-jobs",
  "module-speaking",
  "module-travel",
  "module-video",
  "render-template",
  "scrape",
  "ui-backend-claude",
  "ui-backend-pi",
  "ui-kit",
  "ui-react",
  "ui-render-puppeteer",
  "ui-sdk",
  "ui-server",
] as const;

/** Repository directories scanned report-only: printed, never failing (#4706). */
export const REPORTED_ROOTS = ["scripts/"] as const;

export interface AllowlistEntry {
  file: string;
  name: string;
  reason: string;
  /** The finding kind the entry excuses: absent for a plain unused export. */
  kind?: "test-only";
  /** The issue whose change deletes or wires the name, which deletes the entry. */
  owner?: string;
}

/**
 * Whether a file is a test, fixture, story or eval, whose import of a name is
 * not a production use. `evals/` counts: an eval harness is not production.
 */
export function isTestFile(file: string): boolean {
  return (
    /^(?:tests|experiments|evals)\//.test(file) ||
    /^packages\/[^/]+\/(?:tests|stories|fixtures|evals|\.storybook)\//.test(file) ||
    /^scripts\/(?:skill-tests|fixtures)\//.test(file) ||
    TEST_FILE.test(file)
  );
}

// The import graph cannot see one kind of use: another file's exported
// declaration whose type is *inferred* through this name. No file imports the
// name, yet dropping its export makes that file's declaration emit fail with
// TS4023/TS4058 ("has or is using name … but cannot be named"), the same
// failure #2534 found for ui-sdk's internal entry. Each entry below names the
// declaration whose emit needs it; the package's tsconfig.build.json proves it.
const INFERRED = (by: string) =>
  `inferred into the emitted declaration of ${by}; dropping the export fails declaration emit (TS4023/TS4058)`;

/** Exports that stay although no other file imports them, each with its reason. */
export const ALLOWLIST: AllowlistEntry[] = [
  {
    file: "packages/ui-react/src/stores/follow-up-state.ts",
    name: "FollowUpState",
    reason: INFERRED("useFollowUpStore and createBrainStores"),
  },
  {
    file: "packages/ui-react/src/stores/graph-state.ts",
    name: "GraphState",
    reason: INFERRED("useGraphStore and createBrainStores"),
  },
  {
    file: "packages/ui-react/src/stores/handoff-state.ts",
    name: "HandoffState",
    reason: INFERRED("useHandoffStore and createBrainStores"),
  },
  {
    file: "packages/ui-react/src/stores/inbox-state.ts",
    name: "InboxState",
    reason: INFERRED("useInboxStore and createBrainStores"),
  },
  {
    file: "packages/ui-react/src/stores/mask-state.ts",
    name: "MaskState",
    reason: INFERRED("useMaskStore and createBrainStores"),
  },
  {
    file: "packages/ui-react/src/stores/markup-state.ts",
    name: "MarkupState",
    reason: INFERRED("useMarkupStore and createBrainStores"),
  },
  {
    file: "packages/ui-react/src/stores/principal-state.ts",
    name: "PrincipalState",
    reason: INFERRED("usePrincipalStore and createBrainStores"),
  },
  {
    file: "packages/ui-react/src/stores/session-list-state.ts",
    name: "SessionListState",
    reason: INFERRED("createBrainStores"),
  },
  {
    file: "packages/ui-react/src/stores/share-state.ts",
    name: "ShareIntakeState",
    reason: INFERRED("useShareStore and createBrainStores"),
  },
  {
    file: "packages/ui-react/src/stores/tracker-state.ts",
    name: "TrackerStoreState",
    reason: INFERRED("createBrainStores"),
  },
  {
    file: "packages/ui-server/src/inbox/cleanup.ts",
    name: "CleanupReport",
    reason: INFERRED("createInboxRuntime"),
  },
  {
    file: "packages/ui-server/src/inbox/cleanup.ts",
    name: "CleanupRequest",
    reason: INFERRED("createInboxRuntime"),
  },
  {
    file: "packages/core/src/lib/index-registry.ts",
    name: "RegistryIndex",
    reason: INFERRED("audit-repair default context parameter"),
  },
  {
    file: "packages/host-runtime/src/server/worker-steps.ts",
    name: "WorkerStep",
    reason: INFERRED("createWorkerPipesSteps and createWorkerStatusPipeSteps"),
  },
  {
    file: "packages/host-runtime/src/server/native-brain-manager-protocol.ts",
    name: "NativePoolRootIdentity",
    reason: "recorded in api-report/ui-server.txt as a public-signature-reachable type",
  },
  {
    file: "packages/ui-backend-claude/src/worker-state.ts",
    name: "ClaudeWorkerState",
    reason: INFERRED("prepareClaudeWorkerState"),
  },
  // Only tests (or evals) import these (`kind: "test-only"`). Entries are
  // grouped by owner, so each owning issue deletes one contiguous block.

  // Photo capture (#6585): the composer loads it once a set can be taken.
  {
    file: "packages/ui-react/src/lib/photo-sheets.ts",
    name: "finishPhotoSet",
    kind: "test-only",
    reason: "nothing on screen finishes a photo set before the capture flow of #6585",
  },

  // Deliberate test seams and requalification inputs: no owner.
  {
    file: "packages/ui-react/src/lib/lazy-chunk.ts",
    name: "registeredLazyChunks",
    kind: "test-only",
    reason:
      "browser tests name a held chunk by its loader and prove every eagerLazyChunk surface registered (#6552); the product never reads the registry",
  },
  {
    file: "packages/ui-react/src/lib/lazy-chunk.ts",
    name: "preloadLazyChunks",
    kind: "test-only",
    reason:
      "the browser test setup and the Storybook loaders preload every deferred surface before a wait can meet a cold chunk (#6552, #6547); the product loads each on first use",
  },
  {
    file: "packages/ui-kit/src/google/mail-approval.ts",
    name: "deltaText",
    kind: "test-only",
    reason:
      "plain-text projection for exact deltaLine wording assertions; production renders its structured label segments",
  },
  {
    file: "packages/ui-server/src/middleware/auth.ts",
    name: "resetVerificationReservations",
    kind: "test-only",
    reason: "test seam: resets the module-level verification reservations between tests",
  },
  {
    file: "packages/ui-server/src/db/write-worker.ts",
    name: "withSqliteWriterPoolForTest",
    kind: "test-only",
    reason:
      "test seam: opts repeated fixture createApp() boots into clean idle write-worker reuse while production keeps default thread exit on close (#4369)",
  },
  {
    file: "packages/ui-react/src/lib/client-environment.ts",
    name: "resetClientEnvironmentCache",
    kind: "test-only",
    reason: "test seam: clears the cached client environment between tests",
  },
  {
    file: "packages/ui-react/src/components/chat/turn-tool-index.ts",
    name: "turnToolIndexBuilds",
    kind: "test-only",
    reason: "test seam: counts turn index builds so a test can prove one build per messages array",
  },
  {
    file: "packages/ui-server/src/governance/extraction-classifier.ts",
    name: "policyFor",
    kind: "test-only",
    reason: "read by the extraction-classifier requalification eval under evals/",
  },
  {
    file: "packages/ui-server/src/governance/extraction-classifier.ts",
    name: "decide",
    kind: "test-only",
    reason: "read by the extraction-classifier requalification eval under evals/",
  },
  {
    file: "packages/ui-server/src/config/env.ts",
    name: "DYNAMIC_ENV_READS",
    kind: "test-only",
    reason: "loaded dynamically by scripts/env-docs.ts and tests/env-parity.test.ts",
  },
  {
    file: "packages/core/src/cli/command-flags.ts",
    name: "GLOBAL_FLAGS",
    kind: "test-only",
    reason: "asserted directly by packages/core/tests/cli-flags.test.ts",
  },
  {
    file: "packages/host-runtime/src/server/bridge-tools/mask.ts",
    name: "assertScratchMask",
    kind: "test-only",
    reason: "exercised directly by host-runtime scratch mask unit tests",
  },
  {
    file: "packages/host-runtime/src/server/bridge-tools/mask.ts",
    name: "writeScratchMask",
    kind: "test-only",
    reason: "exercised directly by host-runtime scratch mask and race tests",
  },
  {
    file: "packages/host-runtime/src/server/maintenance-worker.ts",
    name: "launchMaintenanceWorker",
    kind: "test-only",
    reason: "exercised directly by maintenance worker admission and native provenance tests",
  },
  {
    file: "packages/host-runtime/src/server/maintenance-worker.ts",
    name: "brainGitSync",
    kind: "test-only",
    reason: "sync test seam paired with brainGitSyncSteps (#2416)",
  },
  {
    file: "packages/host-runtime/src/server/worker-private-state.ts",
    name: "recordUnqualifiedLaunch",
    kind: "test-only",
    reason: "test seam for unqualified-launch state recording",
  },
  {
    file: "packages/host-runtime/src/server/worker-protection.ts",
    name: "verifyWorkerFolderMounts",
    kind: "test-only",
    reason: "sync test seam paired with async folder-mount verification steps (#2416)",
  },
  {
    file: "packages/host-runtime/src/server/worker-startup-view.ts",
    name: "isNativeWorkerStartupRoot",
    kind: "test-only",
    reason: "asserted by native-worker-startup-view.test.ts",
  },
  {
    file: "packages/module-jobs/src/boards.ts",
    name: "DISABLED_BY_DEFAULT",
    kind: "test-only",
    reason: "asserted by board-fixtures and scheduled-scrape contract tests",
  },
  {
    file: "packages/module-jobs/src/jsonld.ts",
    name: "jobsFromJsonLd",
    kind: "test-only",
    reason: "exercised directly by jsonld-mapper and enrichment unit tests",
  },
  {
    file: "packages/module-jobs/src/salary.ts",
    name: "parseSalaryRange",
    kind: "test-only",
    reason: "exercised directly by jobs-salary.test.ts",
  },
  {
    file: "packages/ui-backend-pi/src/extension-cache.ts",
    name: "invalidateExtensionCache",
    kind: "test-only",
    reason:
      "invoked dynamically by packages/ui-server/src/routes/web-search.ts via optional module property",
  },
  {
    file: "packages/ui-backend-pi/src/permission-gate.ts",
    name: "approvalReason",
    kind: "test-only",
    reason: "exercised directly by tools-permission.test.ts",
  },
  {
    file: "packages/ui-sdk/src/classification/catalogue.ts",
    name: "CANDIDATE_KINDS",
    kind: "test-only",
    reason: "asserted by classification-catalogue.test.ts",
  },
  {
    file: "packages/ui-sdk/src/classification/catalogue.ts",
    name: "CATALOGUE_BLOCK_KINDS",
    kind: "test-only",
    reason: "asserted by classification-catalogue.test.ts",
  },
  {
    file: "packages/ui-sdk/src/client/asr.ts",
    name: "resetAsrClients",
    kind: "test-only",
    reason: "test seam resetting the module-level ASR registry between tests",
  },
  {
    file: "packages/ui-sdk/src/client/renderers.ts",
    name: "resolveToolRenderer",
    kind: "test-only",
    reason: "test seam resolving renderers directly in ui-react renderer tests",
  },
  {
    file: "packages/ui-sdk/src/client/renderers.ts",
    name: "resetToolRenderers",
    kind: "test-only",
    reason: "test seam resetting the module-level tool renderer registry between tests",
  },
  {
    file: "packages/ui-sdk/src/client/share-store.ts",
    name: "createMemoryShareStoreForTests",
    kind: "test-only",
    reason: "in-memory ShareStore test seam for unit and visual tests",
  },
  {
    file: "packages/ui-sdk/src/server/rtk.ts",
    name: "rtkAvailable",
    kind: "test-only",
    reason: "exercised directly by packages/ui-sdk/tests/rtk.test.ts",
  },
  {
    file: "packages/ui-sdk/src/tool-contracts/block-schemas.ts",
    name: "BLOCK_KINDS",
    kind: "test-only",
    reason: "asserted by classification-catalogue and tool-contracts schema tests",
  },
  {
    file: "packages/ui-react/src/components/chat/markdown-content.tsx",
    name: "MarkdownContent",
    kind: "test-only",
    reason:
      "synchronous-slots markdown wrapper for unit tests; production ChatPage uses MarkdownContentView with lazy slots",
  },
  {
    file: "packages/ui-react/src/components/chat/tool-call-timeline.tsx",
    name: "ToolCallTimelineCell",
    kind: "test-only",
    reason:
      "synchronous-slots tool timeline wrapper for unit tests; production ChatPage uses ToolCallTimelineCellView with lazy slots",
  },
  {
    file: "packages/ui-react/src/components/layout/desktop-palette.tsx",
    name: "DesktopPalette",
    kind: "test-only",
    reason:
      "synchronous command-palette wrapper for browser layout tests; production AppShell uses LazyDesktopPalette",
  },
  {
    file: "packages/ui-react/src/components/activity/digest-card.tsx",
    name: "DigestCard",
    kind: "test-only",
    reason:
      "synchronous digest-card wrapper for unit tests; production ChatPage uses DigestCardGate with lazy DigestCardBody",
  },
  {
    file: "packages/ui-react/src/voice/use-dictation.ts",
    name: "useDictation",
    kind: "test-only",
    reason:
      "synchronous dictation wrapper for unit tests; production Composer uses useDictationCore with lazy ASR client registration",
  },
  {
    file: "packages/ui-react/src/components/chat/renderers/heavy-loader.ts",
    name: "resetHeavyRenderers",
    kind: "test-only",
    reason: "test seam resetting the module-level heavy tool-renderer loader state between tests",
  },

  // #5227 removes the unused Pi config-dir helper unmasked when #5161 deleted scripts/measure-real-provider-dispatch.ts.
  {
    file: "packages/ui-server/src/config/env.ts",
    name: "resolvePiConfigDir",
    kind: "test-only",
    owner: "#5227",
    reason: "no production caller; #5227 removes it",
  },

  // Staged for the in-process schedule runner (#915), which wires them.
  {
    file: "packages/ui-server/src/schedules/admission.ts",
    name: "createScheduleAdmission",
    kind: "test-only",
    owner: "#915",
    reason: "staged for the schedule runner; #915 wires it into production",
  },

  // #2524 removes the unrendered timeline.
  {
    file: "packages/ui-react/src/components/chat/tool-call-timeline.tsx",
    name: "ToolCallTimeline",
    kind: "test-only",
    owner: "#2524",
    reason: "production never renders it; #2524 removes or wires it",
  },

  // #2525 removes ui-react helpers only tests call.
  {
    file: "packages/ui-react/src/components/graph/graph-form.tsx",
    name: "SwitchRow",
    kind: "test-only",
    owner: "#2525",
    reason: "only tests call it; #2525 removes it",
  },
  {
    file: "packages/ui-react/src/lib/answer-delivery/tabs.ts",
    name: "createTabHub",
    kind: "test-only",
    owner: "#2525",
    reason: "only tests call it; #2525 removes it",
  },
  {
    file: "packages/ui-react/src/lib/graph-helpers.ts",
    name: "nodeSize",
    kind: "test-only",
    owner: "#2525",
    reason: "only tests call it; #2525 removes it",
  },
  {
    file: "packages/ui-react/src/lib/trackers.ts",
    name: "trackerWords",
    kind: "test-only",
    owner: "#2525",
    reason: "only tests call it; #2525 removes it",
  },
  {
    file: "packages/ui-react/src/stores/graph-store.ts",
    name: "clearGraphSceneCache",
    kind: "test-only",
    owner: "#2525",
    reason: "only tests call it; #2525 removes it",
  },

  // #4682 wires or removes safety-detail pruning.
  {
    file: "packages/ui-server/src/governance/safety-store.ts",
    name: "pruneSafetyDetail",
    kind: "test-only",
    owner: "#4682",
    reason: "nothing in production prunes safety detail; #4682 wires or removes it",
  },
];

interface Finding {
  file: string;
  line: number;
  name: string;
  kind: "declaration" | "re-export" | "test-only";
}

interface Report {
  schemaVersion: 1;
  packages: string[];
  scannedFiles: number;
  findings: Finding[];
  allowlisted: AllowlistEntry[];
  staleAllowlist: AllowlistEntry[];
  /** REPORTED_ROOTS' findings, which never fail the gate (#4706). */
  reportOnly: { roots: string[]; scannedFiles: number; findings: Finding[] };
}

const SOURCE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;
const TEST_FILE = /(?:^|\/)(?:__tests__|__mocks__)\/|\.(?:test|spec|stories)\.[cm]?[jt]sx?$/;
const ALL = "*";

/** One file's exports, in the shape the usage propagation needs. */
interface ModuleInfo {
  /** Exported name -> line, for declarations and local export lists. */
  local: Map<string, number>;
  /** Exported local names declared as values (function, class, enum, variable). */
  values: Set<string>;
  /** Identifier texts the file references outside declaration and export names, computed lazily. */
  references?: Set<string>;
  /** Exported name -> the file and name it forwards (`export { a as b } from`). */
  forwards: Map<string, { file: string; name: string; line: number }>;
  /** `export * from` targets. */
  stars: string[];
}

interface Graph {
  modules: Map<string, ModuleInfo>;
  /** Importing file -> (imported file -> names it imports from that file directly). */
  uses: Map<string, Map<string, Set<string>>>;
}

/** `@schlessera/brain-<name>[/sub]` -> repository-relative source file. */
function packageEntries(root: string, files: string[]): Map<string, string> {
  const entries = new Map<string, string>();
  for (const manifest of files.filter((file) => /^packages\/[^/]+\/package\.json$/.test(file))) {
    const pkg = JSON.parse(readFileSync(join(root, manifest), "utf8"));
    const dir = dirname(manifest);
    for (const [subpath, target] of Object.entries<unknown>(pkg.exports ?? {})) {
      const file = typeof target === "string" ? target : (target as Record<string, unknown>)?.bun;
      if (typeof file !== "string" || !SOURCE.test(file) || subpath.includes("*")) continue;
      entries.set(subpath === "." ? pkg.name : `${pkg.name}/${subpath.slice(2)}`, join(dir, file));
    }
  }
  return entries;
}

/** Resolves a relative or workspace-package specifier to a repository-relative file. */
export function makeResolver(files: Set<string>, entries: Map<string, string>) {
  const candidates = (base: string) => {
    const stripped = base.replace(/\.(?:[cm]?js|jsx)$/, "");
    return [
      base,
      ...[".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".jsx"].map((ext) => stripped + ext),
      ...["ts", "tsx", "js"].map((ext) => `${base}/index.${ext}`),
    ];
  };
  return (from: string, specifier: string): string | undefined => {
    if (entries.has(specifier)) return entries.get(specifier);
    if (!specifier.startsWith(".")) return undefined;
    const base = join(dirname(from), specifier);
    return candidates(base).find((file) => files.has(file));
  };
}

const exported = (node: ts.Node) =>
  ts.canHaveModifiers(node) &&
  (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
const isDefault = (node: ts.Node) =>
  ts.canHaveModifiers(node) &&
  (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);

function bindingNames(name: ts.BindingName, out: string[]) {
  if (ts.isIdentifier(name)) out.push(name.text);
  else
    for (const element of name.elements)
      if (!ts.isOmittedExpression(element)) bindingNames(element.name, out);
}

/**
 * Whether an identifier reads a binding: not a declaration's own name, an
 * import or export specifier, a property name after `.`, or a member or
 * property key. A shorthand `{ name }` reads the binding and counts.
 */
function isReference(node: ts.Identifier, parent: ts.Node): boolean {
  if (
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent)
  )
    return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isQualifiedName(parent) && parent.right === node) return false;
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isGetAccessor(parent) ||
      ts.isSetAccessor(parent) ||
      ts.isEnumMember(parent) ||
      ts.isJsxAttribute(parent)) &&
    parent.name === node
  )
    return false;
  if (
    (ts.isFunctionDeclaration(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isEnumDeclaration(parent) ||
      ts.isInterfaceDeclaration(parent) ||
      ts.isTypeAliasDeclaration(parent) ||
      ts.isModuleDeclaration(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isBindingElement(parent)) &&
    parent.name === node
  )
    return false;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
  return true;
}

const DYNAMIC_LOAD_NO_URL =
  /(?:\b(?:import|require)\s*(?:\(|\/\*)|\bBun\s*\.\s*resolveSync\s*(?:\(|\/\*)|import\s*\.\s*meta\s*\.\s*resolve\s*(?:\(|\/\*))/;

function mayHaveDynamicLoad(text: string): boolean {
  return (
    hasAsciiUnicodeEscape(text) ||
    ((text.includes("import") || text.includes("require") || text.includes("resolveSync")) &&
      DYNAMIC_LOAD_NO_URL.test(text)) ||
    (text.includes("import.meta") && text.includes("URL") && /\bnew\s+URL\s*(?:\(|\/\*)/.test(text))
  );
}

const SELF_REF_PRE_KEYWORDS = new Set([
  "return",
  "await",
  "new",
  "throw",
  "yield",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "instanceof",
  "case",
]);
const SELF_REF_PRE_PUNCT = new Set([
  40 /* '(' */, 61 /* '=' */, 33 /* '!' */, 43 /* '+' */, 45 /* '-' */, 42 /* '*' */, 37 /* '%' */,
  38 /* '&' */, 124 /* '|' */, 94 /* '^' */, 126 /* '~' */, 60 /* '<' */, 62 /* '>' */,
  63 /* '?' */,
]);

/**
 * Fast sound check for whether `file` references `name` outside declaration/export/property
 * positions. Returns `true` only when a provable reference is seen in non-JSX code, `false`
 * only when `name` appears at most once in the entire file (its own declaration), or `undefined`
 * to fall back to `collectReferences`.
 */
function quickSelfReference(file: string, text: string, name: string): boolean | undefined {
  if (hasAsciiUnicodeEscape(text)) return undefined;
  const first = text.indexOf(name);
  if (first === -1 || text.indexOf(name, first + name.length) === -1) return false;
  if (JSX_EXT.test(file)) return undefined;

  const n = text.length;
  const targetLen = name.length;
  const targetFirst = name.charCodeAt(0);
  let i = 0;
  let prevAllowsRef = false;
  let prevWasRParen = false;
  let lastRParenAllowsRegex = false;
  let prevWasBang = false;
  let regexAllowed = true;
  let lastIdentStart = -1;
  let lastIdentEnd = -1;
  const tplStack: number[] = [];
  const parenRegexStack: boolean[] = [];

  while (i < n) {
    const c = text.charCodeAt(i);
    if (c <= 32 || c === 0xfeff) {
      i++;
      continue;
    }
    if (c === 34 || c === 39) {
      i++;
      while (i < n) {
        const ch = text.charCodeAt(i);
        if (ch === 92) {
          i += 2;
          continue;
        }
        if (ch === c) {
          i++;
          break;
        }
        if (ch === 10 || ch === 13) return undefined;
        i++;
      }
      prevAllowsRef = false;
      prevWasRParen = false;
      prevWasBang = false;
      regexAllowed = false;
      lastIdentStart = -1;
      continue;
    }
    if (c === 96 || (c === 125 && tplStack.length > 0 && tplStack[tplStack.length - 1] === 0)) {
      if (c === 125) tplStack.pop();
      i++;
      while (i < n) {
        const ch = text.charCodeAt(i);
        if (ch === 92) {
          i += 2;
          continue;
        }
        if (ch === 96) {
          i++;
          regexAllowed = false;
          prevAllowsRef = false;
          break;
        }
        if (ch === 36 && text.charCodeAt(i + 1) === 123) {
          tplStack.push(0);
          i += 2;
          regexAllowed = true;
          prevAllowsRef = true;
          break;
        }
        i++;
      }
      prevWasRParen = false;
      prevWasBang = false;
      lastIdentStart = -1;
      continue;
    }
    if (c === 47) {
      const next = text.charCodeAt(i + 1);
      if (next === 47) {
        const nl = text.indexOf("\n", i + 2);
        i = nl === -1 ? n : nl + 1;
        continue;
      }
      if (next === 42) {
        const close = text.indexOf("*/", i + 2);
        if (close === -1) return undefined;
        i = close + 2;
        continue;
      }
      if (prevWasBang) return undefined;
      let canBeRegex = regexAllowed;
      if (lastIdentStart >= 0) {
        const idLen = lastIdentEnd - lastIdentStart;
        canBeRegex =
          idLen <= 10 && REGEX_PRE_KEYWORDS.has(text.slice(lastIdentStart, lastIdentEnd));
      } else if (prevWasRParen) {
        canBeRegex = lastRParenAllowsRegex;
      }
      if (canBeRegex) {
        const end = scanRegexEnd(text, i);
        if (end < 0) return undefined;
        i = end;
        prevAllowsRef = false;
        prevWasRParen = false;
        prevWasBang = false;
        regexAllowed = false;
        lastIdentStart = -1;
        continue;
      }
      i += next === 61 ? 2 : 1;
      prevAllowsRef = true;
      prevWasRParen = false;
      prevWasBang = false;
      regexAllowed = true;
      lastIdentStart = -1;
      continue;
    }
    if (isIdentStart(c)) {
      const start = i;
      i++;
      while (i < n && isIdentPart(text.charCodeAt(i))) i++;
      const len = i - start;
      if (
        prevAllowsRef &&
        len === targetLen &&
        c === targetFirst &&
        text.slice(start, i) === name
      ) {
        return true;
      }
      prevAllowsRef = len <= 10 && SELF_REF_PRE_KEYWORDS.has(text.slice(start, i));
      prevWasRParen = false;
      prevWasBang = false;
      regexAllowed = false;
      lastIdentStart = start;
      lastIdentEnd = i;
      continue;
    }
    if (c === 123 && tplStack.length > 0) tplStack[tplStack.length - 1]!++;
    else if (c === 125 && tplStack.length > 0) tplStack[tplStack.length - 1]!--;
    else if (c === 40) {
      const allowsRegex =
        lastIdentStart >= 0 &&
        lastIdentEnd - lastIdentStart <= 5 &&
        PAREN_REGEX_KEYWORDS.has(text.slice(lastIdentStart, lastIdentEnd));
      parenRegexStack.push(allowsRegex);
    } else if (c === 41) {
      lastRParenAllowsRegex = parenRegexStack.pop() ?? false;
    }
    prevAllowsRef = SELF_REF_PRE_PUNCT.has(c);
    prevWasRParen = c === 41;
    prevWasBang = c === 33 && !regexAllowed && lastIdentStart < 0;
    regexAllowed = REGEX_PRE_PUNCT.has(c);
    lastIdentStart = -1;
    i++;
  }
  return undefined;
}

/** Collects every identifier text `file` references outside declaration and export names. */
function collectReferences(root: string, file: string, text?: string): Set<string> {
  const source = parseShallow(file, text ?? readFileSync(join(root, file), "utf8"));
  const references = new Set<string>();
  const visit = (node: ts.Node, parent: ts.Node) => {
    if (ts.isIdentifier(node) && isReference(node, parent)) references.add(node.text);
    ts.forEachChild(node, (child) => visit(child, node));
  };
  ts.forEachChild(source, (child) => visit(child, source));
  return references;
}

const JSX_EXT = /\.[cm]?[jt]sx$/i;

const isIdentStart = (c: number) =>
  (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c === 36;
const isIdentPart = (c: number) =>
  (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36;

const REGEX_PRE_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
  "export",
  "default",
]);
const REGEX_PRE_PUNCT = new Set([
  40, 91, 123, 44, 59, 58, 63, 61, 33, 126, 43, 45, 42, 37, 60, 62, 38, 124, 94,
]);
const STMT_START_KEYWORDS = new Set([
  "export",
  "import",
  "function",
  "class",
  "interface",
  "type",
  "enum",
  "const",
  "let",
  "var",
  "if",
  "for",
  "while",
  "do",
  "switch",
  "try",
  "return",
  "throw",
  "namespace",
  "module",
  "declare",
  "abstract",
  "async",
]);

interface Cursor {
  i: number;
  line: number;
}

/** Advances `cur` past whitespace and comments, updating `cur.line`. Returns `false` on unclosed block comment. */
function skipTrivia(text: string, cur: Cursor): boolean {
  const n = text.length;
  let i = cur.i;
  let line = cur.line;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 10) {
      line++;
      i++;
      continue;
    }
    if (c === 13) {
      line++;
      i += text.charCodeAt(i + 1) === 10 ? 2 : 1;
      continue;
    }
    if (c <= 32 || c === 0xfeff) {
      i++;
      continue;
    }
    if (c === 47) {
      const next = text.charCodeAt(i + 1);
      if (next === 47) {
        i += 2;
        while (i < n) {
          const ch = text.charCodeAt(i);
          if (ch === 10) {
            line++;
            i++;
            break;
          }
          if (ch === 13) {
            line++;
            i += text.charCodeAt(i + 1) === 10 ? 2 : 1;
            break;
          }
          i++;
        }
        continue;
      }
      if (next === 42) {
        i += 2;
        let closed = false;
        while (i < n) {
          const ch = text.charCodeAt(i);
          if (ch === 42 && text.charCodeAt(i + 1) === 47) {
            i += 2;
            closed = true;
            break;
          }
          if (ch === 10) line++;
          else if (ch === 13) {
            line++;
            if (text.charCodeAt(i + 1) === 10) i++;
          }
          i++;
        }
        if (!closed) return false;
        continue;
      }
    }
    break;
  }
  cur.i = i;
  cur.line = line;
  return true;
}

/** Reads an identifier at `cur.i`, or returns `undefined`. */
function readIdent(text: string, cur: Cursor): string | undefined {
  const n = text.length;
  const start = cur.i;
  if (start >= n || !isIdentStart(text.charCodeAt(start))) return undefined;
  let i = start + 1;
  while (i < n && isIdentPart(text.charCodeAt(i))) i++;
  cur.i = i;
  return text.slice(start, i);
}

/**
 * Reads a plain string literal (single/double quoted, or no-substitution template literal when
 * `allowTemplate` is true) containing no escape sequences (`\`). Returns `undefined` on escape,
 * interpolation, newline, or non-string so callers fail closed.
 */
function readPlainString(text: string, cur: Cursor, allowTemplate = false): string | undefined {
  const n = text.length;
  const q = text.charCodeAt(cur.i);
  if (q !== 34 && q !== 39 && (!allowTemplate || q !== 96)) return undefined;
  let i = cur.i + 1;
  while (i < n) {
    const ch = text.charCodeAt(i);
    if (ch === 92 /* '\\' */) return undefined;
    if (ch === q) {
      const value = text.slice(cur.i + 1, i);
      cur.i = i + 1;
      return value;
    }
    if (q === 96 && ch === 36 && text.charCodeAt(i + 1) === 123) return undefined;
    if (ch === 10 || ch === 13) return undefined;
    i++;
  }
  return undefined;
}

/**
 * Reads the head text of a string or template literal (up to `${` or closing quote) without
 * escape sequences. Returns `undefined` if escapes or invalid syntax appear.
 */
function readStringOrTemplateHead(text: string, cur: Cursor): string | undefined {
  const n = text.length;
  const q = text.charCodeAt(cur.i);
  if (q !== 34 && q !== 39 && q !== 96) return undefined;
  let i = cur.i + 1;
  while (i < n) {
    const ch = text.charCodeAt(i);
    if (ch === 92) return undefined;
    if (ch === q) {
      const value = text.slice(cur.i + 1, i);
      cur.i = i + 1;
      return value;
    }
    if (q === 96 && ch === 36 && text.charCodeAt(i + 1) === 123) {
      const value = text.slice(cur.i + 1, i);
      cur.i = i;
      return value;
    }
    if (ch === 10 || ch === 13) return undefined;
    i++;
  }
  return undefined;
}

/** Consumes an optional `with { ... }` or `assert { ... }` import/export attribute clause. */
function skipImportAttributes(text: string, cur: Cursor): boolean {
  const savedI = cur.i;
  const savedLine = cur.line;
  if (!skipTrivia(text, cur)) return false;
  const kw = readIdent(text, cur);
  if (kw !== "with" && kw !== "assert") {
    cur.i = savedI;
    cur.line = savedLine;
    return true;
  }
  if (!skipTrivia(text, cur)) return false;
  if (text.charCodeAt(cur.i) !== 123 /* '{' */) return false;
  let depth = 1;
  cur.i++;
  const n = text.length;
  while (cur.i < n && depth > 0) {
    if (!skipTrivia(text, cur)) return false;
    const ch = text.charCodeAt(cur.i);
    if (ch === 34 || ch === 39) {
      cur.i++;
      while (cur.i < n) {
        const s = text.charCodeAt(cur.i);
        if (s === 92) {
          cur.i += 2;
          continue;
        }
        if (s === ch) {
          cur.i++;
          break;
        }
        if (s === 10 || s === 13) return false;
        cur.i++;
      }
      continue;
    }
    if (ch === 123) depth++;
    else if (ch === 125) depth--;
    cur.i++;
  }
  return depth === 0;
}

/**
 * Parses a static `import` statement starting right after the `import` keyword.
 * Records imported names into `uses` as `[specifier, name]` pairs. Returns `false` on any
 * non-standard or ambiguous syntax (`import x =`, string-literal specifier names, escapes).
 */
function parseStaticImportAfterKeyword(
  text: string,
  cur: Cursor,
  uses: Array<[string, string]>,
): boolean {
  if (!skipTrivia(text, cur)) return false;
  const firstCh = text.charCodeAt(cur.i);
  if (firstCh === 34 || firstCh === 39) {
    // Side-effect `import "spec"`: no importClause, no names recorded.
    if (readPlainString(text, cur) === undefined) return false;
    if (!skipImportAttributes(text, cur)) return false;
    if (!skipTrivia(text, cur)) return false;
    if (text.charCodeAt(cur.i) === 59) cur.i++;
    return true;
  }
  const names: string[] = [];
  // Optional `type` modifier (distinguishing `import type Foo` from `import type from "x"` / `import type, { a } from "x"`).
  if (isIdentStart(firstCh)) {
    const saveI = cur.i;
    const saveLine = cur.line;
    const kw = readIdent(text, cur);
    if (kw === "type") {
      if (!skipTrivia(text, cur)) return false;
      const nextCh = text.charCodeAt(cur.i);
      if (nextCh === 123 || nextCh === 42) {
        // `import type { ... }` or `import type * as ns`
      } else if (isIdentStart(nextCh)) {
        const pI = cur.i;
        const pLine = cur.line;
        const nextKw = readIdent(text, cur);
        if (nextKw === "from") {
          // `import type from "spec"` -> default import named `type`!
          cur.i = saveI;
          cur.line = saveLine;
        } else {
          // `import type Foo ...` -> `type` is a modifier; rewind to `Foo`
          cur.i = pI;
          cur.line = pLine;
        }
      } else {
        // `import type, { ... }` or `import type = ...` -> rewind
        cur.i = saveI;
        cur.line = saveLine;
      }
    } else {
      cur.i = saveI;
      cur.line = saveLine;
    }
  }
  if (!skipTrivia(text, cur)) return false;
  // Optional default import identifier
  if (isIdentStart(text.charCodeAt(cur.i))) {
    const defName = readIdent(text, cur);
    if (!defName) return false;
    if (!skipTrivia(text, cur)) return false;
    if (text.charCodeAt(cur.i) === 61 /* '=' */) return false; // `import x = ...`
    names.push("default");
    if (text.charCodeAt(cur.i) === 44 /* ',' */) {
      cur.i++;
      if (!skipTrivia(text, cur)) return false;
    }
  }
  const ch = text.charCodeAt(cur.i);
  if (ch === 42 /* '*' */) {
    cur.i++;
    if (!skipTrivia(text, cur)) return false;
    if (readIdent(text, cur) !== "as") return false;
    if (!skipTrivia(text, cur)) return false;
    if (!readIdent(text, cur)) return false;
    names.push(ALL);
  } else if (ch === 123 /* '{' */) {
    cur.i++;
    while (cur.i < text.length) {
      if (!skipTrivia(text, cur)) return false;
      if (text.charCodeAt(cur.i) === 125 /* '}' */) {
        cur.i++;
        break;
      }
      const first = readIdent(text, cur);
      if (!first) return false;
      if (!skipTrivia(text, cur)) return false;
      let orig = first;
      if (first === "type") {
        const afterType = text.charCodeAt(cur.i);
        if (isIdentStart(afterType)) {
          const second = readIdent(text, cur)!;
          if (second === "as") {
            // Could be `type as X` or `type as as Y`: bail out on ambiguity.
            return false;
          }
          orig = second;
          if (!skipTrivia(text, cur)) return false;
        }
      }
      if (isIdentStart(text.charCodeAt(cur.i))) {
        if (readIdent(text, cur) !== "as") return false;
        if (!skipTrivia(text, cur)) return false;
        if (!readIdent(text, cur)) return false;
        if (!skipTrivia(text, cur)) return false;
      }
      names.push(orig);
      const sep = text.charCodeAt(cur.i);
      if (sep === 44 /* ',' */) {
        cur.i++;
        continue;
      }
      if (sep === 125 /* '}' */) {
        cur.i++;
        break;
      }
      return false;
    }
  }
  if (!skipTrivia(text, cur)) return false;
  if (readIdent(text, cur) !== "from") return false;
  if (!skipTrivia(text, cur)) return false;
  const spec = readPlainString(text, cur);
  if (spec === undefined) return false;
  if (!skipImportAttributes(text, cur)) return false;
  if (!skipTrivia(text, cur)) return false;
  if (text.charCodeAt(cur.i) === 59) cur.i++;
  for (const name of names) uses.push([spec, name]);
  return true;
}

/**
 * Fast zero-AST scanner for leading static `import` statements on unscanned files (works for both
 * `.ts` and `.tsx`). Returns the byte offset immediately after the leading import block, or `-1`
 * to fall back to TypeScript parsing.
 */
function scanLeadingStaticImports(text: string, uses: Array<[string, string]>): number {
  if (hasAsciiUnicodeEscape(text)) return -1;
  const cur: Cursor = { i: 0, line: 1 };
  const n = text.length;
  // Optional leading directive prologues (`"use strict";`)
  while (cur.i < n) {
    if (!skipTrivia(text, cur)) return -1;
    const ch = text.charCodeAt(cur.i);
    if (ch === 34 || ch === 39) {
      if (readPlainString(text, cur) === undefined) return -1;
      if (!skipTrivia(text, cur)) return -1;
      if (text.charCodeAt(cur.i) === 59) cur.i++;
      continue;
    }
    break;
  }
  let end = cur.i;
  while (cur.i < n) {
    if (!skipTrivia(text, cur)) return -1;
    const startI = cur.i;
    const kw = readIdent(text, cur);
    if (kw !== "import") {
      cur.i = startI;
      break;
    }
    if (!skipTrivia(text, cur)) return -1;
    const nextCh = text.charCodeAt(cur.i);
    if (nextCh === 46 /* '.' */ || nextCh === 40 /* '(' */) return -1;
    if (!parseStaticImportAfterKeyword(text, cur, uses)) return -1;
    end = cur.i;
  }
  return end;
}

function scanRegexEnd(text: string, slashPos: number): number {
  const n = text.length;
  let i = slashPos + 1;
  let inClass = false;
  while (i < n) {
    const ch = text.charCodeAt(i);
    if (ch === 92) {
      i += 2;
      continue;
    }
    if (ch === 91) inClass = true;
    else if (ch === 93) inClass = false;
    else if (ch === 47 && !inClass) {
      i++;
      while (i < n && isIdentPart(text.charCodeAt(i))) i++;
      return i;
    } else if (ch === 10 || ch === 13) return -1;
    i++;
  }
  return -1;
}

interface FastModuleResult {
  uses: Array<[string, string]>;
  local: Array<[string, number]>;
  values: string[];
  forwards: Array<[string, string, string, number]>;
  stars: string[];
}

const PAREN_REGEX_KEYWORDS = new Set(["if", "while", "for", "with"]);
const PROMISE_METHODS = new Set(["then", "catch", "finally"]);

/**
 * Single-pass zero-AST extractor for non-JSX `.ts`/`.js` files. Extracts the exact top-level
 * imports, exports, re-exports, value declarations, and (when `hasDyn`) dynamic loads that
 * `buildGraph` reads from `ts.SourceFile`. Returns `undefined` on any construct requiring full
 * TypeScript parsing (JSX, Unicode escapes, top-level `const x = import.meta.url`, local
 * `export { ... }`, `export declare`, decorators, destructured or multi-declarator
 * `export const`, or regex/delimiter ambiguity).
 */
function tryFastScanModule(
  file: string,
  text: string,
  hasDyn: boolean,
): FastModuleResult | undefined {
  if (JSX_EXT.test(file)) return undefined;
  if (hasAsciiUnicodeEscape(text)) return undefined;

  const uses: Array<[string, string]> = [];
  const local: Array<[string, number]> = [];
  const values: string[] = [];
  const forwards: Array<[string, string, string, number]> = [];
  const stars: string[] = [];

  const n = text.length;
  let i = 0;
  let line = 1;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let prevDot = false;
  let prevWasRParen = false;
  let lastRParenAllowsRegex = false;
  let prevWasBang = false;
  let prevWasNewOrFn = false;
  let regexAllowed = true;
  let lastIdentStart = -1;
  let lastIdentEnd = -1;
  let inExportVar = false;
  const tplStack: number[] = [];
  const parenRegexStack: boolean[] = [];
  const cur: Cursor = { i: 0, line: 1 };

  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 10) {
      line++;
      i++;
      continue;
    }
    if (c === 13) {
      line++;
      i += text.charCodeAt(i + 1) === 10 ? 2 : 1;
      continue;
    }
    if (c <= 32 || c === 0xfeff) {
      i++;
      continue;
    }
    // Single/double quoted strings
    if (c === 34 || c === 39) {
      i++;
      let closed = false;
      while (i < n) {
        const ch = text.charCodeAt(i);
        if (ch === 92) {
          const esc = text.charCodeAt(i + 1);
          if (esc === 10) {
            line++;
            i += 2;
            continue;
          }
          if (esc === 13) {
            line++;
            i += text.charCodeAt(i + 2) === 10 ? 3 : 2;
            continue;
          }
          i += 2;
          continue;
        }
        if (ch === c) {
          i++;
          closed = true;
          break;
        }
        if (ch === 10 || ch === 13) return undefined;
        i++;
      }
      if (!closed) return undefined;
      prevDot = false;
      prevWasRParen = false;
      prevWasBang = false;
      prevWasNewOrFn = false;
      regexAllowed = false;
      lastIdentStart = -1;
      continue;
    }
    // Template literals (and resuming after `${ ... }`)
    if (c === 96 || (c === 125 && tplStack.length > 0 && tplStack[tplStack.length - 1] === 0)) {
      if (c === 125) tplStack.pop();
      i++;
      let ok = false;
      while (i < n) {
        const ch = text.charCodeAt(i);
        if (ch === 92) {
          const esc = text.charCodeAt(i + 1);
          if (esc === 10) {
            line++;
            i += 2;
            continue;
          }
          if (esc === 13) {
            line++;
            i += text.charCodeAt(i + 2) === 10 ? 3 : 2;
            continue;
          }
          i += 2;
          continue;
        }
        if (ch === 10) {
          line++;
          i++;
          continue;
        }
        if (ch === 13) {
          line++;
          i += text.charCodeAt(i + 1) === 10 ? 2 : 1;
          continue;
        }
        if (ch === 96) {
          i++;
          regexAllowed = false;
          ok = true;
          break;
        }
        if (ch === 36 && text.charCodeAt(i + 1) === 123) {
          tplStack.push(0);
          i += 2;
          regexAllowed = true;
          ok = true;
          break;
        }
        i++;
      }
      if (!ok) return undefined;
      prevDot = false;
      prevWasRParen = false;
      prevWasBang = false;
      prevWasNewOrFn = false;
      lastIdentStart = -1;
      continue;
    }
    // Comments and regex/division
    if (c === 47) {
      const next = text.charCodeAt(i + 1);
      if (next === 47) {
        i += 2;
        while (i < n) {
          const ch = text.charCodeAt(i);
          if (ch === 10) {
            line++;
            i++;
            break;
          }
          if (ch === 13) {
            line++;
            i += text.charCodeAt(i + 1) === 10 ? 2 : 1;
            break;
          }
          i++;
        }
        continue;
      }
      if (next === 42) {
        i += 2;
        let closed = false;
        while (i < n) {
          const ch = text.charCodeAt(i);
          if (ch === 42 && text.charCodeAt(i + 1) === 47) {
            i += 2;
            closed = true;
            break;
          }
          if (ch === 10) line++;
          else if (ch === 13) {
            line++;
            if (text.charCodeAt(i + 1) === 10) i++;
          }
          i++;
        }
        if (!closed) return undefined;
        continue;
      }
      if (prevWasBang) return undefined;
      let canBeRegex = regexAllowed;
      if (lastIdentStart >= 0) {
        const idLen = lastIdentEnd - lastIdentStart;
        canBeRegex =
          idLen <= 10 && REGEX_PRE_KEYWORDS.has(text.slice(lastIdentStart, lastIdentEnd));
      } else if (prevWasRParen) {
        canBeRegex = lastRParenAllowsRegex;
      }
      if (canBeRegex) {
        const end = scanRegexEnd(text, i);
        if (end < 0) return undefined;
        i = end;
        prevDot = false;
        prevWasRParen = false;
        prevWasBang = false;
        prevWasNewOrFn = false;
        regexAllowed = false;
        lastIdentStart = -1;
        continue;
      }
      i += next === 61 ? 2 : 1;
      prevDot = false;
      prevWasRParen = false;
      prevWasBang = false;
      prevWasNewOrFn = false;
      regexAllowed = true;
      lastIdentStart = -1;
      continue;
    }
    // Decorator at top level shifts statement.getStart() line
    if (c === 64 /* '@' */ && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      return undefined;
    }
    // Identifiers & keywords (deferred slicing for speed!)
    if (isIdentStart(c)) {
      const start = i;
      const startLine = line;
      i++;
      while (i < n && isIdentPart(text.charCodeAt(i))) i++;
      const len = i - start;
      const atTop =
        braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && tplStack.length === 0;

      if (atTop && inExportVar && len <= 10 && STMT_START_KEYWORDS.has(text.slice(start, i))) {
        inExportVar = false;
      }

      if (!prevDot && len === 6 && c === 105 /* 'i' */ && text.slice(start, i) === "import") {
        cur.i = i;
        cur.line = line;
        if (!skipTrivia(text, cur)) return undefined;
        const nextCh = text.charCodeAt(cur.i);
        if (nextCh === 40 /* '(' */) {
          if (hasDyn) {
            cur.i++;
            if (!skipTrivia(text, cur)) return undefined;
            const spec = readPlainString(text, cur, true);
            if (spec !== undefined) {
              if (!skipTrivia(text, cur)) return undefined;
              const afterSpec = text.charCodeAt(cur.i);
              if (afterSpec === 41 /* ')' */) {
                cur.i++;
                if (!skipTrivia(text, cur)) return undefined;
                if (text.charCodeAt(cur.i) === 46 /* '.' */) {
                  cur.i++;
                  if (!skipTrivia(text, cur)) return undefined;
                  const qual = readIdent(text, cur);
                  if (!qual || PROMISE_METHODS.has(qual)) return undefined;
                  uses.push([spec, qual]);
                  i = cur.i;
                  line = cur.line;
                  prevDot = false;
                  prevWasRParen = false;
                  prevWasBang = false;
                  prevWasNewOrFn = false;
                  regexAllowed = false;
                  lastIdentStart = -1;
                  continue;
                }
                uses.push([spec, ALL]);
                i = cur.i;
                line = cur.line;
                prevDot = false;
                prevWasRParen = true;
                lastRParenAllowsRegex = false;
                prevWasBang = false;
                prevWasNewOrFn = false;
                regexAllowed = false;
                lastIdentStart = -1;
                continue;
              }
              uses.push([spec, ALL]);
            }
          }
          // Leave i right after `import` so the outer loop balances `(` ... `)` cleanly.
          prevDot = false;
          prevWasRParen = false;
          prevWasBang = false;
          prevWasNewOrFn = false;
          regexAllowed = false;
          lastIdentStart = start;
          lastIdentEnd = i;
          continue;
        }
        if (nextCh === 46 /* '.' */) {
          cur.i++;
          if (!skipTrivia(text, cur)) return undefined;
          if (readIdent(text, cur) === "meta") {
            if (!skipTrivia(text, cur)) return undefined;
            if (text.charCodeAt(cur.i) === 46 /* '.' */) {
              cur.i++;
              if (!skipTrivia(text, cur)) return undefined;
              const prop = readIdent(text, cur);
              if (prop === "url") {
                // Top-level `const url = import.meta.url` marks the module self-used; fall back
                // when `import.meta.url` appears at top level (not inside `new URL(..., import.meta.url)`).
                if (atTop) return undefined;
              } else if (prop === "resolve" && hasDyn) {
                if (!skipTrivia(text, cur)) return undefined;
                if (text.charCodeAt(cur.i) === 40 /* '(' */) {
                  cur.i++;
                  if (!skipTrivia(text, cur)) return undefined;
                  const head = readStringOrTemplateHead(text, cur);
                  if (head !== undefined) uses.push([head, ALL]);
                }
              }
            }
          }
          prevDot = false;
          prevWasRParen = false;
          prevWasBang = false;
          prevWasNewOrFn = false;
          regexAllowed = false;
          lastIdentStart = -1;
          continue;
        }
        if (atTop) {
          if (!parseStaticImportAfterKeyword(text, cur, uses)) return undefined;
          i = cur.i;
          line = cur.line;
          prevDot = false;
          prevWasRParen = false;
          prevWasBang = false;
          prevWasNewOrFn = false;
          regexAllowed = true;
          lastIdentStart = -1;
          continue;
        }
      } else if (
        atTop &&
        !prevDot &&
        len === 6 &&
        c === 101 /* 'e' */ &&
        text.slice(start, i) === "export"
      ) {
        cur.i = i;
        cur.line = line;
        if (!skipTrivia(text, cur)) return undefined;
        const nextCh = text.charCodeAt(cur.i);
        if (nextCh === 61 /* '=' */) {
          local.push(["default", startLine]);
          i = cur.i + 1;
          line = cur.line;
          prevDot = false;
          prevWasRParen = false;
          prevWasBang = false;
          prevWasNewOrFn = false;
          regexAllowed = true;
          lastIdentStart = -1;
          continue;
        }
        if (nextCh === 42 /* '*' */) {
          cur.i++;
          if (!skipTrivia(text, cur)) return undefined;
          const kw = readIdent(text, cur);
          let nsName: string | undefined;
          if (kw === "as") {
            if (!skipTrivia(text, cur)) return undefined;
            nsName = readIdent(text, cur);
            if (!nsName) return undefined;
            if (!skipTrivia(text, cur)) return undefined;
            if (readIdent(text, cur) !== "from") return undefined;
          } else if (kw !== "from") {
            return undefined;
          }
          if (!skipTrivia(text, cur)) return undefined;
          const spec = readPlainString(text, cur);
          if (spec === undefined) return undefined;
          if (!skipImportAttributes(text, cur)) return undefined;
          if (nsName) forwards.push([nsName, spec, ALL, startLine]);
          else stars.push(spec);
          i = cur.i;
          line = cur.line;
          prevDot = false;
          prevWasRParen = false;
          prevWasBang = false;
          prevWasNewOrFn = false;
          regexAllowed = true;
          lastIdentStart = -1;
          continue;
        }
        if (nextCh === 123 /* '{' */) {
          if (!parseReexportBraces(text, cur, forwards)) return undefined;
          i = cur.i;
          line = cur.line;
          prevDot = false;
          prevWasRParen = false;
          prevWasBang = false;
          prevWasNewOrFn = false;
          regexAllowed = true;
          lastIdentStart = -1;
          continue;
        }
        const kw = readIdent(text, cur);
        if (!kw) return undefined;
        if (kw === "default") {
          local.push(["default", startLine]);
          i = cur.i;
          line = cur.line;
          prevDot = false;
          prevWasRParen = false;
          prevWasBang = false;
          prevWasNewOrFn = false;
          regexAllowed = true;
          lastIdentStart = -1;
          continue;
        }
        if (kw === "declare") return undefined;
        if (kw === "type") {
          if (!skipTrivia(text, cur)) return undefined;
          const afterType = text.charCodeAt(cur.i);
          if (afterType === 123 /* '{' */) {
            if (!parseReexportBraces(text, cur, forwards)) return undefined;
            i = cur.i;
            line = cur.line;
            prevDot = false;
            prevWasRParen = false;
            prevWasBang = false;
            prevWasNewOrFn = false;
            regexAllowed = true;
            lastIdentStart = -1;
            continue;
          }
          if (afterType === 42 /* '*' */) {
            cur.i++;
            if (!skipTrivia(text, cur)) return undefined;
            const kw2 = readIdent(text, cur);
            let nsName: string | undefined;
            if (kw2 === "as") {
              if (!skipTrivia(text, cur)) return undefined;
              nsName = readIdent(text, cur);
              if (!nsName) return undefined;
              if (!skipTrivia(text, cur)) return undefined;
              if (readIdent(text, cur) !== "from") return undefined;
            } else if (kw2 !== "from") {
              return undefined;
            }
            if (!skipTrivia(text, cur)) return undefined;
            const spec = readPlainString(text, cur);
            if (spec === undefined) return undefined;
            if (!skipImportAttributes(text, cur)) return undefined;
            if (nsName) forwards.push([nsName, spec, ALL, startLine]);
            else stars.push(spec);
            i = cur.i;
            line = cur.line;
            prevDot = false;
            prevWasRParen = false;
            prevWasBang = false;
            prevWasNewOrFn = false;
            regexAllowed = true;
            lastIdentStart = -1;
            continue;
          }
          const name = readIdent(text, cur);
          if (!name) return undefined;
          local.push([name, startLine]);
          i = cur.i;
          line = cur.line;
          prevDot = false;
          prevWasRParen = false;
          prevWasBang = false;
          prevWasNewOrFn = false;
          regexAllowed = false;
          lastIdentStart = -1;
          continue;
        }
        if (kw === "interface" || kw === "namespace" || kw === "module") {
          if (!skipTrivia(text, cur)) return undefined;
          const name = readIdent(text, cur);
          if (!name) return undefined;
          local.push([name, startLine]);
          i = cur.i;
          line = cur.line;
          prevDot = false;
          prevWasRParen = false;
          prevWasBang = false;
          prevWasNewOrFn = false;
          regexAllowed = false;
          lastIdentStart = -1;
          continue;
        }
        if (kw === "async") {
          if (!skipTrivia(text, cur)) return undefined;
          if (readIdent(text, cur) !== "function") return undefined;
          if (!skipTrivia(text, cur)) return undefined;
          if (text.charCodeAt(cur.i) === 42 /* '*' */) {
            cur.i++;
            if (!skipTrivia(text, cur)) return undefined;
          }
          const name = readIdent(text, cur);
          if (!name) return undefined;
          local.push([name, startLine]);
          values.push(name);
          i = cur.i;
          line = cur.line;
          prevDot = false;
          prevWasRParen = false;
          prevWasBang = false;
          prevWasNewOrFn = false;
          regexAllowed = false;
          lastIdentStart = -1;
          continue;
        }
        if (kw === "abstract") {
          if (!skipTrivia(text, cur)) return undefined;
          if (readIdent(text, cur) !== "class") return undefined;
          if (!skipTrivia(text, cur)) return undefined;
          const name = readIdent(text, cur);
          if (!name) return undefined;
          local.push([name, startLine]);
          values.push(name);
          i = cur.i;
          line = cur.line;
          prevDot = false;
          prevWasRParen = false;
          prevWasBang = false;
          prevWasNewOrFn = false;
          regexAllowed = false;
          lastIdentStart = -1;
          continue;
        }
        if (kw === "function" || kw === "class" || kw === "enum") {
          if (!skipTrivia(text, cur)) return undefined;
          if (kw === "function" && text.charCodeAt(cur.i) === 42 /* '*' */) {
            cur.i++;
            if (!skipTrivia(text, cur)) return undefined;
          }
          const name = readIdent(text, cur);
          if (!name) return undefined;
          local.push([name, startLine]);
          values.push(name);
          i = cur.i;
          line = cur.line;
          prevDot = false;
          prevWasRParen = false;
          prevWasBang = false;
          prevWasNewOrFn = false;
          regexAllowed = false;
          lastIdentStart = -1;
          continue;
        }
        if (kw === "const" || kw === "let" || kw === "var") {
          if (!skipTrivia(text, cur)) return undefined;
          if (kw === "const") {
            const pI = cur.i;
            const pLine = cur.line;
            if (readIdent(text, cur) === "enum") {
              if (!skipTrivia(text, cur)) return undefined;
              const name = readIdent(text, cur);
              if (!name) return undefined;
              local.push([name, startLine]);
              values.push(name);
              i = cur.i;
              line = cur.line;
              prevDot = false;
              prevWasRParen = false;
              prevWasBang = false;
              prevWasNewOrFn = false;
              regexAllowed = false;
              lastIdentStart = -1;
              continue;
            }
            cur.i = pI;
            cur.line = pLine;
          }
          const name = readIdent(text, cur);
          if (!name) return undefined;
          local.push([name, startLine]);
          values.push(name);
          inExportVar = true;
          i = cur.i;
          line = cur.line;
          prevDot = false;
          prevWasRParen = false;
          prevWasBang = false;
          prevWasNewOrFn = false;
          regexAllowed = false;
          lastIdentStart = -1;
          continue;
        }
        return undefined;
      } else if (
        hasDyn &&
        !prevDot &&
        !prevWasNewOrFn &&
        len === 7 &&
        c === 114 /* 'r' */ &&
        text.slice(start, i) === "require"
      ) {
        cur.i = i;
        cur.line = line;
        if (!skipTrivia(text, cur)) return undefined;
        if (text.charCodeAt(cur.i) === 40 /* '(' */) {
          cur.i++;
          if (!skipTrivia(text, cur)) return undefined;
          const spec = readPlainString(text, cur, true);
          if (spec !== undefined) uses.push([spec, ALL]);
        }
      } else if (
        hasDyn &&
        !prevDot &&
        len === 3 &&
        c === 66 /* 'B' */ &&
        text.slice(start, i) === "Bun"
      ) {
        cur.i = i;
        cur.line = line;
        if (!skipTrivia(text, cur)) return undefined;
        if (text.charCodeAt(cur.i) === 46 /* '.' */) {
          cur.i++;
          if (!skipTrivia(text, cur)) return undefined;
          if (readIdent(text, cur) === "resolveSync") {
            if (!skipTrivia(text, cur)) return undefined;
            if (text.charCodeAt(cur.i) === 40 /* '(' */) {
              cur.i++;
              if (!skipTrivia(text, cur)) return undefined;
              const head = readStringOrTemplateHead(text, cur);
              if (head !== undefined) uses.push([head, ALL]);
            }
          }
        }
      } else if (
        hasDyn &&
        !prevDot &&
        len === 3 &&
        c === 110 /* 'n' */ &&
        text.slice(start, i) === "new"
      ) {
        cur.i = i;
        cur.line = line;
        if (!skipTrivia(text, cur)) return undefined;
        if (readIdent(text, cur) === "URL") {
          if (!skipTrivia(text, cur)) return undefined;
          if (text.charCodeAt(cur.i) === 40 /* '(' */) {
            cur.i++;
            if (!skipTrivia(text, cur)) return undefined;
            const arg0Start = cur.i;
            const head = readStringOrTemplateHead(text, cur);
            if (head !== undefined) {
              // If template literal had `${`, bail out so we don't misparse arg 2.
              if (text.charCodeAt(cur.i) === 36) return undefined;
              if (!skipTrivia(text, cur)) return undefined;
              if (text.charCodeAt(cur.i) === 44 /* ',' */) {
                cur.i++;
                if (!skipTrivia(text, cur)) return undefined;
                if (readIdent(text, cur) === "import") {
                  if (!skipTrivia(text, cur)) return undefined;
                  if (text.charCodeAt(cur.i) === 46) {
                    cur.i++;
                    if (!skipTrivia(text, cur)) return undefined;
                    if (readIdent(text, cur) === "meta") {
                      if (!skipTrivia(text, cur)) return undefined;
                      if (text.charCodeAt(cur.i) === 46) {
                        cur.i++;
                        if (!skipTrivia(text, cur)) return undefined;
                        if (readIdent(text, cur)) {
                          uses.push([head, ALL]);
                        }
                      }
                    }
                  }
                }
              }
            } else if (text.charCodeAt(arg0Start) === 96) {
              return undefined;
            }
          }
        }
      }

      prevDot = false;
      prevWasRParen = false;
      prevWasBang = false;
      prevWasNewOrFn =
        (len === 3 && c === 110 && text.slice(start, i) === "new") ||
        (len === 8 && c === 102 && text.slice(start, i) === "function");
      regexAllowed = false;
      lastIdentStart = start;
      lastIdentEnd = i;
      continue;
    }

    // Track delimiters
    if (c === 123 /* '{' */) {
      if (tplStack.length > 0) tplStack[tplStack.length - 1]!++;
      else braceDepth++;
    } else if (c === 125 /* '}' */) {
      if (tplStack.length > 0) tplStack[tplStack.length - 1]!--;
      else if (braceDepth > 0) braceDepth--;
      else return undefined;
    } else if (c === 40 /* '(' */) {
      parenDepth++;
      const allowsRegex =
        lastIdentStart >= 0 &&
        lastIdentEnd - lastIdentStart <= 5 &&
        PAREN_REGEX_KEYWORDS.has(text.slice(lastIdentStart, lastIdentEnd));
      parenRegexStack.push(allowsRegex);
    } else if (c === 41 /* ')' */) {
      if (parenDepth > 0) parenDepth--;
      else return undefined;
      lastRParenAllowsRegex = parenRegexStack.pop() ?? false;
    } else if (c === 91 /* '[' */) bracketDepth++;
    else if (c === 93 /* ']' */) {
      if (bracketDepth > 0) bracketDepth--;
      else return undefined;
    } else if (c === 59 /* ';' */ && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      inExportVar = false;
    } else if (
      c === 44 /* ',' */ &&
      inExportVar &&
      braceDepth === 0 &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      tplStack.length === 0
    ) {
      cur.i = i + 1;
      cur.line = line;
      if (!skipTrivia(text, cur)) return undefined;
      if (readIdent(text, cur)) {
        if (!skipTrivia(text, cur)) return undefined;
        const afterId = text.charCodeAt(cur.i);
        if (afterId === 61 || afterId === 58 || afterId === 44 || afterId === 59) {
          return undefined;
        }
      }
    }

    prevDot = c === 46;
    prevWasRParen = c === 41;
    prevWasBang = c === 33 && !regexAllowed && lastIdentStart < 0;
    prevWasNewOrFn = false;
    regexAllowed = REGEX_PRE_PUNCT.has(c);
    lastIdentStart = -1;
    i++;
  }

  if (braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0 || tplStack.length !== 0)
    return undefined;
  return { uses, local, values, forwards, stars };
}

/**
 * Parses `export [type] { [type] a [as b], ... } from "spec"` starting at `{`.
 * Returns `false` if there is no `from` clause (local `export { ... }` falls back to AST so
 * `declaredValues` classification stays exact) or on any unexpected syntax.
 */
function parseReexportBraces(
  text: string,
  cur: Cursor,
  forwards: Array<[string, string, string, number]>,
): boolean {
  if (text.charCodeAt(cur.i) !== 123 /* '{' */) return false;
  cur.i++;
  const items: Array<[string, string, number]> = [];
  while (cur.i < text.length) {
    if (!skipTrivia(text, cur)) return false;
    if (text.charCodeAt(cur.i) === 125 /* '}' */) {
      cur.i++;
      break;
    }
    const elemLine = cur.line;
    const first = readIdent(text, cur);
    if (!first) return false;
    if (!skipTrivia(text, cur)) return false;
    let orig = first;
    if (first === "type") {
      const afterType = text.charCodeAt(cur.i);
      if (isIdentStart(afterType)) {
        const second = readIdent(text, cur)!;
        if (second === "as") return false;
        orig = second;
        if (!skipTrivia(text, cur)) return false;
      }
    }
    let exportedName = orig;
    if (isIdentStart(text.charCodeAt(cur.i))) {
      if (readIdent(text, cur) !== "as") return false;
      if (!skipTrivia(text, cur)) return false;
      const alias = readIdent(text, cur);
      if (!alias) return false;
      exportedName = alias;
      if (!skipTrivia(text, cur)) return false;
    }
    items.push([exportedName, orig, elemLine]);
    const sep = text.charCodeAt(cur.i);
    if (sep === 44 /* ',' */) {
      cur.i++;
      continue;
    }
    if (sep === 125 /* '}' */) {
      cur.i++;
      break;
    }
    return false;
  }
  if (!skipTrivia(text, cur)) return false;
  if (readIdent(text, cur) !== "from") return false;
  if (!skipTrivia(text, cur)) return false;
  const spec = readPlainString(text, cur);
  if (spec === undefined) return false;
  if (!skipImportAttributes(text, cur)) return false;
  for (const [exportedName, orig, elemLine] of items) {
    forwards.push([exportedName, spec, orig, elemLine]);
  }
  return true;
}

function buildGraph(
  root: string,
  files: string[],
  entries: Map<string, string>,
  scannedSet: Set<string>,
  fastPath = true,
): Graph {
  const fileSet = new Set(files);
  const resolveSpecifier = makeResolver(fileSet, entries);
  const modules = new Map<string, ModuleInfo>();
  const uses = new Map<string, Map<string, Set<string>>>();

  for (const file of files) {
    const fileUses = new Map<string, Set<string>>();
    uses.set(file, fileUses);
    const use = (target: string | undefined, name: string) => {
      if (!target) return;
      let set = fileUses.get(target);
      if (!set) fileUses.set(target, (set = new Set()));
      set.add(name);
    };
    const text = readFileSync(join(root, file), "utf8");
    const info: ModuleInfo = {
      local: new Map(),
      values: new Set(),
      forwards: new Map(),
      stars: [],
    };
    modules.set(file, info);
    const isScanned = scannedSet.has(file);
    const hasDyn = mayHaveDynamicLoad(text);
    const hasReexport = hasReexportHead(text);
    let source: ts.SourceFile | undefined = fastPath ? getCachedParse(file, text) : undefined;
    if (!source && fastPath) {
      if (!isScanned && !hasDyn && !hasReexport) {
        if (!hasImportDeclarationHead(text)) continue;
        const leadingUses: Array<[string, string]> = [];
        const end = scanLeadingStaticImports(text, leadingUses);
        if (end >= 0 && !hasImportDeclarationHead(text.slice(end))) {
          for (const [spec, name] of leadingUses) use(resolveSpecifier(file, spec), name);
          continue;
        }
      }
      const fast = tryFastScanModule(file, text, hasDyn);
      if (fast) {
        for (const [spec, name] of fast.uses) use(resolveSpecifier(file, spec), name);
        for (const [name, line] of fast.local) info.local.set(name, line);
        for (const name of fast.values) info.values.add(name);
        for (const [exportedName, spec, orig, line] of fast.forwards) {
          const from = resolveSpecifier(file, spec);
          if (from) info.forwards.set(exportedName, { file: from, name: orig, line });
        }
        for (const spec of fast.stars) {
          const from = resolveSpecifier(file, spec);
          if (from) info.stars.push(from);
        }
        continue;
      }
    }
    if (!source && !isScanned && !hasDyn && !hasReexport) {
      // Unscanned files with neither re-exports nor dynamic loads contribute
      // only their top-level static `import` statements to the usage graph.
      if (!hasImportDeclarationHead(text)) continue;
      const end = leadingImportsEnd(text);
      if (end >= 0 && !hasImportDeclarationHead(text.slice(end))) {
        if (end === 0) continue;
        source = ts.createSourceFile(
          file,
          text.slice(0, end),
          ts.ScriptTarget.ESNext,
          false,
          ts.ScriptKind.TS,
        );
      }
    }
    source ??= parseShallow(file, text);
    // Top-level value declarations by name, so `export { a }` can be classified.
    const declaredValues = new Set<string>();
    const exportedList: string[] = [];
    const lineOf = (node: ts.Node) =>
      source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    const target = (specifier: ts.Expression | undefined) =>
      specifier && ts.isStringLiteralLike(specifier)
        ? resolveSpecifier(file, specifier.text)
        : undefined;

    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement)) {
        const from = target(statement.moduleSpecifier);
        const clause = statement.importClause;
        if (!from || !clause) continue;
        if (clause.name) use(from, "default");
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) use(from, ALL);
        else if (bindings)
          for (const element of bindings.elements)
            use(from, (element.propertyName ?? element.name).text);
      } else if (ts.isExportDeclaration(statement)) {
        const from = target(statement.moduleSpecifier);
        const clause = statement.exportClause;
        if (statement.moduleSpecifier) {
          if (!from) continue;
          if (!clause) info.stars.push(from);
          else if (ts.isNamespaceExport(clause))
            info.forwards.set(clause.name.text, { file: from, name: ALL, line: lineOf(statement) });
          else
            for (const element of clause.elements) {
              info.forwards.set(element.name.text, {
                file: from,
                name: (element.propertyName ?? element.name).text,
                line: lineOf(element),
              });
            }
        } else if (clause && ts.isNamedExports(clause) && !statement.isTypeOnly) {
          for (const element of clause.elements) {
            info.local.set(element.name.text, lineOf(element));
            if (!element.isTypeOnly && !element.propertyName) exportedList.push(element.name.text);
          }
        } else if (clause && ts.isNamedExports(clause)) {
          for (const element of clause.elements) info.local.set(element.name.text, lineOf(element));
        }
      } else if (
        ts.isVariableStatement(statement) &&
        statement.declarationList.declarations.some(
          (declaration) =>
            declaration.initializer &&
            ts.isPropertyAccessExpression(declaration.initializer) &&
            ts.isMetaProperty(declaration.initializer.expression) &&
            declaration.initializer.name.text === "url",
        )
      ) {
        // `const url = import.meta.url`: the module publishes its own URL so a
        // loader can import it by path (the ui-server write-procedure modules,
        // whose `setup` the write worker reads). Every export is reachable.
        use(file, ALL);
        if (exported(statement))
          for (const declaration of statement.declarationList.declarations) {
            const names: string[] = [];
            bindingNames(declaration.name, names);
            for (const name of names) info.local.set(name, lineOf(statement));
          }
      } else if (ts.isExportAssignment(statement)) {
        info.local.set("default", lineOf(statement));
      } else if (exported(statement)) {
        const line = lineOf(statement);
        if (isDefault(statement)) info.local.set("default", line);
        else if (ts.isVariableStatement(statement)) {
          const names: string[] = [];
          for (const declaration of statement.declarationList.declarations)
            bindingNames(declaration.name, names);
          for (const name of names) {
            info.local.set(name, line);
            info.values.add(name);
          }
        } else if (
          (ts.isFunctionDeclaration(statement) ||
            ts.isClassDeclaration(statement) ||
            ts.isInterfaceDeclaration(statement) ||
            ts.isTypeAliasDeclaration(statement) ||
            ts.isEnumDeclaration(statement) ||
            ts.isModuleDeclaration(statement)) &&
          statement.name &&
          ts.isIdentifier(statement.name)
        ) {
          info.local.set(statement.name.text, line);
          if (
            ts.isFunctionDeclaration(statement) ||
            ts.isClassDeclaration(statement) ||
            ts.isEnumDeclaration(statement)
          ) {
            info.values.add(statement.name.text);
          }
        }
      }
      if (!exported(statement)) {
        if (ts.isVariableStatement(statement)) {
          const names: string[] = [];
          for (const declaration of statement.declarationList.declarations)
            bindingNames(declaration.name, names);
          for (const name of names) declaredValues.add(name);
        } else if (
          (ts.isFunctionDeclaration(statement) ||
            ts.isClassDeclaration(statement) ||
            ts.isEnumDeclaration(statement)) &&
          statement.name
        ) {
          declaredValues.add(statement.name.text);
        }
      }
    }
    for (const name of exportedList) if (declaredValues.has(name)) info.values.add(name);

    if (!hasDyn) continue;

    // Uses that are not top-level statements: `import("…")`, `require("…")`
    // and `import("…").Name` types, and a module loaded by path —
    // `new URL("./x", import.meta.url)`, `Bun.resolveSync("./x", …)` or
    // `import.meta.resolve("./x")` — whose exports a worker, a loader or
    // generated source reads. A template path counts up to its first `${`.
    const loadedByPath = (argument: ts.Expression | undefined) => {
      const text =
        argument &&
        (ts.isStringLiteralLike(argument)
          ? argument.text
          : ts.isTemplateExpression(argument)
            ? argument.head.text
            : undefined);
      if (text) use(resolveSpecifier(file, text), ALL);
    };
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        node.arguments.length > 0 &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === "require"))
      ) {
        use(target(node.arguments[0]), ALL);
      } else if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ((node.expression.name.text === "resolveSync" &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === "Bun") ||
          (node.expression.name.text === "resolve" &&
            ts.isMetaProperty(node.expression.expression)))
      ) {
        loadedByPath(node.arguments[0]);
      } else if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "URL" &&
        node.arguments?.[1] &&
        ts.isPropertyAccessExpression(node.arguments[1]) &&
        ts.isMetaProperty(node.arguments[1].expression)
      ) {
        loadedByPath(node.arguments[0]);
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        const from = target(node.argument.literal as ts.Expression);
        const qualifier = node.qualifier;
        if (!qualifier) use(from, ALL);
        else {
          let first: ts.EntityName = qualifier;
          while (ts.isQualifiedName(first)) first = first.left;
          use(from, first.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { modules, uses };
}

/**
 * Every (file, name) pair some other file reaches, following re-export chains.
 * `counts` limits which files' imports and re-exports take part.
 */
function propagate(
  graph: Graph,
  publicFiles: Iterable<string>,
  counts: (file: string) => boolean = () => true,
): Map<string, Set<string>> {
  const used = new Map<string, Set<string>>();
  const queue: Array<[string, string]> = [];
  const mark = (file: string, name: string) => {
    let set = used.get(file);
    if (!set) used.set(file, (set = new Set()));
    if (set.has(name) || set.has(ALL)) return;
    set.add(name);
    queue.push([file, name]);
  };
  for (const [importer, targets] of graph.uses) {
    if (!counts(importer)) continue;
    for (const [file, names] of targets) for (const name of names) mark(file, name);
  }
  for (const file of publicFiles) mark(file, ALL);
  while (queue.length > 0) {
    const [file, name] = queue.pop()!;
    const info = graph.modules.get(file);
    if (!info || !counts(file)) continue;
    if (name === ALL) {
      for (const forward of info.forwards.values()) mark(forward.file, forward.name);
      for (const star of info.stars) mark(star, ALL);
      continue;
    }
    const forward = info.forwards.get(name);
    if (forward) mark(forward.file, forward.name);
    else if (!info.local.has(name)) for (const star of info.stars) mark(star, name);
  }
  return used;
}

/** (file, name) pairs the api-report signatures section records. */
function reportedSignatures(root: string, pkg: string): Set<string> {
  const path = join(root, "api-report", `${pkg}.txt`);
  const out = new Set<string>();
  if (!existsSync(path)) return out;
  let inSignatures = false;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (/^signatures\b/.test(line)) {
      inSignatures = true;
      continue;
    }
    if (/^\S/.test(line)) inSignatures = false;
    const match = inSignatures && line.match(/^ {2}([A-Za-z_$][\w$]*) \(([^)]+)\)$/);
    if (match) out.add(`${match[2]}\0${match[1]}`);
  }
  return out;
}

export interface CheckOptions {
  packages?: readonly string[];
  /** Report-only roots, as REPORTED_ROOTS. */
  reportedRoots?: readonly string[];
  allowlist?: AllowlistEntry[];
  /** Repository-relative files to read instead of `git ls-files` (tests). */
  files?: string[];
  /** Set to `false` in parity tests to force the full TypeScript AST path. */
  fastPath?: boolean;
}

export function check(root: string, options: CheckOptions = {}): Report {
  const packages = options.packages ?? SCANNED_PACKAGES;
  const reportedRoots = options.reportedRoots ?? REPORTED_ROOTS;
  const allowlist = options.allowlist ?? ALLOWLIST;
  const listed = options.files ?? listTree(root);
  const files = listed.filter((file) => SOURCE.test(file) && !file.endsWith(".d.ts"));
  const entries = packageEntries(root, listed);
  const entryFiles = new Set(entries.values());
  const scannedPrefixes = packages.map((pkg) => `packages/${pkg}/src/`);
  const scannedSet = new Set(
    files.filter(
      (file) =>
        (scannedPrefixes.some((prefix) => file.startsWith(prefix)) &&
          !TEST_FILE.test(file) &&
          !entryFiles.has(file)) ||
        (reportedRoots.some((prefix) => file.startsWith(prefix)) && !isTestFile(file)),
    ),
  );
  const graph = buildGraph(root, files, entries, scannedSet, options.fastPath ?? true);
  const used = propagate(graph, entryFiles);
  const usedOutsideTests = propagate(graph, entryFiles, (file) => !isTestFile(file));
  const allowed = new Map(
    allowlist.map((entry) => [`${entry.kind ?? ""}\0${entry.file}\0${entry.name}`, entry]),
  );
  const excuse = (kind: Finding["kind"], file: string, name: string) =>
    allowed.get(`${kind === "test-only" ? "test-only" : ""}\0${file}\0${name}`);
  const findings: Finding[] = [];
  const allowlisted: AllowlistEntry[] = [];
  let scannedFiles = 0;

  const scan = (file: string, signatures: Set<string>, out: Finding[]) => {
    const info = graph.modules.get(file)!;
    const reached = used.get(file) ?? new Set<string>();
    const reachedOutsideTests = usedOutsideTests.get(file) ?? new Set<string>();
    const exports: Array<[string, number, Finding["kind"]]> = [
      ...[...info.local].map(
        ([name, line]) => [name, line, "declaration"] as [string, number, Finding["kind"]],
      ),
      ...[...info.forwards].map(
        ([name, f]) => [name, f.line, "re-export"] as [string, number, Finding["kind"]],
      ),
    ];
    for (const [name, line, declared] of exports) {
      if (signatures.has(`${file}\0${name}`)) continue;
      let kind: Finding["kind"] = declared;
      if (reached.has(ALL) || reached.has(name)) {
        // Used. Report it only if no production path can reach it.
        if (
          declared !== "declaration" ||
          !info.values.has(name) ||
          reachedOutsideTests.has(ALL) ||
          reachedOutsideTests.has(name)
        )
          continue;
        if (options.fastPath !== false && info.references === undefined) {
          const text = readFileSync(join(root, file), "utf8");
          const quick = quickSelfReference(file, text, name);
          if (quick === true) continue;
          if (quick === undefined) {
            info.references = collectReferences(root, file, text);
            if (info.references.has(name)) continue;
          }
        } else {
          info.references ??= collectReferences(root, file);
          if (info.references.has(name)) continue;
        }
        kind = "test-only";
      }
      const entry = excuse(kind, file, name);
      if (entry) {
        allowlisted.push(entry);
        continue;
      }
      out.push({ file, line, name, kind });
    }
  };
  for (const pkg of packages) {
    const signatures = reportedSignatures(root, pkg);
    const prefix = `packages/${pkg}/src/`;
    for (const file of files) {
      if (!file.startsWith(prefix) || TEST_FILE.test(file) || entryFiles.has(file)) continue;
      scannedFiles++;
      scan(file, signatures, findings);
    }
  }
  const reportOnly = { roots: [...reportedRoots], scannedFiles: 0, findings: [] as Finding[] };
  for (const file of files) {
    if (!reportedRoots.some((prefix) => file.startsWith(prefix)) || isTestFile(file)) continue;
    reportOnly.scannedFiles++;
    scan(file, new Set(), reportOnly.findings);
  }
  const hit = new Set(allowlisted);
  const staleAllowlist = allowlist.filter((entry) => !hit.has(entry));
  const order = (a: Finding, b: Finding) => a.file.localeCompare(b.file) || a.line - b.line;
  findings.sort(order);
  reportOnly.findings.sort(order);
  return {
    schemaVersion: 1,
    packages: [...packages],
    scannedFiles,
    findings,
    allowlisted,
    staleAllowlist,
    reportOnly,
  };
}

/** The gate's exit code: a finding or a stale entry fails it; report-only findings never do. */
export function exitCode(report: Report): 0 | 1 {
  return report.findings.length > 0 || report.staleAllowlist.length > 0 ? 1 : 0;
}

/** The gate as `bun run lint` runs it: prints its findings, returns its exit code. */
export function lintGate(root: string): number {
  const report = check(root);
  const failed = exitCode(report) === 1;
  for (const f of report.findings) {
    if (f.kind === "test-only") {
      console.error(
        `${f.file}:${f.line}: \`${f.name}\` is imported only by tests and its own file never uses it, so no production path runs it — delete it with its tests, wire it, or allowlist it with \`kind: "test-only"\` and a reason in scripts/checks/check-unused-exports.ts`,
      );
    } else {
      console.error(
        `${f.file}:${f.line}: \`${f.name}\` is exported but no other file imports it — drop the export, delete it, or allowlist it with a reason in scripts/checks/check-unused-exports.ts`,
      );
    }
  }
  for (const entry of report.staleAllowlist) {
    const what =
      entry.kind === "test-only"
        ? "a production file uses it, its last test importer is gone, or it is gone"
        : "it is imported, recorded, or gone";
    console.error(
      `scripts/checks/check-unused-exports.ts: stale ${entry.kind ?? ""}${entry.kind ? " " : ""}allowlist entry ${entry.file} \`${entry.name}\` — ${what}; remove the entry`,
    );
  }
  if (!failed) {
    console.log(
      `unused exports: ${report.scannedFiles} files in ${report.packages.join(", ")} clean (${report.allowlisted.length} allowlisted)`,
    );
  }
  const { roots, scannedFiles, findings } = report.reportOnly;
  if (findings.length > 0) {
    console.log(
      `unused exports, report-only (never fails): ${findings.length} in ${new Set(findings.map((f) => f.file)).size} of ${scannedFiles} files under ${roots.join(", ")}; \`bun scripts/checks/check-unused-exports.ts --json\` lists them under reportOnly`,
    );
  }
  return failed ? 1 : 0;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const root = resolve(args.find((arg) => !arg.startsWith("--")) ?? join(import.meta.dir, "../.."));
  if (json) {
    const report = check(root);
    console.log(JSON.stringify(report, null, 2));
    process.exit(exitCode(report));
  }
  process.exit(lintGate(root));
}
