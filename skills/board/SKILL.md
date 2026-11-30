---
name: board
description: Use before your first chat_board write of a turn, when you must wait for a CI run, a time or a shell check across a turn end, when a job makes a throwaway path or systemd unit, and when a chat starts a job, runs a check-in or commits. Reads a chat's board, the corrections ledger and the log of outside sends from Python, sets a kernel-free wake, and holds the chat_board op rules and a VP chat's rules for jobs, check-ins and git.
---

# Board

A chat's board holds the plan of goals and steps and the owner's todos. A Prime browser chat's server keeps it in `~/.prime/agent/browser-chat/boards/<chat session id>.json`. An sw factory agent's board is the `chat.board` document of its work thread's root conversation in pi-host, which apps/chat on :5184 serves (`apps/chat/server/boards.ts`). The `chat_board` tool shows only the open checklist, so read the rest with this module.
After the two sections on reading and waiting, this file has seven more, named "Record what a job throws away", "Rules a VP chat reads on demand", "Plan shape", "Plan and duties", "Upkeep", "chat_board ops" and "Gates and waits".

## Read the board

Call the pre-imported `board` module in the Python REPL. Each call returns plain text.

```python
board.open()               # open goals and steps, open todos, and a count of the rest
board.get("p220")          # one item in full: note, requirements, target JSON, linked todos, every step under it
board.get("t43")           # one todo
board.done(since="p250")   # done and dropped steps from p250 on, with their notes
board.todos(all=True)      # every todo with its answer
board.notes("land order")  # step notes and requirements that contain the text, in any case
board.corrections()        # every owner correction in force, in full
board.corrections("c12")   # one correction with the owner's words and what enforces it
board.sends("iwebfusion")  # every email, ticket reply or message an agent sent or tried to send there (c37)
```

Answer "did an agent send X anything" from `board.sends(...)`, never from the wiki or Aside memory. The send guards write one line to `~/.prime/agent/browser-chat/sends.jsonl` for each send they allow or refuse, with the session, time, target and OWNER_OK token. A backfill on 10-13 added the sends that older session transcripts show, the earliest from 10-09. A `ran` line is a backfilled send that went out unchecked and that the guard would refuse today.

## Wait without a kernel

A job that waits for a CI run or a time sets a wake and ends its turn with nothing running. The chat service checks each wake every 30 s and sends the session an agent message that starts with `[wake]` when the run finishes or the time comes. That message reopens the session even after Prime unloaded it. On a box without the chat role in `~/.config/sieun-pi/hosts.json`, such as the Mac, the wake and every read go to the chat host's API, and the chat host delivers the wake through this box's relay.

```python
board.wake(run=38556270524, note="land r11 on green")   # read from the local CI cache, and once from GitHub when it ends
board.wake(run=39493311906, attempt=2)                  # wait for the rerun of a finished run, not its old result
board.wake(run=123, repo="sieu-n/sieun-pi")             # a run in another repo, read with gh every 2 min
board.wake(at="2026-10-14T22:30:00Z", note="remeasure") # a time, instead of bash("sleep ...")
board.wake(check="curl -s https://virev.ai/_app/version.json | grep -q 0bfedc2", at="2026-10-29T03:00:00Z", every=5)  # until it happened
```

`board.wake` is synchronous, so call it without `await`. A check wake takes `check`, a deadline `at` as epoch seconds or an ISO time (`at="+8m"` raises a ValueError) and `every` as a number of minutes above 0, with no `run`, so `every="2h"` raises a ValueError. A check wake is for a wait on something with no CI run of its own, such as a sha reaching prod or staging or a unit ending. The chat service runs the command with `sh -c` on the chat host (us-metal02) from the home folder every `every` minutes, and the wake goes out with its output once it exits 0, or at the deadline `at` if it never does. Never poll with a time wake that only looks and sets the next one, because each such wake reloads the session and a fresh kernel, and a stopped subagent's wake takes a turn of its parent too. On 10-27 to 10-28, 1,167 of 1,434 time wakes in 24 h went to sessions woken 3 or more times, and 31 subagents of two Mac trees were woken 311 times in 12 h. Run the check command once before you arm it. It must exit nonzero then and pass only on the new event, such as a file appearing or a unit ending, so never grep a log whose older lines already match. On 10-28 one such grep of `pi-pool.log` woke prime build installs 30 times in 7.5 h, so on the chat host `board.wake` now runs the check once as you arm it and warns when it already passes. A pipeline exits with its last command's code, so a check that ends in `| head` or `| tail` passes at once, as `store-api.mjs status 2>&1 | head -40` did for a store API job on 11-21. End the check with the command that decides, such as `grep -q`, or send the output to `> /dev/null 2>&1` so the command's own exit code decides. The check must also be able to pass. An auto-sns-agent dev branch sha never reaches staging or main, because `land.yml` squashes each land into a new commit ("The flow" in auto-sns-agent's `.agents/skills/repo/git-workflow/SKILL.md`), so `git merge-base --is-ancestor <dev sha> origin/main` never exits 0 and the wake goes out only at its deadline. On 2026-11-04 d9 found nine wakes in five chats of that form, and six tested dev shas, such as d04f660a63, the CRM table drop. Use `node ~/Documents/Github/auto-sns-agent/scripts/repo/agent/landed.mjs <dev sha>... --on main` as the check, or `--on staging`, or `--on <served sha>` such as the revision Convex or virev.ai `/health` names. It fetches, exits 0 once the newest land there holds every sha by its `Land-From` trailer and its `Land-Withheld` bases, and exits 1 until then. `board.wake` warns when a check tests an auto-sns-agent dev sha with `merge-base --is-ancestor` against main or staging, and names the script. The script does not read the crawler-only cuts the prod crawler serves, so test a crawler change there by its content. A check that waits for prod or staging Vent to accept a new caller key tests the served build first, as `landed.mjs <dev sha> --on <the version Vent's /healthz names>`, and sends the key only after that passes. Every call with a key Vent does not know yet is a `vent_unauthorized` refusal that the vent chat's d2 duty counts, and on 11-08 two such wakes sent prod Vent 96 of them in 24 h (p164).

A run wake follows the run's latest attempt, and its `[wake]` text names that attempt. A rerun keeps the run id, so a wake set on a run that already finished goes out at once with the old result. When you wait for a rerun, pass `attempt=` with the attempt you wait for.

Never end a turn with `bash("ci-run-status <id> --wait")`, `gh run watch`, or a `sleep` still running. Prime counts a session with a running bash handle as busy, so the session keeps its Python kernel and its worker for the whole wait. On 10-14, 125 of 152 working sessions waited that way and held 8.69 GB of kernels.

A wait inside a turn holds the kernel, the worker and a pool slot. So the kernel (sieun-rules `kernel-wait.py`) ends a cell's `await` on a `bash()` handle after 120 s with `StillRunning`. The command keeps running in `bash_handoffs[pid]`, and Prime's `[bash-done]` follow-up brings its exit code, output tail and a full-output file. End the turn when it raises, which frees the slot. A cell's `time.sleep` and `asyncio.sleep` calls add up to at most 120 s per cell, and the next sleep after that raises `SleepBudgetSpent`, which points at `board.wake`. On 11-03, waits over 2 min held 172.6 of 664.9 pool slot-hours.

The same holds for any `bash()` handle that outlives its turn, such as a 3 h sampler. Run that command detached, with no `nice` in front, and set `board.wake(at=<its end>)`.

1. On a Linux box, run `systemd-run --user --unit=<name> --collect --same-dir -E PATH sh -c '<command> > <file> 2>&1'`. After the wake, `systemctl --user status <name>` shows a run still going, and a finished run's unit is gone, so read the file. Pass any other variable the command needs with another `-E <NAME>`.
2. Never start it there with `nohup` from `bash()`. On 10-18 on us-metal02, r3f's clean-room collect, started with `(nohup node ... &)` at 07:33Z, died with no output when its session ended its turn on a `board.wake`, and a release chat's run started the same way died too.
3. On the Mac, run `nohup <command> > <file> 2>&1 &`.

A single cell that pages an API or awaits a command for 30 min holds the kernel and worker the same way, and the job takes no message until it ends. On 10-15 wp-engage-crawl sat 32 min in one cell that paged the staging crawler API and lost the pull to a 502 at the end. Run such a pull as a detached script that writes its result to a file, set `board.wake(at=<its end>)`, and read the file when the wake comes. Give every network call a timeout.

A `[wake]` that reopens an unloaded session starts a new Python kernel, so its cwd is back at the session's start folder and every `os.chdir` from before the wait is gone. On 2026-10-25 a found-dash job woke in the shared auto-sns-agent checkout instead of its clone and wrote a probe spec there, which it then had to delete. After every wake, `os.chdir` to the job's own clone or folder before the first command, and write every file by its absolute path.

A chat and every job under it find the chat from `RLM_SESSION_DIR`. A root job that a chat started with `rlm.create_session` has its own id, so it passes `chat="<chat session id>"` to the read calls. `board.wake` and `board.own` take no `chat` and always act on the calling session.

## Record what a job throws away

When a job is deleted or archived, the chat service stops the transient systemd user units (`systemd-run`) and deletes the paths that the job's own record names and the job's own folders, which its job line names, and nothing else. They are `~/scratch/<its session id>/` and, on us-metal02, `/drive2/<user>/scratch/<its session id>/` for database rigs and data copies. Put a throwaway tree in that folder and it needs no record. On 10-22 two ClickHouse rigs of 87 GB and up to 110 GB under `~/scratch` took the 30-day forecast of us-metal02's `/` from 61 to 23 days, while `/drive2` had 2.0 TB free. Run a rig's container with `--user "$(id -u):$(id -g)"`, because the job's end cannot delete files a container user such as ClickHouse's uid 101 wrote. A path that a transcript or a command only names is never deleted or signalled, because on 10-19 at 02:06Z the end of job metal agent verification deleted the shared `~/scratch/release-applied` and stopped four release processes of other jobs that ran a helper from it.

```python
board.own("/tmp/p8iso-a", unit="p8iso-a-daemon.service")        # a rig and the systemd-run unit that serves it
board.own("~/work/my-job/build")                                # a build under ~/work that is no report or evidence
board.own("~/scratch/convex-scale", host="us-metal02")          # a tree this Mac session made on us-metal02 over ssh
```

The Prime kernel records most of it for you. Each folder under `~/scratch` that a cell makes, by Python or by a command it starts, goes into the record when it is made, unless it existed before or lies in a job's own `~/scratch/<session id>/` folder (global-rules `kernel-own.py`). A command the kernel starts that runs `ssh <box>` to another box in hosts.json records, the same way, each folder under `~/scratch` that it names and makes on that box, and that box deletes it at the job's end, as it deletes the job's own `~/scratch/<session id>/` folders there. On 10-20 Mac jobs held 22.4 GB of trees on us-metal02 that no record named. Call `board.own` for the rest, such as a path under `/tmp` or `~/work`, a path a script or a process outside the kernel made, a box path with `host=`, or a unit.

Only the owner, or a job's end through its own record, deletes a tree on a box. A disk cleanup never deletes another job's tree, however ended it looks, and lists the path, its size and its likely owner for the chat that owns it instead. The kernel enforces this below `~/scratch`: it refuses an `rm -r`, a `find ... -delete` or a `shutil.rmtree` of a tree this job did not make with `TreeRefused` (global-rules `kernel-own.py`). A tree this job made is a path in an `owned.json` of this session, the sessions above it or its subagents, a folder in their own `~/scratch/<session id>/` folders, or a folder the kernel made. On 10-19 the box-scratch-sweep deleted live work by guessing which trees had ended, and on 10-20 at 04:00Z the scratch-r3 pass of the job wiki box disk fix guessed again and deleted `~/scratch/crawler-lab-window-2/build-b12` and `build-b13`, which a live Crawler ops job still needed. Never record another job's tree with `board.own` to get past the refusal. A tree under `~/work/<job>/` holds that job's evidence, and only that job deletes it.

A cleanup or leftover survey stops, kills or tears down a systemd user unit, or the clean world it runs, only when its own process has exited and this job proved it made the unit. `systemctl --user show -p MainPID,SubState,InvocationID -- <unit>` must read `MainPID=0` with `SubState` exited or failed, and the `InvocationID` must be one that `systemd-run` printed into a tool result of this job, kept in a file of the job's own, as clean-room collect keeps it in a run's `units.json` (`trial-units.ts`). A dead or freed kernel, an idle or deleted session, a unit name, a working directory, a world folder or a transcript that names the unit is never proof, because a Mac job, a resumed job or a clean-room trial can still serve through the unit. List every other unit with its size and likely owner for the chat that owns it. On 10-19 at 21:34Z the Mac's metal agent queue job stopped `sup-world.service` and `readme-4f1c45a.service`, which other chats still ran, because its own survey `~/work/metal-agent-queue/leftovers.py` on us-metal02 called their sessions "gone (kernel dead)" and took the owner from a transcript that named the unit.

1. Record only what is yours to throw away, such as an export, a rig, a data copy or a `systemd-run` unit.
2. Never record a report, evidence, a released build or feed, or a helper another job runs, and keep reports and evidence under `~/work/<job>/`. On 10-21 at 02:06Z the end of a deleted job emptied `~/work/prime-agent-fix-p8/build-s2int1` and `build-s2int2`, frozen release builds that other jobs still read, because the job had recorded them.
3. A path must lie below `/tmp`, `~/scratch`, `~/work` or `~/.prime/agent/session-artifacts`, outside every session folder. With `host=`, it must lie below `~/scratch`, `~/work` or `/tmp` on that box, and the record keeps it as `~/...` or `/tmp/...` under `hosts`, so that box reads it against its own home.
4. The record is `owned.json` in `RLM_SESSION_DIR`. A recorded path that a process still runs in, holds or names stays until a later sweep finds it free. The job's end keeps a recorded path for good, drops it from the record and names it with its reason in the service log when another record names it, when it or anything in it is older than the job's session folder, when a folder in it cannot be written, or when it holds a feed, a release, an evidence folder, `latest.json`, a SHA256SUMS list, a build log or a report within two levels. Put a private build in your own `~/scratch/<session id>/` folder, which your end deletes whole.
5. A server meant to outlive its job is a service of a Komodo Stack, never a `systemd-run` unit or a user unit file, and it is never recorded here, because a job's end stops each transient unit its record names. The owner's rule of 11-21 (p61) keeps every service on every box under Komodo. On us-metal02 add it to a compose file under auto-sns-agent `apps/infra/box/` with `restart: unless-stopped`, as `code-server` in `compose.services.yml` is, declare the file's Stack in `apps/infra/komodo/resources/us-metal02/stacks.toml`, which the Resource Sync `virev` applies once it lands on staging, and start it now with `docker compose -p <stack> -f <file> up -d <service>`.

## Rules a VP chat reads on demand

The chat brief keeps one line per rule and points here for the detail of one kind of action.

1. `references/jobs.md` covers starting, briefing, splitting, steering and deleting jobs, and wiki page jobs.
2. `references/check-ins.md` covers the check-in, duties and heartbeats.
3. `references/git.md` covers sieun-pi commits, merges, pushes and promotes, and the auto-sns-agent branch model.
4. `references/owner.md` covers owner todos, review asks, logins, and links, images and diagrams in a reply.
5. `references/corrections.md` covers what to do when the owner corrects how a chat works.
6. `references/clean-room.md` covers the clean-room run that closes a harness, skill or tool change.
7. `references/plan-and-duties.md` covers what goes in the plan, in duties and on a risk page, what a duty, its helper and a run are, and the fix when the owner asks to fix plan and duties.

## Plan shape

1. The plan is a nested checklist where top items are goals and their children are steps.
2. Every goal gets its phases as child steps from the start: Plan (research or design), Decide (only when the owner must choose), Build and Verify. Its note starts with "Done when" and the check the owner would make by hand.
3. Each step carries its real status, including blocked steps nobody works on yet, so the owner sees the whole path.
4. Link a job on the step it does, not on the goal. Goal `Reach chats from a messenger (Slack first)` has Plan (doing, job messenger-bridge-research), Decide (blocked), Build (blocked), Verify (todo).
5. A step's `job` names its owner, which is a job name or another thread as `thread:<id>` or its session name.
6. A goal that is a feature of one app goes under that app's goal as a child, not as a new top-level goal.
7. Keep a few area goals, and move a step filed in the wrong place with plan_update `parent`. A goal with a target stays a goal under an area goal, so it keeps its number and push step, and in a Prime chat its trend. Past 6 open goals a Prime check-in flags only a goal with no number or no live owner job.

## Plan and duties

1. A plan step is a task that finishes. It comes from an owner request, has a "Done when" line, a live owner and a next action, and ends done or dropped.
2. A duty is standing upkeep of something that breaks easily: a name, a few lines of plain text, a schedule and an optional helper script that prints red, amber and green numbers. Each run starts one job, which acts like the engineer who owns that system. An owner ask to review, check, watch or monitor an area becomes a duty that reruns his ask daily (c66), and every agent with an area keeps at least one live duty on it (#dev-api-portal p25, p27). Every sw factory agent also has two common duties, its check-in every 3 hours as the board push and the daily "Area review" (c249, the sw-factory skill).
3. A title that says keep, stays, always, every ... is green, every ... reads clean or keeps working is upkeep, so it goes into a duty and never stays a plan step.
4. A request with both parts gets one plan step for the fix and a duty for the keeping.
5. A goal that reaches its done line closes, and its upkeep goes into a duty, whose job works it when it slips.
6. Goals are 3 to 6 measured outcomes in the owner's terms, like "Instagram profiles crawl at 10k a minute, held 6 h", with the work steps under the goal they serve.
7. A problem that kept coming back in the thread goes into a duty, and a goal or step whose target reads met closes at once when a duty keeps it, with no wait for one more reading (c110).
8. A standing risk lives on a wiki risk page that a duty checks, never as a plan step.
9. The chat and its check-in push every open step toward done in each run, by resuming its job, starting a fix job, or closing it with evidence.

[plan-and-duties](references/plan-and-duties.md) has the owner's words, the Crawler VP example, the fix when he asks to fix plan and duties, and what a duty, its helper and a run are.

## Upkeep

1. Make the board match reality in the same turn a job starts, ends or replies, with real statuses and notes with links.
2. When a step's waitUntil passes or its job ends, act on it in that turn: record the job's result, do the next action, or close it done or dropped. Never leave an old wait showing (c44), and never wait again: a later waitUntil is no answer, and the board flags it (c47).
3. When plan_add says an open goal covers the same area, put the work under that goal unless it is a separate area (c44).
4. When this chat's duty runs a goal's work, or every open step of a goal rides another goal's job, fold the goal in the same turn (c46). Move each open step under the goal or job that ships it with plan_update `parent`, then close the goal with a note that names the duty or goal holding its work.
5. When a step moves to another thread for good, remove it with plan_remove and name its new owner in its goal's note, because that thread tracks it on its own board (c8). A goal or step that holds done steps is marked dropped with a note naming its new owner and new id instead, and so is every step of another chat's board you close in a hand-over, because plan_remove deletes the done steps under it too: on 11-24 a hand-over job's plan_remove of Crawler VP's 23 open items deleted 662 done steps, which it had to put back with plan_set.
6. A step that waits on another thread stays, with waitFor, only while more work of this chat comes after it.
7. A goal whose own work is done and whose last steps only wait on another thread (its release, its land, a check it owns) does not stay open (c45). Check the wait against the real state and close the goal on that evidence, or send that thread the leftover in one message and close the goal with a note naming the thread.
8. Send a job only its own plan item, never the whole board.
9. Put each decision the chat makes itself, such as a ruling between threads, a land order or a kept limit, in the note of the step it concerns in the same turn. The board has no scratchpad: the owner removed it on 10-15, and a `scratch_add`, `scratch_update` or `scratch_remove` op is refused.
10. Write step notes and todos as plain sentences a person reads once, with no all-caps labels (SECURITY:, URGENT:), no slash-joined names, and no repo jargon (origin/main, xoxb, HEAD) when a plain word works. Say what it is and what happens next.

## chat_board ops

Ops apply in order, all or none. A malformed op, an id that is not on the board, or an op only the owner may make refuses the whole batch with the reason and the fix. Text, lists and counts have soft targets (BOARD_LIMITS), and the c32 todo checks, the c47 wait checks and the upkeep title check are flags too: the op is saved and its summary gets one more line that says what to fix, so fix it in the same turn.

1. `plan_set {items:[{text,status?,job?,sessionId?,note?,waitUntil?,waitFor?,go?,kind?,requirements?,target?,duty?,children?}]}` replaces the plan. An item that keeps its id keeps its go, kind, requirements, target and duty when you leave them out.
2. `plan_add {text,parent?,status?,job?,sessionId?,note?,waitUntil?,waitFor?,go?,kind?,requirements?,target?,duty?}` adds a goal, or a step under `parent`. New work goes under the goal it belongs to.
3. `plan_update {id,parent?,text?,status?,job?,sessionId?,note?,waitUntil?,waitFor?,go?,kind?,requirements?,target?,duty?}` changes an item. `null` clears job, sessionId, note, waitUntil, waitFor, kind, requirements, target or duty. `parent` moves the item with its steps to the end of that item's steps, and `parent: null` moves it to the top level.
4. `plan_remove {id}` removes an item and every step under it, done ones included.
5. `todo_add {text,choices?,step?,links?}` asks the owner one short question in plain words. Give 2 to 4 short choices, your recommendation first. `step` is the plan step it asks about. A todo that asks him to review, look at or pick something needs `links` to each exact page, or the URL in its text, and the board flags it otherwise (c32).
6. `todo_update {id,text?,done?,links?,choices?}` edits a todo, and its `links` replaces the list. `choices` gives an open ask tap answers in place, or `null` clears them, so a free-text review the owner has left open gets a one-tap answer without a re-post that resets its age. Only the owner answers a todo. `todo_remove {id}` removes it.

A link is `{label,target}`, about 5 at most per todo. The target is `job:<name>`, `thread:<session id>`, `thread:<session id>@<message timestamp ms>`, `wiki:<path under the llm-wiki content>`, `file:<absolute path>` or an http(s) URL.

A step keeps its agent's thread id in `sessionId`, so the link survives when the job is deleted or renamed. Set it to a session id, `thread:<id>` or a chat URL. A `job` that names a thread sets it too, and a new job clears the old one. The checklist and `board.get(id)` show it as `thread:<id>` next to the job.

## Gates and waits

### The owner's go

`go: "needed"` marks a step that ships, ports, deploys, merges into a shared app, or moves work from a demo or preview to a real app or production. That step and its children move to doing or done only after the owner answers a todo linked to it with a go. The mark never clears.

No prod release of the product ships until the owner says go (c269, 2026-11-29: "The 10-22 rule: nothing reaches prod until I say go"). A promote, a prod deploy, or a merge or push to auto-sns-agent's main waits for his answer on a For you todo, which the release owner asks before each promote, and nobody closes that todo or ships that release without his answer. Only crawler, observability dashboard and demo.virev.ai deploys ship to prod without him (c154), and Slack Green PRs merge once checks pass (c214). Until the proper launch a merge or push to main in our own tooling, such as sieun-pi, needs no go and no todo (c74, 2026-10-15). The board does not keep the wait on a product release for you: while the standing go is on, it lets a step that merges, pushes to main or master, promotes or names another production target move with no todo, even when marked. A step that sends something outside or publishes to a web store still needs the owner's answer on its todo (c37).

A step whose only target is staging never needs a go, even when marked. Such a step names staging, dev/sieun, dev/sieun-mac or a dev branch, or lands with no PR number, and it names no prod, production, promote, main, master or real app (owner 10-12).

The owner picking a design on a demo is not a go. Offer the go choice first, worded with Go, Ship or Yes, and a hold choice such as Not yet. A go said in chat does not count, so ask the owner to answer the todo. `references/git.md` holds the full merge rule and names `releaseGo.preapproval`, the switch that turns the standing go off after launch.

### Build steps and requirements

1. `kind: "build"` marks a Build step, and text that starts with "Build" counts too. Start it only when its goal's requirements are all met with evidence, or carry a note.
2. `requirements: [{text,status,evidence?,note?}]` on a goal holds one line per owner requirement, quoting the owner's words, with status met, unmet or open.
3. Before a goal's Build step starts, the plan or design job quotes each line of the owner's request word for word and checks it against the design (c28).
4. A met line carries its evidence, and an unmet or open line the owner put off carries a note.

### Targets

`target: {metric,target,unit,current?,measuredAt?,source?,cadence?,direction?}` on a goal at any depth is its measurable target. Give a goal one when it has a measurable outcome. Set `direction` to `"down"` when lower is better, such as a wait or a run time, and to `"up"` when higher is better. Without one, the board stores the direction its numbers show when the target is set, so a target under its current reading is lower is better, and a target of 0 is always lower is better. The stored direction stays on later writes that leave it out, and only an op that names a new direction changes it. Each time you measure, send the whole target with current, measuredAt (ISO) and source together. Use `cadence: "daily"` when a daily duty measures it.

The check-in lists every goal short of its target or not measured. Push the step that closes the largest gap, because waiting steps are not progress (c23).

### Waits

`waitUntil` (an ISO time) or `waitFor` (the event or thread, in a few words) marks a step that waits on purpose. A wait needs something that moves it, or the check-in counts the step in `stuck_steps` from its next run, even when you set the wait a minute before (`endState` in `legacy/prime/user-history/src/checkin-end-state.ts`). One of these moves it:

1. A working job of this chat owns the step, or the first clause of the wait names a working job of this chat or another step (`p123`) that a working job carries. That job may own `p123` itself, even with steps under it, or a step below it, and it may be another chat's thread, such as a release owner.
2. The step's job or thread sleeps on a `board.wake`, or some session sleeps on a `board.wake` for the run, land or thread the wait names.
3. A turn of the step's owner, of the thread the wait names, or of this chat for a step it owns waits in pi-pool's queue.
4. An open For you todo links the step.

sw factory's check-in counts by d9's rule. It credits mover 1 only when the wait names another chat's open step, and mover 2 when the step's job sleeps on a `board.wake` or the agent's work thread owes a wake whose note names the step.

So set the mover in the same turn as the wait, usually a job on the step that calls `board.wake(run=...)` or `board.wake(at=...)` and acts when it wakes. When a `[wake]` comes and the wait still holds, set the next `board.wake` before that turn ends, even when another session said it will message you, because a promise to message is no mover. On 10-23 the job s3int5 install got its wake at 18:16Z, read no clearance from chat-057a in its 18:48Z turn, ended that turn with no new wake, and its goal p900 counted in goal_gaps until a d9 run steered it at 19:19Z. In the 24 h to 14:07Z on 10-23, 82 of the 132 stuck-step flags in the check-ins of the chats outside the owner's Mac were waits with no mover, the largest cause of red check-ins. The step classes still list a wait with no change for 2 h as a stale chase, and after 24 h a stale chase must become a For you todo or a new plan. A wait that a working job carries by rule 1 is no chase and no stalled or blocked step, so leave its owner and place as they are and push the job that carries it. On 10-24 chat-2572's check-in moved p8 and p10 under p6 and tied an unrelated CI probe run to them after 8 runs of "act on it" for waits that p6's live release job carried.
