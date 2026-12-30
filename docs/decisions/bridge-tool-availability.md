# One rule for which bridge tools a turn can run

**Applies [the toolkit rule](backend-authoring-toolkit.md)** (maintainer,
2026-10-09, [decision 3 on #1345](https://github.com/schlessera/brain-kit/issues/1345#issuecomment-6087261046)),
implemented in #2490. It adds names to the toolkit's inventory and changes no
refusal.

## The decision

`bridgeToolAvailabilityRefusal(turn, sharedToolName)` on
`@schlessera/brain-ui-sdk/server` decides whether a bridge tool can run in the
current turn, `@experimental` until 1.0. Every backend asks it before a
remembered grant or an approval card. In order, it refuses:

1. a tool of a deployment capability the session did not keep;
2. a visual or interactive tool on a voice turn, or on one with nothing that
   can answer a card ([the voice rule](voice-permission.md));
3. a tool whose bridge method the host did not supply.

It leaves an autonomous turn alone: that turn has its own envelope. The lists
behind it are public too: `VISUAL_BRIDGE_TOOLS`, `INTERACTIVE_BRIDGE_TOOLS` and
`BRIDGE_TOOL_HANDLERS`, with `bridgeToolOutsideCapabilities` for the roster.

## Why

Each backend had its own copy of the lists and the checks. A tool added to one
copy alone would run on a voice turn under the other backend, which is the
failure this check exists to prevent. A third backend would have needed a third
copy.

## What stays with a backend

A backend passes its own tools in `handlers`, so they meet the same check with
the same wording:

- **Claude: the application tools** (`brain_add`, `brain_update`,
  `brain_archive`, `write_file`, `edit_file`, `apply_staged_changes`). Under
  Claude those names are always the host's application route. Pi's `write_file`
  and `edit_file` are also its native writes on a governed turn, which need no
  application route, and pi refuses a routed application without one where it
  dispatches it (`packages/ui-backend-pi/src/worker-rpc.ts`). A shared entry
  would refuse pi's native writes.
- **Pi: the host web tools.** Claude uses its provider's.

Claude's rule for its native file writers also stays in Claude, before the
shared call.
