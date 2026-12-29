---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-ui-react": patch
---

A retained checkout receipt damaged outside the product no longer breaks its turn's history, the next capture of its checkout, the end of a running turn or reclaiming its storage. It is replaced by its recorded cause, one commit per receipt, when the journal opens or its turn ends. Until then its turn reads as partial and names the receipt. Before and after that, the checkout's next capture starts from its own commit rather than from an endpoint older than the damage.
