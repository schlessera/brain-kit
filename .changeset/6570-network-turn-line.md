---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
---

A turn's network use is one line at the turn (#6570). With a standing network grant, every connection used to add its own "Allowed by your session grant" row under the last message, and a busy turn pushed the conversation off a phone's screen. The line now says how many connections were allowed and to how many sites, and names anything that was denied, expired or withdrawn. Opening it lists each site, how many connections it got and what allowed them. The host keeps the counts with the chat, so they are still there after a reload; it sends them as `network_turns` to clients that declare `networkTurns`. A card you deny now reads "Denied", not "Withdrawn". The kit exports the line as `NetworkTurnSummary`.
