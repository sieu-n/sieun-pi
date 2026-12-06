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
4. Run `node --import tsx scripts/duties/core-wiki.ts merge <round>`. It names each planned path that got no row, so start a reader for those and merge again. It also judges every non-page file, as the section on them says.
5. For each new leftover, find what let it through, then fix that cause, as the table below says.
6. Run the helper once more with no mode and report its lights, the leftovers by writer and the causes you fixed.

## Who moves a leftover

The merge writes the leftover rows to `~/.pi/agent/chat/agents/ag_agent-factory/wiki-leftovers.json`, each with its `mover`. The mover is the agent whose brief names that one page, else the writer when it is a sw factory agent, else the agent the reader named from the agents' briefs as the folder's owner. Each agent's Area review reads its rows there and moves those pages in its tidy.

This job moves every row whose mover is empty, plus agent factory's own rows, to the row's `move_to`. When a row has `keep_facts`, put those facts on its page first, and start that page when it does not exist, then move the rest. A row with `keep_facts` stays listed after its page left the core wiki until each fact has an answer. No edit of the facts' page closes it, by its mover or anyone else.

1. `plan` puts the facts' page of every open row into the round, and its reader answers each fact found or missing, as `core-wiki-reader.md` says.
2. `merge` records each found fact on the row and closes the row once no fact is left. It prints each closed row, and the round's `facts_closed` keeps its answers.
3. When a mover's Area review report drops facts, with one line why for each, record them with `node --import tsx scripts/duties/core-wiki.ts answer <row path> <drops.json>`. The file holds `[{"fact": <number from 1 or the fact's text>, "why": "<line>"}]`, and `--by` names who dropped them, the row's mover by default.

A "none kept" answer is a drop of every fact with its reason. A fact the mover says it placed waits for the next reader of its page. Never set `keep_facts` to null by hand. `merge` puts back every open fact that the last merge wrote and the ledger lost since, and prints each row as `facts restored`.

A page with no owner goes to `archive/<old path>`, because no agent's notes folder takes it, and propose to the work thread which agent's brief should claim its folder.

The file's `parts` list holds current pages with a `leftover_part`, such as a dated review in the top half. Its mover cuts that part in place.

Move a page or a data file, such as an image, a `.jsonl` or a `.csv`, with `POST http://127.0.0.1:5184/wiki/api/agent/move` and JSON `{path, to, author}`. A page's old path keeps a redirect, so old links still open, and the move relinks every page that linked it, so drop a core index's line for a page that left the core.

A data file moves with its bytes as they are, and the same call repoints every current page that names it. A 409 names each page that names the file in a form the move cannot repoint, such as a CSS `url()`, so fix that page and move again.

## New pages beside an older page

`plan` marks each page first written in the 24 hours before it, and its reader names `covered_by`, the older current page that already covers its subject, as `core-wiki-reader.md` says. Merge makes such a row a leftover with its writer as mover, and the leftovers light counts it as a new page whose facts belong on an older page. On 12-05, 3 of 3 fresh agents asked to record how a revoked API key is refused made a new page beside apps/api-portal/platform/auth-keys.html.

For such a row whose mover is empty or agent factory, put each fact the older page lacks on it as a section, then supersede the new page to it with `POST /wiki/api/agent/supersede {path, by, author}`. For each counted page, read what made its writer start a page, and send the agent factory work thread the wiki guide line that let it through, as the table below says.

## Non-page files

The merge also judges every file under a core folder that the wiki's index does not list, such as an image, a `.jsonl`, a `.csv` or a script. Run `node --import tsx scripts/duties/core-wiki.ts files` to judge only these again.

A file is in use when a current page names its path, a glob that matches it, or a folder holding it written with its closing slash. A data file under an experiment folder whose nearest page is current is that page's run data and stays, but a script there stays only when something names it. Tracked code that names a path after `content/` keeps it too, such as the wiki engine's run store `experiments/runs/`. Every other file is a leftover, and a `.pyc` always is.

The rows go to the ledger's `files` list and the leftover ones to the `files` list of the leftovers file, each with its `mover` and `move_to`. They count inside the leftovers light and the no-verdict light. A file round over 36 h old reads "files not measured" in both.

Each agent's Area review hands its leftover files to it, one item per folder inside the red tidy item. This job moves the files whose mover is empty, with the same move call as a page.

A file whose `move_to` says its target holds the same bytes, or a file with nothing in it to keep, is deleted, never moved. Delete it with `DELETE http://127.0.0.1:5184/wiki/api/agent/page?path=<path>&author=<who>&summary=<one line why>`, or `wiki.delete(path, summary)` in Python, which keeps its bytes in the trash with a revision. A 409 lists in `pages` each current page that still names the file, so point each at the kept copy first and delete again. Never remove a file on disk or park it in a notes folder, as API portal's tidy parked 16 images in `notes/dupes/` on 12-06.

Claims come from `owners/<agent>.json` in the duty folder, one per agent, as `{agent, claims}`. Read each live agent's brief at `http://127.0.0.1:5184/wiki/raw/agents/<slug>/brief.md`, and write one `{"folder": "<path>"}` for each wiki folder it says it owns and one `{"page": "<path>.html"}` for each single core page it says it keeps, with the brief's line as `brief_line`. Update the file when a brief claims or drops a folder or a page.

A page claim wins over every folder claim and over the writer, so a page one agent keeps inside another agent's folder goes to the agent that keeps it. A file takes the claim on its own path first, then the longest claimed folder holding it.

## Where each cause gets fixed

| Cause | Fix |
| --- | --- |
| A wiki guide line allows the page, or no line covers it | Send the exact new line to the agent factory work thread for sieun-pi `skills/wiki`. |
| An agent's duty or brief told it to gather pages into the app folder | Send the agent factory work thread the duty's new text for that agent. |
| A helper under `apps/chat/scripts/duties` read green with the page there | Fix the helper in this job and release it. |
| Another agent's helper read green | Send the work thread the fix text for that agent. |

## Numbers

A full pass takes 7 days. Each round reads every page that changed or has no verdict, then the pages read longest ago up to a seventh of the core wiki, about 165 of 1,151 files on 12-05. The third light counts a page with no verdict newer than its last change and 7 days.
