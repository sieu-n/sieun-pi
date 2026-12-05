---
name: board
description: Use before your first chat_board write of a turn, when you must wait for a CI run, a time or a shell check across a turn end, when a job makes a throwaway path or systemd unit, and when a chat starts a job, runs a check-in or commits. Reads a chat's board, the corrections ledger and the log of outside sends from Python, sets a kernel-free wake, and holds the chat_board op rules and a VP chat's rules for jobs, check-ins and git.
---

# Board

A chat's board holds the plan of goals and steps and the owner's todos. The `chat_board` tool shows only the open checklist, so read the rest with this module.
Each section has one line per rule that breaks something when missed and names the reference file with the rule in full. After the sections on reading, waiting and throwaway paths come "chat_board ops", "Plan and duties", "Gates and waits" and "Rules a VP chat reads on demand".

## Read the board

Each call of the pre-imported `board` module returns plain text.

```python
board.open()  # open goals and steps, open todos, and a count of the rest
board.get("p220")  # one item in full: note, requirements, target JSON, linked todos, every step under it
board.get("t43")  # one todo
board.done(since="p250")  # done and dropped steps from p250 on, with their notes
board.todos(all=True)  # every todo with its answer
board.notes("land order")  # step notes and requirements that contain the text, in any case
board.corrections()  # every owner correction in force, in full
board.corrections("c12")  # one correction with the owner's words and what enforces it
board.sends("iwebfusion")  # every email, ticket reply or message an agent sent or tried to send there (c37)
```

A root job that a chat started with `rlm.create_session` has its own id, so it passes `chat="<chat session id>"` to the read calls.

Answer "did an agent send X anything" from `board.sends(...)`, never from the wiki or Aside memory. It reads `~/.prime/agent/browser-chat/sends.jsonl`, where the send guards write each send they allow or refuse. A `ran` line is a send from 10-09 on that a backfill on 10-13 took from older transcripts, which went out unchecked and which the guard would refuse today.

## Wait without a kernel

To wait for a CI run, a time or a shell check, set a wake and end the turn with nothing running.

```python
board.wake(run=38556270524, note="land r11 on green")  # read from the local CI cache, and once from GitHub when it ends
board.wake(run=39493311906, attempt=2)  # wait for the rerun of a finished run, not its old result
board.wake(run=123, repo="sieu-n/sieun-pi")  # a run in another repo, read with gh every 2 min
board.wake(at="2026-10-14T22:30:00Z", note="remeasure") # a time, instead of bash("sleep ...")
board.wake(check="curl -s https://virev.ai/_app/version.json | grep -q 0bfedc2", at="2026-10-29T03:00:00Z", every=5)  # until it happened
```

1. Call `board.wake` without `await`, because it is synchronous.
2. Never end a turn with `bash("ci-run-status <id> --wait")`, `gh run watch`, a `sleep` or any other `bash()` handle still running.
3. Start a command that outlives its turn detached, with `systemd-run --user` on a Linux box and never `nohup` from `bash()` there, and set `board.wake(at=<its end>)`.
4. Run a check command once before you arm it. It must exit nonzero then and pass only on the new event, so never grep a log whose older lines already match, and it ends with the command that decides, such as `grep -q`, never with `| head` or `| tail`.
5. Never poll with a time wake that only looks and sets the next one.
6. To wait for an auto-sns-agent dev branch sha to land, use `node ~/Documents/Github/auto-sns-agent/scripts/repo/agent/landed.mjs <dev sha>... --on main` as the check, or `--on staging`, because `git merge-base --is-ancestor` never exits 0 for a squashed land.
7. After every wake, `os.chdir` to the job's own clone or folder before the first command and write every file by its absolute path, because the new kernel starts in the session's start folder.

`references/wakes.md` has each rule in full with its incident, what a check wake takes, the detached command for each box, the check for a new Vent caller key and the 120 s limit on a wait inside a turn.

## Record what a job throws away

A job's end deletes the job's own `~/scratch/<its session id>/` folders, stops the `systemd-run` units and deletes the paths that the job's own record names, and nothing else.

```python
board.own("/tmp/p8iso-a", unit="p8iso-a-daemon.service")  # a rig and the systemd-run unit that serves it
board.own("~/work/my-job/build")  # a build under ~/work that is no report or evidence
board.own("~/scratch/convex-scale", host="us-metal02")  # a tree this Mac session made on us-metal02 over ssh
```

1. Call `board.own` for a throwaway path under `/tmp` or `~/work`, a path a script or a process outside the kernel made, a box path with `host=`, or a unit, because the kernel records only the folders a cell makes under `~/scratch`.
2. Never record a report, evidence, a released build or feed, or a helper another job runs, and keep reports and evidence under `~/work/<job>/`.
3. Never delete another job's tree, and never record it with `board.own` to get past the kernel's `TreeRefused`. List the path, its size and its likely owner for the chat that owns it instead.
4. In a cleanup, stop a systemd user unit only when its own process has exited and its `InvocationID` is one that `systemd-run` printed into a tool result of this job.
5. A server meant to outlive its job is a service of a Komodo Stack, never a `systemd-run` unit, and it is never recorded here (p61).

`references/throwaway.md` has each rule in full with its incident, the `systemctl` proof for a unit, the paths `board.own` accepts, how to run a rig's container and how to add a Komodo service.

## chat_board ops

Ops apply in order, all or none. A malformed op, an unknown id or an op only the owner may make refuses the whole batch with the reason and the fix. Text, lists and counts have soft targets (BOARD_LIMITS), and the c32 todo checks, the c47 wait checks and the upkeep title check are flags too: the op is saved and its summary gets one more line that says what to fix, so fix it in the same turn.

1. `plan_set {items:[{text,children?,...fields}]}` replaces the plan, where `fields` is `status?,job?,sessionId?,note?,waitUntil?,waitFor?,go?,kind?,requirements?,target?,duty?`. An item that keeps its id keeps its go, kind, requirements, target and duty when you leave them out.
2. `plan_add {text,parent?,ref?,...fields}` adds a goal, or a step under `parent`, and the board picks its id. New work goes under its goal. A step under a goal added in the same call names the goal's `ref` as its `parent`.
3. `plan_update {id,parent?,text?,...fields}` changes an item. `null` clears job, sessionId, note, waitUntil, waitFor, kind, requirements, target or duty. `parent` moves the item with its steps to the end of that item's steps, and `parent: null` moves it to the top level.
4. `plan_remove {id}` removes an item and every step under it, done ones included.
5. `todo_add {text,choices?,step?,links?}` asks the owner one short question in plain words. Give 2 to 4 short choices, your recommendation first. `step` is the plan step it asks about. A todo that asks him to review, look at or pick something needs `links` to each exact page, or the URL in its text, and the board flags it otherwise (c32).
6. `todo_update {id,text?,done?,links?,choices?}` edits a todo, and its `links` replaces the list. `choices` adds tap answers to an open ask, or `null` clears them, with no re-post that resets its age. Only the owner answers a todo. `todo_remove {id}` removes it.

A link is `{label,target}`, about 5 at most per todo. The target is `job:<name>`, `thread:<session id>`, `thread:<session id>@<message timestamp ms>`, `wiki:<path under the llm-wiki content>`, `file:<absolute path>` or an http(s) URL.

A step keeps its agent's thread id in `sessionId`, so the link survives when the job is deleted or renamed. Set it to a session id, `thread:<id>` or a chat URL. A `job` that names a thread sets it too, and a new job clears the old one. The checklist and `board.get(id)` show it as `thread:<id>` next to the job.

## Plan and duties

1. Link a job on the step it does, not on the goal.
2. A goal's note starts with "Done when" and the check the owner would make by hand.
3. A plan step is a task that finishes, upkeep goes into a duty, and a standing risk lives on a wiki risk page that a duty checks (c110).
4. When a step's waitUntil passes or its job ends, act on it in that turn. Never leave an old wait showing (c44), and never set a later waitUntil as the answer (c47).
5. Mark a goal or step that holds done steps dropped, with a note naming its new owner, because `plan_remove` deletes the done steps under it too.
6. Send a job only its own plan item, never the whole board.

`references/plan-shape-and-upkeep.md` has all 7 plan shape rules and all 10 upkeep rules, such as folding a goal (c46), closing a goal that only waits on another thread (c45) and where a decision of the chat goes.

`references/plan-and-duties.md` covers what goes in the plan, in duties and on a risk page, what a duty, its helper and a run are, and the fix when the owner asks to fix plan and duties.

## Gates and waits

1. `go: "needed"` marks a step that ships, ports, deploys, merges into a shared app, or moves work from a demo or preview to a real app or production. It moves to doing or done only after the owner answers a todo linked to it with a go.
2. No prod release of the product ships until the owner says go (c269). A promote, a prod deploy, or a merge or push to auto-sns-agent's main waits for his answer on a For you todo. The board shows a step that promotes or ships something to prod as needing his go, marked or not, and the check-in counts one done without it as a breach.
3. A merge or push to main in our own tooling, such as sieun-pi, needs no go and no todo (c74), and neither does a step whose only target is staging.
4. A step that sends something outside or publishes to a web store needs the owner's answer on its todo (c37).
5. `kind: "build"` marks a Build step. Start it only when its goal's `requirements` are all met with evidence, or carry a note (c28).
6. Each time you measure a goal's `target`, send the whole target with current, measuredAt (ISO) and source together.

### Waits

`waitUntil` (an ISO time) or `waitFor` (the event or thread, in a few words) marks a step that waits on purpose. A wait needs something that moves it, or the check-in counts the step in `stuck_steps` from its next run, even when you set the wait a minute before (`endState` in `legacy/prime/user-history/src/checkin-end-state.ts`).

Set the mover in the same turn as the wait, usually a job on the step that calls `board.wake(run=...)` or `board.wake(at=...)` and acts when it wakes. When a `[wake]` comes and the wait still holds, set the next `board.wake` before that turn ends, even when another session said it will message you, because a promise to message is no mover.

`references/gates-and-waits.md` has the go rule in full with the deploys that ship without him (c154, c214), the `requirements` and `target` fields, what counts as a mover and what a check-in does with a stale wait.

## Rules a VP chat reads on demand

1. `references/jobs.md` covers starting, briefing, splitting, steering and deleting jobs, and wiki page jobs.
2. `references/check-ins.md` covers the check-in, duties and heartbeats.
3. `references/git.md` covers sieun-pi commits, merges, pushes and promotes, and the auto-sns-agent branch model.
4. `references/owner.md` covers owner todos, review asks, logins, and links, images and diagrams in a reply.
5. `references/corrections.md` covers what to do when the owner corrects how a chat works.
6. `references/clean-room.md` covers the clean-room run that closes a harness, skill or tool change.
