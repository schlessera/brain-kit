---
"@schlessera/brain-ui-server": minor
---

`GET /api/activity/turn-timings/summary`, `POST /api/status/safety-recording/recover` and the `safetyRecording` field of `GET /api/status` now answer the host's owner by the rule the Google tools and the Activity aggregates use: an owner login under any auth mode, and the operator under the `none` and `tailscale` auth modes. Under those two modes the only person using the host can now read the turn timing summary, see a latched safety recorder and run its recovery, where before they were refused. A proxy user and a delegated agent login are still refused with `403 { error: "Owner access required" }` and never receive the field. When the owner rule cannot be read, that one request is answered as for anyone else and the failure is logged by its error class. No response changes shape.
