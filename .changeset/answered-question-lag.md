---
"@schlessera/brain-ui-react": patch
---

Keep an answered question visible when a chat reconnects before its history holds the step that asked it. This covers questions, lists, rankings and forms, answered here or on another device. It also covers a long reply whose history comes in several frames or without all its calls. The question then keeps one card, and the notice that counts the missing calls stays.
