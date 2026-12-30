---
"@schlessera/brain-module-jobs": patch
---

Report postings a job board sent without an id, title or company. The RemoteOK, Remotive, Working Nomads and We Work Remotely boards name each missing field with its count, leave those postings out of `jobs_found`, and no longer lose the rest of a feed to one unreadable posting or date. BuiltIn, NoDesk, Dice and SimplyHired report how many cards carried no company and are stored as `Unknown`. Dice no longer stores a card's location as its company. A date that RemoteOK, Remotive or Jobgether sent and that cannot be read is dropped and counted instead of stored, and a stored cursor that is not an ISO date no longer outlasts newer postings. A RemoteOK, Remotive, Working Nomads or Jobgether posting with a field of the wrong type, such as an object for a description, is left out and counted instead of ending the run for every board, and no longer costs the other Jobgether postings. Tags stored in another shape no longer stop scoring.
