---
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-react": minor
"@schlessera/brain-ui-server": minor
---

**A Google approval the app cannot read gets a card that can only refuse it (#4201, #5471, #5478, #5483, #5548, #5560, #5599).**

- A Google approval request whose input the client reads as neither a Gmail read nor a Gmail write, for example from a host of a later release, reaches the chat. `BrainUiClient` takes the option `onUnreadableGoogleApproval`: with it, the client keeps only the request's id, tool name, raw input, session, turn and revision (`UnreadableGoogleApproval`), and remembers the turn so the denial echoes it. Without it, the frame is dropped and reported.
- New `GoogleUnreadableApprovalCard` shows the caller's raw input and only Don't allow, prints the deny key when one is passed, and carries a "restored" chip when the card was restored. The raw input is plain text, and no value becomes a file link: the first 12 fields are shown with a count of the rest, each value is cut at 4,000 characters with a count of the rest, a wide input scrolls sideways inside the card, and a long one scrolls inside it past 256px instead of pushing Don't allow away.
- The chat, its drill-in, a subagent step and the Actions pane draw that card for such a request, and for a request that names itself a read but cannot be read, which it never presents as Google asking. It prints and binds its deny key `d` where single keys are on. Don't allow sends one plain denial, which the host accepts, and nothing allows it: the chat never sends an approval for a Google card it cannot read. A Google tool's row, once its request is answered or closed, a row restored from history included, shows its raw input the same way.
- A card whose answer could not be sent for want of its turn says why, stays answerable, and asks the host to send the request again so the next answer goes. A host answers the additive `approval_resend` frame, advertised as `server_hello.capabilities.approvalResend`, by announcing that one pending approval again with its turn, and the app's recovery uses it rather than resuming the whole chat. ui-kit adds `GoogleUnreadableApprovalCardProps.unsent`; ui-sdk adds `BrainUiClientOptions.onUnboundReply`, `APPROVAL_RESEND_CAPABILITY`, `ClientApprovalResend` and `clientApprovalResendSchema`; ui-react adds `ToolCall.approvalUnbound`.
