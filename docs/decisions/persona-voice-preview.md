# A persona preview uses an isolated live session

The maintainer chose the [provider and storage boundary](https://github.com/schlessera/brain-kit/issues/3974#issuecomment-6793747708)
and [editor and service rules](https://github.com/schlessera/brain-kit/issues/3974#issuecomment-6794287948)
on 2026-11-11. [#3974](https://github.com/schlessera/brain-kit/issues/3974)
owns integration. Approval of this direction establishes neither delivery
nor listening evidence.

## Why use the live model

The owner wants to hear how a particular voice and speaking style sound
together before saving a persona or starting a conversation. A dedicated
speech synthesizer or sibling model can sound different even with a matching
voice name. A voice-only sample leaves out the very instructions the owner
may be editing. Use the actual selected live service, model and voice in a
fresh, short-lived session. Ask it to read the phrase. The model may
paraphrase and may follow style instructions imperfectly. Even a successful
sample cannot qualify a provider or a device.

## What the owner authorizes

Only an explicit Preview by the brain's owner may incur this charge.
Before the action, identify the service, say it bills for the preview and
disclose the phrase, voice and “How it speaks” transfer. The preview
opens no microphone and receives no chat history, brain orientation, host
tools or other brain content. It has no authority to run work. It leaves
[ordinary Start](live-conversation.md), [spoken permission](voice-permission.md)
and [append-only provider history](provider-history.md) unchanged.

“Hear on” preselects the saved live service. A missing or unavailable
default requires an explicit choice even when only one service is available.
Choosing here leaves the saved service alone. Name the service default voice
when the persona has no voice for that service. Refuse a stale voice,
over-limit instructions, unavailable service or rejected key visibly.
Never switch services or voices or shorten or drop the instructions to fit.

Allow ten starts per minute per brain and at most 30 seconds of audio.
Show a retry time or truncation when the corresponding limit applies.
A running conversation excludes preview. Stop, replacement, leaving the
editor or Settings and disconnect cancel playback and the request. Close
the isolated session on cancellation, completion or failure.

## One phrase per authored persona

Store the optional phrase in that persona's Markdown frontmatter, separate
from the body that supplies live instructions. The limit is 500 UTF-8 bytes
after trimming. Files without a phrase remain valid. Missing and blank
phrases use the same product default as fileless Standard, which always uses
this fixed text and has no override.

> The quick brown fox jumps over the lazy dog. One, two, three. Testing, testing.

The generic product phrase is independent of the fictional example corpus.
The list plays each saved persona. Only the editor offers phrase editing and
reset. Its preview uses the unsaved phrase, voice and instructions together.
Preview writes nothing and never selects a persona. Save uses the existing
revision check and anchored file update. Cancel discards the draft. An older
client omitting the field on update preserves the authored phrase.
