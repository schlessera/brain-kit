# New Claude sessions list compact `show_block`, `ask_user_form` and `ask_user_list` schemas

Ruling of 2026-12-18 on #6504, the D4 follow-up of the first-request spike on
#5697. It applies the [provider-history rule](provider-history.md#the-rule) the
way [hosted-runtime-surface.md](hosted-runtime-surface.md) does: a new session
fixes what it lists before its first provider request, and a resumed session
keeps what it recorded. The bridge stays `alwaysLoad` (D44); this shrinks the
three largest schemas, it does not defer them.

## What was measured

`packages/ui-backend-claude/tests/first-request-surface.test.ts` (CLI 2.1.293,
Agent SDK 0.3.293) captures a template brain's new hosted chat keylessly. Each
tool's bytes are its entry in the request's `tools` array:

| Tool            | Before |  After | Proposed budget |
| --------------- | -----: | -----: | --------------: |
| `show_block`    | 15,483 | 12,695 |          13,000 |
| `ask_user_form` |  6,177 |  4,239 |           4,500 |
| `ask_user_list` |  2,660 |  1,833 |           2,000 |
| The three       | 24,320 | 18,767 |          19,000 |

The whole first request went from 166,574 to 161,021 bytes. The budgets are
the test's limits (`COMPACT_BUDGETS`); a later change that grows a tool past
one fails it.

**The runtime cuts an MCP tool description at 2,048 characters** and appends
`… [truncated]`. `SHOW_BLOCK_DESCRIPTION` is 4,991 characters, so every Claude
session so far was sent its first 2,048: the general rules, `files`, `graph`,
`comparison`, `stats` and half of `trend`. The rules for `table`, `bars`,
`receipt`, `steps`, `timeline`, `schedule`, `quote`, `contact`, `map`, `track`,
`link`, `tracker` and `suggestions`, and the line about a rejected call, never
reached the model.

## Ruling

**Where the bytes go.** The three tools keep every field, type, bound, required
field and closed object; each compact schema accepts exactly what the original
accepts (`tests/show-block-schema-forms.test.ts`,
`packages/ui-sdk/tests/compact-bridge-schemas.test.ts`).

- `show_block` (`COMPACT_SHOW_BLOCK_SCHEMA_FORM`,
  `packages/ui-sdk/src/tool-contracts/block-schemas.ts`): the field
  descriptions go. Each kind's rules ride on its own variant in one short
  paragraph (`KIND_RULES`), and the tool description keeps only what applies
  to every kind, in 1,037 characters. `tone`, `valueTone` and `icon` are
  shared as optional definitions, so each of their sixteen sites is a bare
  `$ref` instead of an `allOf` wrapper.
- `ask_user_form`: `showIf`, an option and an item are each written once under
  `definitions`. The two field descriptions move into the tool description.
- `ask_user_list`: the field descriptions go; the tool description, rewritten
  shorter, states what they said.

**Which sessions list them.** `retainSessionRequestShape`
(`packages/ui-backend-claude/src/session-request-shape.ts`) records
`bridgeSchemas: "compact"` with the selection of every interactive session it
creates, and its digest covers the field. A turn lists the compact schemas only
when its session's retained shape has the field. A session without it (created
before, or a legacy snapshot) and an autonomous run, which retains no shape,
list the original bytes: `SHOW_BLOCK_DESCRIPTION`, `SHOW_BLOCK_INPUT_SCHEMA`
and the form and list counterparts are unchanged, and the surface test pins
their bytes by SHA-256.

**Pi is unchanged.** The Pi backend lists the original constants. Their source
is shared with the compact forms: the `files`, `track`, `link` and `tracker`
variants and map places are now built by functions, and `ask_user_form`'s node
union by `formNodes`, but each original builds byte for byte as before.
`packages/ui-backend-pi/tests/bridge-tool-bytes.test.ts` pins the three tools
as Pi registers them, measured before this change, so its provider history is
untouched. Moving Pi to the compact forms needs its own per-session retention
first (#6524).

## Rejected

- **Edit the original constants.** A resumed session would be sent changed tool
  bytes, which the provider's cache prices as a new prefix.
- **Shorten only the `show_block` description.** It is already cut at the
  runtime's limit; a shorter one alone saves 1,000 bytes and still drops rules.
- **Write the schemas as raw JSON instead of through Zod.** Most of
  `show_block`'s remaining 8,775 bytes of structure is what its eighteen
  variants accept; hand-written JSON would duplicate the validator the handler
  runs.
- **Drop a block kind or a form node type.** Out of scope for #6504.
