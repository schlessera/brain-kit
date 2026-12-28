---
"@schlessera/brain-ui-react": minor
---

A photo set in a sent message is one row with its number of photos and size, and it opens a viewer (#6586). The photos keep the numbers they were taken with, so "photo 12" is the same picture for you and the agent, and a number typed into the viewer goes straight to it. Only the photos near the visible one are requested. The row is the same after a reload and on another device, because everything in it comes from the message and the host. A photo that can't be shown says so with its number and leaves the others usable, and a set the host no longer stores says that on its row. The pictures of a set that are made for the model are never shown as your images. A handoff lists a set as one entry with its size. Messages that wait for a running turn, and retried ones, now also show their attached files at once instead of after the next reload. Messages with ordinary images and files look as before.
