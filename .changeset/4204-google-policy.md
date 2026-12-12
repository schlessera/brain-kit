---
"@schlessera/brain-common": minor
"@schlessera/brain": minor
---

The governance policy accepts a top-level `google` block (#4204), the settings the Google host tools decide with: `enabled`, the connected `account`'s address, `services`, a mode per effect class (`read: deny | allow`, `reversible: deny | ask | allow`, `irreversible: deny | ask`), per-operation overrides, `gmail.send_to`, `gmail.max_recipients`, `gmail.hidden_labels`, `standalone.reversible` and `limits` (`items_per_call` up to 25, `reversible_per_turn`). Absent, or without `enabled: true`, Google is disabled. The block is strict: `irreversible: allow`, `allow` on an irreversible operation, `ask` on a read, a malformed `send_to` entry, a label name in `hidden_labels` and any unknown key, `calendar` included, make the policy invalid.

`google.account` names the connected account by one plain address, because the account's identity comes from its token. `auto`, an alias, `self`, `*@domain`, a display name, a list or an unparseable value there makes the policy invalid, and `brain policy check` reports it at `google.account`. `brain policy check --json` reports the resolved block as `effective.google` and each error with its path, such as `google.modes.irreversible`.

The internal `@schlessera/brain-common/internal/google-operations` entry adds the block's schema and defaults, `isGoogleAccountAddress` and `decideGoogleCall`, the pure decision function every front door uses. It refuses, admits without a card (by policy, a remembered approval while untainted, or a session allowance while tainted) or asks with a card offering the standing choice the plan allows, in the order of the plan's decision procedure, and counts every missing host fact against the call. The Gmail host tools (#4207) and `brain google` decide with it, and `brain policy check` validates and reports it with the rest of the policy.
