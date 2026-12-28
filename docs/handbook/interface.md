# Use the rich interface

The interface brings conversation, your files and the agent's work into one
place. It helps you understand a result and respond to the parts that need
your judgment, rather than treating every answer as a block of chat text.

## Read the result in the form it needs

Answers can contain structured tables, checklists, maps and diagrams. Question
cards let you choose answers or rank priorities. A departure discussion can
show a supply table and ask which preparation matters first, then use your
answer in the next step.

Source links give you a way to inspect supporting records. Keep the distinction
between a generated suggestion and the files that substantiate it.

## Open the file behind the answer

The file viewer displays Markdown, images, PDFs, HTML and diagrams. Markdown
frontmatter starts collapsed so you can read the body first and inspect the
metadata when needed. Related links let you follow the context into another
record.

Sharing depends on the content and available services. Supported menus offer
original files, text or richer exports such as images and PDFs. A configured
renderer provides server-generated exports; browser and device support affect
the native share sheet and download behavior.

## Follow the work and make the decision

Run views expose agent activity and tool steps. Approval cards ask you to allow
or deny a gated operation. Read the operation and its scope before approving
it. A structured question or ranking card is another way to supply the
judgment the agent needs to continue.

## Capture from a phone when the host supports it

Configured voice capture lets you review and edit a transcription before
sending it. A PWA host can also provide reviewed operating-system share intake,
notifications and durable local recordings. Microphone permissions, browser
support, connectivity and the chosen voice provider affect what is available.

Cached offline recording is limited. Server history, transcription and agent
execution require a connection; an installable shell does not make the whole
system work offline.

### Take many photos in one go

On a phone, open the attach menu next to the message field and choose
**Camera**. The camera opens inside the interface, so you can photograph a
storeroom shelf by shelf without leaving the message:

1. Press the shutter for each photo. You don't have to wait for the last one.
   Photos get smaller on the phone and are uploaded while you go on.
2. Tap the newest photo to look through what you have. **Delete** removes the
   one on screen. Every photo keeps its number, so deleting photo 7 leaves a
   gap and photo 8 stays photo 8.
3. Press **Finish**, or close the camera. The photos are one item in your
   message, for example `29 photos`. Write what you want to know, such as
   "Which amphorae have no label?", and send it.

The agent gets an overview of all photos and opens single ones by number, so
you can both say "photo 12" and mean the same picture.

- **Not sent yet.** Tap the item to look through the photos, or choose
  **Take more** or **Camera** to continue at the next number. On a wide screen
  you can look through the photos and delete some, but not take more. A message
  holds one set of photos, which counts as one of its ten attachments and has
  room for 150 MB, usually more than 150 photos. When a set is full, the
  shutter stops and every photo you took is kept.
- **No connection.** Photos wait on the phone and are uploaded when the
  connection is back. Until then the count says `waiting for connection`.
  "Stored" always means that the host has the photo.
- **Closing the page.** Stored photos are part of the draft and are there after
  a reload. A photo that was still waiting is lost, and the message names it so
  you can take it again.
- **When the camera is on.** Only while the camera screen is open. It stops when
  you finish, close it, lock or sign out, or switch to another app or tab. The
  microphone is never used.
- **No camera access.** If the browser blocks the camera, finds none, or the
  host can't keep photo sets, your phone's own camera app takes the photos
  instead. To allow it later, change the camera permission for the site in the
  browser's settings. Browsers give access only to pages served over HTTPS.

## Where to try it, and what is available today

The [website demo](https://schlessera.github.io/brain-kit/#demo) uses the real
components with staged Odyssey data. It lets you explore these interactions
without a model account or access to your own brain.

Brain-kit publishes UI and server packages for a host to compose. The public
hosting starter is still in development; the toolkit does not create a hosted
account for you. [Back up and sync](hosting.md) separates the useful local
workflow from optional hosting. Developers can use the
[UI package reference on GitHub](../../packages/ui-react/README.md).
