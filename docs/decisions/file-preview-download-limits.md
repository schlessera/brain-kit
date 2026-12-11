# File previews have a size limit and raw transfers stream

Decided 2026-12-10 in [#5855](https://github.com/schlessera/brain-kit/issues/5855)
and [#5856](https://github.com/schlessera/brain-kit/issues/5856).

## Ruling

Cap previews that load a whole file at 25 MiB. This covers JSON text, the
interactive HTML route, and the file viewer's images and PDFs. Binary metadata
is available at any size. When the type requires sniffing, it uses at most the
first 4 KiB. Audio and video can use range requests at any size.

Raw GET and HEAD have no file-size limit. Each GET uses bounded server memory
and one range or a full-file transfer. Keep the download action in the viewer
when a file exceeds the preview limit, and offer Share when the browser
supports sharing the file. The download action requests attachment disposition
so that it also works across origins.

## Why

Rendered SVGs can exceed the old 10 MiB limit while still being useful
previews. Applying a cap to raw transfers also made those files unavailable
for download. The preview limit bounds a whole-file read. A raw transfer can
instead hold a fixed-size chunk at a time or use the runtime's native file
body.

> **2026-12-11 — Superseded in part.** A transfer of more than 10 MiB no
> longer uses the native file body. [raw-transfer-change-check.md](raw-transfer-change-check.md)
> reads every such transfer from one descriptor and fails it when the file
> changes in place (#5864). The rest of this record still binds.

Agent-writable files retain the [descriptor protection](worker-writable-areas.md#how-it-is-built)
from #1626. This supersedes its use of a size cap to bound raw responses. The
route opens the validated file without following links. Files up to 10 MiB
(10,485,760 bytes) use a snapshot with an exact `Content-Length`. The same
bound applies to reading and verifying a requested range before sending its
headers. Larger reads keep the descriptor until streaming ends or is
cancelled. Bun 1.4.2 frames those descriptor streams as chunked. Raw HEAD
still returns the full file length.

The [HTTP API](../http-api.md#file-content) specifies the wire behavior.
