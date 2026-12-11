# Large raw transfers read one descriptor and fail on an in-place change

Decided 2026-12-11 by the maintainer in
[#5864](https://github.com/schlessera/brain-kit/issues/5864). For transfers of
more than 10 MiB, this supersedes the native file body that
[file-preview-download-limits.md](file-preview-download-limits.md#why) allowed.
Everything else in that record still binds.

## Ruling

A raw GET that sends more than 10 MiB (10,485,760 bytes) reads the file from
one descriptor. The route opens it before building the headers, for ordinary
and agent-writable files alike, and takes the status, `Content-Length` and
`Content-Range` from that descriptor's `fstat`. The body streams from the same
descriptor, one 64 KiB chunk at a time (`streamDescriptor`,
`packages/ui-server/src/routes/files.ts`).

Before each chunk goes out, the route compares the descriptor's size and mtime
with the values the headers came from (`changedInPlace`). On any difference, or
a read that finds the end early, the body ends with an error, short of its
advertised length. A client never takes a mixed or short body for a complete
one.

Only the size and mtime count. Renaming a new file over the old one changes
the old version's ctime and link count, and that version is still served
whole.

## Why

A native `Bun.file(path)` body opens the path again when Bun sends it, after
the headers were built from an earlier `stat`. Measured on Bun 1.4.2, with the
tests in `packages/ui-server/tests/files-raw-changing.test.ts` against the code
before this ruling, on a 12 MiB file:

- grown in place by one byte, with an ignored `Range`: 200 with a complete body;
- shrunk in place under a range request: a 206 that completed short of its
  `Content-Range`;
- rewritten in place at the same size mid-transfer: a complete body mixing
  both versions;
- replaced by rename before transmission: the replacement's bytes under headers
  measured on the original.

An open descriptor keeps reading the version it opened. Most writers replace a
file by renaming a new one over it: `writeFileSafely`
(`packages/core/src/lib/safe-path.ts`), git and most editors. For those, the
descriptor is a snapshot that costs no copy and no space beyond keeping the
old blocks until the transfer ends. A writer that changes the file in place
cannot be undone after the fact, so the route makes that transfer fail where
the client can see it.

When the first chunk already fails, Bun drops the connection before the
status line, so the client sees no status at all.

**Limit.** A same-size rewrite that lands in the same coarse kernel clock tick
as the previous write can keep the old mtime. A size change is always seen.
This is accepted as rare.

**Cost.** Ordinary files over 10 MiB lose the native file body, and with it
the kernel's zero-copy send. Bun 1.4.2 sends a stream body chunked, without
`Content-Length`, so a browser shows no total or progress for those
downloads, as it already did for agent-writable files. Memory stays bounded by
one chunk per response. The maintainer accepted this cost.

## Alternatives rejected

- **Copy the file before sending it.** The files this affects are the largest,
  where a copy costs the most space and time.
- **Filesystem snapshots or reflink clones.** Volume snapshots (btrfs, ZFS,
  LVM) need root and a particular filesystem. Reflink clones fail on ext4,
  Docker's overlay filesystem and many bind mounts. A snapshot taken while a
  writer is halfway through an in-place change also captures the half-written
  file. For rename writers, the open descriptor already gives the same result
  for free.
- **Keep the native body for ordinary files.** It keeps the progress bar, but
  a file changed in place can still be sent mixed or misframed.
- **Restart the transfer on the server.** Once the headers are sent, it
  cannot; the client retries. A resume carrying `If-Range` gets the whole
  file, which is safe. Validators such as `ETag` are out of scope.

The [HTTP API](../http-api.md#file-content) specifies the wire behavior.
