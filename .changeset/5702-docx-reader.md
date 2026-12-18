---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-react": minor
---

Attached Word (.docx) documents are now readable through `read_attachment` (#5702, additive).

A composer upload whose ZIP central directory names both `[Content_Types].xml` and `word/document.xml` is stored as `kind: "document"` with `reader: "docx"` and the Word media type. Detection reads directory names only, at most 4,096 entries and 1 MiB, and inflates nothing; every other ZIP, including a macro-enabled package with a VBA project part, stays `archive` with no reader, and originals stored earlier keep their kind. `AttachmentKind` gains `document` and `AttachmentReader` gains `docx`; clients already keep values they do not know.

`read_attachment` reads such a document in the bounded extractor child. It inflates only `word/document.xml` and `word/comments.xml`, each bounded by its recorded size, which may be at most 32 MiB each and 40 MiB together, and returns plain text with `#` headings, `- ` list items, `|`-separated table rows, tracked insertions kept and deletions dropped (counted on one closing line), and comments last. Results use the text byte-range shape and cursor. An inconsistent, ZIP64, encrypted or corrupt archive is `malformed`; one whose recorded size is past the cap is `failed` with `resource_limit` before anything is inflated, and one that inflates past its recorded size is `malformed`.

New messages' `<brain-attachments>` guidance names Word documents and what of them is not read; messages recorded earlier keep their wording and still replay byte for byte. The composer and sent rows show a Word document as readable ("Document · … · not read yet"). ui.db migration 132 widens `attachment_files`' kind and reader checks.
