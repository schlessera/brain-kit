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
supports sharing the file.

## Why

Rendered SVGs can exceed the old 10 MiB limit while still being useful
previews. Applying a cap to raw transfers also made those files unavailable
for download. The preview limit bounds a whole-file read. A raw transfer can
instead hold a fixed-size chunk at a time or use the runtime's native file
body.

Agent-writable files retain the [descriptor protection](worker-writable-areas.md#how-it-is-built)
from #1626. This supersedes its use of a size cap to bound raw responses. The
route opens the validated file without following links and keeps that
descriptor until the stream ends or is cancelled.

The [HTTP API](../http-api.md#file-content) specifies the wire behavior.
