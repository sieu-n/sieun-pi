# d13 runbook: the core wiki holds no agent leftovers

The owner asked on 12-05 (#dev-api-portal p101, mx9cf0s5, c283): "the core wiki MUST be super clean no agent-artifacts ... audit the whole core wiki every day, then not just fix it but teach subagent how to fish."

The duty's helper, `core-wiki.ts`, prints the lights from the ledger before this job starts. This job reads today's share of pages, folds the verdicts into the ledger and fixes the cause of each new leftover.

```mermaid
flowchart TD
  A[plan] --> B[one reader per chunk]
  B --> C[check each rows file]
  C --> D[merge]
  D --> E[fix each cause]
  E --> F[report]
```

## Steps

Run every command from `~/.local/share/sieun-pi-apps-chat/current/apps/chat`.

1. Run `node --import tsx scripts/duties/core-wiki.ts plan`. It prints the round folder and writes one chunk file per 12 pages of one folder unit.
2. Start one reader subagent per chunk file. Its task names `scripts/duties/core-wiki-reader.md` in the release, the round folder and its chunk id, and it writes `<round>/rows/<id>.json`.
3. Read every rows file yourself. Open each leftover page and each current page whose `why` names a dated section, and correct a row you disagree with.
4. Run `node --import tsx scripts/duties/core-wiki.ts merge <round>`. It names each planned path that got no row, so start a reader for those and merge again.
5. For each new leftover, find what let it through, then fix that cause, as the table below says.
6. Run the helper once more with no mode and report its lights, the leftovers by writer and the causes you fixed.

## Who moves a leftover

The merge writes the leftover rows to `~/.pi/agent/chat/agents/ag_agent-factory/wiki-leftovers.json`. Each agent's Area review reads its own rows there and moves its pages in its tidy, so this job moves only agent factory's own pages.

Move a page with `POST http://127.0.0.1:5184/wiki/api/agent/move` and JSON `{path, to, author}`. The old path keeps a redirect, so old links still open.

## Where each cause gets fixed

| Cause | Fix |
| --- | --- |
| A wiki guide line allows the page, or no line covers it | Send the exact new line to the agent factory work thread for sieun-pi `skills/wiki`. |
| An agent's duty or brief told it to gather pages into the app folder | Send the agent factory work thread the duty's new text for that agent. |
| A helper under `apps/chat/scripts/duties` read green with the page there | Fix the helper in this job and release it. |
| Another agent's helper read green | Send the work thread the fix text for that agent. |

## Numbers

A full pass takes 7 days. Each round reads every page that changed or has no verdict, then the pages read longest ago up to a seventh of the core wiki, about 165 of 1,151 files on 12-05. The third light counts a page with no verdict newer than its last change and 7 days.
