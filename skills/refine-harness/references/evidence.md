# Evidence behind refine-harness rules

`SKILL.md` has the rules. This file has the incident or the measurement behind two of them.

## A general rule that moves into a skill stays in the agent's memory as its own case

This is case 4 under "Where a lesson goes".
On 11-20 a move deleted seo's copied-cookies incident and search-product-misc's c226 and c191 entries, and the next d3 memory run found all three lost from their ideal in `~/work/agent-memory/ideal.json`.

## Rules that break something come first in a file

This is step 1 of "Editing a skill".
A fresh agent reads a long file only through its first 6,000 to 9,000 characters: in the p432 fresh-session runs of 11-29 agents piped a 45,000 character skill through `head -c 6000`, the agent of run 7 never reached a landing page rule deep in it, and the agent of run 8 reached it only after the first paragraph named its section (`~/work/p432-ui-section-rule/runs.json`).
