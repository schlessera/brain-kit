/**
 * The Claude Code runtime the permission design was last measured against.
 *
 * Several comments, tests and records in this package describe what the
 * runtime does before `canUseTool` is reached — which hooks, rules and
 * built-in checks admit a tool call, and which answer beats them. Those are
 * properties of an installed CLI, not of this code, and no keyless test can
 * observe them in the chat flow. They were measured, and this is what they
 * were measured against; each of them cites this constant by name rather than
 * repeating the numbers.
 *
 * `scripts/measure/measure-claude-runtime.ts` re-measures every one of them. When the
 * SDK moves, `tests/measured-runtime.test.ts` fails until somebody runs it
 * and updates this constant in the same PR that carries its output
 * (docs/decisions/claude-code-runtime.md, "Re-checking a measured behaviour
 * when the version moves").
 *
 * One behaviour is pinned by a test rather than by that script: how parallel
 * denies merge (#6055). When several PreToolUse hooks of one call deny, the
 * model is told the reason of the deny the runtime received LAST, whatever
 * the registration order. The Gmail note rule's refusal reaches the model in
 * its own words only because `createPermissionWiring` (`permission-hooks.ts`)
 * gives a later stale-admission deny of the same admission the first deny's
 * reason. `packages/ui-server/tests/google-note-rule-native-claude.test.ts`
 * runs that wiring under the installed runtime against a loopback model and
 * asserts that each refused write reads the rule's words, never the
 * stale-admission text. A runtime upgrade is caught there: the test also
 * asserts that the runtime it ran is the release named here, so it fails
 * until the merge is checked again and this constant moves.
 */
export const MEASURED_RUNTIME = Object.freeze({
  /** The Claude Code release, as its `init` message reports it. */
  claudeCode: "2.1.293",
  /** `@anthropic-ai/claude-agent-sdk`, which bundles that release. */
  agentSdk: "0.3.293",
  /** When `scripts/measure/measure-claude-runtime.ts` last passed against this pair. */
  measuredOn: "2026-10-08",
});
