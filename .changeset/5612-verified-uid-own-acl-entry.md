---
"@schlessera/brain-host-runtime": patch
---

Where a probe verified the separate worker identity's uid, the launcher now judges a server-owned directory by that uid's own entry in the directory's access ACL first, where the ACL names it, before the owning group's entry or others. A maintenance or governed launch whose brain lies under a directory with `user:<worker>:--x`, `group::---` and `mask::--x` lays a mask below it exactly, whether the launch runs as that identity or as the server, instead of widening the mask over the brain and refusing. A directory whose ACL denies that uid search is a mask cover whatever its owning group's entry grants, and a barrier for a launch that runs as that identity. Without a verified uid, and for the Google home's check, a directory is judged by the server's shared group alone, as before.
