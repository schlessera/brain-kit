# A checkout receipt reads the checkout's own ignore rules, not `core.excludesFile`

**2026-12-29, [#4363](https://github.com/schlessera/brain-kit/issues/4363).** Adds to the
[checkout change receipts](../integration-contract/http.md#checkout-change-receipts-4297) of #4297.

## Decision

1. A receipt honours `.gitignore` files and `.git/info/exclude`. It never reads the file a checkout's
   `core.excludesFile` names, so a file ignored only there is an untracked addition.
2. A file in the checkout's index is tracked, whatever an ignore rule says about its path.
3. A restore refuses with a conflict when a path it would write or remove holds content the receipt did not record,
   also when ignore rules hide that content. The conflict shows it.

## Why

- **The setting names any path on the host.** The checkout's configuration is written by the worker the receipt is
  about. Reading a file it names, inside the maintenance worker, would let a checkout choose what the host opens and
  what the receipt leaves out. No source configuration is installed for the same reason.
- **The two honoured files travel with the checkout.** A change to a `.gitignore` is itself in the receipt
  (`ignore_changed`). A change to a global excludes file would silently hide edits.
- **The cost is noise, not loss.** Editor and system files a person ignores globally appear as additions. A restore
  removes only what the receipt recorded byte for byte, and those bytes stay in its evidence pack.

A person who wants such files left out of receipts adds the pattern to `.git/info/exclude`.

## Rejected

- _Copying the excludes file at admission._ It has the same open path, and the copy can go stale during the turn.
- _Leaving such additions out of a restore._ Without reading the file, the program cannot tell them from the
  turn's own new files.
