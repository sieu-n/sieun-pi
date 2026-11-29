---
name: resume-paused-sessions
description: "Use when a network drop, sleep, or restart stopped Prime runs. Finds the interrupted runs and sends \"continue\" to each head session."
---

# Resume paused sessions

An interrupted run sits `idle` and looks finished. Only a heartbeat or a message restarts it.

Resume the head session only. The head gets `continue` plus the list of its stopped runs, and it re-drives its children. Do not message the children too, because they would then work in parallel with a head that does not know they restarted.

Further down, this file has the sections How a message goes, Hung runs and dead workers, Stopped subagents, Verify and Manual fallback.

## Run the script

```
python3 ~/.prime/agent/skills/resume-paused-sessions/scripts/resume_paused.py --dry-run
python3 ~/.prime/agent/skills/resume-paused-sessions/scripts/resume_paused.py
```

The script lists this box's daemon through the reader `legacy/prime/user-history/src/daemon-cli.mjs`, which gives the rows of `prime-agent list --json` and waits 30 s for the daemon's hello where `prime-agent` waits 3 s. It uses `prime-agent` itself only when the checkout has no node or tsx, or when `PRIME_AGENT_BIN` names a binary. It reads the tail of each live session file. It counts a run as interrupted in these cases:

- The last message is an assistant error that names a network, sign-in, rate limit (429), overloaded (529), 5xx or refusal failure.
- The last message is the error "Request not sent: context length exceeded." and the compaction after it failed on such an error, such as a 429.
- The last message is a tool result, user message or tool call with no reply, and it is more than 2 minutes old.
- The last message is an empty model reply that asked for a tool.
- The turn ended on an abort that cut the retry of such an error, or on an abort the daemon wrote when it shut the run's worker down (`worker_stopped`).
- An input the run got (a wake, a brief or any message) has no answering turn, and a worker recovery notice, a daemon shutdown archive or a daemon restart came after it.
- The run shows `working` but did nothing for 30 minutes, or for 120 minutes inside one tool call.

A run whose last two turns both ended in a model refusal is not listed (`refusal_loop`), because its history trips the refusal again on every wake.

A run that shows `working` and only waits for pi-pool is listed under `held` and does not count as stopped. That covers a run whose turn sits in `pi-pool queue --json` for a working slot. It also covers a run Prime keeps asleep on a 429 or a token hook hold while `pi-pool who` still holds its tree. Its entry has `reason` `hung`, the hold in `held_by` and the pool time in `pool_at`. An abort would only drop its queue place or meet the same hold. A run the pool could serve now still counts, and its 429 keeps the `retry_error` mark that lets the job sweep abort and continue it. The mark also covers a run that got a message while it slept on a 429, which Prime ended with "Request was aborted" while the run still shows `working`. A run passed with `--unstuck` that still shows `working` after its abort gets its continue from `--direct` all the same. On 10-20 every Claude account on the Mac was limited from 23:34Z, and the Mac sessions duty (d1) counted 32 such waiting runs as stopped.

It leaves a run stopped, and does not list it, when its tool call ends on "Request was aborted" with no archive and no update notice in that turn. That abort has no recorded cause either, and an Esc abort writes the same line. It lists a run as `daemon_restart` when a daemon restart aborted its turn with no archive, or when `prime-agent update` stopped the turn, even when the turn ran more steps after the update's notice. An archive that stopped the last turn decides the run by the reason on the archive line and by the records around it. A Prime older than stop-provenance writes the line with no reason, and then an owner Stop, a kill, the idle unload and an update discard all write the same line:

1. A recorded stop keeps the run stopped and lists it under `stopped` with the record. The records are the chat's deleted-jobs.json, job-cancels.json (a Stop or Archive the owner or the job's own chat asked for), the owner's archived-chats.json, a delete op for the job's folder or a folder above it in the RLM ledger (`~/.prime/agent/rlm-ledger/<16 hex>.jsonl`), and `"status": "deleted"` in the job's rlm-subagent.json. A delete holds after any later message, because Prime writes the owner's prompt, a resume pass's "continue" and a wake as the same plain user message. Only a later ledger spawn of the same job folder undoes a ledger delete, and rlm-subagent.json keeps "deleted" for good. A chat in archived-chats.json stops a job of its tree only when the archive came after the job's last message, because a hidden chat still answers agent messages and its later jobs are its own work. A job the owner stopped himself, or its chat asked to stop, stays stopped by job-cancels.json.
2. A stop reason on the archive line keeps the run stopped the same way: owner_stop, owner_archive, subagent_deleted, subagent_cancelled, completed, replaced, spawn_failed and draft_discarded. Prime writes owner_stop or owner_archive for every archive the chat service sends too. The chat's `service-archives.json` keeps each such archive as one operation, and once Prime confirmed it, the operation names the id of the one line it wrote. Only that exact line is listed as the chat service's archive with its reason, such as the duty runner's archive of a finished duty job. A refused or failed send names no line, a later owner stop or archive is a line of its own, and a line before the record existed stays the owner's even when service.log shows "queued its archive" just before it, since that shows only an attempt.
3. The idle unload's archive, by its idle_unload reason or by its record (`~/.prime/agent/browser-chat/unloaded.json`) for a line with no reason, is resumed only after a turn that failed on the token hook, a rate limit, a pi-pool hold or a passing provider failure such as a timeout, a connection error, a DNS failure, an overload or a 5xx. Any other run it stopped is listed under `stopped`.
4. Every other archive is listed under `unresolved` with its cause and gets no message, even inside a restart window. That covers a line with no reason and no record, daemon_shutdown, a reason the script does not know, and update_discarded. The discard entry in `~/.prime/agent/update-restarts/` and the archive line share no key, so a discard names its cause only when exactly one entry for the session falls after the transcript's last line before the archive and at or before the archive. A match that is empty_draft or no_session_file counts as stopped, and no update discard is ever resumed. A line with no reason whose timestamp one update's `stoppedBeforeRestore` copies stays unresolved, even when the unload's record follows it, and so does one that two records name.

Only the archive that stopped the last turn counts, so an older archive from before a reopen decides nothing. Each send reads the stop records and the run's transcript again right before it goes, so a run deleted after the pass found it, or archived later with a stop reason, gets nothing and no record. A missing record file counts as empty, and so does an rlm-subagent.json the relay answers 404 "no such file" for. A record that cannot be read or parsed is reported under `incomplete`, and the runs it covers get nothing, and so is a ledger line that is not a v1 record. The ledger's last line counts only once it ends in a newline. Another box's ledger and update records are not read through the relay, so there only rlm-subagent.json shows a delete. A run that a Prime update restart still holds, in its prepared manifest or in a pending recovery record under `~/.prime/agent/daemon-update-restarts/`, gets nothing, because Prime restores it with its queued work. A run whose recovery record there is unresolved is listed under `unresolved`.

It also skips runs older than `--since-minutes` (default 1440), runs whose head got a user message after the stop (not with `--direct`), and runs it already resumed. It records each cut it sent a continue for, and when the last continue went, in `~/.prime/agent/resume-paused-sessions.json`. A later cut counts as resumed too when the run did no working turn since that continue. It also holds back a run, and lists it under `held`, until `pi-pool who` names an account that can serve its tree and holds the tree in no wait, because an earlier resume fails again at once. A wait whose pi-pool cell comes within 120 s (`POOL_LEAD_S`) holds nothing, so the continue goes out ahead of the cell, unless the cell's account opens no cell by then, such as an unsampled account. A run whose error names a slot pi-pool gave its own session is held until that slot, unless `pi-pool who` asked about that session now lets it in. A run that stopped on a token hook failure is held back instead until the hook, run once for its tree the way Prime runs it with `PRIME_CREDENTIAL_COMMAND_PROTOCOL=1`, gives a token or a slot within 120 s, and `pi-pool who` then holds the tree in no wait. The token is dropped unread. A `--dry-run` runs no hook, so it lists such a run as interrupted.

The script also looks at every other box in `~/.config/sieun-pi/hosts.json`: it lists that box's daemon through `sieun-pi hosts daemon <host> list` and reads its session files and daemon logs through the box's relay (`GET /v1/file`, the tail by Range). So the pass the chat service runs on the chat host covers the jobs of every box. `--this-box` keeps it to the local daemon.

Each run maps to its head through `parentActiveSessionId`, else `parentSessionId`. An idle head gets the message plus the list of stopped runs below it. A working head gets the list as a steer note. A working head with no stopped children is skipped.

The other flags are `--message`, `--since-minutes 0` for no age limit, `--include-children` (use it only when the user asks), `--state`, `--json`, `--owners` and `--owed`. The chat service passes `--owners` with the sessions that own an open step of a chat. Each is read even when it has no worker or was archived, an empty aborted reply counts for it, and a job whose worker stopped before its first task reached it gets that task from its rlm-subagent.json instead of `continue`. With `--owed` a cut run is resumed only while work is still owed to it, such as an open step, an unanswered owner or agent message, or a parent that lists it as a live child, and the rest go under `unowed`.

When a SIGTERM stops the script, for example when systemd stops the chat service's unit, it still prints the report of the boxes it finished, names each box it did not finish and the step it was on under `incomplete`, and exits 143. A send that is running when the signal comes finishes and is recorded first. Another box that answers with an error or a malformed list goes under `incomplete` too, and the other boxes still run. The chat service lets a pass run to its end and logs a warning once it takes over 90 s.

## How a message goes

Every message the script sends goes into the chat service's agent outbox through `api/agent/notice` with kind `retry`, on this box or on the chat host of `~/.config/sieun-pi/hosts.json`. The outbox keeps it on disk and sends it to the box that runs the session. Before it sends again after a timeout, it looks for the first copy in the session file and the worker's queue, so a continue lands once. From 10-19 to 10-22 the script's own `prime-agent send` of "continue" timed out 96 times, and four of those continues reached their job 17 to 107 s after the CLI gave up, while the pass had saved nothing and the next pass could send a second one. The script records a run as resumed once the outbox holds its message, and the result reads `deliveryMode` `outbox`. Only a box with no chat service and no chat host in hosts.json sends straight to its daemon.

## Hung runs and dead workers

A message cannot reach a hung run. Abort it first, then pass its full session id with `--unstuck <id,id>`. The sieun-pi chat Resume button does both steps (`legacy/prime/user-history/src/chat-resume.ts`).

A run whose Prime worker died shows `workerState` `failed` in `prime-agent list --json`. It takes no abort, stop or message, and each one answers "Session worker is failed". The script lists it as `worker_failed` and skips any head whose own worker died. Reopen that head from its saved file with a daemon `create` that passes its `sessionPath`, then run the script again. The daemon drops the dead worker and starts the head on a new one. The chat Resume button and a pinned chat both do the reopen.

## Stopped subagents

The daemon finds a subagent only while its tree's worker holds it. After the chat service's idle unload or a restart drops one, `prime-agent send <id>` answers "Unknown active session". To resume such a subagent, name its full session id:

```
python3 ~/.prime/agent/skills/resume-paused-sessions/scripts/resume_paused.py --direct --only <session id>
```

The script reads the subagent from its file under `~/.prime/agent/session-artifacts/<root>/sub-*/`. An archive with no cause, or the idle unload's, does not hide a run you name. A stop record does: an owner stop or archive, a delete, a replacement or any other stop reason keeps a named run stopped, as it keeps any other run. On 10-20 a `--direct --only` dry run over 15 runs that the idle unload stopped in a credential wait listed 12 as paused, and 9 of them were duty jobs the chat service had archived and rerun. The agent outbox relays the message to the subagent's parent. On a box with no chat service the script does this itself: the send to the subagent fails, so the script sends its parent a `[relay]` note with the subagent's name, id and last step. The note asks the parent to pass the message on with `agent_message.send(..., receiver_role="child", receiver_name=<name>)`, and that call reopens the subagent in the parent's tree. A parent the daemon does not hold either gets the note through its own parent. The result shows `relayed_through` with the parent's id. The chat service's wakes, brief keeper and alert bridge send the same way (`legacy/prime/user-history/src/subagent-relay.ts`).

## Verify

After 30 to 60 seconds, run `prime-agent list` and check that the heads and their children show `working`. Run the script with `--dry-run` again to see what is still interrupted.

## Manual fallback

`agent_message` cannot reach sessions outside your own family, so use the CLI. A CLI send that times out may still land later, so read the session file before you send again:

```
prime-agent list --json                       # sessions, sessionFile, parentActiveSessionId
prime-agent send --json <12-char-id> continue # deliveryStatus: delivered, deliveryMode: steer
```

The 12-char id is the last 12 characters of the session UUID. Do not send `continue` to a run whose last message ended with `stopReason: "stop"` or `aborted`. Do not send it to a run that failed on a 400 request error or stopped days ago.

To stop a run, `prime-agent stop <12-char id>` sends the daemon's kill, which appends a `session_state` line with status `archived` to the session file, so check it with `tail -n1 <sessionFile>`. Over ssh to the Mac, run it as `zsh -lic 'prime-agent stop <id>'`. The stop works only on a session that has a worker. A saved session with no worker, whose list id equals its UUID `sessionId`, answers "Unknown active session", and the daemon has no public command to archive it, because the catalog archive runs only when a worker closes. On 2026-10-18 the Mac relay cleanup archived the ci pools relay this way at 10:53:41Z, and at load 440 on the Mac a stop hung past 120 s while ssh refused new connections.

