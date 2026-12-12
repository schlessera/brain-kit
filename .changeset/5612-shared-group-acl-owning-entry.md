---
"@schlessera/brain-host-runtime": patch
---

Under a separate worker identity, the launcher judges a directory in the server's own group that has an access ACL by the ACL's own entry for that group, not by the mode's group bits, which show the ACL's mask, when it decides how far a maintenance worker's mask must reach (#5612). Before, a directory with `group::---` and a named user's `--x` read as one the server's shared group may search, so the mask was not widened past it. An ACL that cannot be read leaves the mode bits' answer, as before.
