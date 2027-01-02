# Live setup for the two fresh #838 comparisons

The default diagnostics and tests are keyless. Only use `--live` after the
label corrections, frozen inputs and thresholds are recorded on both
issues. Use the same protected `EVAL_SCRATCH` outside the checkout for the
two serialized runs. Keep transcripts, usage and caches private. Start
from the [#845 product-only setup](845-opportunity-lifecycle/README.md)
with the pinned shipped CLI and dependencies copied outside the checkout,
no links back, and a `bin/brain` shim accepting only config check, the
jobs config query and jobs pipeline. Allow plain and JSON config check.
Run with Bun and the authenticated Claude CLI on PATH. The measured copy
has only fictional files and the pinned skills. Use a runner with no
automatic purchases, account changes or provider substitutions.

Use protected environment-held Jev access and an existing subscription
login for Claude. API keys and tokens are omitted from the Claude process.
Set positive conservative upper bounds in USD for one CLI invocation
(`EVAL_CLAUDE_MAX_USD`) and one physical Jev attempt
(`EVAL_JEV_MAX_USD`) based on current terms. The CLI also receives its
budget flag. The shared `usage.jsonl` records each reservation before
dispatch, including retries. Each line contains numeric `issue`, string
`model` and nonnegative `usd`. Carry forward known additional charges
including reviews and other covered runs. Preserve unknown historical
amounts separately as unknown. The maintainer directed the runs to assume
sufficient remaining allowance on 2026-12-29. No reset or increase.
Stop before a known or projected overrun of $15 per issue or $150 combined.
Reservations are conservative estimates and cannot establish billed amounts.

Each saved observation binds the input hash. Resume from the same directory
only after inspecting failures. Keep all attempts and charges, including an
interrupted pair. Never replace invalid answers with successful retries.
Verify tool use, isolation, denials, exact models and billing against the
external transcripts before accepting results. Keep only screened aggregate
evidence and the compact comparison in the project.
