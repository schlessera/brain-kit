---
"@schlessera/brain-host-runtime": patch
---

A prepared native output, and a native maintenance stage, is now deleted once its worker's end is confirmed, including by a later retry of the broker's close, instead of staying bound to the exit's refusal until the server restarts. Its stage, checkpoint reference and output-staging capacity are then released. An exit refused with its cleanup unconfirmed stays that execution's result: the stage is still never published and runs no further command. An exit that fails with an ordinary error while the worker's end is unknown no longer lets the stage be deleted before a close confirms that end.
