# What an agent needs to answer about a short video clip

**2026-12-28 ([#6588](https://github.com/schlessera/brain-kit/issues/6588)).**
Part of the photo capture epic
([#6579](https://github.com/schlessera/brain-kit/issues/6579)). Six clips and 30
questions with known answers were run through five ways to show a clip to an
agent. This record holds what that settled, and [the maintainer's rulings of the
same day](#rulings) on what is built from it.

## What the measurement settled

- **The clip is stored whole.** Frames picked while recording are not a
  substitute. The picker kept six of the seven events that lasted half a second
  or less, and lost the seventh for good: a stone in flight for 0.23 seconds.
  All three runs could say that the cup fell, and not why. With the clip on the
  host, all four runs found the stone.
- **The first turn gets an overview and nothing else:** up to four contact
  sheets with the time drawn on every frame. That is 5,000 to 12,000 tokens,
  what a photo set costs ([#6584](https://github.com/schlessera/brain-kit/issues/6584)).
  The overview alone answered 24 of the 30 questions.
- **Everything else is opened on request, from the stored clip.** The agent asks
  for one moment, or for a time range at a rate it chooses, and may name an area
  to see at full detail. The highest rate is the clip's own, so no recorded
  frame is out of reach.
- **One pass at one frame per second is not an answer path for "any moment".**
  This rules out the video model as `toGeminiPart`
  (`packages/core/src/providers/completions/gemini.ts`) calls it today as the
  only reader of a clip. `brain video watch` stays what it is: opt-in, for long
  or public videos.
- **A clip without a transcript is silent to the agent, and the agent is told
  so.** Otherwise it cannot tell silence from missing sound.

### When a detail falls between two frames

The agent asks for the range around it at the clip's own rate. That shows every
recorded frame. What happened between two of those, about 33 ms apart, was never
recorded. The answer then says three things: what is visible before and after,
which times were looked at, and that the rest cannot be established. This is
how the runs answered. In 25 answers the evidence was missing or did not exist,
and all 25 said so with the reason.

## The measurement

The clips are drawn scenes from the example world, 12 to 46 seconds, 30 frames
per second, H.264 at 3 Mbps. The facts were written down before the first run. A
fresh agent got the images, the way to open more, and the questions, and nothing
else. No run read a file outside its own folder.

**Limits.** This measures one model, Claude Opus 5.6, reading files through
Claude Code, whose file tool passed on these images at their full size. Each
combination ran once, except clip B with V1 and with V2 + overview, which ran
three times each. Drawn scenes are easier to read and to compress than a real room.
No phone, no Gemini key and no speech provider was used.

| Approach      | What the agent has                                                                                                     |
| ------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Overview      | The contact sheets only                                                                                                |
| V1            | The sheets, and about 2.5 frames per second picked while recording                                                     |
| V2            | The clip on the host and a command that cuts frames from it, no sheets                                                 |
| V2 + overview | The sheets, and that command                                                                                           |
| V3            | Nothing: a video model gets the clip and answers. Not run, [calculated below](#the-video-model-calculated-and-not-run) |
| V4            | V1 or V2 + overview, and a transcript with times                                                                       |

Correct answers of all questions, by clip:

| Clip                                | Overview | V1    | V2    | V2 + overview | V4  |
| ----------------------------------- | -------- | ----- | ----- | ------------- | --- |
| A, small labels passing by, 40 s    | 6/6      | 6/6   | 6/6   | 6/6           |     |
| B, events under half a second, 20 s | 3/5      | 4/5   | 5/5   | 5/5           |     |
| C, animals to count, 34 s           | 4/4      | 4/4   | 4/4   | 4/4           |     |
| D, order of loading, 46 s           | 5/5      | 2/5 ¹ | 5/5   | 2/5 ¹         |     |
| E, spoken words, 34 s               | 1/5 ²    | 1/5 ² | 1/5 ² | 1/5 ²         | 5/5 |
| F, a hurried sweep over cards, 12 s | 5/5      | 5/5   | 5/5   | 5/5           |     |

¹ Three answers called an unlabelled red cloak a "red box". Order, colour, time
and count were right. The cloak is drawn as a plain red block, and every approach
showed the same block, so this says something about the drawing and nothing about
the approaches. ² The other four answers are only spoken. All of them said that
there was no sound.

| Per clip                               | Overview     | V1       | V2        | V2 + overview |
| -------------------------------------- | ------------ | -------- | --------- | ------------- |
| Image tokens, first turn               | 5,936–11,872 | same     | none      | 4,982–11,872  |
| Image tokens opened per question, mean | 0            | 8,400    | 13,400    | 8,200         |
| Time to answer all its questions       | 15–30 s      | 24–63 s  | 39–188 s  | 41–205 s      |
| Uploaded for 12–46 s of video          | 0.5–1.4 MB   | 10–51 MB | 4.6–18 MB | 4.6–18 MB     |

- **Tokens are calculated** from the documented rule, one per 28×28 pixels
  ([vision docs](https://platform.claude.com/docs/en/build-with-claude/vision),
  read 2026-12-28), and one run's reported usage matched. Every frame of a
  60-second clip would be 4.8 million tokens.
- **V1 uploads 2.3 to 3.6 times as much as the clip**, because each kept
  frame is a separate JPEG of about 0.4 MB.
- **Short events cost the most.** On clip B, the overview with frames on
  request opened 67,000 to 122,000 tokens for five questions, because the agent
  checked every frame for lamp flashes. A build needs a cap per request; the
  prototype's was 60 frames.
- **One frame-cutting request took 0.4 to 2 seconds** (medians per run, at worst
  7.9), with headless Chromium started for each. Picking frames took 8 to 11 ms
  per frame on this host. On a phone it is not measured.

### The video model, calculated and not run

The existing module samples one frame per second at 70 tokens and does not set a
rate or a resolution
([Gemini video](https://aistudio.google.com/docs/video-understanding) and
[media resolution](https://aistudio.google.com/docs/media-resolution) docs, read
2026-12-28). The chance that such a sample lands in the time the evidence is
visible:

| Evidence               | Visible for      | 1 per second | 2   | 4    | 30   |
| ---------------------- | ---------------- | ------------ | --- | ---- | ---- |
| Stone in flight        | 0.23 s           | 23%          | 46% | 92%  | 100% |
| Card held up           | 0.40 s           | 40%          | 80% | 100% | 100% |
| Bird crossing          | 0.43 s           | 43%          | 86% | 100% | 100% |
| All three lamp flashes | 0.17–0.20 s each | 1%           | 5%  | 44%  | 100% |

A question about 60 seconds would cost about $0.004 of input. Google advises the
high resolution, four times the tokens, for small text. The provider also offers
higher rates and a mode that looks closer by itself. Neither is reachable
through the module today, and neither was tested.

## What leaves the host

| Approach         | To the chat's model provider               | To anyone else                                                                                                                                                             |
| ---------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V1, V2, overview | The sheets, and each frame the agent opens | Nothing                                                                                                                                                                    |
| V3               | The answer text                            | Google gets the whole clip with its sound and the question, uploaded again for every question and deleted after it. Google may use free-tier data to improve its products. |
| V4               | As V1 or V2, and the transcript            | The speech provider gets the sound. Of the built-in ones, only Deepgram transcribes a stored recording today                                                               |

In V1 and V2 the clip or the stored frames stay on the host.

## What a phone can record

Support data is from MDN and from the WebKit and Chromium sources, read
2026-12-28.

|                        | Safari on iOS                                            | Chrome on Android                                                          |
| ---------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------- |
| `MediaRecorder`        | 14; MP4 with H.264. Since 18.4 also WebM with VP8 or VP9 | 47; WebM with VP8, VP9 or AV1. Current versions also MP4 with H.264 or AV1 |
| Default video bit rate | 10 Mbps, about 75 MB for 60 s                            | 2.5 Mbps, about 19 MB for 60 s                                             |
| WebCodecs video        | 16.4                                                     | 94                                                                         |

- **The recorder must be given a bit rate.** At Safari's default, a clip passes
  the 25,000,000-byte limit of an attachment after about 20 seconds.
- **60 seconds fit the existing limit at 2.5 Mbps:** about 19 MB, and 1 MB more
  with sound. Asked for 3 Mbps, Chromium's recorder made 11 MB (H.264) to 24 MB
  (VP8) per 60 seconds.
- **Readable at 2.5 Mbps is an assumption for real rooms.** The drawn labels were
  readable at 1 Mbps already, which shows only that these clips cannot find the
  limit.

## Rulings

The bold sentences are the maintainer's, 2026-12-28. The text after each says
what follows from it.

- **R1. Clip capture is built, as V2 with an overview,** in its own epic after
  photo capture.
- **R2. The host cuts the frames with an installed ffmpeg.** This amends "no
  external conversion" in [chat-attachments.md](chat-attachments.md#reading-contents)
  for this one use, as [docx-reader.md](docx-reader.md) did for Word files.
  brain-kit calls the program and never ships it. There is no second decoder and
  no interface for one. A host without ffmpeg does not offer clip recording and
  says why. A clip attached there as a file stays a plain attachment.
- **R3. Sound is part of the first version, as a transcript with times.** The
  host takes the sound out of the clip, so the speech provider gets no picture.
  `SavedAudioTranscription` (`packages/ui-sdk/src/server/speech.ts`) returns text
  only and has to return times first. Deepgram sends them already
  ([API reference](https://developers.deepgram.com/reference/speech-to-text/listen-pre-recorded),
  read 2026-12-28). Where no provider can do that, the clip counts as silent, and
  the owner and the agent are both told.
- **R4. A clip is at most 60 seconds, at 2.5 Mbps.** With sound that is about
  20 MB, under the existing 25,000,000-byte limit. Two real phones confirm the
  bit rate before release.

ffmpeg was measured after the ruling: Debian 13's 7.1.6, two cores, no network,
the same six clips. All 36 frames fetched by their time were the right ones. One
frame took 0.07 to 0.10 s, two seconds of frames 0.3 to 0.4 s, and an overview of
a 40-second clip 1.4 s. The sound of a 34-second clip became 0.1 MB in 0.3 s. A
random file and a playlist renamed to `.mp4` were refused. A cut-off file was
decoded up to the cut and still reported success, so the exit code alone does
not show that a clip is whole. The package adds up to 480 MB to an image, less
where Chromium is already installed. Clips from a real recorder were not tested.

## Why not the others

- **Chrome or a WebAssembly ffmpeg as the frame cutter.** The optional Chrome of
  `packages/ui-render-puppeteer` served all runs above, but starts a browser per
  request and depends on its build for H.264. The WebAssembly build is 32 MB and
  published under the GPL, so the project would have to maintain its own.
- **V1, a storyboard from the phone.** It needs no decoder on the host, but it
  uploads more, and what the picker drops is gone.
- **V2 without an overview.** Correct on every question about the picture, but
  it took 31% more image tokens in total, and the agent starts blind.
- **V3, a video model as the reader.** See the table above. It also sends the
  whole clip to a second provider, whatever model the chat uses.
- **Every frame in the first turn.** 400 times the overview.
