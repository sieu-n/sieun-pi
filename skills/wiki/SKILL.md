---
name: wiki
description: Use at session start, for every artifact you write, to record or look up project knowledge, and before you write or move a page into apps/, domains/, projects/ or experiments/. A fact about how a system works now goes on the core page that covers it (wiki.search); a study, survey or answer stays in your folder. The pre-imported `wiki` module opens your job's folder and reads and writes pages through :5184.
---

# Wiki

The wiki is our work written down as notes that must be true today.
Query it before you re-derive a fact from code, and write what you learn back to it.
After The rules and The kernel module, this file has the sections The page format, Query, Reference map and Validation.

One wiki serves every box at `https://us-metal02-dev.tail0c093d.ts.net:5184/wiki/<path>`.
Agents on every box, the Mac too, read and write pages only through the API, because a file written straight into a folder skips the gates, the index and the backup.
The API leaves each curated page read-only, so a direct write such as Python's `open(path, 'w')` fails with EACCES; send that change through `wiki.write` or `wiki.edit` and never chmod the file.

## The rules

This list is the single source for these rules.

1. At the start of every substantive session, open your workspace with `wiki.workspace()`.
2. Put drafts, plans, analysis, reviews, scripts, data dumps, probe output and screenshots in that folder with `wiki.write` and `wiki.put`, never in `/tmp`, which other agents cannot see and a reboot deletes.
3. The core wiki is `apps/`, `domains/`, `projects/` and `experiments/`, and a page there says how an app or system works now, records a decision, is a runbook or is an index, and under `experiments/` a page may also be the record of a named experiment.
   Anything else is an agent leftover, such as a one-off study, a survey of competitors, an answer to one question such as "is X safe", a job report, a plan, or a data file such as a dump, probe output or transcript that no current page reads. An experiment page's own run data may sit under it.
   A leftover stays in your job or session folder, or in `agents/<you>/notes/` when you keep it or a core page links it (rule 17), and you never write or move one into the core wiki, finished or not.
   Before you move a leftover out, put each fact on it that is still true and that no core page holds on the current page that should hold it.
   Gathering "all docs of an app in one folder" means its current pages only, and a study stays out of that folder.
   Under `apps/` and `domains/`, name a new page for its subject with no date in its path, which the page API refuses, and put the date inside the page. A dated record goes under `experiments/` or your own folder.
4. Append every user request, verbatim, to `requests.html` in your folder as it arrives.
5. Present a plan, review, findings or comparison as a page in your folder (`plan.html`, `findings.html`) and link its URL, so the chat message stays a summary.
6. When you find a stale page, fix it now. When work changes how an app works, put the new facts on that app's current page, and keep the job's report in your folder.
7. A fact about a subject an existing core page covers goes on that page, as a new section if the page lacks it, even when your brief names a new page or says to link the old one; a page on billing owns how a refund is booked. Tell your parent which page. Place a page on a new subject by topic, with its type in `kind:`.
8. End every wiki update with a tree sweep: search the topic, merge or retire each overlapping page (`status: superseded`, or `archive/` with `archived_reason`), and keep one hub page per topic.
   Repoint or drop every hub link to a page before you give it a retired status, and change its meta title and first `<h1>` together, because the page API refuses either half-done write.
9. Two pages that answer one question are a defect to fix before you close the folder.
10. Write a core page of a kind rule 3 names with `wiki.publish` once the code or decision it describes has landed, through the gate in `references/verification-algorithm.md`.
11. Query through the API instead of raw file reads, cite the pages you used, and put a fact the wiki lacked on the current page that should hold it, or start that page when none exists.
12. Write pages as HTML (`<!--wiki {json}-->`, one `<h1>`, `<wiki-tldr>`, or an intro `<p>` on a documentation page) per `references/page-authoring.md`, and always set `description`.
13. Never edit `@code/` (the read-only repo mirror), another agent's folder or a closed log. The one exception is a wiki tidy duty that moves a leftover out of the core wiki into its writer's `agents/<agent>/notes/`.
14. Every wiki path starts at the content root, such as `sessions/...`, `agents/...` or `apps/...`, and the API answers 400 to a path with a disk prefix such as `content/`.
15. Mask a raw `ps` capture or any command output before you save it, because app command lines carry keys, and the page API refuses a page that betterleaks flags.
16. Close with `wiki.close(outcome, ...)`, which needs `graduated_to`, `gaps_created` or `no_durable_knowledge`, and a closed folder answers 403 to every write except `supersede`.
17. A curated page links a workspace log (`index.html`), a page it graduated or a page in `agents/<agent>/notes/`, never another file in a folder, so move a fact you need into the page and link the log. The prose lint rule `session-link` refuses such a link into `sessions/`, and `job-folder-link` warns on one into a job folder and names its log.

## The kernel module

Call the pre-imported `wiki` module in the Python REPL with no `await`, because its calls are sync.

```python
ws = wiki.workspace("what this job does")    # opens the folder once, then returns it
open(f"{ws}/run.log", "w").write(log)        # as a path, ws is that folder on us-metal02's disk, for a non-page file
wiki.write("plan.html", html)                # a page in the workspace, or at a full path such as apps/x/index.html
wiki.write("notes.html", md, markdown=True)  # markdown in, stored as HTML (pi-host threads)
wiki.edit("plan.html", [(old, new)])         # exact-string edits against the stored HTML
wiki.put("data/run.log", "/path/run.log")    # a file that is not a page; a .md or .html answers 400
wiki.log("ran the bench, 3 of 4 green")      # an event on the workspace log
wiki.read("apps/search/index.html")          # markdown made from the stored HTML; html=True gives the HTML
wiki.search("crawler frontier", agent="vent")
wiki.publish("apps/search/index.html", html) # a curated page plus the verify gate; close() lists it in graduated_to
wiki.supersede(old_path, new_path)
wiki.move(old_path, "agents/<you>/notes/x.html")  # moves a page; its old path redirects
wiki.close("what changed", no_durable_knowledge=True)  # or graduated_to=[...] or gaps_created=[...]
```

`read`, `write`, `edit`, `put`, `move` and `supersede` take the same names.
A bare or relative name such as `check.html` or `notes/check.html` is a page in your workspace folder.
A name that starts with `sessions/`, `agents/`, `apps/`, `domains/`, `projects/`, `experiments/`, `archive/` or `@code/` is that page at the content root, and a leading `/` also starts at the root, so the home page is `/index.html`.

1. A pi-host thread's calls carry its conversation, so the server stamps your agent on every write. A Prime session passes `author=` once or sets `WIKI_AUTHOR`, and its first `wiki.workspace(goal, author=...)` call names the goal.
2. A pi-host job's folder is `agents/<slug>/jobs/YYYY/MM/DD/hhmm-<job>/` (KST day), an agent's work thread gets its standing notebook `agents/<slug>/work/`, which never closes, and a Prime session's folder is `sessions/YYYY/MM/DD/hhmm-<slug>/`.
3. A refused write raises `wiki.WikiError` with the server's status and its reason. A 422 is a prose-lint error, a duplicate page, or a `source_refs` entry or `<code>` path that HEAD of the code checkout lacks, so commit the code first and add the cite after it lands.
4. A 409 is a stale `base_version`, so read the page again and redo your change, and a 403 is a closed folder, which stays closed, so write the page in the new folder that `wiki.workspace(goal)` opens.
5. Take each `wiki.edit` old string from `wiki.read(path, html=True)`, the stored HTML with its `<!--wiki {json}-->` header, never from the markdown view, which shows that header as YAML. Each edit is a list of (old, new) pairs or of dicts with the keys `old_string` and `new_string`, and a dict with `old` and `new` gets a 400.
6. The markdown view refuses a page over 64 KiB with 413, while `html=True` and `/wiki/raw/<path>` return every byte.
7. A `read cap` line in a write's `warnings` means you split the page into a short index page and child pages by topic in the same run, and a `hub orphan` line means you add the hub row it names, as `references/module.md` says.
8. A link for the owner is the `url` each call returns, never a disk path.

Open `references/module.md` when a call answers something this list does not explain.

## The page format

1. Every page reads as an onboarding doc for a new teammate, with its diagrams and tables first, paragraphs of one or two short sentences under sentence-case headings, file paths and commit ids in a refs table at the end, and a numbered list only for steps in order (c235, c247, c248). On a page under `apps/`, `domains/`, `projects/` or `experiments/` a refs row names a code spot, and a row that only lists commits or staging lands goes on the session page, because agent factory's leftover audit flags it.
2. A curated page under `apps/` or `domains/` holds only the layers a reader can check, in about 800 words, and the long write-up stays on a page in the writer's session folder (c243, section "Pages under apps/ and domains/" of `references/writing.md`).
3. A page sets `"doc_kind"` in its header, and the five documentation kinds `start`, `tutorial`, `how-to`, `reference` and `explanation` add the section rules of "Documentation pages" in `references/writing.md` (p174).
4. A subagent writes every page, one page per subagent, and the parent reviews it.
5. Before you write a page, read `references/writing.md` and the format section of `references/page-authoring.md`. A plan, spec, design or status page also follows the "Plan, spec and status pages" section of `references/writing.md`.
6. The page API refuses a write that adds errors from `node apps/wiki/scripts/prose-lint.mjs <page>`, and its 422 names `references/writing.md`. "The prose lint" in `references/writing.md` says how to lint a stored page or a draft.

## Query

`wiki.search(q, agent=None, sessions=False, app=, kind=, status=)` and `wiki.read(path, section=, lines=)` cover most lookups.
Every result row carries `description`, `created`, `updated`, `views`, `edits`, `kind` and `status`, so triage from the row before you open the page.
Open `references/http-api.md` for grep, find, tree, context-pack and the freshness calls, for a count over the curated pages, for a page or folder delete and restore, and for every call from a script or another tool.

## Reference map

1. `references/module.md` holds what the module sends as your identity, the base version behind a 409, the wiki-dream `again=` rule and the incidents behind the list above.
2. `references/http-api.md` holds where the wiki runs, the HTTP routes on :5184, the query verbs and the delete and restore calls.
3. `references/writing.md` says how a page reads, who writes it, and what the prose lint enforces.
4. `references/page-authoring.md` holds the format, the HTML template, title rules, `<wiki-*>` components, diagrams and images.
5. `references/verification-algorithm.md` is the 5-layer publish gate.
6. `references/wiki-dream.md` is the runbook of the daily Wiki dream duty job (d4).
7. `apps/llm-wiki/index.html` on the wiki is the system spec for the engine, page model, API and gate.

## Validation

1. The prose lint reports 0 errors on every page you wrote.
2. `wiki.publish` returned `verify.pass` true for every curated page you wrote.
3. Your folder is closed with `graduated_to`, `gaps_created` or `no_durable_knowledge`.
