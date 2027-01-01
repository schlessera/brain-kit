---
"@schlessera/brain-ui-server": patch
---

Fixed a database migration that failed halfway being recorded as applied on Bun versions before 1.4.4 (#6916). A failed copy could be followed by the removal of the table it copied from, which lost the rows. The host now stops at the first statement that fails, restores the database as it was and reports the error; a corrected migration then runs once.
