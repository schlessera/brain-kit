# A partial final worktree observation needs its own cause

The 2026-11-02 rulings on [#3208](https://github.com/schlessera/brain-kit/issues/3208)
supplement [managed worktrees](managed-worktrees.md#journal-and-scope).
When the pool refuses a checkpoint because allocation changed between
consistent measurements, the native manager keeps the broad unavailable
error and carries the precise cause separately. The journal binds it to
the worktree at the checkpoint call and to the closing turn at finish.

The cause belongs in the supported journal summary and details so a client
can explain a partial result. An internal log alone would lose that
explanation on replay. The retained fact uses logical IDs and the closing
time. It carries no path, content or native error text. Losing the optional
fact leaves the cause unknown. The normal partial marker and its fixed
storage reservation take precedence over storing the explanation.

Case 18 may report a qualified partial only for this exact final refusal
and only without another failure. Requiring every closing observation to
succeed would reject a truthful, safe refusal. Replaying a fresh identity
would describe a different turn. Neither an unavailable error nor an empty
change list proves what a failed capture would have seen. The worker read
therefore has its own successful observation before finish. Edits and tool
effects retain their independent evidence, as does the release assessment.

The rule adds no retry and changes no worker stop, root removal, ownership,
accounting or timing rule. Historical attribution in #3129 remains
inconclusive. A diagnostic sample gives no failure rate.
