# Wait without a kernel

Read this before your first `board.wake` of a job, and when a wake came early, late or never. SKILL.md has the example calls and one line per rule, and this file has each rule in full with the incident behind it.

A job that waits for a CI run or a time sets a wake and ends its turn with nothing running. The chat service checks each wake every 30 s and sends the session an agent message that starts with `[wake]` when the run finishes or the time comes. That message reopens the session even after Prime unloaded it. On a box without the chat role in `~/.config/sieun-pi/hosts.json`, such as the Mac, the wake and every read go to the chat host's API, and the chat host delivers the wake through this box's relay.

## Check wakes

`board.wake` is synchronous, so call it without `await`. A check wake takes `check`, a deadline `at` as epoch seconds or an ISO time (`at="+8m"` raises a ValueError) and `every` as a number of minutes above 0, with no `run`, so `every="2h"` raises a ValueError. A check wake is for a wait on something with no CI run of its own, such as a sha reaching prod or staging or a unit ending. The chat service runs the command with `sh -c` on the chat host (us-metal02) from the home folder every `every` minutes, and the wake goes out with its output once it exits 0, or at the deadline `at` if it never does.

Never poll with a time wake that only looks and sets the next one, because each such wake reloads the session and a fresh kernel, and a stopped subagent's wake takes a turn of its parent too. On 10-27 to 10-28, 1,167 of 1,434 time wakes in 24 h went to sessions woken 3 or more times, and 31 subagents of two Mac trees were woken 311 times in 12 h.

Run the check command once before you arm it. It must exit nonzero then and pass only on the new event, such as a file appearing or a unit ending, so never grep a log whose older lines already match. On 10-28 one such grep of `pi-pool.log` woke prime build installs 30 times in 7.5 h, so on the chat host `board.wake` now runs the check once as you arm it and warns when it already passes. A pipeline exits with its last command's code, so a check that ends in `| head` or `| tail` passes at once, as `store-api.mjs status 2>&1 | head -40` did for a store API job on 11-21. End the check with the command that decides, such as `grep -q`, or send the output to `> /dev/null 2>&1` so the command's own exit code decides.

## A check that can pass: landed shas and Vent keys

The check must also be able to pass. An auto-sns-agent dev branch sha never reaches staging or main, because `land.yml` squashes each land into a new commit ("The flow" in auto-sns-agent's `.agents/skills/repo/git-workflow/SKILL.md`), so `git merge-base --is-ancestor <dev sha> origin/main` never exits 0 and the wake goes out only at its deadline. On 2026-11-04 d9 found nine wakes in five chats of that form, and six tested dev shas, such as d04f660a63, the CRM table drop. Use `node ~/Documents/Github/auto-sns-agent/scripts/repo/agent/landed.mjs <dev sha>... --on main` as the check, or `--on staging`, or `--on <served sha>` such as the revision Convex or virev.ai `/health` names. It fetches, exits 0 once the newest land there holds every sha by its `Land-From` trailer and its `Land-Withheld` bases, and exits 1 until then. `board.wake` warns when a check tests an auto-sns-agent dev sha with `merge-base --is-ancestor` against main or staging, and names the script. The script does not read the crawler-only cuts the prod crawler serves, so test a crawler change there by its content.

A check that waits for prod or staging Vent to accept a new caller key tests the served build first, as `landed.mjs <dev sha> --on <the version Vent's /healthz names>`, and sends the key only after that passes. Every call with a key Vent does not know yet is a `vent_unauthorized` refusal that the vent chat's d2 duty counts, and on 11-08 two such wakes sent prod Vent 96 of them in 24 h (p164).

## Run wakes and reruns

A run wake follows the run's latest attempt, and its `[wake]` text names that attempt. A rerun keeps the run id, so a wake set on a run that already finished goes out at once with the old result. When you wait for a rerun, pass `attempt=` with the attempt you wait for.

## Never wait inside a turn

Never end a turn with `bash("ci-run-status <id> --wait")`, `gh run watch`, or a `sleep` still running. Prime counts a session with a running bash handle as busy, so the session keeps its Python kernel and its worker for the whole wait. On 10-14, 125 of 152 working sessions waited that way and held 8.69 GB of kernels.

A wait inside a turn holds the kernel, the worker and a pool slot. So the kernel (sieun-rules `kernel-wait.py`) ends a cell's `await` on a `bash()` handle after 120 s with `StillRunning`. The command keeps running in `bash_handoffs[pid]`, and Prime's `[bash-done]` follow-up brings its exit code, output tail and a full-output file. End the turn when it raises, which frees the slot. A cell's `time.sleep` and `asyncio.sleep` calls add up to at most 120 s per cell, and the next sleep after that raises `SleepBudgetSpent`, which points at `board.wake`. On 11-03, waits over 2 min held 172.6 of 664.9 pool slot-hours.

## A command that outlives its turn

The same holds for any `bash()` handle that outlives its turn, such as a 3 h sampler. Run that command detached, with no `nice` in front, and set `board.wake(at=<its end>)`.

1. On a Linux box, run `systemd-run --user --unit=<name> --collect --same-dir -E PATH sh -c '<command> > <file> 2>&1; echo exit=$? >> <file>'`. After the wake, `systemctl --user status <name>` shows a run still going, and a finished run's unit is gone with its status (`--collect`), so read the file, whose last line holds the exit code. Pass any other variable the command needs with another `-E <NAME>`.
2. Never start it there with `nohup` from `bash()`. On 10-18 on us-metal02, r3f's clean-room collect, started with `(nohup node ... &)` at 07:33Z, died with no output when its session ended its turn on a `board.wake`, and a release chat's run started the same way died too.
3. On the Mac, run `nohup <command> > <file> 2>&1 &`.

A single cell that pages an API or awaits a command for 30 min holds the kernel and worker the same way, and the job takes no message until it ends. On 10-15 wp-engage-crawl sat 32 min in one cell that paged the staging crawler API and lost the pull to a 502 at the end. Run such a pull as a detached script that writes its result to a file, set `board.wake(at=<its end>)`, and read the file when the wake comes. Give every network call a timeout.

## After a wake

A `[wake]` that reopens an unloaded session starts a new Python kernel, so its cwd is back at the session's start folder and every `os.chdir` from before the wait is gone. On 2026-10-25 a found-dash job woke in the shared auto-sns-agent checkout instead of its clone and wrote a probe spec there, which it then had to delete. After every wake, `os.chdir` to the job's own clone or folder before the first command, and write every file by its absolute path.

## Which chat a call acts on

A chat and every job under it find the chat from `RLM_SESSION_DIR`. A root job that a chat started with `rlm.create_session` has its own id, so it passes `chat="<chat session id>"` to the read calls. `board.wake` and `board.own` take no `chat` and always act on the calling session.
