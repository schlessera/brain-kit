# Contact sheets have at most five photos in a row

**2026-12-28, for [#6584](https://github.com/schlessera/brain-kit/issues/6584).**
Carries out ruling P3 of [photo-capture.md](photo-capture.md): a set of more
than four photos is shown to the agent as numbered overview images, and the
agent opens single photos by number. This record settles how small a photo may
become on such a sheet, and what a message says about the set.

## How the smallest tile was measured

`scripts/measure/measure-contact-sheet.ts` draws test photos of 4,032 px, sends
them through the real photo reduction and draws them on real sheets, at two to
eight photos in a row. The photos show printed text, handwriting, a label and a
page in low light, each with writing in falling sizes. A template match then
reads each character: it counts as read when the right one of all candidates
fits best, with a correlation of at least 0.5. A size counts as readable when at
least 95 % of its characters are read, and those of every larger size.

The smallest writing read, as its font size in the photo and, in brackets, in
its tile, all in pixels:

| In a row | Photo in its tile | Sheet  | Printed    | Handwriting | Label     | Low light  |
| -------- | ----------------- | ------ | ---------- | ----------- | --------- | ---------- |
| 2        | 778               | 449 kB | 78 (15.1)  | 64 (12.3)   | 52 (10.0) | 64 (12.3)  |
| 3        | 516               | 535 kB | 78 (10.0)  | 64 (8.2)    | 52 (6.7)  | 96 (12.3)  |
| 4        | 386               | 571 kB | 144 (13.8) | 118 (11.3)  | 78 (7.5)  | 118 (11.3) |
| **5**    | **307**           | 619 kB | 144 (11.0) | 118 (9.0)   | 96 (7.3)  | 144 (11.0) |
| 6        | 255               | 631 kB | 176 (11.1) | 144 (9.1)   | 118 (7.5) | 176 (11.1) |
| 7        | 218               | 672 kB | none       | none        | 144 (7.8) | 176 (9.5)  |
| 8        | 190               | 656 kB | none       | none        | 144 (6.8) | none       |

**What this does not show.** No model was asked to read a sheet, and nobody
measured that one can. No person was tested either. The photos are drawn by
code: one typeface and one kind of pen stroke, with simple lens blur and sensor
noise. Sizes between two steps of the scale were not measured.

## Rulings

- **Five photos in a row is the most.** A photo is then 307 px on its longest
  side in a tile of 313 px. The reason is one requirement: writing of 144 px in
  the photo, a 30-point heading on an A4 page that fills it, is read on all
  four kinds of photo. Six in a row do not do that. A sheet is there to choose
  a photo by its heading, not to read the page.
- **It also meets the usual minimum for people.** ISO 9241-3:1992 and NUREG-0700
  ask for at least 5 by 7 pixels for a digit or a capital, and for more in
  running text. The capitals of that writing are 7.7 px high at five in a row
  and 6.4 px at six.
- **Photos are larger where the count allows.** The columns are the smallest
  number from two to five with which the set fits on four square sheets: 16
  photos at two in a row, 36 at three, 64 at four, 100 at five. A larger set
  gets more sheets, never smaller photos (`planSheets`,
  `packages/ui-react/src/lib/photo-sheets.ts`).
- **The first four sheets go inline.** The rest are stored in the set's
  directory, and the message names them.
- **The number stands on black at the top left of its tile.** The photo sits at
  the bottom right and keeps its shape, so the number covers nothing of a 4:3
  photo.
- **A message says which images are inline.** An ordinary image attached before
  the set takes one of the message's four places, as it always did, and the set
  gets what is left, from its first sheet on. An image attached after a full
  set goes as a file only. The text for the agent has one entry per set, whose
  size does not depend on the number of photos: the count, the missing numbers,
  the sheets, which of them are inline, the directory and the file name pattern
  (`photoSetEntry`, `packages/ui-server/src/attachments/context.ts`).
- **An opened photo reaches the model as an image on both backends.** Claude's
  `Read` does that. Pi's `read_file` answered with the bytes as text, so it now
  answers with an image (`readFileTool`,
  `packages/ui-backend-pi/src/file-tools.ts`). Its description still speaks of
  text only: the tools of an open chat must not change
  ([provider-history.md](provider-history.md)). The message says it instead.

## How a sheet stays true

- **The device draws the sheets, the host checks what they claim.** A sheet is
  stored with the numbers of its photos. The host refuses one that names a
  photo it does not have.
- **A deleted photo takes its sheets with it.** The transaction that records the
  deletion removes the record of every sheet that shows the photo. A file
  without a record is never served and never sent; it is removed at once, or at
  the next start.
- **A finished set has a complete overview or none.** Finishing removes every
  sheet unless together they show each photo once, in order. A set without
  sheets can be sent: the entry then says so, and photos still open by number.
  A phone that cannot draw, or a host without room, does not block a message.
- **Sheets are not the owner's pictures.** They belong to the set and are
  charged to it in the storage, but take nothing from its room for photos. As
  an image of a message, a sheet carries the set's id and
  its own number, so no client has to show it as a picture the owner took.

## Rejected

- **Drawing the sheets on the host.** It has no image decoder, and the phone
  usually still holds the photos.
- **A fixed grid.** With five in a row for every set, six photos would arrive
  at a third of the size the message has room for.
- **More than four inline images.** The limit protects every chat's context and
  applies to all images alike.
