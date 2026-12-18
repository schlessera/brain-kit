# A deferred question pushes "Question waiting"

**2026-12-18, [#6495](https://github.com/schlessera/brain-kit/issues/6495)**,
split out of [#5691](https://github.com/schlessera/brain-kit/issues/5691),
whose lifecycle criterion reads: "a deferred question pushes 'question
waiting', never 'turn completed'." It completes the push half of
[deferred-questions.md](deferred-questions.md).

## The problem

A question nobody answers within its grace window now ends its turn, and the
answer starts the next one. The owner who walked away is the one who has to
come back, but nothing told them a question was waiting: notification intents
came only from terminal Activity spans (failures, stuck runs, opted-in job
completions), and a completed chat turn raises none.

## Decision

**A new intent kind, `question`.** When the grace timer of `createAsks`
(`packages/ui-server/src/ws/bridge-capabilities/asks.ts`) moves a question to
the awaiting questions, the host calls the notifier's `questionWaiting`
(`createActivityNotifier`, `packages/ui-server/src/activity/notify.ts`). The
intent's `runId` is the turn that asked, and `sessionId` the chat. Its words
are fixed, `QUESTION_WAITING_TITLE` and `QUESTION_WAITING_BODY` ("Question
waiting", "Open the chat to answer it."): a lock screen shows them outside the
app's auth, so they quote nothing the model or the owner wrote. Migration 133
rebuilds `notification_intents` with the kind and a `session_id` column that
only this kind carries, keeping every row and the id counter.

**One per asking turn, the latest per chat.** Several asks deferred in one
batch share one intent, keyed by the turn. A question deferred by a later turn
of the same chat replaces that chat's live intent, without the 12-hour quiet
window failures use: a new question is new news, and the inbox keeps only the
latest one per chat. The global creation cap still applies.

**Watched means seen.** Who watches is taken where the question deferred,
from the live Activity stream (`isWatched({ sessionId })`), and on the write
worker from the snapshot the call submits (`createOffloopNotifier`,
`packages/ui-server/src/activity/notify-writes.ts`). A watched chat's intent
lands suppressed for delivery and still lists in the inbox, as a failure does.

**The push opens the chat.** `pushTarget`
(`packages/ui-server/src/activity/push-sender.ts`) gives a question the link
`/#/chat/<sessionId>` and the tag `brain-question:<sessionId>`, so a newer
question replaces the older one on the device. `useHashRoutes`
(`packages/ui-react/src/hooks/use-hash-routes.ts`) selects that chat and
leaves the plain chat route, so the link acts once. It waits for sign-in, a
connection and the account's restored view: that restore selects the chat the
reader left and would otherwise replace the one the link opened. Tapping the inbox notice
opens the same chat. Every other kind keeps its run link in Activity.

## What this does not change

No completed chat turn raises an intent. The grace window, the awaiting
question's lifecycle and the audience of push delivery are unchanged, and
notification preferences stay as other kinds have them. Answering the
question does not dismiss its notice; dismissal stays an explicit inbox
action, as for every kind.
