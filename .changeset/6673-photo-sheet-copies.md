---
"@schlessera/brain-ui-react": minor
---

Finishing a set of more than four photos no longer downloads the photos that this page has just uploaded (#6673). The page keeps a small copy of each photo it took and draws the overview from those. Only photos from before a reload or from another device are still read from the host. Up to four photos are sent as the host stores them, never as the small copies. The copies are let go when the message is sent, the photos are removed or the sign-in ends.
