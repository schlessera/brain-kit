# The daily scout and public channels stay separate

**2026-12-28, maintainer ruling** on [the scout (#6647, Q2)](https://github.com/schlessera/brain-kit/issues/6647#issuecomment-8165031865)
and [public channels (#6654, Q3)](https://github.com/schlessera/brain-kit/issues/6654#issuecomment-8165033971).

## Decision

The scout sends nothing to public channels, even at the owner's request.
That rules out sending an opportunity, a reference or identifier, a source
revision, a destination, an excerpt, draft text or any other text. No Action,
approval or publishing authority passes between the two.

The owner can still write an ordinary note independently. Existing manual
workflows, including reviewing notes and publishing in the destination
platform, are unchanged.

## Why reject a private draft?

[The comparison in #6651](https://github.com/schlessera/brain-kit/issues/6651)
considered letting the owner ask for a private reply draft from one scout
item. Transferring the reference and destination would spare the owner
manual copying and help preserve context. The scout proposal included an attributed
excerpt. The channels proposal favoured a reference alone by default.

Even a private copy can retain material the source restricts. Attribution
does not grant permission to reuse it. Omitting the excerpt limits copying
but still carries a target that may have changed since the scout saw it.
The owner would have to check the destination again before acting. Keeping
the two separate costs the owner a manual step when they want to bring a
permitted reference into a note. It avoids transferring restricted material
or carrying a stale target into a draft. Both variants were rejected.

## Independent build decisions

The [scout comparison](https://github.com/schlessera/brain-kit/issues/3017#issuecomment-8165026205)
covered one authored day. It cannot establish repeated usefulness. The
maintainer deferred the scout until independently labelled examples show
repeated value.

The [channels walkthrough](https://github.com/schlessera/brain-kit/issues/3018#issuecomment-8165029812)
showed that ordinary notes could organise two drafts. The maintainer
deferred automation until **both** conditions hold.

- Manual review repeatedly misses an intended target or fails to match an
  outcome to its draft.
- A permitted metric would change a specific decision.

Either proposal can be assessed independently. Neither deferral approves a
build or rules one out permanently. The ruling authorises no pilot, account
access, collection, paid experiment or publication.
