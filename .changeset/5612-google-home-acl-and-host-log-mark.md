---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-host-runtime": patch
---

The Google home's check no longer refuses a home behind a directory whose mode bits close it to the separate worker identity while an access ACL may let that identity search it (one that grants search, or one that cannot be read), where the kernel enforces that ACL: the root bind of a worker view lays the home's own mask there, and the check passes on it. Where that directory lies on a filesystem the server cannot verify enforces its ACL, the check refuses with the new reason `home_unverified_acl` instead of `home_unverified_barrier`, which said the identity could not search that directory. `GET /api/status` and Google tool errors report it.

A Google data mark that cannot be read when the host log decides whether to keep a failure's text outside a turn's recorder, on a session resume or on a follow-up the backend refused once its turn ended, is now kept as the `google_mark_unreadable` governance event with the new `read` value `host_log`, once per chat, where the owner reads the other unreadable-mark causes. Before, only a host-log WARN recorded it.
