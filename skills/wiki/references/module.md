# The kernel module in detail

`SKILL.md` holds the calls and the rules an agent needs on every write.
This file holds what the module does for you and the incident behind each rule, for when a call answers something `SKILL.md` does not explain.
The code is `src/wiki/__init__.py` in this skill folder, and `tests/test_wiki_skill.py` in sieun-pi tests it.

## Who the server thinks you are

In a pi-host thread the module reads your conversation from `PI_HOST_THREAD`, or else from `RLM_SESSION_DIR` (`<thread>-<n>`), and sends it as `x-pi-conversation`, so the server stamps your agent, conversation, parent and host on the log and on every write.
A Prime session has no pi-host conversation, so it passes `author=` once or sets `WIKI_AUTHOR`.
The module keeps the open folder in `wiki-workspace.json` under `RLM_SESSION_DIR`, so a resumed kernel finds it again.

## Curated pages are read-only on disk

Since 2026-11-05 the API leaves each curated page read-only, so a direct write such as Python's `open(path, 'w')` fails with EACCES.
At 01:10Z that day a session wrote `dms-and-reads.html` through the code checkout's `apps/llm-wiki/content` symlink with a ref HEAD lacked, and the precheck counted it at once.
Send that change through `wiki.write` or `wiki.edit` and never chmod the file.

## Refused writes

A refused write raises `wiki.WikiError` with the server's status and its reason.

| Status | What it means | What to do |
| ------ | ------------- | ---------- |
| 422 | A prose-lint error, a duplicate page, or a `source_refs` entry or `<code>` path that HEAD of the code checkout lacks. | Fix the page, or commit the code first and add the cite after it lands. |
| 409 | A stale `base_version`. The answer names each newer version, its author and time. | Read the page again and redo your change. |
| 403 | A closed folder, which stays closed. | Write the page in the new folder that `wiki.workspace(goal)` opens. |
| 400 | A path with a disk prefix, an edit dict with `old` and `new`, or a `.md` or `.html` sent to `wiki.put`. | Use a content-root path, the keys `old_string` and `new_string`, or `wiki.write`. |

A `write`, `edit` or `publish` of a page this process read sends the version that read saw as `base_version`, so a change saved since answers 409.
On 2026-11-04 a wiki-dream writer's full write of `dev-push-checks.html` made v116 over another job's v115 with no base and dropped four facts.

A second write or edit with a `wiki-dream:` summary of a page this process already saved raises ValueError unless it passes `again='<reason>'`.

## Edits

Take each `wiki.edit` old string from `wiki.read(path, html=True)`, the stored HTML with its `<!--wiki {json}-->` header, and call the module with no `await`, because its calls are sync.
On 2026-11-03 four wiki-dream writers copied old strings from the markdown view, which shows that header as YAML, and got 422 `old_string not found`.
Several of them also lost the edit answer and its `commitsBehind` warning to the TypeError that `await wiki.edit(...)` raised.
Since that day an awaited call returns its answer and a missed old string names the HTML read.

Each edit is a list of (old, new) pairs or of dicts with the keys `old_string` and `new_string`, and a dict with `old` and `new` gets a 400.

## Pages over the read cap and hub orphans

The markdown view refuses a page over 64 KiB with 413, while `html=True` and `/wiki/raw/<path>` return every byte.
A write that leaves a page over that cap still saves and answers with a `read cap` line in `warnings`, and its writer splits the page into a short index page and child pages by topic.
The writer then adds a row for each child page to the nearest `index.html` hub above it in the same run, because a link from the parent page alone leaves each child a hub orphan, as 9 split children were on 2026-11-04.
A create of a curated page that no hub lists answers with a `hub orphan` line in `warnings` that names the hub and the href of the row to add.

## Links for the owner

A link for the owner is the `url` each call returns, such as `https://us-metal02-dev.tail0c093d.ts.net:5184/wiki/agents/vent/jobs/2026/11/03/1250-x/plan.html`, never a disk path.
