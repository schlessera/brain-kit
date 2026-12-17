---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-backend-pi": minor
"@schlessera/brain-host-runtime": minor
"@schlessera/brain-ui-server": minor
---

A safety admission refusal now says why (#5711). Instead of one "Safety or authority changed before admission" text for every cause, a refused tool call gets one fixed text per cause: recording still in progress (retrying is safe), recording unavailable (stop and tell the user), the turn's authority, scope or policy changed, this call's own admission state is invalid (retry as a new call), or evidence or trust changed since the call was checked. Each still says that nothing ran and names no host, path or revision. Which calls are admitted or refused is unchanged.

`@schlessera/brain-ui-sdk/server` adds `SafetyAdmissionCause`, `SAFETY_ADMISSION_REFUSALS`, `safetyAdmissionRefusalCause`, `readAdmissionSafety`, `reportSafetyRefusal` and `AdmissionSafetySnapshot.callAdmissionValid` (additive). `STALE_SAFETY_ADMISSION` is kept as the authority-changed text; a caller that compared against it to detect any safety refusal uses `safetyAdmissionRefusalCause` instead. A safety state the host cannot read now refuses with the recording-unavailable text rather than the host's own error message. A tool id reused under another tool name refuses as an invalid call. A snapshot without its recorder detail is never told to retry. Pi's native file check that fails after the file was already written says the change stands instead of claiming nothing ran. An owner's denial whose text is exactly a host safety text reaches the agent as "The owner denied this request."

The Claude and Pi backends report each safety refusal as a `permission_denied` activity event, so the call's Activity span reads as denied, its `approval_decision` event carries `safetyCause`, and its roadblock signature ends `permission_denied safety <cause>`. A card withdrawn for a safety cause carries `safetyCause` on its `approval_expired` Activity event and on its `safety_admission_expired` governance event, so a Network card withdrawal records its cause too. Network card withdrawals report the cause that withdrew them: evidence changed for a new taint class or revision, recording unavailable or authority changed otherwise.

A keyless two-turn test now drives a follow-up turn's first Edit of a file the previous turn changed with `sed -i` through the real safety writer, collector and Claude permission wiring (#5689). On current main, only the native file-version guard refuses that Edit, which is correct because the file changed after the agent's last Read. No hook answers with a safety admission text, and after a fresh Read the Edit is admitted.
