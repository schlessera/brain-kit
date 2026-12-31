---
"@schlessera/brain-ui-react": patch
---

Keep a question or approval on its own turn when reconnecting before the chat has saved that turn. A choice made while waiting stays selected as the prompt and tool appear. An approval card always shows and answers its own turn's request, and a reply is no longer shown twice after a reconnect, nor as still being written once a later turn is running. A decided approval is shown once while a follow-up runs. Dismissals, closed approvals and drafts survive a replay that a disconnect interrupts. A compute run waiting for approval stays one call after a reload. A question that ends keeps its draft for Send as message and no longer takes focus from the question still waiting. A turn that goes on after its question is deferred keeps its later tool calls, their results and its Retry, and a question from an earlier turn no longer hides the Retry of a later one.
