# A reader for Word (.docx) documents

**2026-12-09, maintainer ruling on [#5702](https://github.com/schlessera/brain-kit/issues/5702)**
(option A). It amends the baseline of
[chat-attachments.md](chat-attachments.md#reading-contents), which says there is
"no OCR, decryption, archive expansion, uploaded-code execution or external
conversion". That baseline stays in force for every other ZIP.

## Why

A Word document is a ZIP, so it was detected as `archive` with no reader. Asked
about one, an agent unzipped `word/document.xml` with an ad-hoc script and
stripped the XML by hand, again in each new chat. Each attempt was unbounded,
untested and ran untrusted content through whatever tools the worker had. A
host reader gives the same answer every time and sets the bounds.

## Decision

Approve a DOCX text reader: text, headings, lists, table cells, tracked
insertions and deletions, and comments, under fixed bounds. Inflating only
`word/document.xml` and `word/comments.xml` under fixed caps, in the bounded
extractor child, is a reader for one document format, not archive expansion.

- **Detection reads names only.** A ZIP whose central directory names both
  `[Content_Types].xml` and `word/document.xml` is `kind: "document"`,
  `reader: "docx"`, with the Word media type (`isDocxDirectory`,
  `packages/ui-server/src/attachments/zip-directory.ts`). Detection runs in the
  server process on upload, outside the child's limits, so it inflates no
  member and parses at most 4,096 entries and 1 MiB of directory
  (`ZIP_DIRECTORY_BOUNDS`). Past either bound, a ZIP64 directory or no
  directory at all, the file stays `archive`/`none`. So does a macro-enabled
  package (`.docm`, `.dotm`), which names a VBA project part
  (`vbaProject.bin` or `vbaData.xml`) beside the same two names. Originals stored before
  the reader keep the kind they were stored with.
- **The reader inflates two members, each bounded by its recorded size.** In
  the extractor child (`docxText`, `packages/ui-server/src/attachments/docx.ts`),
  the central directory locates `word/document.xml` and `word/comments.xml`;
  no other member is started. A recorded size past 32 MiB per part or 40 MiB
  together (`DOCX_BOUNDS`) is refused before anything is inflated, as
  `failed`/`resource_limit`. Each member is inflated with `fflate` in 512-byte
  compressed steps, so one step adds at most about 520 KiB; a member that
  outgrows its recorded size stops at that step as `malformed`. A bomb that
  understates its size therefore costs no more than the size it states. The
  child's data limit makes allocation slow enough that a cap checked only
  against the inflated count was reached after the wall clock on a loaded
  host, and ended as `timeout` instead.
- **Inconsistent archives are malformed.** A local header that disagrees with
  the central directory, ZIP64, an encrypted member, a compression method
  other than stored or deflate, a member that runs into the directory, or one
  whose inflated bytes do not match its recorded size and CRC-32 is
  `malformed`. A member written with a data descriptor is bounded by the
  directory's sizes and checked against them, rather than refused: the reader
  never depends on the local header for a bound.
- **Text is streamed, never a DOM.** `saxes`, already shipped by
  `@schlessera/brain-geo`, parses each part as it inflates. The output has one
  line per paragraph: `#`–`######` for `Heading1`–`Heading6`, `- ` for a list
  item (a numbering reference or a list style; there is no numbering engine)
  and `| a | b |` for a table row. Tracked insertions stay as plain text;
  deletions and moved-away text are dropped; one closing line counts them.
  Comments follow as `[comment N] text`. Headers, footers, footnotes,
  endnotes, text boxes, images, link targets and the `mc:Fallback` copy of
  alternate content are not read.
- **Results reuse the text shape.** A byte range over the extracted text, the
  same `t.` cursor bound to the file's digest, the per-call and per-turn
  budgets, and the existing outcomes (`read`, `partial`, `no_text`,
  `malformed`, `failed`).
- **New messages say so.** A message recorded after this change carries
  guidance that names Word documents and what of them is not read. Messages
  recorded earlier keep their wording, and replay and Retry recognise all three
  (`isChatFilesPrompt`, `includesAttachments`,
  `packages/ui-server/src/attachments/context.ts`), so provider history stays
  append-only. The tool's name, description and schema do not change.

No new package ships: `fflate` was already a dependency of
`@schlessera/brain-ui-server`, and `saxes` becomes a direct one at the version
already locked.

## Rejected

The ruling chose A over two other options offered on the issue:

- **B:** approve the reader, but text only, with no tracked changes and no
  comments.
- **C:** keep office documents `unavailable`, with the archive guidance as it
  was.

The issue proposed starting only the named members while streaming the whole
ZIP. The reader locates them through the central directory instead: a member
written with a data descriptor cannot be bounded from its local header alone,
and a local header that disagrees with the directory would go unseen.

Out of scope, each needing its own issue and ruling: other office formats
(`.doc`, `.odt`, `.rtf`, `.xlsx`, `.pptx`), macro-enabled or
password-protected documents, and general archive listing or extraction.
