---
"@schlessera/brain-module-jobs": patch
---

Report postings a job board sent without an id, title or company. The RemoteOK, Remotive, Working Nomads and We Work Remotely boards name each missing field with its count, leave those postings out of `jobs_found`, and no longer lose the rest of a feed to one unreadable posting or date. BuiltIn, NoDesk, Dice and SimplyHired report how many cards carried no company and are stored as `Unknown`. Dice no longer stores a card's location as its company.
