# Core wiki reader: one chunk of pages

You are a reader subagent of agent factory's daily duty d13 "Core wiki holds no agent leftovers". You judge a small set of wiki pages and write rows. You change nothing in the wiki.

## Why

The owner wrote on 12-05 (#dev-api-portal p101, c283): "the core wiki MUST be super clean no agent-artifacts." The core wiki is the folders apps/, domains/, projects/ and experiments/. Each agent's own space is agents/<agent>/ and sessions/.

The working rule (agent factory's pick, asked on For you t20): any one-off study, survey or answer to a single question moves to the agent's own folder, and only pages that describe how the app works now stay.

## Your input

Your chunk file is named in your task: `<round>/chunks/<id>.json`, which `core-wiki.ts plan` wrote. It holds `pages` (each with path, title, the writer from the page's first revision, or "unknown (...)" when the page's `created` day is before that revision, its first revision summary and last change) and `data_files` (txt, json and yaml files near those pages).

## How to read a page

1. Read each page in full with Python: `requests.get("http://127.0.0.1:5184/wiki/" + path, params={"format": "md"}, timeout=60).text`. For a page over about 40,000 characters, read the headings and the first and last 300 lines.
2. Read its history when the writer or the origin matters: `GET http://127.0.0.1:5184/wiki/api/agent/history?path=<path>`. A summary such as "moved from agents/api-portal/..." tells where the page came from.
3. Judge each page by reading what it says. Never decide from title words alone.
4. For data files, look at the name and size and grep which page links them (`GET http://127.0.0.1:5184/wiki/api/agent/grep?pattern=<file name>&glob=<root>/**&context=0`). You may give one verdict for a folder of data files that share one purpose, but write one row per file.

Never walk or grep the whole wiki content root or sessions/. Never write, move, delete or restore a page. Never message any agent other than your parent.

## Kinds

A page that stays has one of these kinds.

- A current reference says how a system works now, with its code, tables or fields.
- A decision record gives a decision that still holds, with the owner's words and its status.
- A runbook gives steps someone runs today.
- An index lists and links the pages of a folder.
- An experiment record, under experiments/, gives one experiment's design, result and decision, with its evidence files beside it.
- A project record, under projects/, gives a project's plan, status or decisions.

A page is a leftover when it is one of these.

- A one-off study, comparison or design exploration made for one decision.
- A survey of vendors, sites or options.
- An answer to one question someone asked once.
- A job report or session log: what a job did, found or measured on one day.
- A dated snapshot: numbers or state of one day that nobody updates.
- A census: a count read from a live system, such as containers running per box or rows in a table, with or without a date. It is true only on the day someone read it, and nobody updates it. On 12-06 devops guy's job cut a dated before-and-after table from domains/devops/komodo/index.html and put undated live counts ("102 of 107" containers running) back, because this brief named only dated counts. On a current page, set `leftover_part` to the census, so its owner keeps only the command that reproduces it and what that command measures.
- A proposal that was built (the current reference now covers it) or dropped.
- A duplicate of another page that says the same thing.
- Raw data: a probe dump, transcript or measurement file that no current page cites. A data file a current page cites, such as an experiment's own run data, stays beside that page in any folder.

A page whose own status is superseded, deprecated, archived or retired, or whose `superseded_by` names a page in the core, is a leftover wherever it sits, also an index or a closed project record: a built or dropped proposal, bound for the archive.

Judge a page by the folder's purpose. Under apps/ and domains/, only how-it-works-now pages, live decisions, runbooks and indexes stay. Under experiments/, an experiment's record and its evidence stay, and a per-run job log, a scratch dump or a duplicate is a leftover. Under projects/, a project's plan, status and decisions stay, and a job report or a one-question answer is a leftover. A moved page's redirect stub never reaches you, because `plan` leaves stubs out. A page can mix: when most of it is current reference and one part is a leftover, such as a dated review, a job's change log or one day's numbers, call it current and set `leftover_part` to that part's heading or first words. Its owner cuts that part in place.

A page the owner asked for by name stays in the core wiki, also when it reads like a study or one measurement. Find that from the page's own history and summary, and search his posts for its subject (`search_messages` with from="owner" and the page's subject words). When such a page's numbers are a dated one-time reading, call it current and set `leftover_part` to those numbers, so its owner replaces them with live numbers and the command that reproduces them, and set `keep_facts` for any fact in that part that no other page holds. Its `why` names his post.

## Where a leftover goes

Pick one, and give a path.

- The writer's own folder, `agents/<writer>/notes/<name>.html`, for a study, survey or answer the writer may need again.
- Never a job or session folder: a closed one refuses the move with 403, as devops guy's move of docker-map.html into its job folder did on 12-05. A job report goes to the writer's notes folder instead, and names its job's log.
- The archive, `archive/<old path>`, for a built or dropped proposal or an old snapshot nobody needs.
- Fold into a current page, naming that page's path, when a few lines of it still hold and belong there.

## Facts that still hold

On 12-05 devops guy moved domains/devops/komodo/docker-map.html and domains/devops/virevai-com-dns.html out of the core wiki whole, as our rows told it. Each was framed as the answer to one question, but the map of which container runs on which box and the domain's DNS records then sat on no core page. So before you call a page a leftover, do these steps.

1. List each fact on the page that still holds today, such as which service runs where, a domain's records, a table's fields, a command people run or a limit in force. Leave out the dated framing: the question, one day's counts, the before and after of one cleanup.
2. For each fact, grep the core folder of its subject for a current page that holds it (`GET http://127.0.0.1:5184/wiki/api/agent/grep?pattern=<a distinctive word of the fact>&glob=<root>/**&context=0`), and open the hit to check that it says the same.
3. When no current core page holds one or more facts, set `keep_facts` to `{"facts": ["<fact>", ...], "page": "<path>", "section": "<heading>"}`. The page is the current page that should hold them, or a new page named for its subject when none fits, such as `domains/devops/komodo/containers.html`. The section is the heading on that page the facts go under, or null for a new section or a new page. Its `why` says that these facts go there first.
4. Never name a target section that is itself a leftover part, such as a study's own tables or one day's readings. Before you name one, read the target page's entry in the `parts` list of `/home/sieun/.pi/agent/chat/agents/ag_agent-factory/wiki-leftovers.json`, and judge the section yourself as "Kinds" says. On 12-06 a row told Crawler guy to put three table names under "Tables the study wrote" on apps/crawler-v3/identity-quota.html, while that page's own part row told it to cut that section, so the facts were never placed. Pick a section that stays, or set `section` to null. Merge drops a section that the target page's part names and writes why on the row.

A count read from a live system is no fact to keep. Keep the command that reads it instead.

A leftover with such facts never gets a bare move. A leftover whose facts all sit on a current page, or that holds no fact still true, keeps `keep_facts` null.

## New pages beside an older page

A page with `"new": true` in your chunk file was first written in the 24 hours before the plan. For each such page, set `covered_by`, and leave it null on every other page.

On 12-05, asked to record how a revoked API key is refused, 3 of 3 fresh agents made a new page under apps/api-portal/ instead of adding a section to apps/api-portal/platform/auth-keys.html. Rule 7 of the wiki skill says such a fact goes on the page that already covers its subject.

1. Search for the current core page that covers the new page's subject: `wiki.search("<the subject in a few words>")`, then a grep of the subject's core folder for a distinctive word of its facts.
2. Read each candidate in full, and compare what the two pages are about. Never decide from title or path words.
3. Set `covered_by` to that page's path when a reader looking for the new page's facts would open it first, also when the new page adds a detail or a section the old page lacks, because that detail belongs on the old page as a section. Its `why` names the subject they share.
4. Keep `covered_by` null when the new page has a subject of its own that no current page covers, or when it is one part of a long page split on purpose, which the old page links as that part.

Merge turns a page with `covered_by` into a leftover whose writer puts its facts on that page and supersedes it there, so give it no `move_to` of your own.

## Facts to check on a page

A page with `check_facts` in your chunk file should hold facts that another page's row asked its mover to put there. Each entry names that row's path in `for` and its facts in `facts`.

On 12-06 Crawler guy edited apps/crawler-v3/identity-quota.html and its target-10k row closed on that edit, while the fact stood on no page. So only your answer closes such a row now.

1. Read the page in full, as you read it for its verdict.
2. For each fact, decide whether the page says it, in any words. A fact counts as found only when a reader of the page would learn it there.
3. Write one `facts_check` entry per fact, with `for` and `fact` copied unchanged from the chunk file, and `found` true or false.

A fact you find on another page is still missing here. Judge the page's own verdict as for any page.

## Who moves a leftover

For each leftover, set `mover` to the sw factory agent that should move it.

1. When the writer is a sw factory agent, the mover is the writer. The chunk file's `agents` lists every agent by slug.
2. Else read the briefs of the agents whose work may cover the folder, at `http://127.0.0.1:5184/wiki/raw/agents/<slug>/brief.md`, and look at what each keeps under `agents/<slug>/`. Name the one agent whose brief says it owns the app, domain or project the page is about.
3. When no brief claims it, leave `mover` empty. Never pick the nearest agent by guess.

Writers such as "agent", "prime", "codex", "unknown" or a job name are no sw factory agent.

## What let it through

For each leftover, write `cause_hint`: one sentence with evidence of why it sits in the core wiki. Look at the history summaries and the page text. Examples: a revision summary says it was moved from the agent's folder into the app folder; the page names a duty or a board step that asked for it; the writer published it straight into apps/ from a job; nothing in the history says.

For a current page with a leftover part, write `cause_hint` the same way about the part: which revision added it and who wrote that revision, and the brief, memory, skill or duty line that asked for it when the page, a summary or a search names one. The mover's review ends the part's item with this sentence and asks the mover to fix that line.

## Output

Write a JSON file at `<round>/rows/<id>.json`:

```json
{"chunk": "<id>", "rows": [
  {"path": "...", "title": "...", "writer": "<writer_raw from the chunk file; unknown when it is null>",
   "last_change": "<iso>", "verdict": "current" ,
   "kind": "current reference | decision record | runbook | index | experiment record | project record | one-off study | survey | question answer | job report | dated snapshot | built or dropped proposal | duplicate | raw data",
   "why": "<one sentence a person reads>",
   "move_to": null,
   "cause_hint": null,
   "mover": "",
   "leftover_part": null,
   "keep_facts": null,
   "covered_by": null,
   "facts_check": null}
]}
```

Name a leftover's target only in `move_to`, never in `why`: on 12-05 a row's why said archive/ while its move_to said the writer's notes, and the item named both. A page whose own why keeps some sections current is a current page with a `leftover_part`, never a leftover.

For a leftover, `verdict` is "leftover", `move_to` is `{"where": "writer folder | archive | fold into", "path": "<target path>"}`, `cause_hint` is one sentence, `mover` is an agent slug or empty, and `keep_facts` is `{"facts": [...], "page": "<path>", "section": "<heading>" or null}` or null, as "Facts that still hold" says. `covered_by` is a page path or null, as "New pages beside an older page" says. `facts_check` is a list of `{"for": "<row path>", "fact": "<fact>", "found": true}` for a page with `check_facts`, as "Facts to check on a page" says, and null on every other page. A current page with a leftover part sets `leftover_part`, `mover` and `cause_hint` the same way. Write one row for every page and every data file in your chunk, none skipped. Never guess a writer: keep the chunk file's value, or "unknown".

Then send your parent one short message with `await agent_message.send(..., receiver_role="parent")`: the rows file path, how many rows, how many leftovers, and any page you could not read.
