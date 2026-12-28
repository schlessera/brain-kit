---
"@schlessera/brain-ui-react": minor
"@schlessera/brain-ui-kit": minor
---

You can take many photos in a row from the message field (#6585). On a phone, Camera in the attach menu opens a live picture with a shutter. Each photo is made smaller and uploaded in the background, so the next one can be taken at once, and offline photos wait until the connection is back. Finish puts all of them into the message as one item with their numbers. Until the message is sent you can look through the photos, delete some or take more, also after a reload. A photo that was not stored when the page closed is named, so you can take it again. The camera is on only while its screen is open, and the microphone is never used. If the browser gives no camera, or the host does not keep photo sets, Camera opens the phone's camera app for one image as before. Send waits for photos that are still uploading and then sends by itself. A picture that was just reduced is no longer kept in memory until the next one. The kit exports `lostNote`, the sentence that names photos that were not stored.
