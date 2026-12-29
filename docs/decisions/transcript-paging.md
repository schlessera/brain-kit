# Open long transcripts on their latest 100 messages

On 2026-12-28 the maintainer chose option B in
[#6285](https://github.com/schlessera/brain-kit/issues/6285).
A client and host that both support paging can open a chat of at least
300 messages on its newest 100. The PWA requests older messages in
100-message pages. Full replay stays available and is the default for
older peers.

The [mobile Chromium comparison](https://github.com/schlessera/brain-kit/issues/6285#issuecomment-8145808241)
included large tool results. The median cold read at 300 messages fell
from 566 to 254 ms. At 1,000 it fell from 1,642 to 259 ms. Reading every
message then cost 2,548 ms instead of 1,650 ms. At 40 there was little
to gain. These are measurements of an isolated compressed reader.
The three sizes support the chosen cutoff without establishing an optimal
threshold for other workloads.

A page describes a suffix, so it cannot prove any earlier row. The host
rechecks that suffix against fresh bounded history before sending an older
page. A mismatch returns a complete replacement. Reading earlier messages
cannot reissue a pending decision or settle a live turn. A reconnect uses
full replay to reconcile the live tail and revalidate pending work.

The [wire contract](../integration-contract/wire.md#optional-transcript-pages-additive-6706)
specifies the cursor and framing. Paging changes what the reader receives.
It leaves the stored transcript and provider history intact.
