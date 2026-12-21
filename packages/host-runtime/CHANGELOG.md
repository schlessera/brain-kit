# @schlessera/brain-host-runtime

## 0.46.0

### Minor Changes

- e2b51ac: **The relay's own stop of a stream, a refusal a managed `apiKeyHelper` rewords, and a restricted pi turn's refusals are each classified as the host's (#5612).**

  - Each relay refusal answer now also carries its identity as its `request-id` header. On a host whose managed Claude settings name an `apiKeyHelper` that fails, the installed Claude runtime rewords a relay refusal and keeps neither its words nor its identity in the text, but reports that header as the failure's request identifier; a live Claude turn binds the failure by it, so it is `host_refused` with its cause instead of the provider's.
  - A forwarded answer whose stream the relay ends itself (its byte budget, its recording or its admission) is reported as a `failed` event that names a refusal identity and its host cause. The installed Claude runtime reads only a broken connection, retries and reports a lost connection; a live Claude turn whose failure is that lost connection, after a stream the relay stopped, is `host_refused` with the stop's cause. A stream that failed upstream keeps the provider's class.
  - A restricted (autonomous) pi turn's relay keeps the same refusal evidence as a relayed pi turn's, so its refusals bind the turn's failures by identity, and a request it sends retires the identities it carries.
  - Replay keeps the host's recorded live classification: a failure a live turn kept as the provider's while its text is a relay refusal's no longer replays as the host's refusal. A turn with no record still replays the text alone.

- 20504eb: **A relay's stop stays conservative while requests overlap, pi binds the relay's own stop, and replay keeps what the live turn bound (#5612).**

  - Neither installed runtime reports an identity of the attempt with a broken connection, so the relay's stop is still bound to a lost connection by order. The relay now marks its `forwarded` and `failed` events `overlapped` when another forwarded answer streamed beside them, and the shared refusal evidence makes such a failure bind nothing: while two forwarded answers stream at once, a lost connection keeps the provider's class, and each overlapping failure keeps the next failure without an identity ambiguous until one spends it, so an unrelated failure no longer clears the ambiguity a pending failure relies on.
  - A pi turn whose failure is a socket closed mid-answer (the installed pi-ai providers' words, under Bun, for a stream broken after its headers) is `host_refused` with the stop's cause when its relay stopped that stream; a stream that broke upstream keeps the provider's class.
  - Replay shows a failure the live turn bound as the host's refusal as it showed it, from the host's record of that answer: a stop the runtime reported as a lost connection or closed socket, a refusal a failing `apiKeyHelper` reworded, and a refusal whose cause its text does not keep. Claude replay reads that `apiKeyHelper` wording as an `unknown` failure rather than as answer text.
  - A failure record that exists but cannot be read, or records that cannot be read at all, no longer let replay claim the host refused from the text alone: such an answer replays as an `unknown` failure until a read succeeds.

- f75a5fe: **A relay refusal names itself, so a Claude or pi turn's failure is bound to the refusal of its own request (#5612).**

  - Each refusal message the host inference relay answers with keeps its fixed text and is now followed by ` (brain-refusal-<32 hex>)`, the refusal's opaque identity, for example `Inference network admission refused (brain-refusal-…)`. A client that matched a whole refusal message must match its fixed text as a prefix. The refusal's event carries the identity; the cause stays host-only. The installed Claude runtime repeats the message in the failure it reports, and keeps it out of the conversation it sends the provider.
  - A live Claude or pi turn's failure that repeats a refusal's identity is that refusal's `host_refused`, with its cause, even after a request answered beside it, a provider error the runtime recovered from, or later refusals for other causes. An identity the relay never answered, one already spent, or one a request the relay sent carried to the provider (its body, query or headers, as sent or once decoded) keeps the provider's classification and its authentication warning, so a provider error that repeats an identity a tool's output carried upstream is not taken for the host's refusal.
  - A failure in the relay's words that names no refusal is still bound by order: a provider error the relay forwarded keeps such a failure the provider's until one is reported, as before, whatever the relay forwards or refuses meanwhile. The relay reports a forwarded answer whose stream fails after its headers (`outcome: "failed"`), and such a failure keeps the provider's classification.
  - Live turns and replay read the relay's words the same way in both backends: any of its refusal messages, with or without the identity, or its refusal body. A replayed refusal shows the reviewed host words, never the identity.
  - pi binds by the same rule, which the relay now provides to both backends: a refusal is spent by the failure it explains, and a failure in the relay's words after a forwarded provider error keeps the provider's class.

- 6b9d026: A turn the host stopped, the owner cancelled or the host relay refused no longer reads to the model or the owner as "the user doesn't want this" or "Failed to authenticate" (#5690).

  - A model request refused because its turn had already ended is recorded `cancelled` with `turn_cancelled` and answered with the 499 `Inference request cancelled` body, never `safety_changed`. A real change of safety, authority, policy or scope during a live turn still records `safety_changed`.
  - A tool whose result is the host relay's refusal (WebFetch's own model call, say) carries `tool_result.hostRefusal`, the host's account, and its tool card shows it. It is set only when the turn's relay recorded a refusal while the call was in progress, never from the result text alone. The text the runtime received is unchanged.
  - After such a turn, or one the host's time limit ended (#6426), the chat's next turn carries one owned new-tail line, `previousTurn: …`, worded by cause: a host stop or refusal names the cause and the interrupted calls and says the owner did not refuse those calls and no credential failed; the owner's cancel says "The owner stopped the previous turn. Do not resume the interrupted calls unless asked." It is delivered once and stripped on replay by ownership; a still-pending earlier stop's note that the turn since may not have delivered rides beside it as a numbered `earlierTurn1: …` line (up to three, oldest first) under its own identity, which the owned store skips once delivered. The store `sessionPromptContext` returns gains `queueNote(key, text, id?)` for it: an acknowledgement clears only the notes its turn carried, and a note whose `id` was already delivered is not queued again.

- b9931da: Skills can now use a third-party API token without its value ever entering the chat, the brain or a command (#5703). The owner stores a named secret, bound to exact `https:` origins and one header placement, on a masked card the new `request_secret` host tool shows, or through the owner-only `GET`, `PUT` and `DELETE /api/secrets[/:name]` routes. The host keeps it sealed (scrypt, then AES-256-GCM) in `BRAIN_UI_SECRETS_HOME` under `BRAIN_UI_SECRETS_KEY`; the home follows the Google home's placement rules and is masked in every worker view. The owner's interactive governed or strict turn's worker reaches it only through the per-turn secret relay named in `BRAIN_SECRET_RELAY_SOCKET`: a request with `x-brain-secret: NAME` and `x-brain-secret-origin: <origin>` goes to that bound origin with the value in the owner's chosen header, after an outward approval card that every secret-bearing request raises. Redirects are not followed, non-public destinations are refused unless `ssrf.allowRanges` allows them, and any echo of the value in the response is scrubbed, raw or encoded. The worker note and the capture tool's brief now say where credentials must not go and what to do when one is pasted. New sessions get the tool; existing sessions keep their roster. Without the home and key, secrets are unavailable with the reason and the server boots as usual.
- 3dff7c9: A safety admission refusal now says why (#5711). Instead of one "Safety or authority changed before admission" text for every cause, a refused tool call gets one fixed text per cause: recording still in progress (retrying is safe), recording unavailable (stop and tell the user), the turn's authority, scope or policy changed, this call's own admission state is invalid (retry as a new call), or evidence or trust changed since the call was checked. Each still says that nothing ran and names no host, path or revision. Which calls are admitted or refused is unchanged.

  `@schlessera/brain-ui-sdk/server` adds `SafetyAdmissionCause`, `SAFETY_ADMISSION_REFUSALS`, `safetyAdmissionRefusalCause`, `readAdmissionSafety`, `reportSafetyRefusal` and `AdmissionSafetySnapshot.callAdmissionValid` (additive). `STALE_SAFETY_ADMISSION` is kept as the authority-changed text; a caller that compared against it to detect any safety refusal uses `safetyAdmissionRefusalCause` instead. A safety state the host cannot read now refuses with the recording-unavailable text rather than the host's own error message. A tool id reused under another tool name refuses as an invalid call. A snapshot without its recorder detail is never told to retry. Pi's native file check that fails after the file was already written says the change stands instead of claiming nothing ran. An owner's denial whose text is exactly a host safety text reaches the agent as "The owner denied this request."

  The Claude and Pi backends report each safety refusal as a `permission_denied` activity event, so the call's Activity span reads as denied, its `approval_decision` event carries `safetyCause`, and its roadblock signature ends `permission_denied safety <cause>`. A card withdrawn for a safety cause carries `safetyCause` on its `approval_expired` Activity event and on its `safety_admission_expired` governance event, so a Network card withdrawal records its cause too. Network card withdrawals report the cause that withdrew them: evidence changed for a new taint class or revision, recording unavailable or authority changed otherwise.

  A keyless two-turn test now drives a follow-up turn's first Edit of a file the previous turn changed with `sed -i` through the real safety writer, collector and Claude permission wiring (#5689). On current main, only the native file-version guard refuses that Edit, which is correct because the file changed after the agent's last Read. No hook answers with a safety admission text, and after a fresh Read the Edit is admitted.

- 295da93: A changed sandbox note is no longer resent whole (#6506). When any input to a Claude worker's sandbox note changes, the next user message's host context carries only the lines that changed: a statement that every other line of the last sandbox fact still applies, the withdrawn lines and the added or changed ones, always against the last acknowledged note. In the keyless capture a one-to-three-line change now resends 160–712 bytes instead of about 9.8 KB. The sandbox note also stops repeating the turn's hard timeout in minutes and names the `timeout` fact instead, so a budget change resends `timeout` alone.

  `prepare` on the experimental `sessionPromptContext` store takes `byLine` in its third argument, naming the keys sent as their changed lines, and `WorkerNoteFacts` gains `hardTimeoutFact`. Pi passes neither and is unchanged.

### Patch Changes

- f87c007: The host's Google credential (#4206): three new environment variables and the availability check the Google tools use. `BRAIN_UI_GOOGLE_HOME` names the Google home, which holds the encrypted token file; `BRAIN_UI_GOOGLE_TOKEN_KEY` is the key the file is sealed with, at least 32 characters (generate one with `openssl rand -base64 32`); and `BRAIN_GOOGLE_LEDGER` names the shared Google ledger (default beside the UI database). They are read once at boot, the key into a closure, and none of them reaches a worker, a host-boundary child, a cron job or a log line.

  The home is checked at first use and on every later use, never at boot. It must be absolute, a directory with mode 0700 owned by the server's user, and neither inside nor holding the brain, the database directory, a host path workers see (the server's HOME, the Bun runtime, the server's own installation and the packages it loads, the system directories and `/etc` files workers bind, `/proc`, `/dev`, and what the SSH sync transport binds: `$HOME/.ssh` and the agent socket, followed through their links at each check) or a temp area (`/tmp`, `/var/tmp`, `/dev/shm`, `TMPDIR`), with symbolic links resolved first. A home that fails a check makes Google answer `unavailable` with the reason and a server log line, and the server still boots and serves chats; a repaired mode or owner is used on the next call, even for a home the server could not read at boot. The server holds the home open from boot, by path alone so that no read permission is needed, so a directory deleted and made again in its place is told from it whatever the filesystem records, while a chmod or chown is not. The home must therefore exist before the server starts; one created, replaced or moved after boot is refused until the server restarts.

  Every worker view covers the home as it resolved at boot, a cron job's included (the cron runner reads `BRAIN_UI_GOOGLE_HOME` from the emitted environment for that alone), but only where a mask is safe for every launcher to lay: an existing directory that is neither inside nor holding the brain, holds none of the other areas, lies inside no host path workers see except the server's HOME, and lies below none of `/tmp`, `/proc` and `/dev`, so a misplaced setting never stops a worker from starting. A home strictly inside the server's HOME (but not inside what the SSH sync transport binds, which no mask reaches), the database directory or another temp area is still covered while its check refuses it. The standalone `brain google` home under the server's HOME (`~/.local/share/brain/google`) is covered too, where it exists at boot, by the same rules, as the directory it resolves to, so one linked outside HOME is covered at its target. Both homes stay hidden from every maintenance launch running as the server identity, synchronous credential-free readers included.

  Worker launches never bind a Google home (#5350, #5540, #5565, #5580, #5589):

  - A launch whose mount plan would bind a masked Google home or a path inside one is refused, whichever backend binds the path (an exec helper, a maintenance launch's exec wrapper or module repository mirror, Claude's runtime, pi's npm resources) or a sync's local remote. The refusal names the setting and the home, never the path. The launcher checks every launch against the homes every brain in the process registered. An autonomous inbox run refused this way records the cause.
  - In an agent or maintenance view, the restricted agent included, a bind that holds a masked home gets the home's mask at its place inside the worker, judged from the finished mount table; a `--*-try` bind whose source is missing hides nothing and refuses nothing.
  - A Git transport is never masked, since a mask could hide the remote's hooks or storage and change what the push does. A hosted sync whose local remote is, lies inside or holds a masked home is refused, and one whose mirror's place is, lies inside or holds one is refused before it creates or binds the mirror.
  - A home whose path passes through a symbolic link, the home itself or a directory above it, refuses every launch with a bind that is, lies inside or holds its registered place or wherever it now resolves. A bind through a link the launcher cannot follow all the way is judged where the link leads, up to the first component the launcher cannot examine. A bind whose source the launcher cannot look at, for any reason but a missing source, refuses the launch when its path holds a home, optional or not; so does any bind that holds a home the launcher can no longer look at.

  Under a separate worker identity (`BRAIN_UI_WORKER_IDENTITY_HELPER`), a home stays unmasked only behind a directory the launcher credits as a barrier, one the identity cannot search:

  - A barrier is a server-owned directory whose mode bits give neither the shared group nor others search, or another user's directory when the verified worker uid neither owns it nor may search it. Where the group-class bits could be an access ACL's mask, the ACL itself must deny the identity search: a verified worker uid's own entry decides where the ACL names it, and a directory in the server's own group is otherwise judged by the ACL's own entry for that group. A directory whose mode bits read `0710` because an ACL grants a named user or group search keeps no home unmasked.
  - A barrier counts only on a filesystem whose kernel enforces POSIX mode bits and ACLs itself: ext2, ext3, ext4, XFS, Btrfs, tmpfs, F2FS, overlayfs, a FUSE mount with `default_permissions`, and a ZFS dataset whose mount names exactly one ACL type, POSIX or none (`posixacl` or `noacl`). That mount is the one the mount table's mount and parent ids lead to, and it must carry the directory's own device; a FUSE mount's `default_permissions` is read from it too. FUSE without it, NFS, CIFS, 9p, a ZFS dataset with NFSv4 ACLs (`nfs4acl`) or an unknown or several ACL types, a directory whose mount the table does not determine, and a filesystem whose type is unknown or cannot be read are not credited.
  - Behind a directory the identity may not search on an uncredited filesystem, a launch whose bind holds a home refuses with a named cause (`unverified_barrier`), since that identity may be unable to lay the mask. The server applies the same rule at boot: it leaves a home unmasked only behind a credited barrier, and otherwise masks it, widened to that directory where that is safe.

  The home's check judges a separate-identity home as the launcher does, and reports each refusal through `GET /api/status` and Google tool errors (#5612):

  - It finds the directory that keeps the identity out with the launcher's own search for a bind of `/`, so a credited directory anywhere on the home's path counts, one below an uncredited directory included.
  - `home_unverified_barrier`: the home lies behind a directory the identity may not search, on a filesystem the server cannot verify enforces that, and that directory also holds the brain or a place workers need, so no worker mask can be laid and every launch whose bind holds the home refuses `unverified_barrier`. Google becomes available again once the directory is on a credited filesystem, or after the home moves and the server restarts.
  - A home behind a directory whose mode bits close it to the identity while an access ACL may let it search (an ACL that grants search, or one that cannot be read) passes where the kernel enforces that ACL: the root bind of a worker view lays the home's own mask there. Where that filesystem is not credited, the check refuses `home_unverified_acl`.
  - `home_barrier_lapsed`: a worker view still running lays no mask over the home because it started behind a barrier, and that barrier no longer keeps the identity out (an access ACL now lets the identity search it, its mode bits opened, or its filesystem is no longer credited). The launcher holds what each live view relied on until its worker's end is confirmed. The check judges that directory, and each directory from the view's bind root down to it, by the device and inode its launch found there: it opens each inside the one above without following a link and judges what each denies, its access ACL included, from that same read. A directory put in place of one of them or mounted over it after the launch, one reached through a link, or a closed directory below the recorded one that the launch never judged also refuses. The refusal lasts until those workers end, then the check passes by itself, or until the original directories keep the identity out again. No running worker is stopped.

  The credential hands Google's MCP transport an access token held in memory and refreshed before it expires, and answers a rejected token by refreshing. Only a refresh Google refuses as revoked restricts the account; the restriction is kept beside the token file until the owner disconnects or connects again (#5124), and a reconnect to another account never reuses the previous account's token. The availability check reports the home and its check, whether the token file is there and opens, the connected account's identity, the granted scopes and revocation, and never a token, the client secret or the key. A missing or short key, or a token file that does not open, answers `unavailable` with its reason while the server still boots and serves chats, and an unexpected failure of the check answers `probe_failed`.

- aa49350: Hosted Claude turns now share one fresh single-turn worker-host qualification probe between `ui-server` admission and Claude's default turn-runner check when canonical brain identity, turn identity, mode, worker identity helper configuration, worker limit configuration, and probe options all provably match (#4398). Matching hosted Claude turns drop from three host probes to two while keeping Claude's worker-launch probe unchanged with the worker's own `restricted`, `stateBytes`, `turnTempBytes`, and `profile` allowances, and leaving Pi unchanged. Standalone, mismatched, absent, expired, aborted, or changed-configuration turns qualify afresh, and any launch failure invalidates the handoff and records an immediate real re-probe without blindly retrying the payload.
- a38e345: The UI server's three remaining `/proc/<pid>/stat` parsers now read the line through the host runtime's one stat reader (#5068). Those are the writer gate's `processStart`, shared scans' `alive`, and the storage reader child's parent guard. The owner is exported for first-party use through a narrow `@schlessera/brain-host-runtime/internal/proc-identity` entry, so the leaf SQLite write workers load stays free of the runtime's barrel. The storage reader child loads that entry by a verified resolved path, the way it loads the core reader. The child also refuses that entry when it resolves inside an existing brain. A stat line that cannot be parsed, which a real kernel never writes, now reads as unknown liveness (`processLiveness` returns `null`). Every lease, gate and row an unknown process holds is kept, as before. Storage-scan cleanup never signals an unknown worker and refuses instead, and native-brain and reference-worktree recovery count it as unverifiable. The storage child's guard ends the child when its parent's line cannot be parsed.
- 7ec3f10: Google results a chat already holds reach a model or voice provider only under the owner's training confirmation for each Google account they came from (#5547). Each Google result marks its chat with its account at the host boundary, a subagent's included, and a handoff copies the source's marks to its destination. Before each model request a turn's relay sends (a new turn, a resume, a retry, a handoff's destination, on either backend), the host checks the turn's recipient against every account the chat's marks name: an interactive turn gets the training warning before anything is sent, and any other turn has the request refused. The refusal is audited as a `google_call` line with `tool: "google_retained_history"` and the new `cause: "retained_google_data"`, and that line names the audit writer's generation, so one written before a disconnect's purge that lands after it is refused (#5604). A turn no relay carries, and a handoff's summary run, are refused for a chat that holds Google results, since no recipient can be named for them. The check runs again at each request's dispatch and rereads every account after any warning it waited on, and the turn's model lent to pi's web search passes it too. Voice reads the marks where its history is projected, at the last step before the provider opens, and before every send, so a typed turn's or a subagent's read, or a handoff's summary, withholds the text from an unconfirmed voice provider. Google disconnect deletes every training confirmation for the disconnected account, so a reconnect warns again.

  - **The refusal waits for its audit line, within a bound** (#5612). A model request refused at its admission or at its dispatch because its chat holds Google results is answered only once the refusal's `google_call` line is recorded or its failure reported. It waits at most 30 seconds, and no longer than the request, its turn or the relay; only that wait is bounded, never the owner's warning card before it. A line still unsettled then leaves the request refused, nothing having been sent, frees its place in the inference relay, and is reported: the host logs it, and the relay's refusal event carries `recording: "unsettled"`. Nothing is awaited between the dispatch check and the send. A turn no relay carries, and the model lent to pi's web search, wait the same way and no longer than their turn or request. A refusal at the dispatch boundary keeps no wait timer once answered, and a record that had already settled is reported settled even when its request ended first. Either backend logs a refusal the relay answered before its audit line settled at WARN, once per refusal reason and turn, the relay of pi's lent web model included, naming only the reason's code and that the audit line may be missing.
  - **The refusal says why.** A Claude model request the host refused because the chat holds Google results fails `host_refused` with "The host refused this model request." followed by one reviewed sentence per refusal reason (`training_unconfirmed`, `training_declined`, `training_recipient_unknown`, `training_record_unavailable`, and the check's own `inference_admission_unavailable`). The `training_unconfirmed` sentence also says what to do when a typed conversation shows no warning: the results may come from an account no confirmation can cover, so continue in a new chat. The model lent to pi's web search is refused with "The host refused the web search's model request." followed by the same sentence, and its egress record, its relay's refusal event and pi's WARN name the check's reason code, such as `training_unconfirmed`. A turn no relay carries tells the client why in the same reviewed sentence, without the reason code.
  - **An unreadable mark keeps its cause.** A read behind a chat's Google history check that fails keeps its cause as the `google_mark_unreadable` governance event, once per chat and read while that pair is among the 4,096 most recent the host process recorded, with the `read` values `model_request` (a model request's check could not read the chat's marks and refused it), `live_history` (a live conversation could not read them) and `live_confirmation` (it could not read its voice provider's confirmation). Both live reads withhold the chat's Google text. The next request reads the marks again, and a record that fails is tried again at the chat's next failure.
  - **The extraction judge** is shown the model's own outgoing request, so a chat whose Google marks (or, on a handoff's first turn, its source's) name an account, or cannot be read, sends it nothing; the call asks instead. The check runs whatever the host's training setup, and again immediately before the request is sent. The judge stays refused in every chat that holds Google results, confirmed or not: the owner's training confirmation names the model provider of the chat's turns, never the judge. When it cannot read those marks, it keeps the cause as `google_mark_unreadable` with the `read` value `extraction_judge`, once per chat while that chat is among the most recent the host recorded.

- 159631c: A separate-identity worker that no handle holds (the maintenance helper, a provider-restricted turn's private index build, a turn data tree's index update or capture planning) whose launch or exit cannot confirm its cleanup is now retried by the process's cleanup reconciler, as a turn's cleanup is (#5612). Until a retry confirms it, the launch keeps its broker, its live view's hold, the maintenance admission reservation and its inputs; the confirming retry releases them, and stays refused and retried while the release of the inputs or the admission refuses. Such a retained cleanup's notices go to the host's log as a `worker_cleanup` line naming its launch site and what it keeps. A worker's launch inputs, its startup view among them, are no longer released while its end is unconfirmed, and a handle's close that confirms its end now awaits their release and stays refused while it refuses.
- 5bc50ed: A prepared native output, and a native maintenance stage, is now deleted once its worker's end is confirmed, including by a later retry of the broker's close, instead of staying bound to the exit's refusal until the server restarts. Its stage, checkpoint reference and output-staging capacity are then released. An exit refused with its cleanup unconfirmed stays that execution's result: the stage is still never published and runs no further command. An exit that fails with an ordinary error while the worker's end is unknown no longer lets the stage be deleted before a close confirms that end.
- 3a9d37c: A native stage's retried deletion now stops with its app as well as with the process, and its failures reach the owner (#5612).

  - The deletion's retry belongs to the app whose native manager the stage came from. Disposing that app stops its retries. Another app in the same process keeps its own.
  - Once the deletion stops, at shutdown or at disposal, no attempt starts. An attempt whose deletion the manager is already performing finishes it. It records nothing afterwards and releases neither the stage's output-staging capacity nor its checkpoint reference. The app's native lease owner, or the next start's owner recovery, settles the stage.
  - A failure the host could not write to its log is written again at its next failure, instead of never.
  - A failed deletion is no longer recorded only on the host's log, which a redeploy can discard. Authenticated status shows it as `journalCleanup.lastFailure`, with `kind: "native_stage_deletion_retry"` and `scope: "native_stage"`, and Activity keeps a `native_stage_deletion` receipt in the run `native-stage:<stage>` for each distinct cause of a failure and for the deletion that succeeds after one. Neither carries the failure's message or a path. A write that fails is logged once on the host and made again, without repeating the part that landed, at that cause's next failure, and never holds up the retries.

- de3fffb: A native stage's deletion that its worker's unknown end refused, a prepared native output's or a native maintenance stage's, is no longer run once and forgotten when that end is confirmed. It becomes an entry of the process's cleanup reconciler, run at once and retried on the reconciler's capped backoff until it succeeds, keeping the stage, its checkpoint reference and its output-staging capacity meanwhile and releasing them once. The process's shutdown stops the retries: no attempt starts after it, though one already running may still finish. Each distinct cause of a failed deletion is one `worker_cleanup` line on the host's log, with `site: "native_stage"`, the stage's id, what it keeps, and the error's class and code where each is one the host knows, never its message; a deletion that succeeds after a failure is one `resolved` line.
- 1452829: **A delayed failure never meets a later lone stop, and a failure record attaches only to the answer it was written for (#5612).**

  - Once a failure of a forwarded request whose answer streamed beside another's is observed, every later failure in that turn that names no refusal keeps the provider's class. Before, each unrelated report spent one unit of that ambiguity, so a genuine upstream loss reported late could bind a later lone stop as `host_refused`. A refusal named by its identity still binds.
  - The host's record of a live turn's failure is keyed, besides the answer's position and the transcript's normalized words, to the transcript entry that ended the answer (the Claude entry's `uuid`, the pi entry's `id`), so an edit or rebranch that writes the same words at the same position as a new entry keeps no record of the old answer. A record made before this change, or for a transcript that names no entry, keeps the position and words key. The entry's identity is host-only: no frame, route or provider request carries it. A history reader records it with `setNativeMessageIdentity`, a new `@experimental` backend-toolkit export of `@schlessera/brain-ui-sdk/server`.

- 766fa7c: Under a separate worker identity, the launcher judges a directory in the server's own group that has an access ACL by the ACL's own entry for that group, not by the mode's group bits, which show the ACL's mask, when it decides how far a maintenance worker's mask must reach (#5612). Before, a directory with `group::---` and a named user's `--x` read as one the server's shared group may search, so the mask was not widened past it. An ACL that cannot be read leaves the mode bits' answer, as before.
- 766fa7c: Where a probe verified the separate worker identity's uid, the launcher now judges a server-owned directory by that uid's own entry in the directory's access ACL first, where the ACL names it, before the owning group's entry or others. A maintenance or governed launch whose brain lies under a directory with `user:<worker>:--x`, `group::---` and `mask::--x` lays a mask below it exactly, whether the launch runs as that identity or as the server, instead of widening the mask over the brain and refusing. A directory whose ACL denies that uid search is a mask cover whatever its owning group's entry grants, and a barrier for a launch that runs as that identity. Without a verified uid, and for the Google home's check, a directory is judged by the server's shared group alone, as before.
- d942e90: A worker termination or cleanup that fails before it can confirm the worker's end (an unreadable or malformed cleanup receipt, or a lost supervisor identity) is now refused as cleanup unconfirmed, so the launch keeps its live view's hold, its reservations and its output stage until a later cleanup confirms it (#5612).
- 22ae0e0: Settles waiting connections promptly with 403 `network_approval_expired` (and `egress_denial.taintReason: "network_approval_expired"`) when a Network card expires as `safety_changed` (such as a current-revision allow racing a new taint class or an authority withdrawal), instead of silently raising an unlinked replacement card that leaves the tool waiting until its 300 s deadline (#5685).
- bda0194: Closes the microtask window between `recheckBeforeDispatch` and synchronous `maySendNow` dispatch checks in the egress proxy so an interactive tainted connection whose allowance disappears before dispatch raises a Network card instead of failing card-free with `taint_not_allowed`, while keeping `maySendNow` synchronous and voice/non-interactive refusals unchanged (#5686).
- f825b91: A question nobody answers within two minutes now ends its turn, and the answer starts the next one (#5691). Before this, an unanswered `ask_user`, `ask_user_list`, `ask_user_rank` or `ask_user_form` held its turn's worker, slot and relay open until the hard turn limit fired, and the late answer arrived after an interrupted tool call and the runtime's `No response requested.`.

  An answer within the grace window (`ASK_GRACE_WINDOW_MS`) returns exactly as before. Past it, the ask returns the fixed `ASK_DEFERRED_PAYLOAD`, the model ends its own turn, and the turn completes normally: no timeout, no host stop. Once a question deferred, any further tool call in that turn is refused before it runs, and a batch of such calls ends the turn, on Claude and pi alike; a sibling call in the same batch still completes. The card shows "Waiting for your answer" instead of an ended question. Its Submit settles the question once, through the existing receipts, and the host sends the answer as the chat's next message, keyed by request id and question position, item or node id, never quoting the question. A reload rebuilds the answered card from that message. The card stays answerable until a later ask, the end of a later turn, a dismissal or a handoff, whose drafted summary says a question stayed behind; then it offers Send as message as before. Voice turns, other host work and subagent asks keep the blocking ask.

  Additive contract: the deferred tool result, `awaiting?: true` on the four re-sent ask request frames, `MessageSource` `"ask_answer"` (host-written only), the optional `AskOptions` on the four `BackendBridge` asks and handlers, and the new `tool-contracts` exports. The four ask tool descriptions and the sandbox note's time-limit line gained one fixed sentence each, which changes every session's tool and instruction prefix once, on upgrade.

- ffd69ab: An agent can now find out that an optional first-party module would add a missing capability, instead of improvising one (#5705).

  `brain module list --json` adds a `catalogue` key: the first-party modules the brain neither declares in `package.json` nor configures, each with its `key`, its one-line `description` and an `install` step addressed to the brain's owner. `enabled` and `available` are unchanged, and human output does not show the catalogue.

  New hosted sessions carry one fixed system-prompt line: before improvising a capability the brain lacks, such as scraping video pages, run `brain module list --json` and report the matching `catalogue` entry's install hint to the owner rather than attempting the install. Existing sessions keep their prompt.

  The sandbox note's provider-relay line now says video goes through the relay only for `brain video watch` when the video module is enabled, and the core `share` skill tells the owner how to add the video module when it is not enabled.

- 5aeca06: The sandbox note's turn-temp rule now says that each answer is a new turn: nothing in turn temp survives into the next answer of the same conversation, so a `/tmp` or `$BRAIN_WORKER_SCRATCH` path made earlier no longer exists (#5707). When `.brain/scratch/` is writable, its line adds that it also keeps work in progress a later answer needs, and that this is `.brain/scratch/`, not `$BRAIN_WORKER_SCRATCH`. Core's read-only refusal repeats the rule word for word. A live session receives the reworded note once, on its next turn, as new host context; the restricted (autonomous) note is unchanged.
- 5aeca06: A chat is now told once that turn temp from its previous answer is gone (#5715). The first time a hosted turn ends with entries left in `/tmp` or `$BRAIN_WORKER_SCRATCH`, the next turn's host context carries one short fact naming how many there were and up to three of them; no later turn of that chat repeats it, a server restart included. The places the host and the agent runtime make for themselves do not count, and only names of plain characters are shown. The session prompt context gains `queueOnce` (`@experimental`) for such once-per-chat facts: delivered after the changed facts, latched when the turn carrying it is acknowledged, and never added to the delivered facts.
- 1d85e78: The Gmail note rule reads a `tail` that follows its file (`-f`, `-F` or `--follow`, in any spelling GNU `tail` takes) as a command that may write, so it is checked (#6055). On Claude's native path a call's first deny is kept per admission, and only while that admission's PreToolUse hooks run, so a later call under a reused tool-use id answers with its own reason (#6055). A launched worker reports each place below `/tmp` where its launch mounts something of the host's, runtime paths derived from its command included, and Claude's native writes there meet the rule; while no worker runs, or when its launch cannot be read, every name in `/tmp` is checked (#6064). Promotion shows the rule a linked file whole, up to 1 MiB, never a part of it: a larger file is copied only in a chat that holds no Gmail content, and is otherwise recorded as a `promotion_refused` governance event with the reason `google_note_rule` (#6064). `MultiEdit` meets every refusal and observation Claude's other native writers meet (#6064). For backend authors, `TurnTempPromotionGate` takes an optional `maxBytes` and `checkUnread`, and `LaunchedWorker` an optional `tmpMounts`.
- 871a111: The Gmail note rule leaves Claude's `Write`, `Edit`, `MultiEdit` and `NotebookEdit` into a launched worker's own `/tmp` unchecked (#6062): a target named there may carry a Gmail id or mail text when it is outside the brain root, the fixed places the launcher mounts in `/tmp` (the runtime's state directory, whose memory notes outlive the turn, a strict worker's writable areas, its data tree, its managed worktrees and its reference views) and every runtime path the turn's sandbox plan restores, at its own name and at its real path on the host. The backend decides from the name and the plan. A name outside `/tmp`, a relative name, and one that holds `..`, starts `~`, holds NUL or is empty are checked, as is every native write of a turn with no sandbox plan. A target under a directory the host names as shared with the worker is decided by where it lands in the host's view. A file the answer links in turn temp is copied into `.brain/scratch/turns/<turnId>/` only after the note rule, asked about it as a `Write` of its bytes there, lets it; a file the rule refuses or cannot check stays in turn temp and is recorded as a `promotion_refused` governance event with the reason `google_note_rule`, while the turn's other files are copied. For backend authors, `TurnTempPromotionRefusal` includes `google_note_rule`.
- 50c2383: A linked turn-temp file too large to show the Gmail note rule is copied into the brain only as it was before the rule was asked: its bytes are digested first, never shown, and a file whose bytes differ at the copy stays in turn temp, recorded as `google_note_rule` (#6077). On Claude's native path a call's first deny is kept only until each of its PreToolUse hooks has returned or been abandoned by the runtime, which the SDK signals to a still-running hook when it cancels it and when the turn's query ends, so nothing is kept once a turn is over (#6077). The system brief's shell guidance says that a `tail` with `-f`, `-F` or `--follow` is not read-only; it reaches new sessions only (#6077).
- efd8888: Speeds up per-turn and per-tool hot paths in `@schlessera/brain-host-runtime` and `@schlessera/brain-ui-sdk` (#6080):

  - Replaces per-launch `/usr/bin/mkfifo` subprocesses in `worker-pipes.ts` and `worker-status.ts` with direct libc `mkfifo(2)` + `chmodSync` on Linux/Bun (preserving binary fallback).
  - Replaces per-request `/usr/bin/flock` subprocesses in `acquireHostCredentialExclusion` with direct libc `flock(2)` on Linux/Bun (preserving binary fallback).
  - Reads only ELF header and program-header bytes in `isStaticNativeElf` instead of loading the full binary into memory on every Bash tool call.
  - Skips the redundant `rtk --version` subprocess in `rewriteInstalledRtk` while keeping `rtkRewriteCommand` unchanged.
  - Coalesces concurrent `NativeFileVersions` mutations into a single atomic `saveNativeObservations` commit per microtask batch while preserving fail-closed durability per caller.
  - Accelerates `parseNativeBrainDelta` CRC32C with a 256-entry lookup table, adds a zero-copy fast path and `indexOf` tail-prefix scan to `keyScrubber`, parses provider-relay JSON request bodies once per request, reads cgroup `memory.events` once per sample, and bounds compiled regex caches in `outward-policy.ts`.

- 78fa316: The promotion gate's per-turn read bound counts every byte it reads for a linked turn-temp file, including a read that stops short of the whole file, for example one that grows past its bound while it is read, and no read goes past what that bound has left. A later linked file the remaining bound has no room for is not asked about and stays in turn temp (#6106).
- e0e8181: The promotion gate's per-turn read bound also counts the bytes of a read for a linked turn-temp file that fails after reading them: a retained-root read that fails partway, and a read that fails while its bytes are assembled or digested. Each part is charged as it is read, and `recoveredWorkerFile` reports each part it takes through an optional `onRead` callback (#6114).
- 829d6c0: Optimize host-runtime turn startup and relay hot paths: `WeakMap`-indexed mountinfo lookups (`resolveMount` / `mountRowById`), single-snapshot host mountinfo reuse during namespace qualification, single-spawn parent-repo scratch gitignore check, hoisted `runtimeMaskOverlays`/`maintenanceMounts` resolution, zero-spawn `legacyWorkspaceNote` reuse when already resolved or missing, reduced-allocation `mountPointsUnder`/`scanForOutsideLinks`/`resolveWorkerProtection` walks, stat-verified `isStaticNativeElf` caching and single-pass mountinfo scan in `worker-rtk`, reusable scratch buffer and single-`realpath` atomic save in native observations, and single-pass header byte accounting plus zero-copy single-chunk body forwarding in the inference relay.
- 853b843: Reduce Pi worker cold-boot imports via headless Pi core module loading and a lean `@schlessera/brain-host-runtime/internal/worker-runtime` subpath; memoize routed application tool schemas, built-in relay origins, and stat-verified clean extension inspections; add strict streaming delta frame fast-path parsing, cached grant inputs, pure-append receipt persistence, targeted brain reindexing, and overlapped startup admission.
- 7c04abe: A malformed `ssrf.allowRanges` entry in the host's `web-search.json` no longer stops the host web executor from launching (#6480). The entry allows no range, the valid entries still apply, and the host log reports each malformed entry once (`web executor configuration: ignored a malformed ssrf.allowRanges entry`). A non-string entry, an `allowRanges` that is not a list and an `ssrf` that is not an object are reported the same way instead of being dropped silently. An allow range's prefix must now be plain decimal digits: `10.0.0.0/` and `10.0.0.0/8/24` are malformed rather than read as `/0` or `/8`.
- 7c04dcf: Clean up internal package exports, React ref/effect patterns, and workspace manifest metadata without changing any public API surface or runtime contract:

  - Remove unused internal exports and dead declarations across all 22 workspace packages and enroll every package in the unused-exports gate.
  - Resolve all grandfathered `react/refs` and `react/set-state-in-effect` diagnostics in `@schlessera/brain-ui-kit` and `@schlessera/brain-ui-react` (burning the React ratchet baseline to zero and enabling both rules in `.oxlintrc.json`) while keeping public component signatures unchanged.
  - Normalize package manifests (`keywords`, `engines`) and align drifted `@types/bun`, `@modelcontextprotocol/sdk`, `@anthropic-ai/claude-agent-sdk`, `@types/react`, and `micromark-util-decode-string` dependency ranges.

- 4721bc7: Speed up fresh UI SQLite database initialization and write-worker channel startup by caching migration reads per directory signature, batching contiguous same-schema fresh-database migrations in filename order, prefetching queued write-worker channel modules in arrival order, and narrowing internal barrel imports on the write-worker path.
- 726e660: Reduce process startup time for maintenance commands, including the Git scratch check, and for separate-identity worker control requests.
- fc6f8a9: Reduce startup time for Btrfs workers and separate worker identities. Avoid duplicate directory metadata reads when checking scratch and writable workspaces.

  If your worker identity helper pins the exact Btrfs filter program, refresh its trusted copy with this update.

- Updated dependencies [9fd86bc]
- Updated dependencies [233edda]
- Updated dependencies [f883a43]
- Updated dependencies [f87c007]
- Updated dependencies [f87c007]
- Updated dependencies [986b110]
- Updated dependencies [b6fd237]
- Updated dependencies [67b7f27]
- Updated dependencies [bb93268]
- Updated dependencies [5b91bd7]
- Updated dependencies [5f97231]
- Updated dependencies [fc2ef46]
- Updated dependencies [e721cd1]
- Updated dependencies [7cd4954]
- Updated dependencies [3a60e66]
- Updated dependencies [ef4c73e]
- Updated dependencies [aa49350]
- Updated dependencies [5a7208d]
- Updated dependencies [6ae2e62]
- Updated dependencies [6e2db28]
- Updated dependencies [661bac4]
- Updated dependencies [e77f5d7]
- Updated dependencies [3d6d418]
- Updated dependencies [f1eeaf2]
- Updated dependencies [507f2a2]
- Updated dependencies [7c0a91b]
- Updated dependencies [f9cd943]
- Updated dependencies [7ec3f10]
- Updated dependencies [0235153]
- Updated dependencies [97125c3]
- Updated dependencies [1452829]
- Updated dependencies [6b9d026]
- Updated dependencies [f825b91]
- Updated dependencies [b9774d6]
- Updated dependencies [b52737b]
- Updated dependencies [ba3b423]
- Updated dependencies [90e61d2]
- Updated dependencies [83d1af8]
- Updated dependencies [b196541]
- Updated dependencies [b9931da]
- Updated dependencies [bb0fff5]
- Updated dependencies [ffd69ab]
- Updated dependencies [5aeca06]
- Updated dependencies [c5ac6ae]
- Updated dependencies [4c96fe4]
- Updated dependencies [3dff7c9]
- Updated dependencies [82956dc]
- Updated dependencies [9575794]
- Updated dependencies [5aeca06]
- Updated dependencies [5843379]
- Updated dependencies [ad722f4]
- Updated dependencies [ddd520b]
- Updated dependencies [742c065]
- Updated dependencies [803eafe]
- Updated dependencies [4d8b0c4]
- Updated dependencies [ea3f4f0]
- Updated dependencies [93767fc]
- Updated dependencies [d2bf23e]
- Updated dependencies [e01a272]
- Updated dependencies [c718a39]
- Updated dependencies [b47218f]
- Updated dependencies [f0eba57]
- Updated dependencies [38ddcb9]
- Updated dependencies [f242a00]
- Updated dependencies [ec47761]
- Updated dependencies [8474b69]
- Updated dependencies [8474b69]
- Updated dependencies [6da2946]
- Updated dependencies [871a111]
- Updated dependencies [64a1c3d]
- Updated dependencies [600c760]
- Updated dependencies [50c2383]
- Updated dependencies [efd8888]
- Updated dependencies [7aeb196]
- Updated dependencies [656a969]
- Updated dependencies [6001a8e]
- Updated dependencies [78ba8e4]
- Updated dependencies [f16f40f]
- Updated dependencies [5687894]
- Updated dependencies [aa136a3]
- Updated dependencies [0cb4ec8]
- Updated dependencies [89144db]
- Updated dependencies [4d4a992]
- Updated dependencies [108947d]
- Updated dependencies [295da93]
- Updated dependencies [65fecee]
- Updated dependencies [bb81b86]
- Updated dependencies [d9f72c8]
- Updated dependencies [9649357]
- Updated dependencies [ef5decc]
- Updated dependencies [b1f930a]
- Updated dependencies [65fecee]
- Updated dependencies [ef5decc]
- Updated dependencies [65fecee]
- Updated dependencies [5327c8b]
- Updated dependencies [92490b5]
- Updated dependencies [ce63667]
- Updated dependencies [e3e527a]
- Updated dependencies [1f042b1]
- Updated dependencies [a5f73f8]
- Updated dependencies [c462d30]
- Updated dependencies [aeeb7af]
- Updated dependencies [1b82ed3]
- Updated dependencies [7c04dcf]
- Updated dependencies [a60387b]
- Updated dependencies [4721bc7]
  - @schlessera/brain-ui-sdk@0.46.0
  - @schlessera/brain-common@0.46.0

## 0.45.1

### Patch Changes

- @schlessera/brain-ui-sdk@0.45.1
- @schlessera/brain-common@0.45.1

## 0.45.0

### Minor Changes

- 14b735a: The backend-authoring toolkit rule is enforced (#5256): what both shipped backends imported from `@schlessera/brain-ui-sdk/internal` is now public and `@experimental`. `@schlessera/brain-ui-sdk/server` adds `describeClient`, `promptPrefixFingerprint`, `sessionPromptContext`, `sessionPromptContextLocation`, `SessionPromptFacts`, `sessionReplay`, `sessionReplayLocation`, `projectConversationGuidance`, `toolAdmissionSafety`, `safetyAdmissionRefusal`, `AdmissionSafety`, `AdmissionSafetySnapshot` and `AGENT_INFERENCE_CREDENTIAL_ENV`. `@schlessera/brain-host-runtime` adds the worker-execution helpers `compileWorkerCommandPolicy`, `denyWorkerCommand`, `requestPolicyPermission`, `workerCommandPolicyNote`, `CompiledWorkerCommandPolicy`, `WorkerCommandPolicy`, `WorkerCommandRule`, `workerExecHelpers`, `workerProviderCredentials`, `workspaceWriteRefusal` and `RTK_WORKER_ENV`. They leave the SDK's `/internal` entry (no compatibility promise), with its copies of names already public on `/server`. `@schlessera/brain/module` adds `parseFrontmatter`, `FrontmatterParseOptions` and `ParsedFrontmatter`; the jobs, finance and travel modules use it, and jobs and finance no longer depend on `@schlessera/brain-common`. Behaviour is unchanged.
- add6266: **Breaking (#5256, maintainer Re-ruling 7 and the option A ruling on #5256):** the Linux worker sandbox and launcher, the maintenance worker, the egress proxy, the provider and inference relays and the root-owned native Btrfs storage service move out of `@schlessera/brain-ui-sdk` into the new lockstep package `@schlessera/brain-host-runtime`. Their behaviour is unchanged.

  - **`handleRequestImageMask` and `ImageMaskHandlerOptions`** leave `@schlessera/brain-ui-sdk/server`; import them from `@schlessera/brain-host-runtime`.
  - **The `brain-native-store` bin** now ships in `@schlessera/brain-host-runtime`; a host install that runs the storage service must install that package instead of `@schlessera/brain-ui-sdk`.
  - The runtime's first-party names move from `@schlessera/brain-ui-sdk/internal` to `@schlessera/brain-host-runtime/internal` (no compatibility promise). The type declarations the SDK's own `@internal` and `@experimental` fields name stay in the SDK and are re-exported by the host runtime.
  - The hosted server and both backends depend on the new package; the `brain` CLI and core do not.

### Patch Changes

- ca9f65a: Qualify governed turn admission's private-state isolation via filesystem and Btrfs subvolume boundary identity (`stateBoundary.mode: "boundary"`) when operational state roots live on a distinct supported filesystem or sibling Btrfs subvolume from a verified native brain subvolume, skipping warm directory walks while preserving symlink/containment checks, mount-topology requalification, monotonic symlink-retarget pinning, fail-closed fallback to `"walk"`, and full walks for synchronous maintenance launches (#4301).
- c7717da: Attribute structured Claude `Grep` content rows only to filenames proven against the worker's stable checkpoint view and runtime-reported working directory (#4347, #4943, #4608).

  - Thread runtime hook `cwd` through `inputSafety.begin` and `inputSafety.result`; missing or conflicting working directories cannot certify relative candidates.
  - Resolve candidate paths through a single host view resolver backed only by immutable strict/restricted checkpoints (never a governed live brain), honoring the private index over `.brain-index`, hidden `.git`, empty `.brain-cache`, provider folder and visible masks, `.env*` masks, `readPaths`, `maskPaths`, and symlinks without pre-normalizing `..`.
  - Retain unknown coverage on filename-less single-file `Grep` rows with an apparent candidate unless the searched path is proven to be a directory or verified line-by-line against an immutable note.
  - Retain synthetic marked joined-filename signals and conservative unknown coverage on multi-line structured `Grep` content while preserving ordinary directory matches and product mark-path restrictions.

- ec16d30: Long-running servers no longer accumulate per-run and per-session state that nothing will read again (#5263). The activity stream forgets an ended run's session once 256 newer runs have ended, and every run once nobody is subscribed; a live run is never forgotten while anyone listens. The stuck-run watchdog forgets a flagged run once it ends, and the stored notice still prevents a second one. A session's retry generation and invalidation are forgotten once none of its retry writes is in flight; a session whose clear failed stays invalidated. Without a capable client, a network grant change keeps a session for the next sync only while it has grants to send or a sent grant to retract. The Claude backend keeps at most 64 idle sessions' native file observations in memory, forgetting the least recently used only when their next turn restores them exactly from host storage; `NativeFileVersions.restorable()` says whether it would.
- 4f1a57a: The helper process that checks `workspaces/` for a backend's historical workspace note (#5307) now loads only the workspace check and its link walk: 4 modules instead of about 488, where it had reached the SDK's whole `/internal` and `/server` barrels since the runtime moved to this package. Its result, arguments, working directory and empty environment are unchanged.
- 65bb1e4: Apply mechanical formatting to workspace source files.
- Updated dependencies [5af6897]
- Updated dependencies [8e35d4c]
- Updated dependencies [087ffdd]
- Updated dependencies [be9f6f4]
- Updated dependencies [e3bf372]
- Updated dependencies [95a68ef]
- Updated dependencies [9e0e736]
- Updated dependencies [d7f8a2f]
- Updated dependencies [d64f893]
- Updated dependencies [86003b2]
- Updated dependencies [4c541ad]
- Updated dependencies [cc326cc]
- Updated dependencies [ee55de1]
- Updated dependencies [1140799]
- Updated dependencies [60d7967]
- Updated dependencies [3aadc8d]
- Updated dependencies [141c243]
- Updated dependencies [c67d588]
- Updated dependencies [ade18f3]
- Updated dependencies [969a020]
- Updated dependencies [a94e8f0]
- Updated dependencies [134c0ee]
- Updated dependencies [eef14f5]
- Updated dependencies [248db5e]
- Updated dependencies [5270e30]
- Updated dependencies [c7717da]
- Updated dependencies [8688349]
- Updated dependencies [69b51f1]
- Updated dependencies [8688349]
- Updated dependencies [3778181]
- Updated dependencies [8688349]
- Updated dependencies [3b3c1be]
- Updated dependencies [3b3c1be]
- Updated dependencies [4563491]
- Updated dependencies [d1316ea]
- Updated dependencies [7205b47]
- Updated dependencies [b26ba78]
- Updated dependencies [e802981]
- Updated dependencies [8f56a3e]
- Updated dependencies [e802981]
- Updated dependencies [c5b1e88]
- Updated dependencies [c29fd0f]
- Updated dependencies [c29fd0f]
- Updated dependencies [e802981]
- Updated dependencies [b26ba78]
- Updated dependencies [93908f4]
- Updated dependencies [b26ba78]
- Updated dependencies [b26ba78]
- Updated dependencies [c29fd0f]
- Updated dependencies [c29fd0f]
- Updated dependencies [a07a36a]
- Updated dependencies [a07a36a]
- Updated dependencies [b26ba78]
- Updated dependencies [788bee7]
- Updated dependencies [788bee7]
- Updated dependencies [e70862d]
- Updated dependencies [a025c93]
- Updated dependencies [d3ad92a]
- Updated dependencies [2050ebc]
- Updated dependencies [2770d2f]
- Updated dependencies [d51b3da]
- Updated dependencies [b528a1b]
- Updated dependencies [b528a1b]
- Updated dependencies [b528a1b]
- Updated dependencies [82b4117]
- Updated dependencies [9d08dc1]
- Updated dependencies [ad56343]
- Updated dependencies [14b735a]
- Updated dependencies [add6266]
- Updated dependencies [e9c58ff]
- Updated dependencies [d726a23]
- Updated dependencies [00e9dea]
- Updated dependencies [b7b087d]
- Updated dependencies [35217d2]
- Updated dependencies [c25417e]
- Updated dependencies [2a8f7e0]
- Updated dependencies [5530438]
- Updated dependencies [7cba33a]
- Updated dependencies [2801c64]
- Updated dependencies [0b4e96f]
- Updated dependencies [248f512]
- Updated dependencies [151f910]
- Updated dependencies [76621b2]
- Updated dependencies [1ea2609]
- Updated dependencies [4e6a2d8]
- Updated dependencies [5270e30]
- Updated dependencies [81cdb77]
- Updated dependencies [d33dec3]
- Updated dependencies [8d7dd90]
- Updated dependencies [c82e30a]
- Updated dependencies [3715b29]
- Updated dependencies [00e9dea]
- Updated dependencies [d6da8bf]
- Updated dependencies [a9bcdbd]
- Updated dependencies [a3395c4]
- Updated dependencies [7e861bd]
- Updated dependencies [ec48573]
- Updated dependencies [4d37694]
- Updated dependencies [d6426a7]
- Updated dependencies [a75d54a]
- Updated dependencies [a09942a]
- Updated dependencies [f036133]
- Updated dependencies [edf1a3b]
- Updated dependencies [a7169cb]
- Updated dependencies [0ef4dff]
- Updated dependencies [65bb1e4]
- Updated dependencies [dbcab64]
- Updated dependencies [eec6847]
- Updated dependencies [f3cfcba]
- Updated dependencies [723280e]
- Updated dependencies [a3395c4]
- Updated dependencies [c2b42d7]
- Updated dependencies [00e9dea]
- Updated dependencies [571858f]
- Updated dependencies [4e65995]
- Updated dependencies [23e3288]
- Updated dependencies [c0bce42]
- Updated dependencies [e4d4ac8]
- Updated dependencies [c156dc2]
- Updated dependencies [da1f3ab]
- Updated dependencies [a3395c4]
- Updated dependencies [2bd9041]
- Updated dependencies [da1f3ab]
- Updated dependencies [a3395c4]
- Updated dependencies [a3395c4]
- Updated dependencies [a3395c4]
- Updated dependencies [a3395c4]
- Updated dependencies [00e9dea]
- Updated dependencies [a3395c4]
- Updated dependencies [33eff27]
- Updated dependencies [47a345b]
- Updated dependencies [29203c4]
- Updated dependencies [5a0ce18]
- Updated dependencies [5abac4c]
- Updated dependencies [3f8ff29]
- Updated dependencies [98a15b9]
- Updated dependencies [81c8fd1]
- Updated dependencies [8a197a1]
- Updated dependencies [f9b8dde]
- Updated dependencies [14d6986]
- Updated dependencies [dd50bf0]
- Updated dependencies [e2c22ad]
- Updated dependencies [185f04c]
- Updated dependencies [00e9dea]
- Updated dependencies [4ff63be]
- Updated dependencies [223ca15]
- Updated dependencies [0ec44c4]
- Updated dependencies [1619741]
- Updated dependencies [c4eae98]
- Updated dependencies [13f21db]
- Updated dependencies [297f6a7]
- Updated dependencies [3715b29]
- Updated dependencies [3715b29]
- Updated dependencies [eec6847]
- Updated dependencies [c648b93]
- Updated dependencies [a3395c4]
- Updated dependencies [a3395c4]
- Updated dependencies [713e956]
- Updated dependencies [132505f]
- Updated dependencies [22af57c]
- Updated dependencies [2a09d3b]
- Updated dependencies [a3395c4]
- Updated dependencies [820ee69]
- Updated dependencies [7e69bfd]
- Updated dependencies [a3395c4]
- Updated dependencies [b1843c5]
- Updated dependencies [aa95dab]
- Updated dependencies [e40cd41]
- Updated dependencies [70970e4]
- Updated dependencies [18a0ba3]
- Updated dependencies [0fa5851]
- Updated dependencies [c147ba4]
- Updated dependencies [46085b2]
- Updated dependencies [a3395c4]
- Updated dependencies [3fce93b]
- Updated dependencies [41b6221]
- Updated dependencies [0f6476d]
- Updated dependencies [524986d]
- Updated dependencies [00e9dea]
- Updated dependencies [5b00663]
- Updated dependencies [bbf4892]
- Updated dependencies [6f62b24]
- Updated dependencies [2f8f11d]
- Updated dependencies [f7eb0e4]
- Updated dependencies [86dff9e]
- Updated dependencies [a947ff1]
  - @schlessera/brain-ui-sdk@0.45.0
  - @schlessera/brain-common@0.45.0
