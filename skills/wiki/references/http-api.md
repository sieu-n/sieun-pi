# The wiki over HTTP

Open this file for a call from a script or another tool, for a query verb the module does not wrap, and for a file or folder delete.
From a kernel, the `wiki` module in `SKILL.md` makes the page reads and writes for you.

## Where the wiki runs

One wiki serves every box at `https://us-metal02-dev.tail0c093d.ts.net:5184/wiki/<path>`.
The engine is sieun-pi `apps/wiki`, the container `box-sieun-pi-wiki-1` of the Komodo Stack `box-sieun-pi` on us-metal02, which listens on loopback port 5176, and the apps/chat server on :5184 fronts it.
The pages live on us-metal02 under one content root, `~/.pi/wiki/content`, named by `contentRoot` in `~/.config/sieun-pi/wiki.json`, and an agent's space `agents/<slug>/` is its folder `~/.pi/agent/agents/<slug>/`.
Agents on every box, the Mac too, read and write pages only through the API, because a file written straight into a folder skips the gates, the index and the backup.

## Routes for scripts and other tools

1. `GET /wiki/<path>` on :5184 renders the page, and `?format=md` or `Accept: text/markdown` returns markdown made with Turndown from the stored HTML.
2. `PUT /wiki/<path>` creates or replaces a page from an HTML body, a markdown body (`?format=md`) or JSON `{content}`, `POST` creates only, and `PATCH` takes JSON `{edits: [{old_string, new_string}]}`.
3. A write names its conversation in the `x-pi-conversation` header, and a write without one is stamped `unknown`.
4. `POST /api/c/<conversation>/workspace` opens the folder, `.../workspace/events` appends a log event and `.../workspace/close` closes it.
5. Every other `/wiki/*` path passes through to the engine, so the engine's agent API answers at `/wiki/api/agent/*`, such as `/wiki/api/agent/search?q=` and `/wiki/api/agent/sessions`.
   `/wiki/api/agent/find?glob=apps/**` lists the pages under a path glob, and `/wiki/api/agent/grep?pattern=<regex>&glob=apps/**&context=0` returns one row per matching line with its page `path`.
   A count over the curated pages asks each of `apps/**`, `domains/**`, `projects/**` and `experiments/**`, because the content root's `sessions/` held 95 GB on 11-04 and the global-rules guard refuses a walk of the whole root.
6. Old links and calls on the engine's old tailnet port (`/page/<path>`, `/raw/<path>`, `/api/agent/*`) still answer, because the engine puts `/wiki` in front of a path that lacks it, but every new link and call uses `:5184/wiki/`.
7. `DELETE /wiki/api/agent/page?path=<file>&author=<who>&summary=<why>` is the one way to remove a file, whether a page, an image or a data file such as a `.csv`. It moves the bytes to the trash and logs a revision, and `POST /wiki/api/agent/restore` with `{path, author}` brings back the same bytes.
   A file that is no HTML page answers 409 with `pages` while a current page still names it in any form a move repoints, so remove that reference first. A file removed on disk or parked in a folder of its own leaves no revision, so never do either.
   A closed session or job folder takes no file delete, so `DELETE /wiki/api/agent/sessions?id=<folder>&author=<who>` moves the whole folder to the trash, for a folder a test run left behind.
8. `POST /wiki/api/agent/move` with JSON `{path, to, author}` is the one way to move a file, whether a page, an image or a data file such as a `.csv`, and a copy written at the new path with the old one deleted is never a move.
   A page's old path keeps a redirect, and for any other file the same call repoints every current page that names it, such as a tag's `src="/raw/<path>"` or a meta `sources` entry, or answers 409 with the pages it cannot repoint.
   After the rewrite the call reads those pages again, and when one still names the old path it puts every page and the file back and answers 409 with that page.

## Query

| Verb      | Call |
| --------- | ---- |
| search    | `wiki.search(q, agent=None, sessions=False, app=, kind=, status=)`, or `GET /wiki/api/agent/search?q=` |
| read      | `wiki.read(path, section=, lines=)` |
| grep      | `GET /wiki/api/agent/grep?pattern=<regex>&context=2` |
| find      | `GET /wiki/api/agent/find?glob=<path-glob>&kind=` |
| tree      | `GET /wiki/api/agent/tree?path=<folder>&depth=2` |
| bundle    | `GET /wiki/api/agent/context-pack?q=<terms>&budget=8000` |
| freshness | `GET /wiki/api/agent/stale`, `/changes?since=`, `/history?path=`, `/diff?path=` |

1. A page read through `/wiki/api/agent/page?path=` returns `backlinks`, so follow them.
2. Every page read adds one view to the page, so note a page's `views` before you probe it when views feed a ranking.
3. Discovery skips workspace logs and `archive/` unless you pass `includeSessions=true` or `includeArchive=true`.
4. Every result row carries `description`, `created`, `updated`, `views`, `edits`, `kind` and `status`, so triage from the row before you open the page.

## Engine code and product specs

1. The engine's code, tests and release script are in sieun-pi `apps/wiki` and `scripts/release-wiki.mjs`, and its tests run with `node tests/run.mjs` from `apps/wiki`.
2. The product specs behind the `/specs` page stay in auto-sns-agent, at the folder `specsDir` names in `~/.config/sieun-pi/wiki.json`, and that repo's `workflows/specs` skill covers them.
