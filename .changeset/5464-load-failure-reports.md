---
"@schlessera/brain-ui-react": patch
---

An image original's frame, a track card, an SVG file's source, a chat's profile facts and the persona settings now report why a load failed through the connection store's `reportError`, with one code per kind (such as `TRACK_NOT_FOUND` and `TRACK_SERVER_ERROR`), once per object and kind until that object loads, and nothing once the view is gone (#5464). What each view draws is unchanged, except that a track the host does not return now says "The original track could not be loaded." instead of guessing that the original expired.
