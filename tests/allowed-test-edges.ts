/**
 * Every relative import from a package's `tests/`, `fixtures/` or `stories/`
 * to a file outside that package (#2532).
 *
 * One entry is one importing file and one target file, so a new import needs a
 * new entry even when its pair is already here. Prefer the target package's
 * public entry, or a move of the shared code, over a new entry; delete an
 * entry when its import goes. `direction` is checked against the manifests
 * (`EdgeDirection`, tests/helpers/test-edges.ts); a pair marked `against` is
 * one to burn down. `src/` never reads this table.
 */
import type { TestEdgeTable } from "./helpers/test-edges";

export const ALLOWED_TEST_EDGES: TestEdgeTable = {
  "common -> tests": {
    direction: "shared",
    imports: {
      "packages/common/tests/frontmatter-parse.test.ts": [
        "tests/helpers/frontmatter-engine-sentinel.ts",
      ],
      "packages/common/tests/google-disconnect.test.ts": ["tests/helpers/until.ts"],
      "packages/common/tests/google-generation.test.ts": ["tests/helpers/temp.ts"],
      "packages/common/tests/google-token.test.ts": ["tests/helpers/until.ts"],
    },
  },
  "compute-boat -> scripts": {
    direction: "shared",
    imports: {
      "packages/compute-boat/tests/client.test.ts": ["scripts/test-deadlines.ts"],
      "packages/compute-boat/tests/settlement.test.ts": ["scripts/test-deadlines.ts"],
    },
  },
  "core -> common": {
    direction: "with",
    imports: {
      "packages/core/tests/cli-contract.test.ts": ["packages/common/tests/support/google-mcp.ts"],
      "packages/core/tests/google-calendar.test.ts": [
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/core/tests/google-disconnect.test.ts": [
        "packages/common/tests/support/google-mcp-mailbox.ts",
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/core/tests/google-reads.test.ts": ["packages/common/tests/support/google-mcp.ts"],
      "packages/core/tests/google-standalone.test.ts": [
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/core/tests/google-status-catalog.test.ts": [
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/core/tests/google-writes-contract.test.ts": [
        "packages/common/tests/support/google-mcp-mailbox.ts",
        "packages/common/tests/support/google-mcp.ts",
      ],
    },
  },
  "core -> module-images": {
    direction: "against",
    imports: {
      "packages/core/tests/fixtures/paid-provider-qualification-probe.ts": [
        "packages/module-images/src/providers/gemini.ts",
        "packages/module-images/src/providers/openai.ts",
      ],
    },
  },
  "core -> scripts": {
    direction: "shared",
    imports: {
      "packages/core/tests/check-module-casts.test.ts": ["scripts/checks/check-module-casts.ts"],
      "packages/core/tests/compute-cli.test.ts": ["scripts/test-deadlines.ts"],
      "packages/core/tests/compute-race.run.ts": [
        "scripts/test-deadlines.ts",
        "scripts/test-network-guard.ts",
      ],
      "packages/core/tests/compute-recovery.test.ts": ["scripts/test-deadlines.ts"],
      "packages/core/tests/helpers/compute/local-process-provider.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/core/tests/mcp-close-db.test.ts": ["scripts/test-deadlines.ts"],
      "packages/core/tests/mcp-startup-perf.test.ts": ["scripts/test-deadlines.ts"],
    },
  },
  "core -> tests": {
    direction: "shared",
    imports: {
      "packages/core/tests/claude-runner-binary.test.ts": ["tests/helpers/offline-claude-suite.ts"],
      "packages/core/tests/claude-runner-rejected-token.test.ts": [
        "tests/helpers/offline-claude-suite.ts",
      ],
      "packages/core/tests/claude-runner-subscription.test.ts": [
        "tests/helpers/offline-claude-suite.ts",
      ],
      "packages/core/tests/compute-cli.test.ts": ["tests/helpers/until.ts"],
      "packages/core/tests/compute-mcp.test.ts": ["tests/helpers/until.ts"],
      "packages/core/tests/compute-ops.test.ts": ["tests/helpers/until.ts"],
      "packages/core/tests/containment-rows.test.ts": ["tests/helpers/containment-tree.ts"],
      "packages/core/tests/data-only-frontmatter.test.ts": [
        "tests/helpers/frontmatter-engine-sentinel.ts",
      ],
      "packages/core/tests/git-fixture.test.ts": ["tests/helpers/temp.ts"],
      "packages/core/tests/module-author-typing.test.ts": ["tests/helpers/temp.ts"],
      "packages/core/tests/module-mcp-tools.test.ts": ["tests/helpers/until.ts"],
      "packages/core/tests/provider-relay-video.test.ts": ["tests/helpers/until.ts"],
      "packages/core/tests/render.test.ts": ["tests/helpers/temp.ts"],
      "packages/core/tests/seam-contracts-nonconforming.test.ts": ["tests/helpers/until.ts"],
      "packages/core/tests/storage-inventory.test.ts": ["tests/helpers/until.ts"],
      "packages/core/tests/sync-cache-commit.test.ts": ["tests/helpers/settled-cases.ts"],
      "packages/core/tests/validate-single-pass.test.ts": ["tests/helpers/temp.ts"],
    },
  },
  "geo -> scripts": {
    direction: "shared",
    imports: {
      "packages/geo/tests/helpers/stalled-primary.ts": ["scripts/test-deadlines.ts"],
      "packages/geo/tests/io.test.ts": ["scripts/test-deadlines.ts"],
    },
  },
  "host-runtime -> core": {
    direction: "unrelated",
    imports: {
      "packages/host-runtime/tests/fixtures/index-sqlite-connection.ts": [
        "packages/core/src/lib/db.ts",
      ],
      "packages/host-runtime/tests/native-git-discard.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/host-runtime/tests/provider-cache-masks.test.ts": [
        "packages/core/src/lib/cache-attributes.ts",
        "packages/core/src/lib/mtime-checkpoint.ts",
      ],
    },
  },
  "host-runtime -> scripts": {
    direction: "shared",
    imports: {
      "packages/host-runtime/tests/boot-prune-capture.test.ts": [
        "scripts/native-proof/owned-prune-variant.ts",
      ],
      "packages/host-runtime/tests/db-repeat-observation.test.ts": [
        "scripts/native-proof/db-repeat-variant.ts",
      ],
      "packages/host-runtime/tests/fixtures/worker-var-sockets.ts": ["scripts/test-deadlines.ts"],
      "packages/host-runtime/tests/maintenance-start-gate.test.ts": ["scripts/test-deadlines.ts"],
      "packages/host-runtime/tests/maintenance-temp-ledger-protocol.test.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/host-runtime/tests/maintenance-temp-ledger-protocol.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/host-runtime/tests/maintenance-worker-kill.test.ts": [
        "scripts/test-invocation-child.ts",
      ],
      "packages/host-runtime/tests/native-manager-capacity.test.ts": ["scripts/test-deadlines.ts"],
      "packages/host-runtime/tests/proc-identity.test.ts": ["scripts/test-deadlines.ts"],
      "packages/host-runtime/tests/provider-relay-refusal.test.ts": [
        "scripts/test-network-guard.ts",
      ],
      "packages/host-runtime/tests/startup-timing.test.ts": ["scripts/test-deadlines.ts"],
      "packages/host-runtime/tests/worker-bootstrap-imports.test.ts": ["scripts/test-deadlines.ts"],
      "packages/host-runtime/tests/worker-launcher.test.ts": ["scripts/test-deadlines.ts"],
      "packages/host-runtime/tests/worker-private-homes.test.ts": ["scripts/test-deadlines.ts"],
      "packages/host-runtime/tests/worker-var-sockets.test.ts": ["scripts/test-deadlines.ts"],
    },
  },
  "host-runtime -> tests": {
    direction: "shared",
    imports: {
      "packages/host-runtime/tests/containment-rows.test.ts": ["tests/helpers/containment-tree.ts"],
      "packages/host-runtime/tests/default-identity-phases.test.ts": ["tests/helpers/temp.ts"],
      "packages/host-runtime/tests/egress-destinations.test.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/egress-proxy.test.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/egress-worker-runtime.test.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/fixture-retention.test.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/fixtures/ordinary-identity-root.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/fixtures/ordinary-identity-ws.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/fixtures/scratch-mask-identity-ws.ts": [
        "tests/helpers/until.ts",
      ],
      "packages/host-runtime/tests/fixtures/worker-var-sockets.ts": [
        "tests/helpers/outer-sandbox.ts",
      ],
      "packages/host-runtime/tests/gate-holder-crash.test.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/git-mask-target.test.ts": ["tests/helpers/temp.ts"],
      "packages/host-runtime/tests/helpers/identity-control-fixture.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/identity-broker-qualification.native.ts": [
        "tests/helpers/until.ts",
      ],
      "packages/host-runtime/tests/identity-gate-holder-crash.test.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/inference-relay-bounds.test.ts": [
        "tests/helpers/refusal-record-clock.ts",
        "tests/helpers/until.ts",
      ],
      "packages/host-runtime/tests/live-view-barrier-hold.test.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/maintenance-stage-provenance.native.ts": [
        "tests/helpers/until.ts",
      ],
      "packages/host-runtime/tests/maintenance-temp-budget.test.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/maintenance-worker-kill-child.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/maintenance-worker.test.ts": ["tests/helpers/outer-sandbox.ts"],
      "packages/host-runtime/tests/probe-state-placement.native.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/provider-relay.test.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/refused-launch-gate.test.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/secret-relay.test.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/startup-input-accounting.test.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/turn-temp-tool.test.ts": [
        "tests/helpers/host-fixture-dir.ts",
        "tests/helpers/until.ts",
      ],
      "packages/host-runtime/tests/worker-identity-progress.test.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/worker-pipes.test.ts": ["tests/helpers/until.ts"],
      "packages/host-runtime/tests/worker-turn-temp.test.ts": [
        "tests/helpers/host-fixture-dir.ts",
        "tests/helpers/until.ts",
      ],
      "packages/host-runtime/tests/worker-var-sockets.test.ts": ["tests/helpers/outer-sandbox.ts"],
    },
  },
  "host-runtime -> ui-backend-claude": {
    direction: "against",
    imports: {
      "packages/host-runtime/tests/fixtures/identity-ws-fixture.ts": [
        "packages/ui-backend-claude/src/backend.ts",
        "packages/ui-backend-claude/tests/helpers/native-model-reply.ts",
      ],
      "packages/host-runtime/tests/identity-broker-qualification.native.ts": [
        "packages/ui-backend-claude/tests/sdk-host-relay-identity.native.ts",
      ],
      "packages/host-runtime/tests/mask-produced-paths.test.ts": [
        "packages/ui-backend-claude/src/index.ts",
      ],
      "packages/host-runtime/tests/mask-scratch.test.ts": [
        "packages/ui-backend-claude/src/index.ts",
      ],
      "packages/host-runtime/tests/worker-steps-event-loop.test.ts": [
        "packages/ui-backend-claude/src/index.ts",
      ],
    },
  },
  "host-runtime -> ui-backend-pi": {
    direction: "against",
    imports: {
      "packages/host-runtime/tests/bridge-tools.test.ts": ["packages/ui-backend-pi/src/index.ts"],
      "packages/host-runtime/tests/mask-produced-paths.test.ts": [
        "packages/ui-backend-pi/src/index.ts",
      ],
    },
  },
  "host-runtime -> ui-sdk": {
    direction: "with",
    imports: {
      "packages/host-runtime/tests/worker-pipes.test.ts": [
        "packages/ui-sdk/tests/helpers/work-pool.ts",
      ],
    },
  },
  "host-runtime -> ui-server": {
    direction: "against",
    imports: {
      "packages/host-runtime/tests/fixtures/ordinary-identity-ws.ts": [
        "packages/ui-server/src/agent/backend.ts",
        "packages/ui-server/src/app.ts",
        "packages/ui-server/src/db/principals.ts",
        "packages/ui-server/src/observability/index.ts",
        "packages/ui-server/tests/helpers/serving-seed.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/host-runtime/tests/fixtures/scratch-mask-identity-ws.ts": [
        "packages/ui-server/src/agent/backend.ts",
        "packages/ui-server/src/app.ts",
        "packages/ui-server/src/db/principals.ts",
        "packages/ui-server/src/observability/index.ts",
        "packages/ui-server/tests/helpers/serving-seed.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/host-runtime/tests/git-mask-target.test.ts": [
        "packages/ui-server/src/brain/host-boundary.ts",
      ],
      "packages/host-runtime/tests/live-view-barrier-hold.native.ts": [
        "packages/ui-server/src/google/home.ts",
      ],
      "packages/host-runtime/tests/mask-scratch.test.ts": [
        "packages/ui-server/tests/helpers/private-maintenance-test.ts",
      ],
      "packages/host-runtime/tests/private-git-inputs.native.ts": [
        "packages/ui-server/src/brain/host-boundary.ts",
        "packages/ui-server/src/brain/maintenance-git.ts",
        "packages/ui-server/src/brain/maintenance-output.ts",
      ],
      "packages/host-runtime/tests/private-publication-transition.native.ts": [
        "packages/ui-server/src/brain/maintenance-git.ts",
        "packages/ui-server/src/brain/maintenance-output.ts",
        "packages/ui-server/src/observability/loggers.ts",
      ],
      "packages/host-runtime/tests/probe-state-placement.native.ts": [
        "packages/ui-server/src/agent/worker-host.ts",
        "packages/ui-server/src/brain/maintenance-git.ts",
        "packages/ui-server/src/brain/maintenance-output.ts",
      ],
      "packages/host-runtime/tests/safety-admission-contract.test.ts": [
        "packages/ui-server/src/governance/occurrence.ts",
      ],
      "packages/host-runtime/tests/shared-git-maintenance.native.ts": [
        "packages/ui-server/src/brain/host-boundary.ts",
      ],
    },
  },
  "module-diagrams -> core": {
    direction: "with",
    imports: {
      "packages/module-diagrams/tests/axis.test.ts": ["packages/core/tests/cli-harness.ts"],
      "packages/module-diagrams/tests/check-cli.test.ts": [
        "packages/core/tests/cli-harness.ts",
        "packages/core/tests/cli-in-process-runner.ts",
      ],
      "packages/module-diagrams/tests/export.test.ts": [
        "packages/core/tests/cli-harness.ts",
        "packages/core/tests/cli-in-process-runner.ts",
      ],
      "packages/module-diagrams/tests/fixtures/artifact-failure-probe.ts": [
        "packages/core/src/lib/render-artifact.ts",
      ],
      "packages/module-diagrams/tests/fixtures/export-artifact-probe.ts": [
        "packages/core/tests/cli-harness.ts",
      ],
      "packages/module-diagrams/tests/fixtures/export-native-boundary.ts": [
        "packages/core/src/cli/commands/index.ts",
      ],
      "packages/module-diagrams/tests/geometry-cli.test.ts": ["packages/core/tests/cli-harness.ts"],
      "packages/module-diagrams/tests/module.test.ts": ["packages/core/tests/cli-harness.ts"],
      "packages/module-diagrams/tests/skill.test.ts": [
        "packages/core/tests/cli-harness.ts",
        "packages/core/tests/cli-in-process-runner.ts",
      ],
      "packages/module-diagrams/tests/upstream-report.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
    },
  },
  "module-diagrams -> tests": {
    direction: "shared",
    imports: {
      "packages/module-diagrams/tests/artifact-planning.test.ts": ["tests/helpers/temp.ts"],
    },
  },
  "module-finance -> core": {
    direction: "with",
    imports: {
      "packages/module-finance/tests/finance.test.ts": [
        "packages/core/src/lib/generated-regions.ts",
      ],
    },
  },
  "module-images -> core": {
    direction: "with",
    imports: {
      "packages/module-images/tests/module.test.ts": [
        "packages/core/src/lib/skills/discover.ts",
        "packages/core/src/lib/skills/lint.ts",
      ],
      "packages/module-images/tests/scratch.test.ts": ["packages/core/src/lib/scratch.ts"],
    },
  },
  "module-jobs -> core": {
    direction: "with",
    imports: {
      "packages/module-jobs/tests/board-selection-runtime.test.ts": [
        "packages/core/tests/cli-harness.ts",
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/module-jobs/tests/default-boards.test.ts": ["packages/core/tests/cli-harness.ts"],
      "packages/module-jobs/tests/jobs-review-mcp.test.ts": [
        "packages/core/tests/cli-harness.ts",
        "packages/core/tests/cli-in-process-runner.ts",
      ],
      "packages/module-jobs/tests/jobs-search-cli.test.ts": [
        "packages/core/tests/cli-harness.ts",
        "packages/core/tests/cli-in-process-runner.ts",
      ],
      "packages/module-jobs/tests/module.test.ts": [
        "packages/core/src/lib/skills/discover.ts",
        "packages/core/src/lib/skills/lint.ts",
      ],
      "packages/module-jobs/tests/pipeline.test.ts": [
        "packages/core/src/queries/bound.ts",
        "packages/core/tests/cli-harness.ts",
        "packages/core/tests/cli-in-process-runner.ts",
      ],
      "packages/module-jobs/tests/settings.test.ts": [
        "packages/core/tests/cli-harness.ts",
        "packages/core/tests/git-fixture.ts",
      ],
    },
  },
  "module-jobs -> scripts": {
    direction: "shared",
    imports: {
      "packages/module-jobs/tests/salary-padding.test.ts": ["scripts/test-deadlines.ts"],
    },
  },
  "module-jobs -> tests": {
    direction: "shared",
    imports: {
      "packages/module-jobs/tests/board-audit-browser.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/chrome-path.ts",
        "tests/helpers/temp.ts",
      ],
      "packages/module-jobs/tests/board-audit.test.ts": ["tests/helpers/temp.ts"],
      "packages/module-jobs/tests/browser-absence.test.ts": ["tests/helpers/temp.ts"],
      "packages/module-jobs/tests/browser-politeness.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/chrome-path.ts",
        "tests/helpers/temp.ts",
      ],
      "packages/module-jobs/tests/enrichment.test.ts": ["tests/helpers/temp.ts"],
      "packages/module-jobs/tests/fixture-records.test.ts": ["tests/helpers/temp.ts"],
      "packages/module-jobs/tests/jobs-integrity.test.ts": ["tests/helpers/temp.ts"],
      "packages/module-jobs/tests/jobs-open-lock.test.ts": ["tests/helpers/temp.ts"],
      "packages/module-jobs/tests/jobs-schema-plans.test.ts": ["tests/helpers/temp.ts"],
      "packages/module-jobs/tests/parse-reporting.test.ts": ["tests/helpers/temp.ts"],
      "packages/module-jobs/tests/pipeline.test.ts": ["tests/helpers/temp.ts"],
      "packages/module-jobs/tests/scheduled-scrape.test.ts": ["tests/helpers/temp.ts"],
      "packages/module-jobs/tests/scrape-report-integration.test.ts": ["tests/helpers/temp.ts"],
      "packages/module-jobs/tests/settings.test.ts": [
        "tests/helpers/frontmatter-engine-sentinel.ts",
      ],
      "packages/module-jobs/tests/shared-adapter.test.ts": ["tests/helpers/temp.ts"],
      "packages/module-jobs/tests/skill-paths.test.ts": ["tests/helpers/temp.ts"],
      "packages/module-jobs/tests/source-selection.test.ts": ["tests/helpers/temp.ts"],
      "packages/module-jobs/tests/worker-scoring.test.ts": ["tests/helpers/temp.ts"],
    },
  },
  "module-speaking -> core": {
    direction: "with",
    imports: {
      "packages/module-speaking/tests/module.test.ts": [
        "packages/core/src/lib/skills/discover.ts",
        "packages/core/src/lib/skills/lint.ts",
      ],
    },
  },
  "module-travel -> core": {
    direction: "with",
    imports: {
      "packages/module-travel/tests/corpus-prefilter.test.ts": [
        "packages/core/tests/cli-harness.ts",
      ],
      "packages/module-travel/tests/discover.test.ts": ["packages/core/tests/cli-harness.ts"],
      "packages/module-travel/tests/foundation.test.ts": ["packages/core/src/lib/module-loader.ts"],
      "packages/module-travel/tests/output-naming.test.ts": [
        "packages/core/tests/cli-harness.ts",
        "packages/core/tests/cli-in-process-runner.ts",
      ],
      "packages/module-travel/tests/photo.test.ts": [
        "packages/core/tests/cli-harness.ts",
        "packages/core/tests/cli-in-process-runner.ts",
      ],
      "packages/module-travel/tests/routes-runtime.test.ts": [
        "packages/core/tests/cli-harness.ts",
        "packages/core/tests/cli-in-process-runner.ts",
      ],
      "packages/module-travel/tests/runtime.test.ts": [
        "packages/core/tests/cli-harness.ts",
        "packages/core/tests/cli-in-process-runner.ts",
      ],
      "packages/module-travel/tests/sync.test.ts": [
        "packages/core/src/lib/generated-regions.ts",
        "packages/core/tests/cli-harness.ts",
        "packages/core/tests/cli-in-process-runner.ts",
      ],
    },
  },
  "module-travel -> tests": {
    direction: "shared",
    imports: {
      "packages/module-travel/tests/data-only-frontmatter.test.ts": [
        "tests/helpers/frontmatter-engine-sentinel.ts",
      ],
      "packages/module-travel/tests/registries.test.ts": ["tests/helpers/temp.ts"],
    },
  },
  "module-video -> core": {
    direction: "with",
    imports: {
      "packages/module-video/tests/cli.test.ts": [
        "packages/core/tests/cli-harness.ts",
        "packages/core/tests/cli-in-process-runner.ts",
      ],
      "packages/module-video/tests/module.test.ts": [
        "packages/core/src/lib/skills/discover.ts",
        "packages/core/src/lib/skills/lint.ts",
        "packages/core/tests/cli-harness.ts",
      ],
    },
  },
  "module-video -> tests": {
    direction: "shared",
    imports: {
      "packages/module-video/tests/cli.test.ts": ["tests/helpers/temp.ts"],
      "packages/module-video/tests/watch.test.ts": ["tests/helpers/temp.ts"],
    },
  },
  "render-template -> ui-kit": {
    direction: "against",
    imports: {
      "packages/render-template/tests/link-policy.test.ts": ["packages/ui-kit/src/links.ts"],
    },
  },
  "scrape -> scripts": {
    direction: "shared",
    imports: {
      "packages/scrape/tests/browser-politeness.test.ts": ["scripts/test-deadlines.ts"],
      "packages/scrape/tests/client.test.ts": ["scripts/test-deadlines.ts"],
    },
  },
  "scrape -> tests": {
    direction: "shared",
    imports: {
      "packages/scrape/tests/browser-politeness.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/chrome-path.ts",
      ],
    },
  },
  "ui-backend-claude -> core": {
    direction: "with",
    imports: {
      "packages/ui-backend-claude/tests/first-request-surface.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/autonomous-prompt-probe.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/interactive-git-prompt-probe.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/request-shape-mcp.ts": [
        "packages/core/src/mcp-server.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/shell-home-consumers.ts": [
        "packages/core/src/config/env.ts",
      ],
      "packages/ui-backend-claude/tests/standing-rule-git-wait.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
    },
  },
  "ui-backend-claude -> geo": {
    direction: "with",
    imports: {
      "packages/ui-backend-claude/tests/fixtures/shell-home-consumers.ts": [
        "packages/geo/src/config.ts",
        "packages/geo/src/server/io.ts",
      ],
    },
  },
  "ui-backend-claude -> host-runtime": {
    direction: "with",
    imports: {
      "packages/ui-backend-claude/tests/brain-tool-forwarder-runtime.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/failed-launch-cleanup.test.ts": [
        "packages/host-runtime/src/server/worker-identity.ts",
        "packages/host-runtime/src/server/worker-steps.ts",
      ],
      "packages/ui-backend-claude/tests/first-request-surface.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/autonomous-prompt-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/first-request-surface-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/interactive-git-prompt-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/native-checkpoint-route-probe.ts": [
        "packages/host-runtime/src/server/native-brain-manager-client.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/ordinary-host-relay-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/prepared-consumer-native-root.ts": [
        "packages/host-runtime/src/server/native-brain-manager.ts",
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-state-limits.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/provider-history-apify-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/provider-history-attachment-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/provider-history-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/provider-request-shape-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/sdk-host-relay-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/server-host-relay-probe.ts": [
        "packages/host-runtime/src/server/native-brain-manager-client.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/session-prompt-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/shell-startup-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/show-block-visible-output-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/stable-roster-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/transcript-prefix-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/follow-up-delivery.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/helpers/command-effect-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/helpers/worker-host.ts": [
        "packages/host-runtime/src/server/worker-rtk.ts",
      ],
      "packages/ui-backend-claude/tests/native-hosted-runtime.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/output-staging-refusal.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/provider-denied-memory.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/state-room-sdk-hook.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/state-room-warning.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/subscription-billing.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/turn-units.test.ts": [
        "packages/host-runtime/src/server/egress-proxy.ts",
      ],
      "packages/ui-backend-claude/tests/worker-event-loop.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/worker-exhaustion.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/worker-rtk.test.ts": [
        "packages/host-runtime/src/server/worker-rtk.ts",
      ],
      "packages/ui-backend-claude/tests/worker-save-refused.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/worker.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-native-output.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
    },
  },
  "ui-backend-claude -> module-jobs": {
    direction: "unrelated",
    imports: {
      "packages/ui-backend-claude/tests/voice-posture.test.ts": [
        "packages/module-jobs/src/db.ts",
        "packages/module-jobs/src/mcp/review.ts",
        "packages/module-jobs/src/module.ts",
      ],
    },
  },
  "ui-backend-claude -> scripts": {
    direction: "shared",
    imports: {
      "packages/ui-backend-claude/tests/brain-tool-forwarder-runtime.test.ts": [
        "scripts/test-deadlines.ts",
        "scripts/test-home.ts",
      ],
      "packages/ui-backend-claude/tests/brain-tool-worker.test.ts": [
        "scripts/test-deadlines.ts",
        "scripts/test-home.ts",
      ],
      "packages/ui-backend-claude/tests/fast-output.test.ts": ["scripts/test-home.ts"],
      "packages/ui-backend-claude/tests/fixtures/autonomous-prompt-probe.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/first-request-surface-probe.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/provider-history-apify-probe.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/provider-history-attachment-probe.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/provider-history-probe.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/provider-request-shape-probe.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/sdk-host-relay-probe.ts": [
        "scripts/claude-launch.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/server-host-relay-probe.ts": [
        "scripts/claude-launch.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/show-block-visible-output-probe.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-backend-claude/tests/follow-up-delivery.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-backend-claude/tests/history.test.ts": ["scripts/test-home.ts"],
      "packages/ui-backend-claude/tests/host-storage-isolation.test.ts": ["scripts/test-home.ts"],
      "packages/ui-backend-claude/tests/prompt-context-acknowledge.test.ts": [
        "scripts/test-home.ts",
      ],
      "packages/ui-backend-claude/tests/provider-request-shape.test.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-backend-claude/tests/relay-refusal-identity.test.ts": [
        "scripts/claude-launch.ts",
      ],
      "packages/ui-backend-claude/tests/retained-policy.test.ts": ["scripts/test-home.ts"],
      "packages/ui-backend-claude/tests/sdk-options-snapshot.test.ts": ["scripts/test-home.ts"],
      "packages/ui-backend-claude/tests/session-prompt.test.ts": ["scripts/test-home.ts"],
      "packages/ui-backend-claude/tests/session-request-shape.test.ts": ["scripts/test-home.ts"],
      "packages/ui-backend-claude/tests/turn-latency-optimizations.test.ts": [
        "scripts/test-home.ts",
      ],
      "packages/ui-backend-claude/tests/turn-latency.test.ts": ["scripts/test-home.ts"],
    },
  },
  "ui-backend-claude -> tests": {
    direction: "shared",
    imports: {
      "packages/ui-backend-claude/tests/ask-deferral-runtime.test.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/ask-tool-request-id.test.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/autonomous-prompt.test.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/backend.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-backend-claude/tests/background-shell-runtime.test.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/brain-tool-worker.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-backend-claude/tests/first-request-surface.test.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/first-request-surface-probe.ts": [
        "tests/fixtures/provider-history-brain.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/provider-history-apify-probe.ts": [
        "tests/fixtures/provider-history-brain.ts",
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/provider-history-attachment-probe.ts": [
        "tests/fixtures/provider-history-brain.ts",
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/provider-history-probe.ts": [
        "tests/fixtures/provider-history-brain.ts",
        "tests/fixtures/provider-history-host.ts",
        "tests/fixtures/provider-history-scenarios.ts",
        "tests/helpers/provider-history.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/provider-request-shape-probe.ts": [
        "tests/fixtures/provider-history-brain.ts",
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/shell-startup-probe.ts": [
        "tests/helpers/until.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/show-block-visible-output-probe.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/follow-up-delivery.test.ts": [
        "tests/helpers/offline-claude-suite.ts",
      ],
      "packages/ui-backend-claude/tests/host-oauth.test.ts": ["tests/helpers/provider-history.ts"],
      "packages/ui-backend-claude/tests/interactive-git-prompt.test.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/native-hosted-runtime.test.ts": [
        "tests/helpers/offline-claude-suite.ts",
      ],
      "packages/ui-backend-claude/tests/native-restart-versions.test.ts": [
        "tests/helpers/offline-claude-suite.ts",
      ],
      "packages/ui-backend-claude/tests/native-stale-write.test.ts": [
        "tests/helpers/offline-claude-suite.ts",
      ],
      "packages/ui-backend-claude/tests/provider-history-apify.test.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/provider-history.test.ts": [
        "tests/fixtures/provider-history-scenarios.ts",
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/provider-request-shape.test.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/provider-tool-prefix.test.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/read-attachment.test.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/relayed-runtime-traffic.test.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/session-prompt.test.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/show-block-visible-output.test.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/stable-roster-runtime.test.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/subscription-billing.test.ts": [
        "tests/helpers/offline-claude-suite.ts",
      ],
      "packages/ui-backend-claude/tests/taint-note.test.ts": ["tests/helpers/provider-history.ts"],
      "packages/ui-backend-claude/tests/transcript-prefix.test.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-claude/tests/turn-units.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-backend-claude/tests/version-requirements.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-backend-claude/tests/worker-cleanup.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-backend-claude/tests/worker.test.ts": ["tests/helpers/until.ts"],
    },
  },
  "ui-backend-claude -> ui-sdk": {
    direction: "with",
    imports: {
      "packages/ui-backend-claude/tests/helpers/command-effect-probe.ts": [
        "packages/ui-sdk/src/server/rtk.ts",
      ],
      "packages/ui-backend-claude/tests/helpers/worker-host.ts": [
        "packages/ui-sdk/src/server/rtk.ts",
      ],
      "packages/ui-backend-claude/tests/rtk-warning.test.ts": ["packages/ui-sdk/src/server/rtk.ts"],
      "packages/ui-backend-claude/tests/runtime-probe.test.ts": [
        "packages/ui-sdk/tests/helpers/registered-version-deadline.ts",
      ],
      "packages/ui-backend-claude/tests/worker-stdio-release.test.ts": [
        "packages/ui-sdk/tests/helpers/work-pool.ts",
      ],
    },
  },
  "ui-backend-claude -> ui-server": {
    direction: "against",
    imports: {
      "packages/ui-backend-claude/tests/brain-tool-forwarder-runtime.test.ts": [
        "packages/ui-server/tests/helpers/fixture-native-startup.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/first-request-surface-probe.ts": [
        "packages/ui-server/tests/helpers/fixture-native-startup.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/provider-history-apify-probe.ts": [
        "packages/ui-server/tests/fixtures/apify-host-fixture.ts",
        "packages/ui-server/tests/helpers/fixture-native-startup.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/provider-history-attachment-probe.ts": [
        "packages/ui-server/tests/fixtures/attachment-host-fixture.ts",
        "packages/ui-server/tests/fixtures/photo-set-host-fixture.ts",
        "packages/ui-server/tests/helpers/fixture-native-startup.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/provider-history-probe.ts": [
        "packages/ui-server/tests/helpers/fixture-native-startup.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/provider-request-shape-probe.ts": [
        "packages/ui-server/tests/helpers/fixture-native-startup.ts",
      ],
      "packages/ui-backend-claude/tests/fixtures/transcript-prefix-probe.ts": [
        "packages/ui-server/tests/helpers/fixture-native-startup.ts",
      ],
      "packages/ui-backend-claude/tests/helpers/fixture-route-inputs.ts": [
        "packages/ui-server/tests/helpers/fixture-native-startup.ts",
      ],
      "packages/ui-backend-claude/tests/output-staging-refusal.test.ts": [
        "packages/ui-server/tests/helpers/fixture-native-startup.ts",
      ],
      "packages/ui-backend-claude/tests/provider-history-apify.test.ts": [
        "packages/ui-server/tests/fixtures/apify-host-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/read-attachment.test.ts": [
        "packages/ui-server/tests/fixtures/attachment-host-fixture.ts",
        "packages/ui-server/tests/fixtures/photo-set-host-fixture.ts",
        "packages/ui-server/tests/helpers/photo-set-fixture.ts",
      ],
      "packages/ui-backend-claude/tests/sdk-options-snapshot.test.ts": [
        "packages/ui-server/tests/helpers/private-maintenance-test.ts",
      ],
    },
  },
  "ui-backend-pi -> core": {
    direction: "with",
    imports: {
      "packages/ui-backend-pi/tests/brain-context-scope.test.ts": [
        "packages/core/tests/helpers/context-scope-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/index-query-tools.test.ts": [
        "packages/core/src/lib/search-engine.ts",
        "packages/core/tests/cli-harness.ts",
      ],
      "packages/ui-backend-pi/tests/overview-discovery.test.ts": [
        "packages/core/tests/cli-harness.ts",
      ],
    },
  },
  "ui-backend-pi -> host-runtime": {
    direction: "with",
    imports: {
      "packages/ui-backend-pi/tests/autonomous-provider-masks.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/duplicate-acquisition.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/early-cancel-lifecycle.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/ask-deferral-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/host-relay-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/native-host-auth-maintenance-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/provider-history-apify-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/provider-history-attachment-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/provider-history-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/session-prompt-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/stable-roster-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/startup-probe.ts": [
        "packages/host-runtime/src/server/worker-sandbox-prepare.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/transcript-prefix-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/helpers/command-effect-probe.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/worker-admitted-env.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/worker-cli-path.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/worker-host-exec.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/worker-read-path-cache.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/worker-session.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/worker-stdio-release.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
    },
  },
  "ui-backend-pi -> scripts": {
    direction: "shared",
    imports: {
      "packages/ui-backend-pi/tests/api-failure.test.ts": ["scripts/test-network-guard.ts"],
      "packages/ui-backend-pi/tests/fixtures/ask-deferral-probe.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-backend-pi/tests/fixtures/host-relay-probe.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-backend-pi/tests/fixtures/provider-history-apify-probe.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/provider-history-attachment-probe.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/provider-history-probe.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-backend-pi/tests/native-host-auth-qualification.test.ts": [
        "scripts/test-network-guard.ts",
      ],
    },
  },
  "ui-backend-pi -> tests": {
    direction: "shared",
    imports: {
      "packages/ui-backend-pi/tests/ask-deferral.test.ts": ["tests/helpers/provider-history.ts"],
      "packages/ui-backend-pi/tests/brain-process.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-backend-pi/tests/concurrency.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-backend-pi/tests/duplicate-acquisition.test.ts": [
        "tests/fixtures/worker-input-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/early-cancel-lifecycle.test.ts": [
        "tests/fixtures/worker-input-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/ask-deferral-probe.ts": [
        "tests/fixtures/provider-history-brain.ts",
        "tests/fixtures/worker-input-fixture.ts",
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/host-relay-probe.ts": [
        "tests/fixtures/worker-input-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/provider-history-apify-probe.ts": [
        "tests/fixtures/provider-history-brain.ts",
        "tests/fixtures/worker-input-fixture.ts",
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/provider-history-attachment-probe.ts": [
        "tests/fixtures/provider-history-brain.ts",
        "tests/fixtures/worker-input-fixture.ts",
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/provider-history-probe.ts": [
        "tests/fixtures/provider-history-brain.ts",
        "tests/fixtures/provider-history-host.ts",
        "tests/fixtures/provider-history-scenarios.ts",
        "tests/fixtures/worker-input-fixture.ts",
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/session-prompt-probe.ts": [
        "tests/fixtures/worker-input-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/stable-roster-probe.ts": [
        "tests/fixtures/worker-input-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/startup-probe.ts": [
        "tests/fixtures/worker-input-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/transcript-prefix-probe.ts": [
        "tests/fixtures/worker-input-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/host-relay.test.ts": ["tests/helpers/outer-sandbox.ts"],
      "packages/ui-backend-pi/tests/provider-history-apify.test.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-pi/tests/provider-history.test.ts": [
        "tests/fixtures/provider-history-scenarios.ts",
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-backend-pi/tests/read-attachment.test.ts": ["tests/helpers/provider-history.ts"],
      "packages/ui-backend-pi/tests/session-prompt.test.ts": ["tests/helpers/outer-sandbox.ts"],
      "packages/ui-backend-pi/tests/stable-roster-runtime.test.ts": [
        "tests/helpers/outer-sandbox.ts",
      ],
      "packages/ui-backend-pi/tests/transcript-prefix.test.ts": ["tests/helpers/outer-sandbox.ts"],
      "packages/ui-backend-pi/tests/web-executor-egress.test.ts": [
        "tests/helpers/local-network-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/worker-lifecycle-wiring.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-backend-pi/tests/worker-session.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-backend-pi/tests/worker-stdio-release.test.ts": [
        "tests/fixtures/worker-input-fixture.ts",
      ],
    },
  },
  "ui-backend-pi -> ui-backend-claude": {
    direction: "unrelated",
    imports: {
      "packages/ui-backend-pi/tests/worker-cli-path.test.ts": [
        "packages/ui-backend-claude/src/worker-spawn.ts",
      ],
    },
  },
  "ui-backend-pi -> ui-sdk": {
    direction: "with",
    imports: {
      "packages/ui-backend-pi/tests/duplicate-acquisition.test.ts": [
        "packages/ui-sdk/tests/helpers/work-pool.ts",
      ],
      "packages/ui-backend-pi/tests/early-cancel-lifecycle.test.ts": [
        "packages/ui-sdk/tests/helpers/work-pool.ts",
      ],
      "packages/ui-backend-pi/tests/worker-stdio-release.test.ts": [
        "packages/ui-sdk/tests/helpers/work-pool.ts",
      ],
    },
  },
  "ui-backend-pi -> ui-server": {
    direction: "against",
    imports: {
      "packages/ui-backend-pi/tests/fixtures/provider-history-apify-probe.ts": [
        "packages/ui-server/tests/fixtures/apify-host-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/fixtures/provider-history-attachment-probe.ts": [
        "packages/ui-server/tests/fixtures/attachment-host-fixture.ts",
        "packages/ui-server/tests/fixtures/photo-set-host-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/helpers/pi-application-fixture.ts": [
        "packages/ui-server/src/brain/application.ts",
        "packages/ui-server/src/brain/index-batch.ts",
        "packages/ui-server/src/ws/bridge-capabilities/application.ts",
        "packages/ui-server/src/ws/bridge-capabilities/context.ts",
      ],
      "packages/ui-backend-pi/tests/provider-history-apify.test.ts": [
        "packages/ui-server/tests/fixtures/apify-host-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/read-attachment.test.ts": [
        "packages/ui-server/tests/fixtures/attachment-host-fixture.ts",
        "packages/ui-server/tests/fixtures/photo-set-host-fixture.ts",
        "packages/ui-server/tests/helpers/photo-set-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/tool-factories.test.ts": [
        "packages/ui-server/tests/helpers/photo-set-fixture.ts",
      ],
      "packages/ui-backend-pi/tests/worker-rpc.test.ts": [
        "packages/ui-server/src/ws/bridge-capabilities/shell-network.ts",
      ],
    },
  },
  "ui-kit -> common": {
    direction: "unrelated",
    imports: {
      "packages/ui-kit/tests/visual/markup-editor.visual.tsx": [
        "packages/common/src/image-header.ts",
      ],
    },
  },
  "ui-kit -> scripts": {
    direction: "shared",
    imports: {
      "packages/ui-kit/tests/visual/browser-suite.ts": ["scripts/browser-sequencer.ts"],
      "packages/ui-kit/tests/visual/deadline-scaling.visual.tsx": ["scripts/test-deadlines.ts"],
      "packages/ui-kit/tests/visual/google-mail-approval.visual.tsx": ["scripts/test-deadlines.ts"],
      "packages/ui-kit/tests/visual/import-gate.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-kit/tests/visual/rank-footer-browser.ts": ["scripts/captures/fonts.ts"],
      "packages/ui-kit/tests/visual/worker-boundary-setup.ts": [
        "scripts/browser-worker-boundary.ts",
      ],
    },
  },
  "ui-kit -> tests": {
    direction: "shared",
    imports: {
      "packages/ui-kit/tests/browser-isolation.test.ts": ["tests/helpers/temp.ts"],
      "packages/ui-kit/tests/import-gate.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-kit/tests/visual/import-gate.ts": ["tests/helpers/until.ts"],
      "packages/ui-kit/tests/visual/request-log.ts": ["tests/helpers/until.ts"],
    },
  },
  "ui-kit -> ui-react": {
    direction: "against",
    imports: {
      "packages/ui-kit/stories/conversation/AccountTheme.stories.tsx": [
        "packages/ui-react/src/components/settings/passkey-tab.tsx",
        "packages/ui-react/src/components/voice/associate-recordings.tsx",
        "packages/ui-react/src/lib/recordings.ts",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
      ],
      "packages/ui-kit/stories/conversation/AnswerTheme.stories.tsx": [
        "packages/ui-react/src/components/chat/ask-user-card.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
      ],
      "packages/ui-kit/stories/conversation/ApifyRunApproval.stories.tsx": [
        "packages/ui-react/src/components/chat/renderers/apify-tools.tsx",
        "packages/ui-react/src/components/chat/tool-permission-card.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
        "packages/ui-react/src/stores/chat-store.ts",
      ],
      "packages/ui-kit/stories/conversation/ApifySettings.stories.tsx": [
        "packages/ui-react/src/components/settings/accounts-tab.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
      ],
      "packages/ui-kit/stories/conversation/ApifySpend.stories.tsx": [
        "packages/ui-react/src/components/activity/apify-activity.tsx",
        "packages/ui-react/src/components/chat/turn-journal.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
      ],
      "packages/ui-kit/stories/conversation/ArtifactTheme.stories.tsx": [
        "packages/ui-react/src/components/chat/brain-markdown.tsx",
        "packages/ui-react/src/components/files/file-panel.tsx",
        "packages/ui-react/src/components/files/file-tree.tsx",
        "packages/ui-react/src/components/files/file-viewer.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
        "packages/ui-react/src/stores/ui-store.ts",
      ],
      "packages/ui-kit/stories/conversation/CodeFenceTheme.stories.tsx": [
        "packages/ui-react/dist/styles.css",
        "packages/ui-react/src/components/chat/brain-markdown.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
      ],
      "packages/ui-kit/stories/conversation/ComposerTheme.stories.tsx": [
        "packages/ui-react/dist/styles.css",
        "packages/ui-react/src/components/chat/composer-view.tsx",
      ],
      "packages/ui-kit/stories/conversation/GraphUnavailable.stories.tsx": [
        "packages/ui-react/dist/styles.css",
        "packages/ui-react/src/components/graph/graph-page.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
        "packages/ui-react/src/stores/graph-state.ts",
      ],
      "packages/ui-kit/stories/conversation/GroupedQuestionExchange.stories.tsx": [
        "packages/ui-react/src/components/chat/ask-user-typed.ts",
        "packages/ui-react/src/components/chat/message-bubble.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
        "packages/ui-react/src/stores/chat-store.ts",
      ],
      "packages/ui-kit/stories/conversation/JournalTheme.stories.tsx": [
        "packages/ui-react/src/components/chat/turn-journal.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
      ],
      "packages/ui-kit/stories/conversation/SessionTheme.stories.tsx": [
        "packages/ui-react/dist/styles.css",
        "packages/ui-react/src/components/chat/composer-row.tsx",
        "packages/ui-react/src/components/chat/sessions-pane.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
      ],
      "packages/ui-kit/stories/conversation/StorageTheme.stories.tsx": [
        "packages/ui-react/src/components/layout/storage-indicator.tsx",
        "packages/ui-react/src/components/settings/storage-tab.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
        "packages/ui-react/tests/fixtures/storage-guidance.ts",
        "packages/ui-react/tests/fixtures/storage-view.ts",
      ],
      "packages/ui-kit/stories/conversation/TurnErrorReview.stories.tsx": [
        "packages/ui-react/src/components/chat/turn-error.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
      ],
      "packages/ui-kit/stories/conversation/_consumer-parity.tsx": [
        "packages/ui-react/dist/styles.css",
      ],
      "packages/ui-kit/tests/visual/composer-targets.visual.tsx": [
        "packages/ui-react/tests/browser/hit-reach.ts",
      ],
      "packages/ui-kit/tests/visual/connection-refusals.visual.tsx": [
        "packages/ui-react/src/components/chat/message-bubble.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
      ],
      "packages/ui-kit/tests/visual/consumer-chunks-setup.ts": [
        "packages/ui-react/tests/browser/deferred-chunk-setup.ts",
      ],
      "packages/ui-kit/tests/visual/consumer-pointer.ts": [
        "packages/ui-react/tests/browser/keyboard-hints-live-command.ts",
        "packages/ui-react/tests/browser/offline/fake-microphone-file.ts",
      ],
      "packages/ui-kit/tests/visual/dictation-panel.visual.tsx": [
        "packages/ui-react/src/components/chat/composer.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
        "packages/ui-react/src/voice/dictation-capture.ts",
        "packages/ui-react/src/voice/dictation-providers.ts",
        "packages/ui-react/src/voice/use-dictation.ts",
      ],
      "packages/ui-kit/tests/visual/files-close.visual.tsx": [
        "packages/ui-react/src/components/files/file-panel.tsx",
        "packages/ui-react/src/components/files/file-tree.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
      ],
      "packages/ui-kit/tests/visual/filter-row-targets.visual.tsx": [
        "packages/ui-react/tests/browser/hit-reach.ts",
      ],
      "packages/ui-kit/tests/visual/focus-frames.visual.tsx": [
        "packages/ui-react/src/components/chat/command-palette.tsx",
        "packages/ui-react/src/components/graph/graph-form.tsx",
        "packages/ui-react/src/components/settings/tool-permissions-list.tsx",
      ],
      "packages/ui-kit/tests/visual/form-consumer.visual.tsx": [
        "packages/ui-react/src/components/chat/ask-user-form-card.tsx",
      ],
      "packages/ui-kit/tests/visual/module-settings.visual.tsx": [
        "packages/ui-react/src/components/settings/module-settings-fields.tsx",
        "packages/ui-react/src/components/settings/module-settings-state.ts",
        "packages/ui-react/src/components/settings/settings-panel.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
        "packages/ui-react/tests/browser/deferred-chunks.ts",
      ],
      "packages/ui-kit/tests/visual/native-buttons.visual.tsx": [
        "packages/ui-react/tests/browser/hit-reach.ts",
        "packages/ui-react/tests/browser/remaining-buttons.cases.tsx",
        "packages/ui-react/tests/browser/settings-buttons.cases.tsx",
      ],
      "packages/ui-kit/tests/visual/side-rail-targets.visual.tsx": [
        "packages/ui-react/tests/browser/hit-reach.ts",
      ],
      "packages/ui-kit/tests/visual/track-intake.visual.tsx": [
        "packages/ui-react/src/components/chat/composer.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
        "packages/ui-react/tests/track-fixtures.ts",
      ],
      "packages/ui-kit/tests/visual/turn-error.visual.tsx": [
        "packages/ui-react/src/components/chat/turn-error.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
        "packages/ui-react/src/stores/chat-state.ts",
        "packages/ui-react/src/styles.css",
      ],
      "packages/ui-kit/tests/visual/turn-failure-observations.visual.tsx": [
        "packages/ui-react/src/components/chat/turn-error.tsx",
        "packages/ui-react/src/root-context.tsx",
        "packages/ui-react/src/root.ts",
        "packages/ui-react/src/stores/chat-state.ts",
        "packages/ui-react/src/stores/chat-store.ts",
        "packages/ui-react/src/styles.css",
      ],
    },
  },
  "ui-kit -> ui-sdk": {
    direction: "unrelated",
    imports: {
      "packages/ui-kit/stories/conversation/ApifySettings.stories.tsx": [
        "packages/ui-sdk/src/protocol.ts",
        "packages/ui-sdk/src/tool-contracts/policy.ts",
      ],
      "packages/ui-kit/stories/conversation/ApifySpend.stories.tsx": [
        "packages/ui-sdk/src/protocol.ts",
      ],
      "packages/ui-kit/tests/visual/dictation-panel.visual.tsx": [
        "packages/ui-sdk/src/client/asr.ts",
      ],
      "packages/ui-kit/tests/visual/track-intake.visual.tsx": [
        "packages/ui-sdk/src/client/share-store.ts",
        "packages/ui-sdk/src/client/share-target.ts",
        "packages/ui-sdk/src/protocol.ts",
      ],
      "packages/ui-kit/tests/visual/turn-error.visual.tsx": ["packages/ui-sdk/src/protocol.ts"],
      "packages/ui-kit/tests/visual/turn-failure-observations.visual.tsx": [
        "packages/ui-sdk/src/protocol.ts",
      ],
    },
  },
  "ui-react -> common": {
    direction: "with",
    imports: {
      "packages/ui-react/tests/render/google-read-answered.test.tsx": [
        "packages/common/tests/support/google-mcp.ts",
      ],
    },
  },
  "ui-react -> compute-boat": {
    direction: "unrelated",
    imports: {
      "packages/ui-react/tests/approval-recovery-runtime.test.ts": [
        "packages/compute-boat/src/provider.ts",
        "packages/compute-boat/tests/helpers/fake-boat.ts",
      ],
    },
  },
  "ui-react -> core": {
    direction: "unrelated",
    imports: {
      "packages/ui-react/tests/fixtures/hygiene-loop-cli.ts": ["packages/core/src/cli/brain.ts"],
      "packages/ui-react/tests/http-types.test-d.ts": ["packages/core/src/lib/stats-history.ts"],
      "packages/ui-react/tests/scratch-links-runtime.test.ts": [
        "packages/core/tests/cli-harness.ts",
      ],
      "packages/ui-react/tests/stats-fixtures.ts": [
        "packages/core/src/lib/stats-history.ts",
        "packages/core/src/lib/stats-trends.ts",
      ],
    },
  },
  "ui-react -> host-runtime": {
    direction: "unrelated",
    imports: {
      "packages/ui-react/tests/fixtures/client-turn-browser-server.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
      ],
      "packages/ui-react/tests/fixtures/contextual-conversation-browser-server.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
      ],
      "packages/ui-react/tests/fixtures/conversation-browser-server.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
      ],
      "packages/ui-react/tests/fixtures/dialogue-browser-server.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
      ],
      "packages/ui-react/tests/fixtures/dispatch-browser-server.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
      ],
      "packages/ui-react/tests/fixtures/policy-browser-server.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
      ],
      "packages/ui-react/tests/fixtures/safety-gap-browser-server.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
      ],
      "packages/ui-react/tests/turn-journal-runtime.test.ts": [
        "packages/host-runtime/src/server/worker-state-budget.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
    },
  },
  "ui-react -> module-diagrams": {
    direction: "against",
    imports: {
      "packages/ui-react/tests/browser/diagram-export-command.ts": [
        "packages/module-diagrams/src/fonts.ts",
      ],
      "packages/ui-react/tests/browser/diagram-routing-fonts.layout.tsx": [
        "packages/module-diagrams/src/layout.ts",
        "packages/module-diagrams/src/skin.ts",
        "packages/module-diagrams/src/spec.ts",
        "packages/module-diagrams/tests/fixtures/adopted-homecoming-relay.diagram.yaml",
      ],
      "packages/ui-react/tests/browser/diagrams-axis.layout.tsx": [
        "packages/module-diagrams/src/render.ts",
        "packages/module-diagrams/src/ui.tsx",
        "packages/module-diagrams/tests/fixtures/axis-examples.ts",
      ],
      "packages/ui-react/tests/browser/diagrams-callouts.layout.tsx": [
        "packages/module-diagrams/skills/diagram/references/examples/positional/loop.diagram.yaml",
        "packages/module-diagrams/skills/diagram/references/examples/positional/pyramid.diagram.yaml",
        "packages/module-diagrams/skills/diagram/references/examples/positional/quadrant.diagram.yaml",
        "packages/module-diagrams/src/layout.ts",
        "packages/module-diagrams/src/render.ts",
        "packages/module-diagrams/src/svg-model.ts",
        "packages/module-diagrams/src/ui.tsx",
        "packages/module-diagrams/tests/fixtures/axis-examples.ts",
        "packages/module-diagrams/tests/fixtures/callouts.ts",
      ],
      "packages/ui-react/tests/browser/diagrams-export.layout.tsx": [
        "packages/module-diagrams/skills/diagram/references/examples/architecture-containment.diagram.yaml",
        "packages/module-diagrams/skills/diagram/references/examples/dependency.diagram.yaml",
        "packages/module-diagrams/skills/diagram/references/examples/er.diagram.yaml",
        "packages/module-diagrams/skills/diagram/references/examples/positional/loop.diagram.yaml",
        "packages/module-diagrams/skills/diagram/references/examples/positional/quadrant.diagram.yaml",
        "packages/module-diagrams/skills/diagram/references/examples/positional/venn.diagram.yaml",
        "packages/module-diagrams/src/flatten.ts",
        "packages/module-diagrams/src/render.ts",
        "packages/module-diagrams/src/skin.ts",
        "packages/module-diagrams/tests/fixtures/axis-examples.ts",
      ],
      "packages/ui-react/tests/browser/diagrams-frame.layout.tsx": [
        "packages/module-diagrams/src/ui.tsx",
      ],
      "packages/ui-react/tests/browser/diagrams-node-link.layout.tsx": [
        "packages/module-diagrams/src/render.ts",
        "packages/module-diagrams/src/ui.tsx",
      ],
      "packages/ui-react/tests/browser/diagrams-positional.layout.tsx": [
        "packages/module-diagrams/skills/diagram/references/examples/positional/flywheel.diagram.yaml",
        "packages/module-diagrams/skills/diagram/references/examples/positional/funnel.diagram.yaml",
        "packages/module-diagrams/skills/diagram/references/examples/positional/layer-stack.diagram.yaml",
        "packages/module-diagrams/skills/diagram/references/examples/positional/loop.diagram.yaml",
        "packages/module-diagrams/skills/diagram/references/examples/positional/pyramid.diagram.yaml",
        "packages/module-diagrams/skills/diagram/references/examples/positional/quadrant.diagram.yaml",
        "packages/module-diagrams/skills/diagram/references/examples/positional/venn.diagram.yaml",
        "packages/module-diagrams/src/render.ts",
        "packages/module-diagrams/src/ui.tsx",
      ],
      "packages/ui-react/tests/browser/diagrams-renderer.layout.tsx": [
        "packages/module-diagrams/src/render.ts",
        "packages/module-diagrams/src/ui.tsx",
        "packages/module-diagrams/tests/fixtures/renderer-fixture.ts",
      ],
      "packages/ui-react/tests/browser/diagrams-scene-bounds.layout.tsx": [
        "packages/module-diagrams/src/flatten.ts",
        "packages/module-diagrams/src/render.ts",
        "packages/module-diagrams/src/ui.tsx",
        "packages/module-diagrams/tests/fixtures/origin-group.ts",
      ],
      "packages/ui-react/tests/browser/framed-diagram-controls.pointer.tsx": [
        "packages/module-diagrams/src/ui.tsx",
        "packages/module-diagrams/tests/fixtures/renderer-fixture.ts",
      ],
      "packages/ui-react/tests/browser/mermaid-content-renderer.layout.tsx": [
        "packages/module-diagrams/src/skin.ts",
      ],
    },
  },
  "ui-react -> scripts": {
    direction: "shared",
    imports: {
      "packages/ui-react/tests/answer-delivery-runtime.test.ts": [
        "scripts/captures/core-fixture.ts",
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-react/tests/api-client-sync.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/artifact-recovery-runtime.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/association-signout-harness.ts": [
        "scripts/captures/core-fixture.ts",
      ],
      "packages/ui-react/tests/attachment-read-runtime.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/auth-expiry-runtime.test.ts": [
        "scripts/captures/core-fixture.ts",
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-react/tests/browser/client-turn-receipt.offline.tsx": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-react/tests/browser/client-turn-server-command.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-react/tests/browser/conversation-unassigned.offline.tsx": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-react/tests/browser/deferred-chunk-setup.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/browser/discovery-bands.layout.tsx": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/browser/discovery-expansion.layout.tsx": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-react/tests/browser/draft-indicator.offline.tsx": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/browser/gmail-tools.layout.tsx": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/browser/history-frames-command.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/browser/hygiene-loop-command.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/browser/hygiene-server-command.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/browser/keep-in-brain.layout.tsx": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/browser/keyboard-hints-live-command.ts": [
        "scripts/browser-worker-boundary.ts",
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-react/tests/browser/keyboard-hints.pointer.tsx": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/browser/local-capture.offline.tsx": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/browser/outgoing-snapshots.offline.tsx": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-react/tests/browser/photo-host-command.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/browser/recordings-tray-sheet.offline.tsx": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-react/tests/browser/safety-gap-command.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/browser/safety-review.layout.tsx": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/browser/settings-wide-panes.layout.tsx": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-react/tests/browser/storage-guidance.layout.tsx": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/browser/storage-pane.layout.tsx": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/connection-continuity-runtime.test.ts": [
        "scripts/captures/core-fixture.ts",
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-react/tests/deferred-question-runtime.test.ts": [
        "scripts/captures/core-fixture.ts",
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-react/tests/dictation-selection-runtime.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/draft-runtime.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/ended-question-runtime.test.ts": [
        "scripts/captures/core-fixture.ts",
      ],
      "packages/ui-react/tests/file-share-runtime.test.ts": ["scripts/captures/core-fixture.ts"],
      "packages/ui-react/tests/fixtures/runtime-host.ts": [
        "scripts/captures/core-fixture.ts",
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-react/tests/fixtures/runtime-package-build.ts": [
        "scripts/test-invocation.ts",
        "scripts/workspace-lease.mjs",
      ],
      "packages/ui-react/tests/html-preview-runtime.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/local-work-runtime.test.ts": [
        "scripts/captures/core-fixture.ts",
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-react/tests/parallel-sessions-drafts-runtime.test.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-react/tests/parallel-sessions-harness.ts": [
        "scripts/captures/core-fixture.ts",
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-react/tests/passkey-login-runtime.test.ts": ["scripts/captures/core-fixture.ts"],
      "packages/ui-react/tests/photo-capture-runtime.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/render/eager-lazy-chunk.test.tsx": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/render/google-read-answered.test.tsx": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/render/load-failure-reports.test.tsx": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/render/request-failure.test.tsx": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/render/streaming-markdown.test.tsx": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/replay-faults-runtime.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/runtime-hook-phases.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/scratch-links-runtime.test.ts": ["scripts/captures/core-fixture.ts"],
      "packages/ui-react/tests/share-draft-runtime.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/start-card-runtime.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-react/tests/turn-journal-runtime.test.ts": ["scripts/test-deadlines.ts"],
    },
  },
  "ui-react -> tests": {
    direction: "shared",
    imports: {
      "packages/ui-react/tests/answer-delivery-runtime.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-react/tests/answer-delivery.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/api-client-sync.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/approval-recovery-runtime.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/association-signout-harness.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/test-password.ts",
      ],
      "packages/ui-react/tests/attachment-queue.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/attachment-read-runtime.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/auth-expiry-runtime.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-react/tests/browser-rejection-runtime.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/chrome-path.ts",
      ],
      "packages/ui-react/tests/browser/activity-report.layout.tsx": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/browser/answered-question-replay.layout.tsx": [
        "tests/helpers/recorded-history.ts",
      ],
      "packages/ui-react/tests/browser/diagram-export-command.ts": [
        "tests/helpers/browser-launch.ts",
      ],
      "packages/ui-react/tests/browser/missed-job.layout.tsx": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/connection-bootstrap.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/deferred-question-runtime.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-react/tests/dictation-selection-runtime.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/chrome-path.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-react/tests/draft-runtime.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/draft-snapshots.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/external-speech-runtime.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/chrome-path.ts",
      ],
      "packages/ui-react/tests/file-share-runtime.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-react/tests/fixtures/dialogue-browser-server.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/fixtures/history-frames.ts": ["tests/helpers/recorded-history.ts"],
      "packages/ui-react/tests/fixtures/runtime-host.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/chrome-path.ts",
      ],
      "packages/ui-react/tests/html-preview-runtime.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/chrome-path.ts",
      ],
      "packages/ui-react/tests/image-frames.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/live-service-runtime.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/chrome-path.ts",
      ],
      "packages/ui-react/tests/liveness-clock.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/chrome-path.ts",
      ],
      "packages/ui-react/tests/local-work-runtime.test.ts": ["tests/helpers/browser-launch.ts"],
      "packages/ui-react/tests/parallel-sessions-approval-recovery-runtime.test.ts": [
        "tests/helpers/until.ts",
      ],
      "packages/ui-react/tests/parallel-sessions-drafts-runtime.test.ts": [
        "tests/helpers/until.ts",
      ],
      "packages/ui-react/tests/parallel-sessions-harness.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-react/tests/parallel-sessions-summary-runtime.test.ts": [
        "tests/helpers/until.ts",
      ],
      "packages/ui-react/tests/pdf-real-library.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/persona-settings-runtime.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/chrome-path.ts",
      ],
      "packages/ui-react/tests/photo-capture-runtime.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-react/tests/photo-reduce-runtime.test.ts": ["tests/helpers/browser-launch.ts"],
      "packages/ui-react/tests/photo-sheets-runtime.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/photo-sheets.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/recording-transcription.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/render/load-failure-reports.test.tsx": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/render/request-failure.test.tsx": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/render/staged-tracks-unload.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/replay-faults-runtime.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/scratch-links-runtime.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/chrome-path.ts",
      ],
      "packages/ui-react/tests/share-draft-runtime.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/start-card-runtime.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/chrome-path.ts",
      ],
      "packages/ui-react/tests/track-uploads.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/tracker-runtime.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/tracker-store.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/turn-journal-runtime.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-react/tests/untrusted-marks-runtime.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/chrome-path.ts",
      ],
    },
  },
  "ui-react -> ui-backend-claude": {
    direction: "unrelated",
    imports: {
      "packages/ui-react/tests/fixtures/contextual-conversation-browser-server.ts": [
        "packages/ui-backend-claude/src/backend.ts",
      ],
      "packages/ui-react/tests/fixtures/dialogue-browser-server.ts": [
        "packages/ui-backend-claude/src/history.ts",
      ],
      "packages/ui-react/tests/saved-order-reconnect.test.ts": [
        "packages/ui-backend-claude/src/history.ts",
      ],
      "packages/ui-react/tests/turn-journal-runtime.test.ts": [
        "packages/ui-backend-claude/src/worker-state.ts",
      ],
    },
  },
  "ui-react -> ui-backend-pi": {
    direction: "unrelated",
    imports: {
      "packages/ui-react/tests/saved-order-reconnect.test.ts": [
        "packages/ui-backend-pi/src/history.ts",
      ],
    },
  },
  "ui-react -> ui-kit": {
    direction: "with",
    imports: {
      "packages/ui-react/tests/ask-user-group-css.test.ts": [
        "packages/ui-kit/tools/published-css.ts",
      ],
      "packages/ui-react/tests/browser/code-fences.layout.tsx": [
        "packages/ui-kit/tests/_contrast.ts",
      ],
      "packages/ui-react/tests/browser/consumer-project.ts": [
        "packages/ui-kit/tests/visual/browser-project.ts",
      ],
      "packages/ui-react/tests/browser/conversation.offline.tsx": [
        "packages/ui-kit/tests/_contrast.ts",
      ],
      "packages/ui-react/tests/browser/diagram-export-command.ts": [
        "packages/ui-kit/tests/visual/chromium-text-args.ts",
        "packages/ui-kit/tests/visual/zero-request-replay.ts",
      ],
      "packages/ui-react/tests/browser/diagram-proof-command.ts": [
        "packages/ui-kit/tests/visual/zero-request-replay.ts",
      ],
      "packages/ui-react/tests/browser/diagrams-axis.layout.tsx": [
        "packages/ui-kit/tests/visual/park-pointer.ts",
      ],
      "packages/ui-react/tests/browser/diagrams-frame.layout.tsx": [
        "packages/ui-kit/stories/_stage.tsx",
      ],
      "packages/ui-react/tests/browser/dictation-notice.pointer.tsx": [
        "packages/ui-kit/tests/_contrast.ts",
      ],
      "packages/ui-react/tests/browser/dispatch-actions-scene.tsx": [
        "packages/ui-kit/dist/styles.css",
      ],
      "packages/ui-react/tests/browser/expired-scratch-links.layout.tsx": [
        "packages/ui-kit/tests/_contrast.ts",
      ],
      "packages/ui-react/tests/browser/framed-diagram-controls.pointer.tsx": [
        "packages/ui-kit/stories/_stage.tsx",
      ],
      "packages/ui-react/tests/browser/hit-reach.settings.pointer.tsx": [
        "packages/ui-kit/tests/visual/fixtures/module-settings-catalog.json",
        "packages/ui-kit/tests/visual/fixtures/module-settings.json",
      ],
      "packages/ui-react/tests/browser/hygiene-reload-scene.tsx": [
        "packages/ui-kit/dist/styles.css",
      ],
      "packages/ui-react/tests/browser/keyboard-hints-live-command.ts": [
        "packages/ui-kit/tests/visual/browser-isolation-helpers.ts",
        "packages/ui-kit/tests/visual/design-font-browser.ts",
        "packages/ui-kit/tests/visual/design-font-probes.ts",
        "packages/ui-kit/tests/visual/form-browser.ts",
      ],
      "packages/ui-react/tests/browser/keyboard-hints.pointer.tsx": [
        "packages/ui-kit/tests/visual/design-font-checks.ts",
      ],
      "packages/ui-react/tests/browser/offline/scenes/draft-branches.scene.tsx": [
        "packages/ui-kit/dist/styles.css",
      ],
      "packages/ui-react/tests/browser/overlay-stacking.layout.tsx": [
        "packages/ui-kit/stories/_stage.tsx",
      ],
      "packages/ui-react/tests/browser/photo-host-command.ts": [
        "packages/ui-kit/stories/photos/_harbour.ts",
      ],
      "packages/ui-react/tests/browser/recordings-tray-sheet.offline.tsx": [
        "packages/ui-kit/tests/visual/focus-pixels.ts",
      ],
      "packages/ui-react/tests/browser/safety-gap-scene.tsx": ["packages/ui-kit/dist/styles.css"],
      "packages/ui-react/tests/browser/scope-caps.layout.tsx": ["packages/ui-kit/src/styles.css"],
      "packages/ui-react/tests/browser/sent-photo-set.layout.tsx": [
        "packages/ui-kit/tests/visual/subjects-harness.ts",
      ],
      "packages/ui-react/tests/browser/session-profile.pointer.tsx": [
        "packages/ui-kit/src/chrome/ModelPicker.tsx",
        "packages/ui-kit/src/styles.css",
      ],
      "packages/ui-react/tests/browser/settings-buttons.cases.tsx": [
        "packages/ui-kit/tests/visual/fixtures/module-settings-catalog.json",
        "packages/ui-kit/tests/visual/fixtures/module-settings.json",
      ],
      "packages/ui-react/tests/browser/turn-budget.pointer.tsx": ["packages/ui-kit/src/styles.css"],
      "packages/ui-react/tests/reduced-motion-transitions.test.ts": [
        "packages/ui-kit/tools/published-css.ts",
      ],
      "packages/ui-react/tests/render/gmail-tools.test.tsx": [
        "packages/ui-kit/tests/_drawn-text.ts",
      ],
      "packages/ui-react/tests/render/google-read-answered.test.tsx": [
        "packages/ui-kit/tests/_drawn-text.ts",
      ],
    },
  },
  "ui-react -> ui-sdk": {
    direction: "with",
    imports: {
      "packages/ui-react/tests/block-contract.test-d.ts": [
        "packages/ui-sdk/src/tool-contracts/blocks.ts",
      ],
      "packages/ui-react/tests/bound-renderers.test.ts": [
        "packages/ui-sdk/src/client/renderers.ts",
      ],
      "packages/ui-react/tests/browser/github-tools.layout.tsx": [
        "packages/ui-sdk/src/client/renderers.ts",
      ],
      "packages/ui-react/tests/browser/offline/cold-capture/worker.ts": [
        "packages/ui-sdk/src/client/sw-policy.ts",
      ],
      "packages/ui-react/tests/browser/share-review/app.tsx": [
        "packages/ui-sdk/src/client/share-target-handler.ts",
      ],
      "packages/ui-react/tests/fixtures/share-draft-client.tsx": [
        "packages/ui-sdk/src/client/share-target-handler.ts",
      ],
      "packages/ui-react/tests/image-mask-renderer.test.ts": [
        "packages/ui-sdk/src/client/renderers.ts",
      ],
      "packages/ui-react/tests/map-block.test.ts": ["packages/ui-sdk/src/places.ts"],
      "packages/ui-react/tests/registration-on-mount-harness.ts": [
        "packages/ui-sdk/src/client/renderers.ts",
      ],
      "packages/ui-react/tests/render/block-card.test.tsx": [
        "packages/ui-sdk/src/client/renderers.ts",
      ],
      "packages/ui-react/tests/render/github-tools.test.tsx": [
        "packages/ui-sdk/src/client/renderers.ts",
      ],
      "packages/ui-react/tests/render/gmail-tools.test.tsx": [
        "packages/ui-sdk/src/client/renderers.ts",
      ],
      "packages/ui-react/tests/render/image-markup.test.tsx": [
        "packages/ui-sdk/src/client/renderers.ts",
      ],
      "packages/ui-react/tests/render/secret-capture.test.tsx": [
        "packages/ui-sdk/src/client/renderers.ts",
      ],
      "packages/ui-react/tests/risk-hints.test.ts": ["packages/ui-sdk/src/client/renderers.ts"],
      "packages/ui-react/tests/tool-renderers.test.ts": ["packages/ui-sdk/src/client/renderers.ts"],
    },
  },
  "ui-react -> ui-server": {
    direction: "unrelated",
    imports: {
      "packages/ui-react/tests/answer-delivery-runtime.test.ts": [
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/api-client-sync.test.ts": [
        "packages/ui-server/src/brain/client.ts",
        "packages/ui-server/src/routes/brain.ts",
        "packages/ui-server/src/voice/keyterm-builder.ts",
        "packages/ui-server/tests/helpers/control-directory.ts",
        "packages/ui-server/tests/helpers/native-host-fixture.ts",
      ],
      "packages/ui-react/tests/api-client.test.ts": ["packages/ui-server/src/routes/health.ts"],
      "packages/ui-react/tests/approval-recovery-runtime.test.ts": [
        "packages/ui-server/tests/helpers/compute-host-fixture.ts",
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/governed-turn.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/artifact-recovery-runtime.test.ts": [
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/association-signout-harness.ts": [
        "packages/ui-server/tests/helpers/boot-probe-cache.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/seed-ui-db.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/attachment-read-runtime.test.ts": [
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/odysseus-pdf.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/auth-expiry-runtime.test.ts": [
        "packages/ui-server/src/db/principals.ts",
        "packages/ui-server/src/drafts/store.ts",
        "packages/ui-server/src/middleware/account-partition.ts",
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/serving-seed.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/bootstrap.test.ts": [
        "packages/ui-server/tests/helpers/http-contract-app.ts",
      ],
      "packages/ui-react/tests/chat-focus-runtime.test.ts": [
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/connection-bootstrap.test.ts": [
        "packages/ui-server/src/agent/backend.ts",
        "packages/ui-server/src/observability/index.ts",
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/connection-continuity-runtime.test.ts": [
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
        "packages/ui-server/tests/helpers/turn-free-space.ts",
      ],
      "packages/ui-react/tests/deferred-question-runtime.test.ts": [
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/dictation-selection-runtime.test.ts": [
        "packages/ui-server/src/db/principals.ts",
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/serving-seed.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/discovery-query-bounds.test.ts": [
        "packages/ui-server/src/graph/reader.ts",
        "packages/ui-server/tests/helpers/graph-fixture.ts",
      ],
      "packages/ui-react/tests/draft-runtime.test.ts": [
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/ended-question-runtime.test.ts": [
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/external-speech-runtime.test.ts": [
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/http-contract-app.ts",
      ],
      "packages/ui-react/tests/file-share-runtime.test.ts": [
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/markup-images.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/fixtures/account-host.ts": [
        "packages/ui-server/tests/helpers/markup-images.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/fixtures/client-turn-browser-server.ts": [
        "packages/ui-server/src/activity/runtime.ts",
        "packages/ui-server/src/agent/backend.ts",
        "packages/ui-server/src/db/client.ts",
        "packages/ui-server/src/db/write-worker.ts",
        "packages/ui-server/src/pricing/model-pricing.ts",
        "packages/ui-server/src/ws/clients.ts",
        "packages/ui-server/src/ws/connection.ts",
        "packages/ui-server/src/ws/host.ts",
        "packages/ui-server/src/ws/session-catalog.ts",
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/principal.ts",
      ],
      "packages/ui-react/tests/fixtures/contextual-conversation-browser-server.ts": [
        "packages/ui-server/src/agent/backend.ts",
        "packages/ui-server/src/brain/application.ts",
        "packages/ui-server/src/brain/host-boundary.ts",
        "packages/ui-server/src/db/client.ts",
        "packages/ui-server/src/voice/gemini-conversation.ts",
        "packages/ui-server/src/voice/gpt-live-conversation.ts",
        "packages/ui-server/src/ws/clients.ts",
        "packages/ui-server/src/ws/connection.ts",
        "packages/ui-server/src/ws/host.ts",
        "packages/ui-server/src/ws/session-catalog.ts",
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/principal.ts",
      ],
      "packages/ui-react/tests/fixtures/conversation-browser-server.ts": [
        "packages/ui-server/src/agent/backend.ts",
        "packages/ui-server/src/db/client.ts",
        "packages/ui-server/src/voice/gpt-live-conversation.ts",
        "packages/ui-server/src/ws/clients.ts",
        "packages/ui-server/src/ws/connection.ts",
        "packages/ui-server/src/ws/host.ts",
        "packages/ui-server/src/ws/session-catalog.ts",
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/principal.ts",
      ],
      "packages/ui-react/tests/fixtures/dialogue-browser-server.ts": [
        "packages/ui-server/src/activity/store-writes.ts",
        "packages/ui-server/src/agent/backend.ts",
        "packages/ui-server/src/db/client.ts",
        "packages/ui-server/src/db/write-worker.ts",
        "packages/ui-server/src/voice/gemini-conversation.ts",
        "packages/ui-server/src/voice/gpt-live-conversation.ts",
        "packages/ui-server/src/ws/clients.ts",
        "packages/ui-server/src/ws/connection.ts",
        "packages/ui-server/src/ws/host.ts",
        "packages/ui-server/src/ws/session-catalog.ts",
        "packages/ui-server/tests/helpers/dialogue-test-writes.ts",
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/principal.ts",
        "packages/ui-server/tests/helpers/storage-deadline-clock.ts",
      ],
      "packages/ui-react/tests/fixtures/dispatch-browser-server.ts": [
        "packages/ui-server/src/agent/backend.ts",
        "packages/ui-server/src/app.ts",
        "packages/ui-server/src/db/principals.ts",
        "packages/ui-server/src/inbox/dispatch-fixture.ts",
        "packages/ui-server/src/inbox/intake.ts",
        "packages/ui-server/src/inbox/store.ts",
        "packages/ui-server/src/observability/index.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/fixtures/history-frames.ts": [
        "packages/ui-server/src/ws/history.ts",
      ],
      "packages/ui-react/tests/fixtures/hygiene-browser-server.ts": [
        "packages/ui-server/src/app-env.ts",
        "packages/ui-server/src/brain/client.ts",
        "packages/ui-server/src/db/client.ts",
        "packages/ui-server/src/db/principals.ts",
        "packages/ui-server/src/inbox/actions.ts",
        "packages/ui-server/src/inbox/hygiene-review.ts",
        "packages/ui-server/src/inbox/store.ts",
        "packages/ui-server/src/inbox/stream.ts",
        "packages/ui-server/src/routes/hygiene-review.ts",
        "packages/ui-server/tests/helpers/media-flow.ts",
      ],
      "packages/ui-react/tests/fixtures/hygiene-loop-server.ts": [
        "packages/ui-server/src/app-env.ts",
        "packages/ui-server/src/brain/client.ts",
        "packages/ui-server/src/db/client.ts",
        "packages/ui-server/src/db/principals.ts",
        "packages/ui-server/src/inbox/hygiene-review.ts",
        "packages/ui-server/src/inbox/store.ts",
        "packages/ui-server/src/inbox/stream.ts",
        "packages/ui-server/src/routes/hygiene-review.ts",
      ],
      "packages/ui-react/tests/fixtures/policy-browser-server.ts": [
        "packages/ui-server/src/agent/backend.ts",
        "packages/ui-server/src/app-env.ts",
        "packages/ui-server/src/brain/governed-turn.ts",
        "packages/ui-server/src/brain/host-execution.ts",
        "packages/ui-server/src/brain/policy-proposal.ts",
        "packages/ui-server/src/brain/turn-journal.ts",
        "packages/ui-server/src/db/client.ts",
        "packages/ui-server/src/db/principals.ts",
        "packages/ui-server/src/governance/events.ts",
        "packages/ui-server/src/routes/agent-policy.ts",
        "packages/ui-server/src/routes/policy-proposals.ts",
        "packages/ui-server/src/ws/connection.ts",
        "packages/ui-server/src/ws/host.ts",
        "packages/ui-server/src/ws/session-catalog.ts",
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/fixture-native-startup.ts",
        "packages/ui-server/tests/helpers/native-journal-fixture.ts",
        "packages/ui-server/tests/helpers/principal.ts",
      ],
      "packages/ui-react/tests/fixtures/runtime-host.ts": [
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
      ],
      "packages/ui-react/tests/fixtures/safety-browser-server.ts": [
        "packages/ui-server/src/app-env.ts",
        "packages/ui-server/src/brain/trust-settings.ts",
        "packages/ui-server/src/governance/combined-safety-reviews.ts",
        "packages/ui-server/src/governance/occurrence.ts",
        "packages/ui-server/src/governance/safety-collector.ts",
        "packages/ui-server/src/governance/safety-store.ts",
        "packages/ui-server/src/routes/owner-safety-review.ts",
        "packages/ui-server/src/ws/chat-lifecycle.ts",
        "packages/ui-server/src/ws/connection.ts",
        "packages/ui-server/tests/helpers/safety-history-fixture.ts",
      ],
      "packages/ui-react/tests/fixtures/safety-gap-browser-server.ts": [
        "packages/ui-server/src/agent/backend.ts",
        "packages/ui-server/src/governance/event-writes.ts",
        "packages/ui-server/src/observability/index.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/serving-seed.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/fixtures/storage-browser-server.ts": [
        "packages/ui-server/src/app-env.ts",
        "packages/ui-server/src/db/principals.ts",
        "packages/ui-server/src/routes/storage-removal.ts",
        "packages/ui-server/src/routes/storage.ts",
        "packages/ui-server/src/storage/guidance.ts",
        "packages/ui-server/src/storage/history-model.ts",
        "packages/ui-server/src/storage/history-store.ts",
        "packages/ui-server/src/storage/notify.ts",
        "packages/ui-server/tests/helpers/principal.ts",
        "packages/ui-server/tests/helpers/storage-removal-fixture.ts",
      ],
      "packages/ui-react/tests/history-replay.test.ts": [
        "packages/ui-server/src/ws/frames.ts",
        "packages/ui-server/src/ws/history.ts",
        "packages/ui-server/tests/helpers/compute-host-fixture.ts",
      ],
      "packages/ui-react/tests/html-preview-runtime.test.ts": [
        "packages/ui-server/src/db/principals.ts",
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/serving-seed.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/http-types.test-d.ts": ["packages/ui-server/src/brain/client.ts"],
      "packages/ui-react/tests/inbox-catch-up.test.ts": [
        "packages/ui-server/src/agent/backend.ts",
        "packages/ui-server/src/db/client.ts",
        "packages/ui-server/src/db/principals.ts",
        "packages/ui-server/src/inbox/store.ts",
        "packages/ui-server/src/inbox/stream.ts",
        "packages/ui-server/src/ws/connection.ts",
        "packages/ui-server/src/ws/host.ts",
        "packages/ui-server/src/ws/session-catalog.ts",
        "packages/ui-server/tests/helpers/fake-backend.ts",
      ],
      "packages/ui-react/tests/live-service-runtime.test.ts": [
        "packages/ui-server/src/db/principals.ts",
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/live-conversation.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/serving-seed.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/parallel-sessions-harness.ts": [
        "packages/ui-server/tests/helpers/boot-probe-cache.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/seed-ui-db.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
        "packages/ui-server/tests/helpers/turn-free-space.ts",
      ],
      "packages/ui-react/tests/passkey-login-runtime.test.ts": [
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/persona-settings-runtime.test.ts": [
        "packages/ui-server/src/db/principals.ts",
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/live-conversation.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/serving-seed.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/photo-capture-runtime.test.ts": [
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/photo-sheets-runtime.test.ts": [
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/reconnect-reattach.test.ts": ["packages/ui-server/src/ws/shrink.ts"],
      "packages/ui-react/tests/render/activity-report.test.tsx": [
        "packages/ui-server/src/activity/store.ts",
        "packages/ui-server/src/activity/stream.ts",
        "packages/ui-server/src/db/client.ts",
      ],
      "packages/ui-react/tests/render/approval-effect.test.tsx": [
        "packages/ui-server/src/schedules/tools.ts",
        "packages/ui-server/tests/helpers/schedule-fixture.ts",
      ],
      "packages/ui-react/tests/render/google-approval.test.tsx": [
        "packages/ui-server/src/activity/store.ts",
        "packages/ui-server/src/activity/stream.ts",
        "packages/ui-server/src/agent/backend.ts",
        "packages/ui-server/src/db/client.ts",
        "packages/ui-server/src/governance/events.ts",
        "packages/ui-server/src/ws/dispatch.ts",
        "packages/ui-server/src/ws/host.ts",
        "packages/ui-server/src/ws/session-catalog.ts",
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/host-brain.ts",
        "packages/ui-server/tests/helpers/principal.ts",
      ],
      "packages/ui-react/tests/render/google-read-answered.test.tsx": [
        "packages/ui-server/src/app-env.ts",
        "packages/ui-server/src/db/client.ts",
        "packages/ui-server/src/db/principals.ts",
        "packages/ui-server/src/google/credential.ts",
        "packages/ui-server/src/google/host.ts",
        "packages/ui-server/src/google/read-approvals.ts",
        "packages/ui-server/src/google/read-grants.ts",
        "packages/ui-server/src/routes/google-read-grants.ts",
        "packages/ui-server/tests/fixtures/google-host-fixture.ts",
      ],
      "packages/ui-react/tests/retained-pages.test.ts": [
        "packages/ui-server/src/agent/backend.ts",
        "packages/ui-server/src/app-env.ts",
        "packages/ui-server/src/db/client.ts",
        "packages/ui-server/src/routes/sessions.ts",
        "packages/ui-server/tests/helpers/fake-backend.ts",
      ],
      "packages/ui-react/tests/safety-client.test.ts": [
        "packages/ui-server/tests/helpers/safety-history-fixture.ts",
      ],
      "packages/ui-react/tests/safety-reviewer.test.ts": [
        "packages/ui-server/src/app-env.ts",
        "packages/ui-server/src/brain/trust-settings.ts",
        "packages/ui-server/src/governance/combined-safety-reviews.ts",
        "packages/ui-server/src/governance/occurrence.ts",
        "packages/ui-server/src/middleware/auth.ts",
        "packages/ui-server/src/routes/owner-safety-review.ts",
        "packages/ui-server/tests/helpers/held-owner-reviews.ts",
        "packages/ui-server/tests/helpers/safety-history-fixture.ts",
      ],
      "packages/ui-react/tests/saved-order-reconnect.test.ts": [
        "packages/ui-server/src/classification/blocks-store.ts",
        "packages/ui-server/src/ws/history.ts",
      ],
      "packages/ui-react/tests/scratch-links-runtime.test.ts": [
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/share-draft-runtime.test.ts": [
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/start-card-runtime.test.ts": [
        "packages/ui-server/src/db/principals.ts",
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/live-conversation.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/serving-seed.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/tracker-runtime.test.ts": [
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
        "packages/ui-server/tests/helpers/turn-free-space.ts",
      ],
      "packages/ui-react/tests/turn-journal-runtime.test.ts": [
        "packages/ui-server/src/brain/client.ts",
        "packages/ui-server/src/brain/writer-gate.ts",
        "packages/ui-server/src/governance/events.ts",
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/serving-seed.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
      "packages/ui-react/tests/untrusted-marks-runtime.test.ts": [
        "packages/ui-server/src/db/principals.ts",
        "packages/ui-server/tests/helpers/fake-backend.ts",
        "packages/ui-server/tests/helpers/native-app-fixture.ts",
        "packages/ui-server/tests/helpers/serving-seed.ts",
        "packages/ui-server/tests/helpers/test-config.ts",
      ],
    },
  },
  "ui-render-puppeteer -> tests": {
    direction: "shared",
    imports: {
      "packages/ui-render-puppeteer/tests/cold-start.ts": ["tests/helpers/browser-launch.ts"],
      "packages/ui-render-puppeteer/tests/png-bounds.runtime.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/chrome-path.ts",
      ],
      "packages/ui-render-puppeteer/tests/runtime.test.ts": [
        "tests/helpers/browser-launch.ts",
        "tests/helpers/chrome-path.ts",
      ],
    },
  },
  "ui-sdk -> host-runtime": {
    direction: "against",
    imports: {
      "packages/ui-sdk/tests/backend-conformance.test.ts": ["packages/host-runtime/src/index.ts"],
      "packages/ui-sdk/tests/backend-toolkit.test.ts": ["packages/host-runtime/src/index.ts"],
    },
  },
  "ui-sdk -> scripts": {
    direction: "shared",
    imports: {
      "packages/ui-sdk/tests/helpers/registered-version-deadline.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-sdk/tests/owned-prune-variant.test.ts": [
        "scripts/native-proof/owned-prune-variant.ts",
      ],
    },
  },
  "ui-sdk -> tests": {
    direction: "shared",
    imports: {
      "packages/ui-sdk/tests/exec-wrapper.test.ts": ["tests/helpers/until.ts"],
    },
  },
  "ui-sdk -> ui-backend-claude": {
    direction: "against",
    imports: {
      "packages/ui-sdk/tests/backend-toolkit.test.ts": ["packages/ui-backend-claude/src/index.ts"],
      "packages/ui-sdk/tests/loaded-sdk.test.ts": [
        "packages/ui-backend-claude/src/measured-runtime.ts",
      ],
      "packages/ui-sdk/tests/reverse-geocode-env.test.ts": [
        "packages/ui-backend-claude/src/config/env.ts",
      ],
    },
  },
  "ui-sdk -> ui-backend-pi": {
    direction: "against",
    imports: {
      "packages/ui-sdk/tests/backend-toolkit.test.ts": ["packages/ui-backend-pi/src/index.ts"],
      "packages/ui-sdk/tests/reverse-geocode-env.test.ts": [
        "packages/ui-backend-pi/src/config/env.ts",
      ],
    },
  },
  "ui-server -> common": {
    direction: "with",
    imports: {
      "packages/ui-server/tests/fixtures/google-host-fixture.ts": [
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/ui-server/tests/google-calendar-evidence.test.ts": [
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/ui-server/tests/google-call-log.test.ts": [
        "packages/common/tests/support/google-mcp-mailbox.ts",
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/ui-server/tests/google-credential.test.ts": [
        "packages/common/src/google/token/envelope.ts",
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/ui-server/tests/google-disconnect.test.ts": [
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/ui-server/tests/google-gmail-pages.test.ts": [
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/ui-server/tests/google-gmail-writes.test.ts": [
        "packages/common/src/google/mcp/concurrency.ts",
        "packages/common/tests/support/google-mcp-mailbox.ts",
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/ui-server/tests/google-note-rule.test.ts": [
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/ui-server/tests/google-read-approvals.test.ts": [
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/ui-server/tests/google-settings.test.ts": [
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/ui-server/tests/google-tools-host.test.ts": [
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/ui-server/tests/google-undo-consent.test.ts": [
        "packages/common/tests/support/google-mcp-mailbox.ts",
      ],
      "packages/ui-server/tests/google-undo.test.ts": [
        "packages/common/tests/support/google-mcp-mailbox.ts",
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/ui-server/tests/helpers/ws-google-fixture.ts": [
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/ui-server/tests/ws-google-calendar-journal.test.ts": [
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/ui-server/tests/ws-google-calendar-reads.test.ts": [
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/ui-server/tests/ws-google-details.test.ts": [
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/ui-server/tests/ws-google-gmail.test.ts": [
        "packages/common/tests/support/google-mcp.ts",
      ],
      "packages/ui-server/tests/ws-google-write.test.ts": [
        "packages/common/tests/support/google-mcp.ts",
      ],
    },
  },
  "ui-server -> compute-boat": {
    direction: "with",
    imports: {
      "packages/ui-server/tests/compute-host.test.ts": ["packages/compute-boat/src/provider.ts"],
      "packages/ui-server/tests/helpers/compute-host-fixture.ts": [
        "packages/compute-boat/src/provider.ts",
        "packages/compute-boat/tests/helpers/fake-boat.ts",
      ],
      "packages/ui-server/tests/ws-compute.test.ts": [
        "packages/compute-boat/src/provider.ts",
        "packages/compute-boat/tests/helpers/fake-boat.ts",
      ],
    },
  },
  "ui-server -> core": {
    direction: "with",
    imports: {
      "packages/ui-server/tests/apify-front-doors.test.ts": [
        "packages/core/src/cli/commands/apify.ts",
        "packages/core/src/mcp-server.ts",
      ],
      "packages/ui-server/tests/brain-application.test.ts": ["packages/core/tests/cli-harness.ts"],
      "packages/ui-server/tests/brain-client.test.ts": ["packages/core/tests/cli-harness.ts"],
      "packages/ui-server/tests/code-change-history-runtime.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/code-change-receipt.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/cron-run-job.test.ts": [
        "packages/core/tests/cli-harness.ts",
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/fixtures/google-identity-masks.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/github-reference-git.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/google-disconnect.test.ts": [
        "packages/core/src/lib/google/standalone.ts",
        "packages/core/tests/support/google.ts",
      ],
      "packages/ui-server/tests/google-write-purge.test.ts": [
        "packages/core/src/lib/google/standalone.ts",
        "packages/core/tests/support/google.ts",
      ],
      "packages/ui-server/tests/helpers/media-effects-host.ts": [
        "packages/core/tests/cli-in-process-runner.ts",
      ],
      "packages/ui-server/tests/host-execution-boundary.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/hygiene-media-effects.test.ts": [
        "packages/core/tests/cli-in-process-runner.ts",
      ],
      "packages/ui-server/tests/hygiene-review-media.test.ts": [
        "packages/core/src/lib/media-review.ts",
        "packages/core/src/lib/media.ts",
        "packages/core/src/lib/sync/assess.ts",
      ],
      "packages/ui-server/tests/hygiene-review.test.ts": [
        "packages/core/tests/cli-in-process-runner.ts",
      ],
      "packages/ui-server/tests/integrated-governed-turn.test.ts": [
        "packages/core/src/lib/scratch.ts",
      ],
      "packages/ui-server/tests/integration/brain-db-schema-contract.test.ts": [
        "packages/core/fixtures/corpus/brain.config.ts",
      ],
      "packages/ui-server/tests/jobs-board-defaults-http.test.ts": [
        "packages/core/tests/cli-harness.ts",
      ],
      "packages/ui-server/tests/jobs-board-selection-http.test.ts": [
        "packages/core/tests/cli-harness.ts",
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/journal-code-receipt-upgrade.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/journal-snapshot.test.ts": ["packages/core/tests/git-fixture.ts"],
      "packages/ui-server/tests/maintenance-cron-publication.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/maintenance-git-space.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/maintenance-git-unreadable.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/maintenance-provider-relay.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/maintenance-startup-view.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/module-settings-http.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/private-index.test.ts": [
        "packages/core/src/lib/mtime-checkpoint.ts",
      ],
      "packages/ui-server/tests/reference-blob.test.ts": ["packages/core/tests/git-fixture.ts"],
      "packages/ui-server/tests/reference-read-trust-git.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/reference-transport.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/schedule-ignore-admission.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/scratch-keep.test.ts": [
        "packages/core/tests/cli-in-process-runner.ts",
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/scratch-pins.test.ts": ["packages/core/tests/cli-harness.ts"],
      "packages/ui-server/tests/storage-maintenance-owners.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/storage-removal-worker.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/sync-mirror.test.ts": [
        "packages/core/src/lib/mtime-checkpoint.ts",
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/sync-policy-app.test.ts": ["packages/core/tests/git-fixture.ts"],
      "packages/ui-server/tests/turn-data-tree.test.ts": [
        "packages/core/src/lib/mtime-checkpoint.ts",
      ],
      "packages/ui-server/tests/turn-runtime-overhead.test.ts": [
        "packages/core/tests/git-fixture.ts",
      ],
      "packages/ui-server/tests/untrusted-marks.test.ts": ["packages/core/tests/cli-harness.ts"],
      "packages/ui-server/tests/ws-google-write.test.ts": ["packages/core/tests/cli-harness.ts"],
      "packages/ui-server/tests/ws-turn-journal.test.ts": ["packages/core/tests/git-fixture.ts"],
    },
  },
  "ui-server -> host-runtime": {
    direction: "with",
    imports: {
      "packages/ui-server/tests/app-metadata-cancellation.test.ts": [
        "packages/host-runtime/src/server/maintenance-worker.ts",
      ],
      "packages/ui-server/tests/app-native-stage-deletions.test.ts": [
        "packages/host-runtime/src/server/cleanup-reconciler.ts",
        "packages/host-runtime/src/server/worker-native-output.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
      ],
      "packages/ui-server/tests/app-wiring.test.ts": [
        "packages/host-runtime/src/server/worker-native-output.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
      ],
      "packages/ui-server/tests/autonomous-provider-masks.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-sandbox-prepare.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
      ],
      "packages/ui-server/tests/autonomous-turn.test.ts": [
        "packages/host-runtime/src/server/worker-private-state.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/brain-markup-application.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/brain-mask-application.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/brain-worker-launch-event-loop.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/bundled-claude.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/claude-memory-journal.test.ts": [
        "packages/host-runtime/src/server/worker-state-budget.ts",
      ],
      "packages/ui-server/tests/claude-shared-host-probe.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/code-change-receipt.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-sandbox.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/db-startup-lock.test.ts": [
        "packages/host-runtime/tests/maintenance-temp-ledger-protocol.ts",
      ],
      "packages/ui-server/tests/egress-refusal-matrix.test.ts": [
        "packages/host-runtime/src/server/egress-proxy.ts",
        "packages/host-runtime/src/server/inference-relay.ts",
        "packages/host-runtime/src/server/provider-relay.ts",
      ],
      "packages/ui-server/tests/fixtures/cron-unreadable-preload.ts": [
        "packages/host-runtime/src/server/worker-native-output.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/fixtures/google-identity-masks.ts": [
        "packages/host-runtime/src/server/maintenance-worker.ts",
        "packages/host-runtime/src/server/namespace-qualification.ts",
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-private-homes.ts",
        "packages/host-runtime/src/server/worker-private-state.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/fixtures/shared-identity-control.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-sandbox-prepare.ts",
      ],
      "packages/ui-server/tests/github-network-card.test.ts": [
        "packages/host-runtime/src/server/worker-startup-view.ts",
      ],
      "packages/ui-server/tests/github-reference-access.test.ts": [
        "packages/host-runtime/src/server/egress-proxy.ts",
      ],
      "packages/ui-server/tests/github-reference-git.test.ts": [
        "packages/host-runtime/src/server/egress-proxy.ts",
      ],
      "packages/ui-server/tests/github-reference-wire.test.ts": [
        "packages/host-runtime/src/server/egress-proxy.ts",
      ],
      "packages/ui-server/tests/google-credential.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-private-homes.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/google-note-rule-promotion.test.ts": [
        "packages/host-runtime/src/server/worker-native-output.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/google-retained-history.test.ts": [
        "packages/host-runtime/src/server/inference-relay.ts",
      ],
      "packages/ui-server/tests/governance-policy-application.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/governance-policy.test.ts": [
        "packages/host-runtime/src/server/maintenance-worker.ts",
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-sandbox-prepare.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/helpers/code-receipt-crash.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/helpers/fixture-native-startup.ts": [
        "packages/host-runtime/src/server/worker-native-output.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/helpers/native-host-input-fixture.ts": [
        "packages/host-runtime/src/server/worker-startup-view.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/helpers/native-journal-fixture.ts": [
        "packages/host-runtime/src/server/native-brain-manager-client.ts",
        "packages/host-runtime/src/server/native-brain-manager-protocol.ts",
      ],
      "packages/ui-server/tests/helpers/native-suite-timeout.ts": [
        "packages/host-runtime/src/server/worker-native-output.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
      ],
      "packages/ui-server/tests/helpers/private-maintenance-test.ts": [
        "packages/host-runtime/src/server/maintenance-temp-budget.ts",
        "packages/host-runtime/tests/maintenance-temp-ledger-protocol.ts",
      ],
      "packages/ui-server/tests/helpers/qualified-identity-helper.ts": [
        "packages/host-runtime/src/server/worker-identity.ts",
      ],
      "packages/ui-server/tests/helpers/unreadable-view.ts": [
        "packages/host-runtime/src/server/worker-native-output.ts",
      ],
      "packages/ui-server/tests/host-effect-pending-evidence.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/host-fallback-folder-policy.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-sandbox-prepare.ts",
      ],
      "packages/ui-server/tests/host-fallback-transition.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
      ],
      "packages/ui-server/tests/host-unpinned-folder-plan.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
      ],
      "packages/ui-server/tests/index-directory.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
      ],
      "packages/ui-server/tests/index-update-receipt.test.ts": [
        "packages/host-runtime/src/server/maintenance-temp-budget.ts",
      ],
      "packages/ui-server/tests/integrated-governed-turn.test.ts": [
        "packages/host-runtime/src/server/worker-startup-view.ts",
      ],
      "packages/ui-server/tests/journal-code-receipt-upgrade.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/maintenance-cron-publication.test.ts": [
        "packages/host-runtime/tests/helpers/native-output-fixture.ts",
      ],
      "packages/ui-server/tests/maintenance-git-publication-scope.test.ts": [
        "packages/host-runtime/tests/helpers/native-output-fixture.ts",
      ],
      "packages/ui-server/tests/maintenance-git-runtime-path.test.ts": [
        "packages/host-runtime/tests/helpers/native-output-fixture.ts",
      ],
      "packages/ui-server/tests/maintenance-git-targets.test.ts": [
        "packages/host-runtime/src/server/maintenance-git-input.ts",
        "packages/host-runtime/src/server/worker-sandbox.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/maintenance-git-unreadable.test.ts": [
        "packages/host-runtime/src/server/worker-native-output.ts",
        "packages/host-runtime/tests/helpers/native-output-fixture.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/maintenance-launch-release.test.ts": [
        "packages/host-runtime/src/server/maintenance-worker.ts",
      ],
      "packages/ui-server/tests/maintenance-probe-admission.test.ts": [
        "packages/host-runtime/src/server/maintenance-temp-budget.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/maintenance-startup-view.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-sandbox-prepare.ts",
        "packages/host-runtime/src/server/worker-state-budget.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/maintenance-temp-boundary-child.ts": [
        "packages/host-runtime/tests/maintenance-temp-ledger-protocol.ts",
      ],
      "packages/ui-server/tests/maintenance-temp-boundary-diagnostics.test.ts": [
        "packages/host-runtime/tests/maintenance-temp-ledger-protocol.ts",
      ],
      "packages/ui-server/tests/maintenance-temp-boundary.test.ts": [
        "packages/host-runtime/tests/maintenance-temp-ledger-protocol.ts",
      ],
      "packages/ui-server/tests/maintenance-temp-schedule.test.ts": [
        "packages/host-runtime/src/server/maintenance-temp-budget.ts",
      ],
      "packages/ui-server/tests/maintenance-temp-shared-uid-proof.ts": [
        "packages/host-runtime/tests/maintenance-temp-ledger-protocol.ts",
      ],
      "packages/ui-server/tests/markup-bridge.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/native-journal-private-batch.test.ts": [
        "packages/host-runtime/src/server/worker-identity.ts",
        "packages/host-runtime/src/server/worker-launcher.ts",
      ],
      "packages/ui-server/tests/native-startup-releases.test.ts": [
        "packages/host-runtime/src/server/worker-sandbox-prepare.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/native-suite-fixture.test.ts": [
        "packages/host-runtime/src/server/worker-native-output.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
      ],
      "packages/ui-server/tests/native-worker-startup-order.test.ts": [
        "packages/host-runtime/src/server/worker-startup-view.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/network-approval-stability.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/observation-holds.test.ts": [
        "packages/host-runtime/src/server/worker-freezer.ts",
      ],
      "packages/ui-server/tests/operational-state-layout.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-sandbox-prepare.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/origin-trust.test.ts": [
        "packages/host-runtime/src/server/inference-relay.ts",
      ],
      "packages/ui-server/tests/private-index-cache.test.ts": [
        "packages/host-runtime/src/server/native-brain-delta.ts",
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/private-index-stdio-release.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/private-index.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/private-state-exposure.test.ts": [
        "packages/host-runtime/src/server/maintenance-worker.ts",
        "packages/host-runtime/src/server/worker-identity.ts",
        "packages/host-runtime/src/server/worker-private-state.ts",
        "packages/host-runtime/src/server/worker-sandbox-prepare.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/protected-host-writers.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/provider-allowed-route.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
      ],
      "packages/ui-server/tests/provider-continuation.test.ts": [
        "packages/host-runtime/src/server/worker-startup-view.ts",
      ],
      "packages/ui-server/tests/provider-mask-bridge.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/provider-recipient-session.test.ts": [
        "packages/host-runtime/src/server/worker-startup-view.ts",
      ],
      "packages/ui-server/tests/qualified-identity-helper.test.ts": [
        "packages/host-runtime/src/server/worker-identity.ts",
      ],
      "packages/ui-server/tests/reference-source-managed.test.ts": [
        "packages/host-runtime/src/server/egress-proxy.ts",
      ],
      "packages/ui-server/tests/reference-wire-binding.test.ts": [
        "packages/host-runtime/src/server/egress-proxy.ts",
      ],
      "packages/ui-server/tests/session-taint.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
      ],
      "packages/ui-server/tests/state-boundary.test.ts": [
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/storage-maintenance-owners.test.ts": [
        "packages/host-runtime/src/server/worker-native-output.ts",
      ],
      "packages/ui-server/tests/sync-mirror.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
      ],
      "packages/ui-server/tests/turn-data-tree-placement.test.ts": [
        "packages/host-runtime/src/server/worker-startup-view.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/turn-data-tree.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-native-output.ts",
        "packages/host-runtime/src/server/worker-private-state.ts",
        "packages/host-runtime/src/server/worker-sandbox-prepare.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/turn-egress-clock-honesty.test.ts": [
        "packages/host-runtime/src/server/egress-proxy.ts",
      ],
      "packages/ui-server/tests/turn-egress-composition.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
      ],
      "packages/ui-server/tests/turn-egress.test.ts": [
        "packages/host-runtime/src/server/worker-sandbox.ts",
        "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts",
      ],
      "packages/ui-server/tests/turn-provider-relay.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
      ],
      "packages/ui-server/tests/turn-scope.test.ts": [
        "packages/host-runtime/src/server/worker-freezer.ts",
      ],
      "packages/ui-server/tests/unheld-worker-cleanup.test.ts": [
        "packages/host-runtime/src/server/worker-identity.ts",
        "packages/host-runtime/src/server/worker-private-homes.ts",
        "packages/host-runtime/tests/helpers/identity-seam.ts",
      ],
      "packages/ui-server/tests/worker-host-status.test.ts": [
        "packages/host-runtime/src/server/worker-sandbox-prepare.ts",
        "packages/host-runtime/src/server/worker-startup-view.ts",
      ],
      "packages/ui-server/tests/writer-gate.test.ts": [
        "packages/host-runtime/src/server/worker-launcher.ts",
        "packages/host-runtime/src/server/worker-sandbox-prepare.ts",
      ],
    },
  },
  "ui-server -> module-images": {
    direction: "unrelated",
    imports: {
      "packages/ui-server/tests/brain-markup-application.test.ts": [
        "packages/module-images/src/markup.ts",
      ],
      "packages/ui-server/tests/markup-bridge.test.ts": ["packages/module-images/src/markup.ts"],
    },
  },
  "ui-server -> module-jobs": {
    direction: "unrelated",
    imports: {
      "packages/ui-server/tests/jobs-board-selection-http.test.ts": [
        "packages/module-jobs/src/types.ts",
      ],
    },
  },
  "ui-server -> scripts": {
    direction: "shared",
    imports: {
      "packages/ui-server/tests/boot-probe-deadline.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/bundled-claude.test.ts": ["scripts/worker-effect-witness.ts"],
      "packages/ui-server/tests/causal-claude-runtime.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/claude-cancellation.test.ts": ["scripts/captures/core-fixture.ts"],
      "packages/ui-server/tests/client-turn-completion.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/client-turn-isolation.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/client-turn-read-snapshot.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/code-change-receipt.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/compute-host.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/configured-capabilities-app.test.ts": [
        "scripts/captures/core-fixture.ts",
      ],
      "packages/ui-server/tests/cron-module-github-relay.test.ts": [
        "scripts/test-network-guard.ts",
      ],
      "packages/ui-server/tests/fixtures/google-identity-masks.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/fixtures/inbox-snapshot-worker.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/fixtures/scope-tmpfs-probe.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/fixtures/write-worker-probe.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/github-network-card.test.ts": ["scripts/captures/core-fixture.ts"],
      "packages/ui-server/tests/google-call-log.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/google-credential.test.ts": [
        "scripts/captures/core-fixture.ts",
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-server/tests/google-disconnect.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/google-gmail-writes.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/google-note-module-tools-runtime.test.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-server/tests/google-read-approvals.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/google-retained-history.test.ts": [
        "scripts/captures/core-fixture.ts",
      ],
      "packages/ui-server/tests/google-training-recipient.test.ts": [
        "scripts/captures/core-fixture.ts",
      ],
      "packages/ui-server/tests/google-write-host.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/helpers/google-note-native-claude-probe.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-server/tests/helpers/host-brain.ts": ["scripts/test-home.ts"],
      "packages/ui-server/tests/helpers/http-mount-pool.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/helpers/media-flow.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/helpers/native-suite-cleanup.ts": [
        "scripts/test-invocation-child.ts",
      ],
      "packages/ui-server/tests/helpers/offline-network-child.ts": [
        "scripts/test-invocation-child.ts",
      ],
      "packages/ui-server/tests/helpers/pending-sibling-evidence.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/helpers/private-maintenance-test.ts": [
        "scripts/test-deadlines.ts",
        "scripts/test-invocation-child.ts",
      ],
      "packages/ui-server/tests/helpers/safety-history-fixture.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/helpers/turn-free-space.ts": ["scripts/ci-disk.ts"],
      "packages/ui-server/tests/helpers/ws-google-fixture.ts": ["scripts/captures/core-fixture.ts"],
      "packages/ui-server/tests/host-capability-note.test.ts": ["scripts/captures/core-fixture.ts"],
      "packages/ui-server/tests/host-effect-pending-evidence.test.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-server/tests/host-stop-cause.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/inbox-snapshot.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/integrated-governed-turn.test.ts": [
        "scripts/captures/core-fixture.ts",
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-server/tests/journal-index-purge.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/journal-objects-async.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/live-safety-admission.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/maintenance-temp-boundary.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/maintenance-temp-shared-uid-proof.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-server/tests/module-github-relay.test.ts": ["scripts/test-network-guard.ts"],
      "packages/ui-server/tests/native-startup-releases.test.ts": [
        "scripts/native-proof/provider-index-turns.ts",
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-server/tests/operational-state-boot-admission.test.ts": [
        "scripts/captures/core-fixture.ts",
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-server/tests/operational-state-precedence.test.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-server/tests/operational-state-race.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/origin-trust.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/pi-strict-edit-host-apply.test.ts": [
        "scripts/captures/core-fixture.ts",
      ],
      "packages/ui-server/tests/private-state-exposure.test.ts": [
        "scripts/captures/core-fixture.ts",
      ],
      "packages/ui-server/tests/proc-stat-owner.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/reference-worktree-journal.test.ts": [
        "scripts/native-proof/reference-worktree-observation.ts",
      ],
      "packages/ui-server/tests/reference-worktrees.test.ts": [
        "scripts/native-proof/reference-worktree-release.ts",
      ],
      "packages/ui-server/tests/relay-billing.test.ts": ["scripts/captures/core-fixture.ts"],
      "packages/ui-server/tests/relay-session-binding.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/schedule-tools-app.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/secret-capture-app.test.ts": [
        "scripts/captures/core-fixture.ts",
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-server/tests/session-taint.test.ts": ["scripts/captures/core-fixture.ts"],
      "packages/ui-server/tests/sibling-evidence-approval-wait.test.ts": [
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-server/tests/stop-note.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/storage-events.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/storage-guidance.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/storage-maintenance-routes.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/storage-removal-routes.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/storage-routes.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/sync-launch-bound.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/sync-reservation.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/trust-settings.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/turn-runtime-overhead.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/turn-scope.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/untrusted-marks.test.ts": ["scripts/captures/core-fixture.ts"],
      "packages/ui-server/tests/write-worker.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/ws-apify.test.ts": ["scripts/captures/core-fixture.ts"],
      "packages/ui-server/tests/ws-compute.test.ts": ["scripts/captures/core-fixture.ts"],
      "packages/ui-server/tests/ws-github-details.test.ts": ["scripts/captures/core-fixture.ts"],
      "packages/ui-server/tests/ws-github.test.ts": [
        "scripts/captures/core-fixture.ts",
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-server/tests/ws-google-details.test.ts": ["scripts/captures/core-fixture.ts"],
      "packages/ui-server/tests/ws-google-note-rule.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/ws-google-write.test.ts": [
        "scripts/captures/core-fixture.ts",
        "scripts/test-deadlines.ts",
      ],
      "packages/ui-server/tests/ws-main-model.test.ts": ["scripts/captures/core-fixture.ts"],
      "packages/ui-server/tests/ws-pill-labels.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/ws-reference-worktrees.test.ts": [
        "scripts/captures/core-fixture.ts",
      ],
      "packages/ui-server/tests/ws-scope-caps.test.ts": ["scripts/captures/core-fixture.ts"],
      "packages/ui-server/tests/ws-session-recovery.test.ts": ["scripts/test-deadlines.ts"],
      "packages/ui-server/tests/ws-turn-budgets.test.ts": ["scripts/captures/core-fixture.ts"],
      "packages/ui-server/tests/ws-turn-journal.test.ts": [
        "scripts/captures/core-fixture.ts",
        "scripts/test-deadlines.ts",
      ],
    },
  },
  "ui-server -> tests": {
    direction: "shared",
    imports: {
      "packages/ui-server/tests/account-partition.test.ts": ["tests/helpers/temp.ts"],
      "packages/ui-server/tests/activity-account-audience.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/activity-pre-acceptance.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/activity-query-audience.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/apify-runs.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/app-http-drain-runtime.test.ts": [
        "tests/helpers/browser-launch.ts",
      ],
      "packages/ui-server/tests/app-native-stage-deletions.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/app-wiring.test.ts": ["tests/helpers/test-password.ts"],
      "packages/ui-server/tests/app-writer-cleanup.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/app-writes-offloop.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/approval-expiry-attribution.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/attachment-ownership.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/attachment-reads-delivery.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/attachment-routes.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/attachment-sweep.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/autonomous-turn.test.ts": [
        "tests/helpers/settled-cases.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/backend-boot.test.ts": ["tests/helpers/temp.ts"],
      "packages/ui-server/tests/boot-probe-deadline.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/brain-client.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/bridge-capabilities.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/bundled-claude.test.ts": ["tests/helpers/offline-claude-suite.ts"],
      "packages/ui-server/tests/causal-claude-runtime.test.ts": [
        "tests/helpers/offline-claude-suite.ts",
      ],
      "packages/ui-server/tests/chat-deletion.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/chat-lifecycle.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/chat-session-owner.test.ts": [
        "tests/helpers/settled-cases.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/classification.test.ts": [
        "tests/helpers/temp.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/claude-title-accounting.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/claude-usage-accounting.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/close-cancels-shared-runs.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/compute-host.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/context-size-observation.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/contextual-task-drain.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/core-queries.test.ts": ["tests/helpers/temp.ts"],
      "packages/ui-server/tests/credential-maintenance-exclusion.test.ts": [
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/degraded-backend.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/dialogue-account-ownership.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/dialogue-drain-deadline.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/dialogue-queue-adoption.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/dialogue-storage.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/drafts-send.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/egress-refusal-matrix.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/fake-brain-cli.test.ts": ["tests/helpers/temp.ts"],
      "packages/ui-server/tests/file-links.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/fixtures/inbox-dispatch-host.ts": ["tests/helpers/atomic-file.ts"],
      "packages/ui-server/tests/fixtures/inbox-runtime-worker.ts": [
        "tests/helpers/test-password.ts",
      ],
      "packages/ui-server/tests/fixtures/scope-tmpfs-probe.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/fixtures/storage-notify-process.ts": [
        "tests/helpers/atomic-file.ts",
      ],
      "packages/ui-server/tests/frontmatter-data-only.test.ts": [
        "tests/helpers/frontmatter-engine-sentinel.ts",
      ],
      "packages/ui-server/tests/gemini-conversation.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/github-network-card.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/google-availability-shutdown.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/google-chat-failure-text.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/google-credential.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/google-disconnect.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/google-gmail-writes.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/google-note-module-tools-runtime.test.ts": [
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/google-note-rule-native-claude.test.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-server/tests/google-proxy-mode.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/google-read-approvals.test.ts": [
        "tests/helpers/provider-history.ts",
      ],
      "packages/ui-server/tests/google-read-grants.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/google-retained-history.test.ts": [
        "tests/helpers/refusal-record-clock.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/google-settings.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/google-state.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/google-tools-host.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/google-training-recipient.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/google-training.test.ts": [
        "tests/helpers/refusal-record-clock.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/google-undo.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/google-write-purge.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/governance-events.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/governance-policy.test.ts": [
        "tests/helpers/frontmatter-engine-sentinel.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/governance-roadblocks.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/gpt-live-conversation.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/helpers/contextual-refusals.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/helpers/contextual-status.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/helpers/held-writer.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/helpers/host-processes.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/helpers/native-suite-timeout.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/helpers/pending-follow-ups.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/helpers/permission-backend.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/helpers/raw-websocket-peer.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/helpers/session-ownership-fixture.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/helpers/ws-google-fixture.ts": [
        "tests/helpers/test-password.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/host-capability-note.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/host-execution-boundary.test.ts": [
        "tests/helpers/host-fixture-dir.ts",
      ],
      "packages/ui-server/tests/host-fallback-folder-policy.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/host-fallback-gates.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/host-fallback-transition.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/host-unpinned-folder-plan.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/host-version-requirements.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/human-owner-writes.test.ts": ["tests/helpers/temp.ts"],
      "packages/ui-server/tests/hygiene-media-effects.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/hygiene-review.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/inbox-budget.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/inbox-intake-holds.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/inbox-resolve.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/inbox-row-shapes.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/inbox-runtime.test.ts": [
        "tests/helpers/local-network-fixture.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/inbox-snapshot.test.ts": [
        "tests/helpers/settled-cases.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/inbox-unwind.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/integrated-governed-turn.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/integration/inbox-dispatch-app.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/integration/inbox-dispatch-recovery.test.ts": [
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/integration/inbox-socket.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/integration/real-socket-answers.test.ts": [
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/integration/real-socket-bootstrap.test.ts": [
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/integration/real-socket-history.test.ts": [
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/integration/real-socket.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/journal-idle-maintenance.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/live-history-adapters.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/live-history-google.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/live-history-track.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/live-persona-adapters.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/live-persona-host.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/live-provider-selection.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/maintenance-startup-view.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/media-review-flow.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/native-journal-observer.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/network-approval-scopes.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/network-approval-stability.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/network-recipient-rule.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/network-turns.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/new-chat-first-reads.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/operational-state-layout.test.ts": [
        "tests/helpers/outer-sandbox.ts",
      ],
      "packages/ui-server/tests/output-speed.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/passkeys.test.ts": ["tests/helpers/temp.ts"],
      "packages/ui-server/tests/photo-set-send.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/pi-strict-edit-host-apply.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/policy-observation-pause.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/policy-proposal.test.ts": [
        "tests/helpers/frontmatter-engine-sentinel.ts",
      ],
      "packages/ui-server/tests/principals.test.ts": ["tests/helpers/temp.ts"],
      "packages/ui-server/tests/private-index-cache.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/push-drain.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/push.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/reference-grants.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/reference-source-managed.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/reference-writes-offloop.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/relay-billing.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/retry-proposal-offloop.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/run-session.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/runtime-boot.test.ts": [
        "tests/helpers/temp.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/safety-containment.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/safety-ledger.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/safety-native-delivery.test.ts": [
        "tests/helpers/offline-claude-suite.ts",
      ],
      "packages/ui-server/tests/safety-read-waits.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/safety-result-retention.test.ts": [
        "tests/helpers/offline-claude-suite.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/safety-tool-attribution.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/saved-transcription.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/schedule-admission.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/secret-capture.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/session-cookie.test.ts": ["tests/helpers/temp.ts"],
      "packages/ui-server/tests/session-routes-ownership.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/session-start-reliability.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/session-taint.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/sessions-epoch.test.ts": ["tests/helpers/temp.ts"],
      "packages/ui-server/tests/sqlite-cleanup-owner-deadline.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/state-room-warning.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/storage-collection.test.ts": [
        "tests/helpers/atomic-file.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/storage-maintenance.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/storage-notify.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/storage-removal-recovery.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/storage-shared-scan.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/subscription-login.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/subscription-status.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/sync-launch-bound.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/sync-reservation.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/turn-coordinator.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/turn-data-tree.test.ts": [
        "tests/helpers/settled-cases.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/turn-egress.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/turn-scope.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/unheld-worker-cleanup.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/untrusted-marks.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/web-pi-executor.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/web-pi-subscription.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/web-tools-broker.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/worker-shared-identity.test.ts": ["tests/helpers/outer-sandbox.ts"],
      "packages/ui-server/tests/ws-activity.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-allowlist-enforcement.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-apify.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-approval-channel.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-approval-persistence.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-ask-collision-matrix.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-ask-deferral.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-ask-receipts.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-ask-turn-timeout.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-ask-user-form.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-ask-user-list.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-ask-user-rank.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-authority-hold.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-backend-routing.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-chat-deletion.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-client-environment.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-compute.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-conversation.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-effort.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-follow-up-queue.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-follow-up-retry.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-follow-up-startup.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-github-details.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-google-calendar-drift.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-google-calendar-journal.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-google-calendar-reads.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-google-details.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-google-note-rule.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-google-write.test.ts": ["tests/helpers/test-password.ts"],
      "packages/ui-server/tests/ws-governance-binding.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-handoff-attachments.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-handoff.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-history-reused-ids.test.ts": [
        "tests/helpers/recorded-history.ts",
      ],
      "packages/ui-server/tests/ws-inbox-intake-hold.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-interactive-admission.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-live-policy-parity.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-local-exchange.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-main-model.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-message-source.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-observability.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-parallel-sessions.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-pill-labels.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-promoted-block-replay.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-queue-budget.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-read-attachment.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-reference-worktrees.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-retry-on-profile.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-retry-turn.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-revocation.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-runtime-status.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-scope-caps.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-session-frames-ownership.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-session-ownership.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-session-recovery.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-tool-permissions.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-tool-resolution.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-track-files.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-turn-audience.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-turn-budgets.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-turn-failure-replay.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-turn-id.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-turn-journal.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-turn-temp-promotion.test.ts": ["tests/helpers/until.ts"],
      "packages/ui-server/tests/ws-web-access.test.ts": [
        "tests/helpers/refusal-record-clock.ts",
        "tests/helpers/until.ts",
      ],
      "packages/ui-server/tests/ws-withheld-resolution-replay.test.ts": ["tests/helpers/until.ts"],
    },
  },
  "ui-server -> ui-backend-claude": {
    direction: "with",
    imports: {
      "packages/ui-server/tests/activity-google-chat.test.ts": [
        "packages/ui-backend-claude/src/stream-adapter.ts",
      ],
      "packages/ui-server/tests/backend-host-exec.test.ts": [
        "packages/ui-backend-claude/src/backend.ts",
        "packages/ui-backend-claude/tests/helpers/worker-host.ts",
      ],
      "packages/ui-server/tests/boot-probe-deadline.test.ts": [
        "packages/ui-backend-claude/src/runtime-probe.ts",
      ],
      "packages/ui-server/tests/brain-application-adapters.test.ts": [
        "packages/ui-backend-claude/src/backend.ts",
        "packages/ui-backend-claude/src/sdk-options.ts",
        "packages/ui-backend-claude/src/tool-policy.ts",
        "packages/ui-backend-claude/src/turn-lock.ts",
        "packages/ui-backend-claude/tests/helpers/run-tool-call.ts",
      ],
      "packages/ui-server/tests/cache-diagnostics.test.ts": [
        "packages/ui-backend-claude/src/stream-adapter.ts",
      ],
      "packages/ui-server/tests/causal-claude-runtime.test.ts": [
        "packages/ui-backend-claude/src/measured-runtime.ts",
        "packages/ui-backend-claude/src/permission-hooks.ts",
        "packages/ui-backend-claude/tests/helpers/native-model-reply.ts",
      ],
      "packages/ui-server/tests/claude-cancellation.test.ts": [
        "packages/ui-backend-claude/src/backend.ts",
        "packages/ui-backend-claude/tests/helpers/fixture-route-inputs.ts",
      ],
      "packages/ui-server/tests/claude-memory-journal.test.ts": [
        "packages/ui-backend-claude/src/worker-state.ts",
      ],
      "packages/ui-server/tests/claude-title-accounting.test.ts": [
        "packages/ui-backend-claude/src/stream-adapter.ts",
        "packages/ui-backend-claude/tests/helpers/usage-events.ts",
      ],
      "packages/ui-server/tests/claude-usage-accounting.test.ts": [
        "packages/ui-backend-claude/src/stream-adapter.ts",
        "packages/ui-backend-claude/tests/helpers/prototype-guard.ts",
        "packages/ui-backend-claude/tests/helpers/usage-events.ts",
      ],
      "packages/ui-server/tests/compute-backend-paths.test.ts": [
        "packages/ui-backend-claude/src/sdk-options.ts",
      ],
      "packages/ui-server/tests/credential-maintenance-exclusion.test.ts": [
        "packages/ui-backend-claude/src/host-oauth.ts",
      ],
      "packages/ui-server/tests/degraded-backend.test.ts": [
        "packages/ui-backend-claude/tests/helpers/worker-host.ts",
      ],
      "packages/ui-server/tests/fixtures/added-application-operation.ts": [
        "packages/ui-backend-claude/src/application-tool-names.ts",
        "packages/ui-backend-claude/src/index.ts",
        "packages/ui-backend-claude/src/permission-hooks.ts",
        "packages/ui-backend-claude/src/sdk-options.ts",
        "packages/ui-backend-claude/src/tool-availability.ts",
      ],
      "packages/ui-server/tests/follow-up-edit-admission.test.ts": [
        "packages/ui-backend-claude/src/permission-hooks.ts",
      ],
      "packages/ui-server/tests/google-credential.test.ts": [
        "packages/ui-backend-claude/src/worker-spawn.ts",
      ],
      "packages/ui-server/tests/google-note-rule-native-claude.test.ts": [
        "packages/ui-backend-claude/src/measured-runtime.ts",
      ],
      "packages/ui-server/tests/google-note-rule-promotion.test.ts": [
        "packages/ui-backend-claude/src/note-rule-reach.ts",
        "packages/ui-backend-claude/src/worker-spawn.ts",
      ],
      "packages/ui-server/tests/governance-policy-application.test.ts": [
        "packages/ui-backend-claude/src/backend.ts",
      ],
      "packages/ui-server/tests/governance-roadblock-report.test.ts": [
        "packages/ui-backend-claude/src/activity-tool.ts",
      ],
      "packages/ui-server/tests/governance-roadblocks.test.ts": [
        "packages/ui-backend-claude/src/stream-adapter.ts",
      ],
      "packages/ui-server/tests/helpers/google-note-native-claude-probe.ts": [
        "packages/ui-backend-claude/tests/helpers/native-model-reply.ts",
      ],
      "packages/ui-server/tests/helpers/google-note-native-host.ts": [
        "packages/ui-backend-claude/src/permission-hooks.ts",
      ],
      "packages/ui-server/tests/helpers/schedule-tool-callers.ts": [
        "packages/ui-backend-claude/src/ask-user-tool.ts",
      ],
      "packages/ui-server/tests/helpers/ws-google-fixture.ts": [
        "packages/ui-backend-claude/src/ask-user-tool.ts",
      ],
      "packages/ui-server/tests/host-publication-safety.test.ts": [
        "packages/ui-backend-claude/src/permission-hooks.ts",
      ],
      "packages/ui-server/tests/inbox-bridge-tools.test.ts": [
        "packages/ui-backend-claude/src/sdk-options.ts",
      ],
      "packages/ui-server/tests/ingestion-taint.test.ts": [
        "packages/ui-backend-claude/src/permission-hooks.ts",
        "packages/ui-backend-claude/src/stream-adapter.ts",
      ],
      "packages/ui-server/tests/live-safety-admission.test.ts": [
        "packages/ui-backend-claude/src/permission-hooks.ts",
        "packages/ui-backend-claude/src/tool-policy.ts",
      ],
      "packages/ui-server/tests/network-approval-stability.test.ts": [
        "packages/ui-backend-claude/src/permission-hooks.ts",
        "packages/ui-backend-claude/src/tool-policy.ts",
      ],
      "packages/ui-server/tests/provider-continuation-state.test.ts": [
        "packages/ui-backend-claude/src/backend.ts",
        "packages/ui-backend-claude/src/native-route-inputs.ts",
        "packages/ui-backend-claude/tests/helpers/usage-events.ts",
      ],
      "packages/ui-server/tests/provider-mask-bridge.test.ts": [
        "packages/ui-backend-claude/src/backend.ts",
        "packages/ui-backend-claude/src/sdk-options.ts",
        "packages/ui-backend-claude/src/tool-policy.ts",
      ],
      "packages/ui-server/tests/reference-read.test.ts": [
        "packages/ui-backend-claude/src/permission-hooks.ts",
      ],
      "packages/ui-server/tests/runtime-record.test.ts": [
        "packages/ui-backend-claude/tests/helpers/worker-host.ts",
      ],
      "packages/ui-server/tests/safety-ledger.test.ts": [
        "packages/ui-backend-claude/src/permission-hooks.ts",
      ],
      "packages/ui-server/tests/safety-native-delivery.test.ts": [
        "packages/ui-backend-claude/src/measured-runtime.ts",
        "packages/ui-backend-claude/src/permission-hooks.ts",
        "packages/ui-backend-claude/tests/helpers/native-model-reply.ts",
      ],
      "packages/ui-server/tests/safety-partial-write-non-delivery.test.ts": [
        "packages/ui-backend-claude/src/permission-hooks.ts",
      ],
      "packages/ui-server/tests/safety-recovery-journey.test.ts": [
        "packages/ui-backend-claude/src/permission-hooks.ts",
      ],
      "packages/ui-server/tests/safety-result-exits.test.ts": [
        "packages/ui-backend-claude/src/permission-hooks.ts",
        "packages/ui-backend-claude/src/stream-adapter.ts",
      ],
      "packages/ui-server/tests/safety-result-retention.test.ts": [
        "packages/ui-backend-claude/src/measured-runtime.ts",
        "packages/ui-backend-claude/src/permission-hooks.ts",
        "packages/ui-backend-claude/tests/helpers/native-model-reply.ts",
      ],
      "packages/ui-server/tests/safety-tool-attribution.test.ts": [
        "packages/ui-backend-claude/src/permission-hooks.ts",
      ],
      "packages/ui-server/tests/sibling-evidence-approval-wait.test.ts": [
        "packages/ui-backend-claude/src/permission-hooks.ts",
        "packages/ui-backend-claude/src/tool-policy.ts",
      ],
      "packages/ui-server/tests/subscription-status.test.ts": [
        "packages/ui-backend-claude/tests/helpers/worker-host.ts",
      ],
      "packages/ui-server/tests/turn-data-tree.test.ts": [
        "packages/ui-backend-claude/src/backend.ts",
      ],
      "packages/ui-server/tests/ws-google-calendar-journal.test.ts": [
        "packages/ui-backend-claude/src/ask-user-tool.ts",
      ],
      "packages/ui-server/tests/ws-handoff.test.ts": [
        "packages/ui-backend-claude/src/backend.ts",
        "packages/ui-backend-claude/tests/helpers/usage-events.ts",
        "packages/ui-backend-claude/tests/helpers/worker-host.ts",
      ],
      "packages/ui-server/tests/ws-legacy-budget-replay.test.ts": [
        "packages/ui-backend-claude/src/history.ts",
      ],
      "packages/ui-server/tests/ws-live-policy-parity.test.ts": [
        "packages/ui-backend-claude/src/backend.ts",
      ],
      "packages/ui-server/tests/ws-main-model.test.ts": [
        "packages/ui-backend-claude/src/stream-adapter.ts",
      ],
      "packages/ui-server/tests/ws-scope-caps.test.ts": [
        "packages/ui-backend-claude/src/backend.ts",
        "packages/ui-backend-claude/tests/helpers/fixture-route-inputs.ts",
      ],
      "packages/ui-server/tests/ws-turn-budgets.test.ts": [
        "packages/ui-backend-claude/src/stream-adapter.ts",
      ],
      "packages/ui-server/tests/ws-turn-failure-replay.test.ts": [
        "packages/ui-backend-claude/src/history.ts",
      ],
      "packages/ui-server/tests/ws-turn-journal.test.ts": [
        "packages/ui-backend-claude/src/backend.ts",
      ],
      "packages/ui-server/tests/ws-web-access.test.ts": [
        "packages/ui-backend-claude/src/host-refusal.ts",
      ],
    },
  },
  "ui-server -> ui-backend-pi": {
    direction: "with",
    imports: {
      "packages/ui-server/tests/activity-google-chat.test.ts": [
        "packages/ui-backend-pi/src/event-adapter.ts",
        "packages/ui-backend-pi/src/turn-failure.ts",
      ],
      "packages/ui-server/tests/apify-pi-worker.test.ts": ["packages/ui-backend-pi/src/backend.ts"],
      "packages/ui-server/tests/backend-host-exec.test.ts": [
        "packages/ui-backend-pi/tests/helpers/scripted-worker.ts",
      ],
      "packages/ui-server/tests/brain-application-adapters.test.ts": [
        "packages/ui-backend-pi/src/backend.ts",
        "packages/ui-backend-pi/src/brain-access.ts",
        "packages/ui-backend-pi/src/permission-gate.ts",
        "packages/ui-backend-pi/src/tools.ts",
        "packages/ui-backend-pi/src/turn-context.ts",
      ],
      "packages/ui-server/tests/claude-shared-host-probe.test.ts": [
        "packages/ui-backend-pi/src/worker-launch.ts",
      ],
      "packages/ui-server/tests/compute-backend-paths.test.ts": [
        "packages/ui-backend-pi/src/backend.ts",
        "packages/ui-backend-pi/src/worker-protocol.ts",
      ],
      "packages/ui-server/tests/fixtures/added-application-operation.ts": [
        "packages/ui-backend-pi/src/index.ts",
      ],
      "packages/ui-server/tests/fixtures/apify-pi-worker.ts": [
        "packages/ui-backend-pi/src/worker-protocol.ts",
      ],
      "packages/ui-server/tests/fixtures/web-pi-worker.ts": [
        "packages/ui-backend-pi/src/worker-protocol.ts",
      ],
      "packages/ui-server/tests/google-credential.test.ts": [
        "packages/ui-backend-pi/src/worker-session.ts",
      ],
      "packages/ui-server/tests/governance-policy-application.test.ts": [
        "packages/ui-backend-pi/src/backend.ts",
      ],
      "packages/ui-server/tests/governance-roadblock-report.test.ts": [
        "packages/ui-backend-pi/src/bridge-tools.ts",
        "packages/ui-backend-pi/src/turn-context.ts",
      ],
      "packages/ui-server/tests/governance-roadblocks.test.ts": [
        "packages/ui-backend-pi/src/brain-access.ts",
        "packages/ui-backend-pi/src/event-adapter.ts",
        "packages/ui-backend-pi/src/tools.ts",
        "packages/ui-backend-pi/src/turn-context.ts",
      ],
      "packages/ui-server/tests/helpers/schedule-tool-callers.ts": [
        "packages/ui-backend-pi/src/bridge-tools.ts",
      ],
      "packages/ui-server/tests/helpers/ws-google-fixture.ts": [
        "packages/ui-backend-pi/src/bridge-tools.ts",
        "packages/ui-backend-pi/src/turn-context.ts",
      ],
      "packages/ui-server/tests/host-publication-safety.test.ts": [
        "packages/ui-backend-pi/src/turn-context.ts",
        "packages/ui-backend-pi/tests/helpers/permission-rpc.ts",
      ],
      "packages/ui-server/tests/inbox-bridge-tools.test.ts": [
        "packages/ui-backend-pi/src/backend.ts",
        "packages/ui-backend-pi/tests/helpers.ts",
        "packages/ui-backend-pi/tests/helpers/scripted-worker.ts",
      ],
      "packages/ui-server/tests/ingestion-taint-schema.test.ts": [
        "packages/ui-backend-pi/src/worker-protocol.ts",
      ],
      "packages/ui-server/tests/live-safety-admission.test.ts": [
        "packages/ui-backend-pi/src/brain-access.ts",
        "packages/ui-backend-pi/src/file-tools.ts",
        "packages/ui-backend-pi/src/permission-gate.ts",
        "packages/ui-backend-pi/src/tool-kit.ts",
        "packages/ui-backend-pi/src/turn-context.ts",
        "packages/ui-backend-pi/src/worker-rpc.ts",
        "packages/ui-backend-pi/tests/helpers/permission-rpc.ts",
      ],
      "packages/ui-server/tests/pi-strict-edit-host-apply.test.ts": [
        "packages/ui-backend-pi/src/backend.ts",
      ],
      "packages/ui-server/tests/protected-host-writers.test.ts": [
        "packages/ui-backend-pi/src/backend.ts",
      ],
      "packages/ui-server/tests/provider-continuation-state.test.ts": [
        "packages/ui-backend-pi/src/backend.ts",
        "packages/ui-backend-pi/src/session-storage.ts",
        "packages/ui-backend-pi/src/worker-protocol.ts",
      ],
      "packages/ui-server/tests/provider-mask-bridge.test.ts": [
        "packages/ui-backend-pi/src/backend.ts",
        "packages/ui-backend-pi/src/brain-access.ts",
        "packages/ui-backend-pi/src/bridge-tools.ts",
        "packages/ui-backend-pi/src/tools.ts",
        "packages/ui-backend-pi/src/turn-context.ts",
      ],
      "packages/ui-server/tests/reference-read.test.ts": [
        "packages/ui-backend-pi/src/tool-safety.ts",
        "packages/ui-backend-pi/src/worker-protocol.ts",
        "packages/ui-backend-pi/src/worker-reader.ts",
        "packages/ui-backend-pi/src/worker-rpc.ts",
      ],
      "packages/ui-server/tests/safety-partial-write-non-delivery.test.ts": [
        "packages/ui-backend-pi/src/turn-context.ts",
        "packages/ui-backend-pi/src/worker-rpc.ts",
        "packages/ui-backend-pi/tests/helpers/permission-rpc.ts",
      ],
      "packages/ui-server/tests/safety-pi-acquisition.test.ts": [
        "packages/ui-backend-pi/src/backend-options.ts",
        "packages/ui-backend-pi/src/session-pool.ts",
        "packages/ui-backend-pi/src/turn-context.ts",
        "packages/ui-backend-pi/src/turn-runner.ts",
      ],
      "packages/ui-server/tests/safety-pi-delivery.test.ts": [
        "packages/ui-backend-pi/src/brain-access.ts",
        "packages/ui-backend-pi/src/native-session-runtime.ts",
        "packages/ui-backend-pi/src/session-pool.ts",
        "packages/ui-backend-pi/src/tools.ts",
        "packages/ui-backend-pi/src/turn-context.ts",
        "packages/ui-backend-pi/src/turn-runner.ts",
        "packages/ui-backend-pi/src/worker-rpc.ts",
      ],
      "packages/ui-server/tests/safety-recovery-journey.test.ts": [
        "packages/ui-backend-pi/src/brain-access.ts",
        "packages/ui-backend-pi/src/file-tools.ts",
        "packages/ui-backend-pi/src/tool-kit.ts",
        "packages/ui-backend-pi/src/tools.ts",
        "packages/ui-backend-pi/src/turn-context.ts",
        "packages/ui-backend-pi/tests/helpers/command-effect-probe.ts",
        "packages/ui-backend-pi/tests/helpers/permission-rpc.ts",
      ],
      "packages/ui-server/tests/safety-result-exits.test.ts": [
        "packages/ui-backend-pi/src/brain-access.ts",
        "packages/ui-backend-pi/src/tool-safety.ts",
        "packages/ui-backend-pi/src/tools.ts",
        "packages/ui-backend-pi/src/turn-context.ts",
        "packages/ui-backend-pi/src/worker-protocol.ts",
        "packages/ui-backend-pi/src/worker-rpc.ts",
        "packages/ui-backend-pi/tests/helpers/permission-rpc.ts",
      ],
      "packages/ui-server/tests/sibling-evidence-approval-wait.test.ts": [
        "packages/ui-backend-pi/src/brain-access.ts",
        "packages/ui-backend-pi/src/file-tools.ts",
        "packages/ui-backend-pi/src/tool-kit.ts",
        "packages/ui-backend-pi/src/turn-context.ts",
        "packages/ui-backend-pi/src/worker-rpc.ts",
        "packages/ui-backend-pi/tests/helpers/permission-rpc.ts",
      ],
      "packages/ui-server/tests/web-pi-delivery.test.ts": [
        "packages/ui-backend-pi/src/bridge-tools.ts",
        "packages/ui-backend-pi/src/native-session-runtime.ts",
        "packages/ui-backend-pi/src/turn-context.ts",
      ],
      "packages/ui-server/tests/web-pi-executor.test.ts": [
        "packages/ui-backend-pi/src/backend.ts",
        "packages/ui-backend-pi/src/internal.ts",
        "packages/ui-backend-pi/src/web-search-settings.ts",
      ],
      "packages/ui-server/tests/web-pi-subscription.test.ts": [
        "packages/ui-backend-pi/src/host-inference.ts",
        "packages/ui-backend-pi/src/internal.ts",
        "packages/ui-backend-pi/src/web-search-settings.ts",
        "packages/ui-backend-pi/src/worker-launch.ts",
      ],
      "packages/ui-server/tests/web-pi-worker.test.ts": ["packages/ui-backend-pi/src/backend.ts"],
      "packages/ui-server/tests/web-tools-broker.test.ts": [
        "packages/ui-backend-pi/src/web-search.ts",
      ],
      "packages/ui-server/tests/ws-brain-application.test.ts": [
        "packages/ui-backend-pi/src/brain-access.ts",
      ],
      "packages/ui-server/tests/ws-google-calendar-journal.test.ts": [
        "packages/ui-backend-pi/src/bridge-tools.ts",
        "packages/ui-backend-pi/src/turn-context.ts",
      ],
      "packages/ui-server/tests/ws-handoff.test.ts": [
        "packages/ui-backend-pi/src/backend.ts",
        "packages/ui-backend-pi/tests/helpers/scripted-worker.ts",
      ],
      "packages/ui-server/tests/ws-legacy-budget-replay.test.ts": [
        "packages/ui-backend-pi/src/history.ts",
      ],
      "packages/ui-server/tests/ws-live-policy-parity.test.ts": [
        "packages/ui-backend-pi/src/backend.ts",
      ],
      "packages/ui-server/tests/ws-scope-caps.test.ts": ["packages/ui-backend-pi/src/backend.ts"],
      "packages/ui-server/tests/ws-turn-budgets.test.ts": [
        "packages/ui-backend-pi/src/backend-options.ts",
        "packages/ui-backend-pi/src/session-pool.ts",
        "packages/ui-backend-pi/src/turn-context.ts",
        "packages/ui-backend-pi/src/turn-runner.ts",
      ],
      "packages/ui-server/tests/ws-turn-failure-replay.test.ts": [
        "packages/ui-backend-pi/src/history.ts",
      ],
    },
  },
  "ui-server -> ui-react": {
    direction: "unrelated",
    imports: {
      "packages/ui-server/tests/activity-damaged-readers.test.ts": [
        "packages/ui-react/src/stores/activity-state.ts",
      ],
      "packages/ui-server/tests/activity-snapshot-consistency.test.ts": [
        "packages/ui-react/src/stores/activity-state.ts",
      ],
      "packages/ui-server/tests/activity-stats.test.ts": [
        "packages/ui-react/src/lib/stats/compose-stats.ts",
      ],
      "packages/ui-server/tests/module-settings-http.test.ts": [
        "packages/ui-react/src/components/settings/module-settings-fields.tsx",
        "packages/ui-react/src/components/settings/module-settings-state.ts",
      ],
      "packages/ui-server/tests/safety-containment.test.ts": [
        "packages/ui-react/src/lib/turn-failure.ts",
      ],
      "packages/ui-server/tests/safety-history-loss.test.ts": [
        "packages/ui-react/src/stores/safety-state.ts",
      ],
      "packages/ui-server/tests/safety-history-review.test.ts": [
        "packages/ui-react/src/lib/safety-client.ts",
        "packages/ui-react/src/root.ts",
        "packages/ui-react/src/stores/safety-state.ts",
      ],
      "packages/ui-server/tests/safety-history.test.ts": [
        "packages/ui-react/src/stores/safety-state.ts",
      ],
      "packages/ui-server/tests/safety-recovery-journey.test.ts": [
        "packages/ui-react/src/stores/safety-state.ts",
      ],
      "packages/ui-server/tests/ws-conversation.test.ts": ["packages/ui-react/src/root.ts"],
    },
  },
  "ui-server -> ui-sdk": {
    direction: "with",
    imports: {
      "packages/ui-server/tests/boot-probe-deadline.test.ts": [
        "packages/ui-sdk/src/server/version-probe.ts",
      ],
      "packages/ui-server/tests/brain-client.test.ts": [
        "packages/ui-sdk/tests/helpers/registered-version-deadline.ts",
      ],
      "packages/ui-server/tests/classification.test.ts": [
        "packages/ui-sdk/src/classification/catalogue.ts",
      ],
      "packages/ui-server/tests/host-version-requirements.test.ts": [
        "packages/ui-sdk/tests/helpers/registered-version-deadline.ts",
      ],
      "packages/ui-server/tests/maintenance-cron-publication.test.ts": [
        "packages/ui-sdk/src/schemas.ts",
      ],
      "packages/ui-server/tests/maintenance-launch-release.test.ts": [
        "packages/ui-sdk/tests/helpers/work-pool.ts",
      ],
      "packages/ui-server/tests/maintenance-wire-compatibility.test.ts": [
        "packages/ui-sdk/src/schemas.ts",
      ],
      "packages/ui-server/tests/private-index-cache.test.ts": [
        "packages/ui-sdk/src/server/keyed-lock.ts",
      ],
      "packages/ui-server/tests/private-index-stdio-release.test.ts": [
        "packages/ui-sdk/tests/helpers/work-pool.ts",
      ],
      "packages/ui-server/tests/relay-session-binding.test.ts": [
        "packages/ui-sdk/src/server/admission-safety.ts",
      ],
      "packages/ui-server/tests/safety-history-review.test.ts": ["packages/ui-sdk/src/safety.ts"],
    },
  },
};
