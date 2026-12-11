---
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-server": patch
---

A directory in the server's own group that has an access ACL is now judged by the ACL's own entry for that group, not by the mode's group bits, which show the ACL's mask. Before, a directory with `group::---` and a named user's `--x` read as one the server's shared group may search. The launcher's mask cover, its search for a directory that keeps the separate worker identity out, and the Google home's check all read it this way now. Once such an ACL opens a directory that kept a running worker's view from the Google home, the check refuses `home_barrier_lapsed` until that worker ends and then passes by itself, where the mask widened to that directory is not safe to lay. Before, it refused `home_moved` until a restart. A launch for a worker identity the ACL does not name now finds that directory a barrier, as the kernel does. An ACL that cannot be read leaves the mode bits' answer, as before.
