---
"@schlessera/brain-module-jobs": patch
---

Store the salary range BuiltIn, NoDesk, Dice and SimplyHired show on their cards, so compensation counts in the score of those jobs. Amounts in thousands (`187K-278K`) are read, hourly ranges are annualized and marked in `salary_raw`, and decimals no longer split SimplyHired's figures. Daily, weekly and monthly ranges keep their text and get no annual bounds.
