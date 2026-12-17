---
"@schlessera/brain-ui-react": patch
---

Fixes mount-time storage history refresh and chart clock races in `StorageTab` (Refs #6459):

- `StorageSession` (`packages/ui-react/src/components/settings/storage-tab.tsx`) no longer calls `refreshGuidance()` on the initial `null -> loaded` inventory status arrival (which already runs alongside `useStorageGuidance`'s mount refresh), reserving it for subsequent measurement transitions.
- `StorageHistorySection` and `appUsage` read `historyNow` from guidance/history arrival timestamps (`Math.max(guidance.guidanceReceivedAt ?? 0, guidance.historyReceivedAt ?? 0)`, falling back to `openedAt`) rather than `statusTickNow` or `view.statusReceivedAt`, so neither an independent `/api/storage` inventory response nor `view.snapshot.staleAfter` can advance the history chart clock ahead of `guidance.history`, while `statusNow` avoids pinning to `openedAt` when guidance is unavailable.
