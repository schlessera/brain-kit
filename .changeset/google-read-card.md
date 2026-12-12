---
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
---

Add `GoogleReadApprovalCard`, the owner's card for Google's approval of a mail
read: Brain's question over Google's inert message, every choice Google offers
in its order with Brain's session choice after Allow once, the rest of the
request collapsed, and a one-line answered state. The transcript and the
Actions pane answer it with exactly the chosen value.

An answered or closed read card in the chat is a group named by its outcome and
what was read, such as "Google read approval: allowed once, read thread"
(#5588). The card takes an optional `withheld: { reason }`: an allowing answer
chosen on it that never reached Google reads "Withheld", in the words an
answered request's line uses, with the host's reason as its cause (#5604). The
answered line keeps its outcome whole: on a narrow screen what was read is cut
first and Google's first line takes only the room left, and an outcome wider
than the line, such as a long label of Google's, wraps instead of being cut.
The Actions pane's receipt for a Google read answer says "Withheld", in the
read card's red, once the host marks the answer as never sent.
