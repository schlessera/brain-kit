---
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": patch
---

**Breaking:** a kit component draws nothing for data its caller left out. The design's demo names, rows, questions, times, counts and reasons are gone from every component, and an `AgentRunCard` or `QueueItemRow` without a `state` no longer claims to be running or claimed. All props stay optional, and a render with every value passed is unchanged.

If you relied on demo content, pass it: `EmptyState` needs its own `body` and `meta`, `SideRail` its `spendPct` and `spendText`, `TabBar` its `items`, `InlineToast` its `effect`. A dismissed `AskUserCard` or `AskUserGroupCard` needs its `lapsedNote`, and an `ActionCard` in its error state its `stateDetail`. A `""` or `[]` you passed only to blank a demo value can go. In the app, image mask results and a file's frontmatter no longer show an approval nobody gave, and an answered question no longer says "2m ago" without a known time.
