---
"@schlessera/brain-ui-react": patch
---

Keys typed right after ⌘K or Ctrl+K no longer go to the message box while the command palette is still loading, and Enter no longer sends them to the chat (#6599). What you type becomes the palette's search text. Escape or a second ⌘K closes the palette and returns to the message box with its text unchanged. If the palette cannot be loaded, closing the error message returns there too.
