---
"@schlessera/brain-module-jobs": patch
---

Store the salary range BuiltIn, NoDesk, Dice and SimplyHired show on their cards, so compensation counts in the score of those jobs. Amounts in thousands (`187K-278K`) are read, hourly ranges are annualized and marked in `salary_raw`, and decimals no longer split SimplyHired's figures. Daily, weekly and monthly ranges keep their text and get no annual bounds. Figures that are not the pay (a bonus percentage, a contract length, `401k`, a range labelled as a bonus or paid per shift) give no bounds, and neither do two figures for different periods, dollars of another country are not stored as USD, and a SimplyHired card never takes the salary of the card after it. SimplyHired also reads thousands and a unit after each figure, and no longer takes a job type or place from a card's skill and benefit chips.
