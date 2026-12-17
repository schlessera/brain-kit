---
"@schlessera/brain-ui-react": patch
---

A rate-limit failure whose reset is more than an hour away now says when Retry becomes available, as a weekday and time in the reader's locale and time zone (`Retry · resets Thu 09:00`), with the date instead of the weekday beyond six days (`Retry · resets 12 Jul 09:00`), rather than counting down in hundreds of thousands of seconds (#5712). A reset an hour or less away keeps the seconds countdown, and Retry stays disabled until the reset either way.
