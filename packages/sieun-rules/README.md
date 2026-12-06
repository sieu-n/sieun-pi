# sieun-rules

sieun-rules holds the owner's own guards, the global-rules extension, which apply to every session on his boxes whatever the session's cwd is.
It loads in Prime Agent today through `~/.prime/agent/extensions/global-rules.ts`, and unchanged in pi-host and a plain `pi` CLI on upstream Pi.
It stays one package, because its modules call each other and its Python prelude all the time, and it is the owner's own policy, not a package for others.
Until 10-28 it lived in `components/global-rules`, and the Pi tests and check rig in `test/` and `rig/` were a separate folder of `packages/`.
Repository rules do not live here. A repository ships its own guard as a project-local extension under `<repo>/.prime/agent/extensions/`, and Prime loads it only for sessions started in that repository.
auto-sns-agent is the one exception: its rules stay in that repo's `scripts/repo/agent/guards/`, and `auto-sns-agent.ts` loads them here for every session, because chat jobs start in `/Users/sieunpark` and still work in that checkout.

## What it does

| Event | Module | Effect |
| --- | --- | --- |
| `tool_call` (`bash`, `ipython`) | `guard.ts` | Refuses a history rewrite in the sieun-pi checkout, an outside send without the owner's ok, a resource cap the owner did not ask for, a kill by pattern, and a repo copy. |
| `tool_call` (`ipython`) | `kernel-guard.ts` | Installs `kernel-guard.py` in the Python kernel, which refuses an outside send at run time. |
| `tool_call`, `tool_result` (`bash`) | `guard.ts` | On the owner's Mac, lets a whole-project type check or test suite run and adds the `heavy-check.ts` note to its result. |
| `tool_call` (`ipython`) | `rlm-delete.ts` | In a subagent, makes `rlm.delete_subagent` wait until a child that already replied is idle. In every session, prints a note when the deleted child is still running and has not replied since its task. |
| `tool_call` (`ipython`) | `kernel-guard.ts` | Also installs `kernel-own.py`, which records each path under `~/scratch` the kernel makes, on this box or on another one over ssh, in the session's `owned.json`, and refuses a recursive delete below `~/scratch` of a tree the job did not make (c130). An owner-less leftover goes through `job-leftovers.ts unowned` in `legacy/prime/user-history` instead. |
| `tool_call` (`ipython`) | `kernel-guard.ts` | Also installs `kernel-read.py`, which refuses reads of another family's session transcripts in the kernel and the Python processes it starts. |
| `tool_call` (`ipython`) | `kernel-guard.ts` | Also installs `kernel-journal.py`, which appends each write the kernel and the Python processes it starts make into a shared auto-sns-agent checkout to that checkout's `.cache/agent-writes` journal, and has the other box record a file a command wrote there with `scp` or `ssh`, so that repo's `commit.mjs` can refuse a commit that would take another session's bytes. A `convex/` save also queues that checkout's `convex-save-check.mjs`, and the prelude prints its result at a later cell. Before each cell it also writes the patched `open` into the copy of builtins that Prime test.39 gives a lazily revived kernel, so that kernel keeps this journal and the transcript guard. |
| `tool_call` (`bash`, `ipython`) | `walk.ts`, `kernel-walk.py` | Refuses a walk of all of home or the wiki content root (global rule 6): a find, rg or grep -r with that root or a folder above it, and in the kernel a recursive `glob`, `os.walk`, `Path.rglob` or `Path.glob('**')` a cell makes. One named subfolder, a find or rg with a max depth of 3 or less, and an `os.walk` that stops at the top level or prunes the content root to its curated folders pass. On 11-04 two wiki jobs' recursive globs of the content root ran 56 and 24 min. |
| `tool_call` (`bash`, `ipython`) | `cpu-burner.ts` | Refuses a busy loop in any directory: one written in a bash call, one an ipython cell runs (`cpu-burner-cell.py` reads the cell with Python's ast and keeps the commands it passes to bash(), subprocess or os.system, strings it writes to a script file, exec() and its own while loops, so a loop quoted in a message, wiki page or print passes), one a command the kernel starts holds, and one inside a script file a command runs, such as `./x.sh`, `sh x.sh` or `python x.py`, also under `timeout`, `taskset` or `nohup`. A grep, rg or pgrep that reads the loop as a pattern passes. On 12-05 about 120 shell busy loops from one script under `~/scratch` held us-metal02 at load 544 to 781. |
| `tool_call` (`ipython`) | `kernel-guard.ts` | Also installs `kernel-node.py`, which adds `node-child/epipe.cjs` to the kernel's `NODE_OPTIONS`, so a Node child exits once its stdout or stderr reader leaves. On 11-08 at 10:08Z `npx convex data ... 2>&1 \| head -c 3000` grew to 4.36 GB on the Mac, because the Convex CLI's Sentry handler looped on EPIPE errors after head closed the pipe. |
| `tool_call` (`ipython`) | `kernel-guard.ts` | Also installs `kernel-git.py`, which on the owner's Mac puts `git-child/git` first on the kernel's `PATH`, so each `git grep` the kernel and its children run gets `-I` and skips binary files, and every other git command runs unchanged. Apple Git under a UTF-8 locale matches a regex against a binary file at about 23 times its size, so any regex git grep over auto-sns-agent's `apps/` passed 400 MB within 1 s on 11-09, and a take-in git grep held 41.94 GB at 15:49:30Z on 11-08. With `-I` the same greps peaked at 23 to 28 MB. A later `-a` or `--text` still searches binary files. |
| `tool_call` (`ipython`) | `kernel-guard.ts` | Also installs `kernel-park.py`, which wraps `rlm.list_subagents` and `rlm.collect`. A direct child the host lists as not running, whose session file ends in a pi-pool slot wait or a provider quota park, comes back as status `running` with activity kind `waiting`, `waiting_for` and `resume_at`. The idle unload stops such a child's worker, and Prime 0.9.8 then lists it as `completed`. On 12-02 at 07:14Z a wiki dream job read 14 parked writers that way, deleted them and started a second writer for each. |
| `tool_call` (`ipython`) | `guard.ts`, `open-truncate.ts` | Refuses a cell with a statement that opens a file for write and reads the same file, such as `open(f, 'w').write(g(open(f).read()))`, before the cell runs. `open-truncate.py` parses the cell with Python's `ast`, and `cell-judge.py` runs it and `cpu-burner-cell.py` in one async python3 child (`cell-judge.ts`, `python-judge.ts`), so a judged cell never blocks the worker's event loop. The write open truncates f before the read runs, and on 12-05 at 03:55Z that emptied the shared auto-sns-agent checkout's package.json and turbo.json. `p.write_text(p.read_text())` and a read into a variable on its own line pass. |
| `tool_call` (`read`, `grep`, `bash`) | `transcript-guard.ts` | Refuses the same transcript reads through the tools, with `kernel-read.py --judge`. |
| `agent_end` | `aside-tabs.ts` | In a subagent, closes the Aside and box tabs the session opened when its turn ends, with `aside_browser.close_own_tabs()` in a detached kernel-venv python. A top-level chat keeps its Aside tabs and stops its box Chrome with `aside_browser.stop_box()`. `GLOBAL_RULES_ASIDE_TABS=off` turns it off. |
| `session_start`, `tool_call` (`bash`, `ipython`) | `auto-sns-agent.ts` | Registers auto-sns-agent's repo guard (`scripts/repo/agent/guards/prime.mjs` in that checkout) for every session, and judges each git write a Python kernel starts with the kernel's real cwd. |

The extension adds no prompt text. The writing standard is the `unslop` skill, and `config/AGENTS.md` (`~/.prime/agent/AGENTS.md`) points at it. User-history's `poteto_mode` tool puts its full text in the base prompt of every chat, job and subagent under them. Prime loads AGENTS.md into the base system prompt, so owner turns, agent-message wakes, heartbeats and child notices all send the same prompt. Text added from a `before_agent_start` hook would break that: Prime 0.9.8 skips the hook on an agent-message wake, so the text vanishes on every wake and the prompt cache is rewritten twice. `components/user-history/test/prompt-prefix.test.ts` fails when any turn kind changes the cached prefix.

`rlm-delete.ts` works around a Prime 0.9.8 bug. A subagent that deletes its own child while the child is still in its turn fails with "RLM quiescence wait cancelled", and Prime then archives the subagent and cancels its other children. The parent's quiescence wait puts an abort controller on each child session, and the child's `requestAbort` and `dispose` abort every controller there, the parent's included. The usual trigger is a delete right after the child's report arrives, while the child still writes its last message. In a session at RLM depth 1 or more, the module adds one line to each ipython cell that calls `delete_subagent(`. That line patches `rlm.delete_subagent` to poll `rlm.list_subagents()` and wait, up to 90 s, until a child that already replied is idle. A child that has not replied is deleted at once, and the bug still fails the caller then. In every session, top-level jobs included, the same line prints `[harness] <child> was still running and had sent no reply since its task` before it deletes such a child. On 11-24 at 16:32Z the top-level wiki dream job 01a20e65 wrote seven writer reports in its own reasoning, with page versions and `last_verified` times that never existed, and deleted its seven running writers one cell at a time. Its session file holds no agent message from any of them before 16:35:52Z, so the reports came from the model and not from the daemon. The note puts the real delivery state in the cell output, next to the text the model wrote. `GLOBAL_RULES_RLM_DELETE=off` turns it off. Delete the wait once Prime stops aborting a parent's wait from a child's abort, and keep the note.

`sieun-pi.ts` applies to any git command whose target is a sieun-pi checkout: this source tree, or a clone whose origin is `sieu-n/sieun-pi`. It follows `cd`, `git -C`, `--git-dir` and `--work-tree`, so the session cwd does not matter.
It refuses a force push and `git reset --hard`. It allows `git rebase` and `git commit --amend` only while no remote branch holds a commit they rewrite.

`browser.ts` refuses, on the owner's Mac only, a command that would launch a Playwright or Puppeteer browser (owner rules c177 and c103).
The pre-commit hook `scripts/git-hooks/no-headless.mjs` scans only files committed here, so on 10-28 at 02:18:31Z a job copied its scripts to `/tmp/timings-mac` on the Mac, ran `node scout.mjs` through the kernel's `bash()`, and its `chromium.launch` started Chrome for Testing.
It reads the script a runner starts (`node`, `tsx`, `bun`, `deno`, `python`, `uv run`, `npx`, inline `-e` or `-c` code) with the local files it imports, follows `cd`, `sh -c` and `nohup`, and also refuses a browser subcommand of the Playwright CLI, such as `playwright test`, and a package.json script that runs one.
A launch needs both a Playwright or Puppeteer import and a `.launch(`, `launchPersistentContext(` or `launchServer(` call, so a script that only connects to Aside over CDP passes.
The refusal points to the aside_browser skill and to us-metal02, where repo specs keep running, as they do in CI (c163).
The kernel judges the same rule on each subprocess through `send-check.ts`, so a command built at run time is refused too.
`GLOBAL_RULES_PLATFORM` stands in for `process.platform` in tests.

`heavy-check.ts` notes, on the owner's Mac only, each whole-project type check or test suite an agent starts, because global rule 6 keeps heavy compute on us-metal02. auto-sns-agent's apps/search check gets no note there, because since 380be3218 its kit-check.mjs runs the scoped save check on the Mac unless `KIT_CHECK_WHOLE` is set.
On 11-04 at 16:20:55 KST a job's `pnpm check` in auto-sns-agent apps/search, started by its kernel's `bash()`, grew from 0.1 to 7.52 GB in a minute while the Mac's swap went from 11.5 to 13.3 GB.
It covers `svelte-check`, `tsc` or `tsgo` with no named file, `vitest` with no named test, a turbo check or test task, a check script such as `kit-check.mjs`, and a package.json script that runs one, through `cd`, `sh -c`, `npx`, `pnpm exec`, `pnpm -C` and `--filter`.
The command runs, because a memory spike guards none of the hard cases of c98, and the note names the cost and the off-Mac command: `commit.mjs --probe <files>` in auto-sns-agent, `ssh us-metal02` into the box checkout of pushed main in sieun-pi, and a pushed branch on us-metal02 or CI elsewhere.
The kernel prints the note when it starts the command, through `send-check.ts`, and a `bash` tool call gets it after its output.
It notes `vercel inspect` on the Mac the same way, because on 11-06 at 18:30:10Z one reached 4.41 GB within 20 s while the Mac swapped out 6,868.7 pages/s.
That note names `src/vercel-deployment.sh`, which reads a deployment's state, URL, commit and aliases from the Vercel REST API with curl and peaked at 16 MB on us-metal02.

`kill.ts` refuses a kill by pattern on every host: `pkill`, `killall`, and a `kill` fed by `pgrep`, `pidof` or `ps` through a pipe to `xargs`, a `$(...)`, a variable or a loop.
On 10-29 at 04:24:48 KST a job on the owner's Mac ran `pkill -f 'svelte-check' -U $(id -u)`, macOS pkill read `-U` and 501 as more patterns, and it closed the Prime worker that held 43 sessions (board step p1266); at 05:44 KST another job ran `pkill -9 -f 'autopair-real-ig.mjs --local'` after a prompt note had banned it.
A `kill` of a literal pid or process group, a pid from `$!` or a pid file, and `h.kill()` on a bash() handle pass, and the refusal points to them.
It is a hard limit, because a stray kill is a destructive action on shared state (c98).

`repo-copy.ts` refuses a repo copy on every host and in every repo: `git worktree add`, a `git clone` whose source is a local path or a `file://` URL, and `git archive` into a folder.
The owner banned such copies on 10-28 (c193), and on 10-29 slack green guy's jobs still ran tsc and next dev in per-job worktrees on his Mac at about 1 GB each in red minutes, while auto-sns-agent's own guard covered only that repo.
Listing, removing and pruning worktrees and a clone from a remote URL pass, and the refusal points to the existing checkout and a private-index commit.
The kernel judges the same rule on each subprocess through `send-check.ts`, so a command built at run time is refused too.

`caps.ts` refuses a command that sets a memory, CPU, IO, task or priority cap (owner rule c107), because the box parity duty counts each one as `resource_limits_set` and every count so far came from a hand-typed command: `load-fakeprov.service` with `CPUQuota` on 10-22 (board step p143), and `docker run --cpus 8` at 20:56Z, 21:35Z and 21:54Z on 10-24.
It covers `docker` or `podman` `run`, `create` and `update` with a cap flag such as `--cpus`, `-m` or `--pids-limit`, `systemd-run` with a cap property such as `-p CPUQuota=` or with `--nice`, `systemctl set-property` with a cap property, and `nice`, `renice`, `ionice`, `cpulimit` or `taskset` in front of a command.
It judges a flag only where it is an argument of that program, before a container's image, and follows `sh -c`, `systemd-run`, `heavy`, `choom`, `timeout`, `sudo`, `ssh` and `$(...)` to the command they start, so a grep pattern, a heredoc body, a commit message or a brief that names the flag passes.
`heavy <size> -- <cmd>` passes, since the owner asked for it on 10-19, and so does a property set to `infinity` or to nothing, which removes a cap.
The refusal names c107 and says to size a run by its worker count, such as `-e JOBS=N`.
The kernel guard sends a command that names a cap flag or tool to the same rule at run time, so a cap built in a variable or an f-string is refused too.

`send-guard.ts` refuses an outside send unless the owner approved it on a For you todo (correction c37): an email, a vendor ticket reply, a message to someone outside, or a post on a repo or site the owner does not own.
`send-targets.json` lists the HTTP endpoints that send: mail APIs, ticket APIs and portals, Discord, Telegram, Twilio, WhatsApp, Teams, LinkedIn and X, Stripe invoice sends, Clerk invitations, any non-local `.../email/send` route, and GitHub issue, comment and review writes on repos outside `sieu-n` and `virev-ai`.
A row's `unless_path` names paths on its host that never send, such as Resend's `/api-keys`, `/domains` and `/webhooks` (a webhook replay re-posts a stored event to our own endpoint). Its `test_inbox` names a provider's test domain, such as `resend.dev`, and a write passes when its body names at least one to, cc or bcc recipient and every one is a literal address at that domain, in one message or a whole batch, because owner rule c113 lets a real test send reach a test inbox with no ask. A recipient that is a variable, an expression or any other address keeps the refusal.
In bash it covers mail CLIs (`mail -s`, `sendmail`, `msmtp`, `swaks`, `mutt`, `himalaya send`, Gmail and ticket CLIs), `osascript` sends from Mail or Messages (inline, JXA or a script file), and `curl`, `wget`, `httpie` and `xh` writes to those endpoints.
It also covers `gh issue` and `gh pr` writes and `gh api` writes on repos the owner does not own, `stripe invoices send`, `vercel teams invite`, `convex run` of a function whose name sends (`sendEmail`, `emailSend`, `notifyEmail`), and a `cua-driver mcp` started outside the proxy.
A `convex run` passes when its deployment is this machine's own Convex on a loopback URL and that deployment's `VENT_URL` answers `"mode": "mock"` on `/healthz`, since a mock-mode Vent answers every provider call from its fakes, and only while that deployment holds no SMTP sender, since an SMTP send goes from Convex straight to the sender's server.
It reads the code that a runner starts: `python -c`, `node -e`, `uv run`, `npx`, and a Python, JavaScript, shell or AppleScript file named on the command line.
In a JavaScript file, a `fetch` with a literal URL and no method, or a literal `GET` or `HEAD`, only reads, so its URL does not pair with a POST elsewhere in the file.
Any other write in a file that names a send endpoint is refused.
It follows `eval` and shell variables set earlier in the same command, such as `URL=...; curl "$URL"`.
In an ipython cell it also covers `requests`, `httpx` and `urllib` writes to those endpoints, `smtplib` and `yagmail` sends, mail SDK sends (Resend, SendGrid, Postmark), Twilio messages, the Gmail API client's `send`, MCP send or reply tools on mail and ticket servers, and raw `aside` MCP or CLI calls that press Send or ask the Aside agent to send.
Slack stays allowed everywhere except the desktop app: both Slack workspaces are the owner's own, and the slack-green lab posts in the test workspace every day.
Reading, drafting, a Gmail draft create, and GET requests stay allowed.
A call passes when it carries `OWNER_OK=<chat id>/<todo id>`, as an env prefix in bash or a `# OWNER_OK=...` line in a cell.
`components/user-history/src/owner-ok.ts` checks that token against the chat's live board: the todo is checked off and the owner answered it with its first choice or another go. The guard also passes the URLs the send writes to, and when the answer splits a two-site todo, the clauses that name the target site decide, so a no to one site refuses only that site. On a box where hosts.json puts the chat role on another box, it reads the board from that chat service (`api/agent/board`), as the board skill does. It reads `<data dir>/boards/<chat>.json` on the chat host, or when the chat host cannot be reached, and the refusal and its stderr line name the board it read.
When neither has a board for the id, it reads a sw factory agent's board from apps/chat, `GET <PI_HOST_CHAT_URL, default http://127.0.0.1:5184>/api/threads/<id>/board`, where the id is the agent's work thread id or its `ag_` id, so a job of the agent names its agent's todo. The same rule decides there: only a checked-off todo with `answeredBy: "owner"` and his reply counts, and a todo an agent closed, an open todo, a missing todo and a board no read returned each refuse with their own reason.
A typed answer that opens with an order to send ("send Chris what to do") is a go as well, unless its first sentence is a question or a word in the answer holds it, sends it back to the owner, sends nothing or makes it wait (`ordersSend` in `shared/chat-board.ts`). The check does not compare the mail with the todo's draft or recipient on either kind of board.
The aside-browser skill holds the runtime check for webmail, ticket, contact and social pages in the browser, because it can read the tab's URL.

`kernel-guard.ts` adds the run-time half of the send guard to the Python kernel.
It prepends one line to each ipython cell, and that line runs `kernel-guard.py` once per kernel.
The same line runs `kernel-cwd.py` once per kernel. It writes the kernel's pid, host and cwd to `$RLM_SESSION_DIR/kernel-cwd.json` at load and after each `os.chdir`.
Both tool_call guards judge an ipython cell where it runs, which `kernel-cwd.ts` works out. The cell starts in the cwd that report names while its kernel lives, else in `ctx.cwd`, which Prime sets to the session's start cwd. Each `os.chdir` the cell spells out, such as a string, an f-string, a name the cell set, `Path(...) / 'x'` or `os.path.expanduser(...)`, moves the cwd for the commands after it. A bash call follows its own `cd` and `git -C`, as before.
On 10-19 a replay of the box's last 24 h found git commits in prime-agent, sieun-pi and scratch repos judged as if they ran in auto-sns-agent's checkout, because their sessions had started there.
From then on the kernel checks each send as it happens, so a command, URL or MCP tool built at run time is judged like a literal one.
It checks every subprocess (`bash()`, `subprocess`, `os.system`) whose text names a send tool, with shell variables from the process environment filled in, through `send-check.ts`, which runs the tool_call guard's own rules.
Every Python process on the box with the same global-rules files and environment shares one `node send-check.ts --serve-socket <path>`, started by the first check that finds none. The socket's name hashes the `.ts` and `.json` files and the environment without the per-session `RLM_*`, `PRIME_AGENT_INTERNAL_*`, `PRIME_AGENT_KERNEL_*` and `LC_PRIME_SESSION` keys. Each check carries its process's whole environment and cwd, which the judge takes on before it judges, so the verdict is the one a fresh `node send-check.ts` in that process would give. The judge exits after 2 minutes with no check, and a check that cannot reach or start one runs `node send-check.ts` once. A git argv list with no shell syntax in any word skips the check, because no send rule judges git.
It checks HTTP writes from `httpx` and `httpx2` where the network transport takes them, so a client on a mock transport, such as a mock-mode Vent, is not judged, and it checks every HTTP/1 request written to a socket, all against `send-targets.json` in Python.
The socket check covers `requests`, `urllib`, `http.client`, raw `socket` and `ssl` writes, and asyncio TLS such as `aiohttp`, whose request it reads at `ssl.SSLObject.write` before encryption.
When a target's verdict depends on the body and the body comes after the head in later writes, as urllib3 sends it, the check waits for the write that completes the Content-Length, judges the whole body there and refuses that write and every later one on the connection, so the server never gets the whole request.
It also checks connects to SMTP ports 25, 465, 587 and 2525 on any non-local host, and every `rlm.mcp.call_tool` call that may send.
It puts `python-child/` first on `PYTHONPATH`, so a Python process the kernel starts, such as a helper script or a `uv run` command, installs the same guard through `sitecustomize.py` and then runs the next `sitecustomize` on its path.
A refused call raises `SendRefused` with the same text as the tool_call guard.
It also refuses a direct read of a platform page under owner rule c230. A DNS lookup in the kernel or a child Python (`socket.getaddrinfo`, which `httpx`, `requests`, `urllib` and asyncio all call) of a host in `platform-hosts.json` raises `PlatformReadRefused`, which names the crawler API, and no OWNER_OK token lets it through. A read through a proxy resolves only the proxy and passes, and so do image and video CDN hosts and company sites. `tests/test_kernel_platform_guard.py` covers it.

`platform.ts` is the shell half of that rule. Both tool_call guards and the kernel's run-time check refuse curl, wget, yt-dlp, gallery-dl, httpie, xh, aria2c, lynx or w3m aimed at a platform host, also through `uvx`, `python -m` or `bash -c`, unless the command names a proxy flag or a proxy variable. `tests/global-rules-platform.test.mjs` covers it.

`platform-hosts.json` is a generated copy of sirocco's one host list, auto-sns-agent `packages/sirocco/src/sirocco/hosts.json`. Four readers apply that file's rule, as `sirocco.egress.host_kind` does: `src/kernel-guard.py`, `src/platform.ts`, aside-browser's `box/platforms.mjs` and `aside_browser.platform_host`. A host under a media entry is refused only when its first label is page code (`code_label`), and otherwise a host under a platform entry is refused. A suffix entry covers its host and every name under it, an exact entry only its host, and a pattern entry each host its regular expression fully matches, such as `(?:www\.)?google\.(?:com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})` for Google search on every country domain. Chrome's host resolver takes no regular expression, so the box Chrome refuses a pattern entry through CDP Fetch, `page.goto` and Node's DNS lookup alone. `test/platform-host-cases.json` holds the hosts all four readers must agree on, and `test/platform-host-pattern.json` tests a pattern entry apart from the live list.

`scripts/sync-platform-hosts.py` writes the copy from `origin/staging` after `git fetch origin staging` in auto-sns-agent. Its `--check` exits 1 when the copy differs from sirocco, and both modes exit 1 on an entry whose match the readers cannot apply. The Skills and tools duty (d5) runs the check each day as `platform_hosts` against the copy the guards on its box read, and a drift counts in `skills_or_tools_to_fix` with that file named.

The kernel guard does not see a library that resolves names on its own, such as `curl_cffi` (libcurl's resolver) or `aiohttp` with `aiodns`. An LD_PRELOAD getaddrinfo shim would catch libcurl on Linux. It would not catch aiodns, it would reach only processes started after it is set, and on macOS DYLD_INSERT_LIBRARIES is dropped for SIP-protected binaries. So it is left out, and Crawler guy's d13 duty flags such scripts.
A call passes when a cell on the stack carries an approved `OWNER_OK=<chat id>/<todo id>`, or, in a child process, when `OWNER_OK` is in its environment.
A Starlette or FastAPI server in such a process, such as a Vent started from a kernel, also takes the token from the `x-owner-ok: <chat id>/<todo id>` header of the request it is answering, and refuses its sends for any request without an approved one.
Calls made inside the aside_browser skill are left to that skill's page check.

`kernel-read.py` keeps each session to its own chat's transcripts.
On 10-19 the runtime intent trace job and on 10-20 from 15:59Z to 16:10Z p8-prepare-hold, both jobs of chat-057a, opened the transcripts of unrelated roots under `~/.prime/agent/sessions` to read their state lines, and the scope reminder in each brief came too late. A scan of the 7 days to 10-20 16:43Z on both boxes (`~/work/observation-boundary/evidence-7d.md`) found 1636 reads of another chat's transcript and 2313 scans of whole transcript folders. agent_observe already limits observation to the family, but a cell could still open the files.
A session's family for transcripts is its chat: the chat's root tree (the chat, its jobs and their subagents) and the trees of the root jobs the chat started, which `chat-jobs.json` files by session id or name, read on another box through the chat service's `api/agent/jobs`. Check-in, alert and root jobs run as roots of their own and their briefs tell them to read the chat's conversation, which the same scan counted 1773 times, so those reads stay open. A transcript path names its root by the folder after `session-artifacts/`, and a subagent's id in any other path, such as `sessions/<id>.jsonl`, names the root that Prime's `rlm-ledger` spawn record puts its transcript under, since on 10-21 at 16:52Z a root of chat-057a was refused `sessions/<its direct child's id>.jsonl` as another family's.
The chat service keeps a copy of each other host's session files under `~/.cache/sieun-pi/hosts/<host>/<path on that host>`, and a transcript there is judged like the same file under `~/.prime/agent`, because on 10-23 at about 13:20Z the job 'd9 stuck steps job liveness 10-23' read two other chats' transcripts through the Mac's copy after the guard refused the direct read.
Every other `<session id>.jsonl` under the Prime agent dir is refused, including copies under `backups/` and `moved-back-to-mac/`, and only `clean-room/` is left out, since a clean-room run reads its own test chats there.
The kernel refuses `open()`, `io.open()`, `os.open()` and `Path.read_text()` of such a file from cell code or from any code that is not a tool, and a command it starts that names such a file or reads a folder holding one as a whole (`rg`, `grep -r`, `find ... -exec` or `| xargs` a reader, `cp -r`, `rsync`, `tar`).
A `systemd-run` unit the kernel starts gets the same guard: the kernel judges the unit's command like any other, and `kernel-read.py` puts `unit-env/` first on the kernel's `PATH`, whose `systemd-run` passes `RLM_SESSION_DIR`, `PYTHONPATH`, the Prime and chat dirs, `OWNER_OK` and every `GLOBAL_RULES_*` variable to the unit with `-E`. A unit starts from the user manager's environment, so before this its Python loaded no guard: on 10-20 at 21:19Z a subagent of 'd5 cache reads' ran `systemd-run --user ... -E PATH sh -c 'python3 scan.py'`, as AGENTS.md rule 6 says for a long command, and the script read the usage lines and entry types of every transcript changed in 24 hours, other chats' included. Token and cache totals come from Prime's counters in prod otel (`legacy/prime/user-history/src/usage/otel.ts`), which the d5 cache-ratio precheck reads per box, provider and model.
A refused call raises `TranscriptRefused`, a `PermissionError`, whose text names the session's own transcripts and the paths that stay open: agent_observe, `prime-agent status`, the board, job-resumes and duty files, the daemon-workers descriptors and logs, and a relay from the chat that owns the session.
Code in this sieun-pi tree, the box's checkout that `~/.config/prime-sync/sync.json` names, the chat release, the runtime copy, a skill folder or the Prime release passes, and so does the kernel's `rlm` package for a file read, so the board module, agent_observe, `resume_paused.py` and the d7, d9 and d10 prechecks read what they read before. Listing (`ls`, `find`, `os.listdir`) and counting lines (`wc`) pass, since they show catalog metadata and no content.
Each refusal is one JSON line in `~/.prime/agent/logs/transcript-refusals.jsonl` (`GLOBAL_RULES_TRANSCRIPT_LOG` moves it), with the session folder, the path and the session it belongs to, so the d10 audit can count repeats.
With no `RLM_SESSION_DIR` below `session-artifacts` (CI, a person's shell) nothing is judged.

`unit-env/prime-agent` and `legacy/prime/rules/prime-shutdown.py` keep an agent from stopping the live Prime daemon with `prime-agent shutdown` (~/work/d7-supervisor-exits/TRACE.md).
On 10-27 at 16:55:07Z a kernel bash ran `HOME=<scratch> TMPDIR=<scratch> prime-agent shutdown --force` by name, and at 17:07:48Z the unit svh-teardown-r01 ran `<release>/prime-agent shutdown --force --json` by full path. Both carried the kernel's `PRIME_AGENT_CODING_AGENT_DIR`, Prime found the live supervisor through the live workers' descriptors, and every agent on us-metal02 stopped both times.
Prime's shutdown takes no `--daemon-socket` ("Unknown option for shutdown") and stops every daemon its environment leads it to, so the shim, first on a kernel's `PATH`, runs `prime-agent status --json` in the same environment and refuses when that lists the live socket or fails.
`prime-shutdown.py` refuses each shutdown that would skip the shim: a `prime-agent` named by path, a command that sets `PATH` or runs under `env -i`, a systemd-run unit without `-E PATH`, and ssh. It reads `sh -c` strings and the shell scripts a command runs. `kernel-guard.py` runs it on each subprocess, `os.system`, `os.exec*` and `os.posix_spawn` of a kernel and its Python children, and `unit-env/systemd-run` runs it on a unit's command line.
To stop a scratch daemon, stop its unit, or run `prime-agent shutdown` by name with HOME, TMPDIR and PRIME_AGENT_CODING_AGENT_DIR all in scratch. `prime-agent stop <agent>` still runs, since `AGENTS.md` names it as the way to restart one stuck agent.
A program that is neither a shell nor Python, such as a Node script, can still run the release binary by path unseen. Only a check in Prime's supervisor of who asks for the shutdown would close that.

`unit-env/docker` adds the label `ai.virev.owner=<LC_PRIME_SESSION, else RLM_SESSION_DIR>` to each `docker run` and `docker create` a kernel starts, so the d2 orphan reaper (`legacy/prime/user-history/src/orphan-reaper.ts`) can tie a container to its session.
A container's processes run under containerd-shim with no session in their env, so on 11-13 the ClickHouse rig fh-ch-test still held 1.3 GiB on us-metal02, 3 days after the follower-history job 01a1c526 started it and 7 h after that job was deleted.
The reaper stops a labelled container with `docker stop` once its owner ended over 1 h ago, and it never touches a container with a restart policy, such as the compose stacks and the slack-green runners.

`send-log.ts` keeps the record of outside sends (c37), so "did an agent send anything" has one answer.
Each layer above writes one JSON line per send it judges to `~/.prime/agent/browser-chat/sends.jsonl`: the tool_call guard, `send-check.ts` for the kernel, the cua-driver proxy and the aside-browser skill.
A line holds the time, the decision (`allowed` or `refused`), the layer, the chat and session, the target, the guard's reason and the OWNER_OK token.
The tool_call guard logs an allowed ipython cell only when it runs, through the kernel check, so one send makes one allowed line.
A backfill on 10-13 added the sends that older transcripts show as `ran` lines, up to the first live line. Chats read the log with `board.sends(...)`.
`GLOBAL_RULES_SEND_LOG` moves the file; without it, `AGENT_CHAT_DATA_DIR` or the folder of `GLOBAL_RULES_LOG` does, so a suite that moves the guard log moves this one too.

`auto-sns-agent.ts` loads auto-sns-agent's repo guard for every session, whatever its cwd. The cpu-burner rule is a fact about the box, so it lives in `cpu-burner.ts` here and needs no auto-sns-agent checkout. The rules and their tests stay in that repo's `scripts/repo/agent/guards/`, and its Claude Code hook calls the same rules.
On 2026-10-14 at 14:40Z a Crawler ops job started in `/Users/sieunpark` ran `bash("git push origin 7ac6657831...:refs/heads/sieun/dev")` after `os.chdir` into the checkout. The repo guard then loaded only for sessions started in the checkout, so nothing judged the push.
The tool_call half registers the repo's `prime.mjs`, whose rules follow `cd`, `git -C` and, for a push, the remote's URL. So a push of `sieun/dev` or `main` from a session started anywhere, from another clone, or to the repo's URL is refused unless the release owner (`01a10810`) makes it.
A kernel's `os.chdir` is invisible to that text, so `kernel-guard.py` also sends each git write a kernel starts to `send-check.ts` with the kernel's real cwd, when the cwd or text names `auto-sns-agent` or the command pushes. `send-check.ts` runs the repo's `onToolCall` with the session id read from `RLM_SESSION_DIR`, which is the session id only for a root session, so a subagent is never the release owner. A refusal raises `SendRefused` with the repo guard's text, and each verdict is a line in the repo's `.cache/repo-guard/log.jsonl`.
The guard that runs is the one the checkout's HEAD holds, never the working tree, so a session's unsaved edit changes nothing for other sessions. Each call reads HEAD's commit id from `.git`, and when a new commit changes a file the guard reaches, `auto-sns-agent.ts` copies the guard files and every file they import by a relative path to `.cache/repo-guard/<key>/` and imports the copy, so a live session follows a landed guard change at its next tool call with no restart. A kernel check also loads the guard from HEAD, and so does each `node send-check.ts` run. If the repo's rules fail to load, nothing is refused in their place, and each command in the checkout that no rule judged is a line in `~/.prime/agent/logs/repo-guard-unjudged.jsonl` (`unjudged.ts`), the session sees a warning, the first such command after a clean hour sends one notice to the platform agent's work thread, and agent factory's Area review counts the lines of the last 24 h. A landed version that fails to load keeps the last one that loaded. With no checkout at `~/Documents/Github/auto-sns-agent` (`GLOBAL_RULES_AUTO_SNS_AGENT` moves it) the module does nothing.

`cua-guard.ts` covers desktop sends through the `cua-driver` MCP server.
It runs as a stdio proxy in front of `cua-driver mcp`, so `~/.prime/agent/settings.json` starts the server as `node <repo>/packages/sieun-rules/src/cua-guard.ts <cua-driver> mcp`.
The proxy remembers each `get_window_state` snapshot, so it knows the label behind an `element_token` and the element under a coordinate click.
It refuses a click, menu item or key press that sends from a mail app (Mail, Outlook, Spark and others), a chat app (Messages, Slack, KakaoTalk and others), or a window whose title names Gmail, a compose window or a ticket page.
The covered presses are a Send or Submit button, the `Message > Send` menu item, `Cmd+Shift+D`, `Cmd+Return`, and Return in a chat app.
A click by coordinates or by an unseen token in such an app is refused until a snapshot shows what it hits.
A call that names its window only through a nested `target: {kind: "window", pid, window_id}` is judged against that window.
A call aimed at the desktop (`scope: "desktop"` or `target: {kind: "desktop"}`) is judged against the frontmost window under its point, or the front window for a key press, which the proxy reads with `cua-driver call list_windows` just before it judges the call.
If the proxy cannot read the windows, it refuses a desktop click that lands on a Send label in any snapshot it has seen, and `Cmd+Return` or `Cmd+Shift+D` on the desktop.
A call passes with `owner_ok: "<chat id>/<todo id>"` in its arguments, which the proxy checks with `owner-ok.ts` and strips before it forwards the call.
`cua-driver call <tool> '<json>'` in a shell gets the same check from `guard.ts`.

## How it loads

```text
~/.prime/agent/extensions/global-rules.ts  (link to src/index.ts; every file below is in src/)
  -> guard.ts           -> sieun-pi.ts, send-guard.ts, cua-guard.ts, caps.ts -> shell.ts
                            send-guard.ts -> send-targets.json, node --import tsx components/user-history/src/owner-ok.ts (send approvals)
  -> kernel-guard.ts    -> ipython cell prelude -> kernel-guard.py -> send-targets.json, node send-check.ts -> guard.ts, auto-sns-agent.ts
                            ipython cell prelude -> kernel-read.py (transcript reads), also through python-child/sitecustomize.py
                            ipython cell prelude -> kernel-cwd.py -> $RLM_SESSION_DIR/kernel-cwd.json -> kernel-cwd.ts (guard.ts, auto-sns-agent.ts)
                            ipython cell prelude -> kernel-journal.py -> <checkout>/.cache/agent-writes (auto-sns-agent commit.mjs), also through python-child/sitecustomize.py
                            python-child/sitecustomize.py -> kernel-guard.py (Python processes the kernel starts)
  -> transcript-guard.ts -> python3 kernel-read.py --judge (read, grep and bash tools)
  -> auto-sns-agent.ts  -> ~/Documents/Github/auto-sns-agent/scripts/repo/agent/guards/prime.mjs (that repo's rules)
```

`src/index.ts` imports each feature in its own try/catch. A load-time throw in a global extension would stop every Prime session, and a broken guard must not take the other modules with it. A failed module is written to the log and shown once as a UI notice.
The modules are `.ts` files on purpose. Prime's loader re-reads nested `.ts` imports on each `/reload`, while it keeps nested `.mjs` imports cached for the life of the process.
After an edit, run `/reload` in an idle session. A new session loads the current source.

## Upstream Pi

The same files load unchanged into a pi-host session or a plain `pi` CLI on upstream Pi 1.4.0 with pi-rlm, and `packages/pi-host/extensions.json` lists `src/index.ts` for every pi-host session.
`paths.ts` is the one place that knows both layouts.
A Prime root keeps `<agent dir>/sessions/<id>.jsonl`, and a Pi root keeps `<session dir>/<timestamp>_<id>.jsonl`, with its kernel folder at `<Pi agent dir>/session-artifacts/<id>` as pi-rlm makes it.
The guards take the session's file and id from `ctx.sessionManager` and fall back to `RLM_SESSION_DIR` only when the context has none.
`kernel-read.py` and `kernel-own.py` use the agent dir that holds `RLM_SESSION_DIR`, so a Pi kernel judges against Pi's folders, and the transcript guard treats `~/.prime/agent` and `~/.pi/agent` as transcript stores from either runtime.
`rlm-delete.ts` stays off on Pi, because it works around a Prime 0.9.8 abort that pi-rlm does not have.
On Pi:

1. The tool_call guards refuse transcript reads outside the family, sends without an approved OWNER_OK, resource caps and history rewrites in sieun-pi.
2. The cell prelude loads `kernel-guard.py`, `kernel-read.py`, `kernel-own.py`, `kernel-cwd.py` and `kernel-journal.py` into pi-rlm's kernel, as on Prime.
3. pi-claude-rules reads `src/kernel-cwd.ts` from here for an ipython cell's cwd, and the user-history extension registers `chat_board`, `tell_owner` and the chat and job hooks next to these guards.
4. Pi reads `config/AGENTS.md` as `<agent dir>/AGENTS.md`, so the global rules reach the system prompt once the install links it there.

`/home/sieun/work/pi-migration-build/rules-port/` holds the results of the first Pi port.

## Prime-only pieces

`legacy/prime/rules/prime-shutdown.py` and its test `legacy/prime/rules/unit-env-prime-shutdown.test.mjs` guard Prime's `prime-agent shutdown`, so they live with the other Prime-only pieces and go with them after the switch.
`kernel-guard.py` and `unit-env/systemd-run` run it from there by its repo path, and it checks for `src/unit-env/prime-agent` here, which stays because `kernel-read.py` puts `unit-env/` first on a kernel's `PATH` for `systemd-run` too.
`rlm-delete.ts` and `unit-env/prime-agent` are Prime-only as well, and they go when Prime does.

## Settings

| Variable | Effect |
| --- | --- |
| `GLOBAL_RULES=off` | Turns off the guard and the `rlm.delete_subagent` wait. |
| `GLOBAL_RULES_GUARD=off` | Turns off the guard. |
| `GLOBAL_RULES_RLM_DELETE=off` | Turns off the `rlm.delete_subagent` wait. |
| `GLOBAL_RULES_LOG=<path>` | Writes the log here instead of `$TMPDIR/global-rules.log`. |
| `GLOBAL_RULES_AUTO_SNS_AGENT=<path>` | Loads auto-sns-agent's repo guard from this checkout instead of `~/Documents/Github/auto-sns-agent`. |

The switches are read from the Prime process environment, so they must be set before the daemon or session starts.
Each log line names the rule and the session cwd, for example `[guard] block rule=sieun-pi cwd=/path :: git reset --hard`.

## Limits

The tool_call guard reads literal command text. The kernel guard checks the calls a Python process makes at run time. Neither is a sandbox.
The tool_call guard skips cells over 200,000 characters.
The cap guard misses a cap set through a Docker or systemd API call, a compose file or unit file, and a command a Node process starts.
A chdir to a name an earlier cell set is invisible to the cell text, so the tool_call guard judges the commands after it from the cell's start cwd until the kernel reports its new cwd. The kernel guard covers that gap for auto-sns-agent's git rules only.
The send guard misses a command decoded at run time and piped to a shell (`base64 -d | sh`), a Node process that sends from a module the script imports, an HTTP request whose request line is split over several socket writes, HTTP/2, the private `rlm.mcp._registry`, a body-only WHMCS ticket call sent through `http.client` with chunked encoding, a desktop send through an app it does not name, a cua-driver drag, `System Events` keystrokes, and a desktop click on a panel or sheet above layer 0, because `list_windows` lists only layer-0 windows.
It also misses a desktop click on Send in a window that no snapshot has shown and that the guard cannot read, and a desktop click whose coordinates come from a downscaled `get_desktop_state` taken outside the proxy, such as a `cua-driver call` in a shell.
In the Aside browser it misses Tab then Enter on a webmail page, selectors built at run time (`atob`), Gmail inside another site's iframe, and a mouse call through another name (`const m = page.mouse; m.click(x, y)`).
The transcript guard misses a shell variable set earlier in the same command (`F=...; cat "$F"`), a Node process that reads a transcript, a Python started by the `bash` tool or by `systemd-run` named by its full path, `env -i`, `rg --hidden` or `grep -r` over the whole home folder, a script that a job puts inside a tool folder itself, and a read through a file descriptor it did not open by name.
A handler error lets the call run and writes `handler error, failing open` to the log, because a bug here must not stop every tool call on the machine. The kernel guard also lets a call run when Node or `send-check.ts` cannot run, and its audit hooks let a subprocess or connect run after any error of their own and write one `global-rules:` line to stderr. The hook reaches the judge through `_socket.socket`, so a test that patches `socket.socket.connect`, as research-agent-be's unit conftest does, still has its refusals and its own Popen calls.

## Files

| Path | What it holds |
|---|---|
| `src/` | The extension: `index.ts`, the guards, the kernel prelude in Python, `python-child/`, `unit-env/` and `send-targets.json`. |
| `test/guard-event-loop.test.ts` | The open-truncate, cpu-burner and transcript judges run in an async child with no spawnSync, execFileSync or execSync on the event loop, and one cell both checks read starts one python3. At 12-05 23:18:22Z open-truncate's spawnSync held a worker 6.1 s under CI load. |
| `test/open-truncate.test.ts` | The 10-10 and 12-05 lines and other write-and-read statements that `open-truncate.py` refuses, and the safe forms it passes. |
| `test/paths.test.ts` | The Prime and Pi session layouts in `src/paths.ts` and `src/send-log.ts`, and `kernel-read.py --judge` refusing Prime and Pi transcripts for a Pi session. |
| `test/extensions.test.ts` | One in-process pi-host with pi-rlm, this extension, pi-claude-rules and the user-history extension: the kernel guards load, a Pi transcript read and a send are refused, claude-rules reaches the context and `chat_board` writes and reads a board. |
| `rig/scripted.ts` | The `script` provider, which runs the tool call a `TOOL {...}` message names, so a check drives real tool calls without a model. |
| `rig/check.ts` | The pi-host check over the socket, with every guard case, `OWNER_OK`, claude-rules, `AGENTS.md`, `chat_board` and an `rlm.spawn` child. |

## Tests

```sh
node --test tests/global-rules-*.test.mjs
uv run --locked --no-sync python -B -m unittest discover -s tests -p "test_kernel_*.py"
cd packages/sieun-rules && npm test
```

The Prime-side suites stay in the repo's `tests/` as `global-rules-*.test.mjs` and `test_kernel_*.py`, because they load the extension with Prime's own SDK from the repo root's `node_modules`, and `scripts/check.mjs` runs them.

`global-rules-auto-sns-agent.test.mjs`, `global-rules-kernel-push-target.test.mjs` and `test_kernel_repo_guard.py` copy the live checkout's `scripts/repo/agent/guards` into a fixture checkout and commit them there, so they test the rules agents get, and they skip on a machine without that checkout. The kernel test runs a fake `git`, so nothing reaches GitHub.

The Node suites feed command strings to the handlers and run none of them. `test_kernel_send_guard.py` runs `kernel-guard.py` in fresh Python processes against a fake `curl`, a local HTTP server, an `httpx` network transport over a fake connection pool and a fake `rlm.mcp`, so nothing leaves the machine. `global-rules-native.test.mjs` loads the extension through Prime's own resource loader, reloads it after an edit, and checks that a broken guard leaves `rlm-delete.ts` in place. `global-rules-kernel-read.test.mjs` builds two families of fake transcripts under a temporary HOME and runs the prelude in fresh Python processes, so a refused read never touches a live transcript. Every suite sets `GLOBAL_RULES_LOG` to a temporary file, so tests never write the live log.

The pi-host check rig runs on its own:

```sh
cd packages
RULES_RIG_DIR=<scratch dir> RULES_RIG_OUT=<evidence dir> RULES_RIG_OTHER_TRANSCRIPT=<a transcript outside this family> \
  PI_RLM_PYTHON=<python with dill and tyro> node --import tsx sieun-rules/rig/check.ts
```

The check starts pi-host with a clean environment, so no Prime kernel variable reaches it, and it refuses each transcript read before a byte is read.
