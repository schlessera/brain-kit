---
"@schlessera/brain-ui-server": patch
---

A raw file transfer over 10 MiB now reads the file from the one descriptor its headers were measured on. A file replaced by rename while it is sent arrives whole, as the version that was opened. A file changed in place ends the transfer with an error instead of arriving mixed, short or with a status and `Content-Range` its body does not match. Ordinary files over 10 MiB are now sent chunked, without `Content-Length`, as agent-writable files already were.
