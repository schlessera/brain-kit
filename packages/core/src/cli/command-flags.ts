/**
 * The flags each core command reads (#4834). The older vocabulary is still
 * shared across commands pending #4832. Google also passes its declared values
 * to `parseArgs` so Calendar flags stay local to that command (#4223).
 * `packages/core/tests/cli-flags.test.ts` checks
 * each declaration against that vocabulary, the command's source, its help
 * block, the documented invocations and the first-party hosts that build a
 * core command's arguments.
 */
export interface CommandFlags {
  /** Flags that never take a value. */
  readonly boolean: readonly string[];
  /** Flags that take a value. */
  readonly value: readonly string[];
}

/** Read by the bin entry for every command before dispatch (output mode, help); no command declares them again. */
export const GLOBAL_FLAGS: CommandFlags = { boolean: ["help", "human", "json"], value: [] };
