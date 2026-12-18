---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-host-runtime": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-backend-pi": minor
"@schlessera/brain-ui-react": minor
"@schlessera/brain-ui-kit": minor
---

Skills can now use a third-party API token without its value ever entering the chat, the brain or a command (#5703). The owner stores a named secret, bound to exact `https:` origins and one header placement, on a masked card the new `request_secret` host tool shows, or through the owner-only `GET`, `PUT` and `DELETE /api/secrets[/:name]` routes. The host keeps it sealed (scrypt, then AES-256-GCM) in `BRAIN_UI_SECRETS_HOME` under `BRAIN_UI_SECRETS_KEY`; the home follows the Google home's placement rules and is masked in every worker view. The owner's interactive governed or strict turn's worker reaches it only through the per-turn secret relay named in `BRAIN_SECRET_RELAY_SOCKET`: a request with `x-brain-secret: NAME` and `x-brain-secret-origin: <origin>` goes to that bound origin with the value in the owner's chosen header, after an outward approval card that every secret-bearing request raises. Redirects are not followed, non-public destinations are refused unless `ssrf.allowRanges` allows them, and any echo of the value in the response is scrubbed, raw or encoded. The worker note and the capture tool's brief now say where credentials must not go and what to do when one is pasted. New sessions get the tool; existing sessions keep their roster. Without the home and key, secrets are unavailable with the reason and the server boots as usual.
