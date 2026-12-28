# A worker update waits for every open app tab

The [2026-10-22 ruling](https://github.com/schlessera/brain-kit/issues/2569)
extends the [offline reload holds](design-kit/offline-continuity.md).
Workbox drops old precache entries when a new worker activates. Delaying
only the reload can leave a tab editing a draft without the code to open
another view. Keeping one previous build would put a limit on the protection
while a user can leave a tab open through several deployments.

The waiting worker therefore needs affirmative readiness from **every**
open app tab. One idle tab cannot decide for the others. A busy, suspended
or silent tab can delay an update indefinitely. Closing it lets the remaining
tabs try again. The same holds still guard the reload on controller change,
and [D31](design-kit/foundations.md) still requires a loud failure for an
incompatible client.

Custom scopes must supply message handling and window enumeration. An
optional fallback to immediate activation would abandon precisely the tabs
that cannot confirm readiness. This is an approved break under the
[pre-1.0 minor rule](contract-versioning.md).
