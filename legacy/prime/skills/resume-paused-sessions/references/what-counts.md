# Which runs the script resumes, holds or leaves stopped

Open this file when the report lists a run under `held`, `stopped`, `unresolved` or `incomplete`, or leaves out a run you expected, and you need the cause before you act. `python3 ~/.prime/agent/skills/resume-paused-sessions/scripts/resume_paused.py --help` prints the same rules from the code.

## Interrupted runs

The script reads the tail of each live session file. It counts a run as interrupted in these cases:

- The last message is an assistant error that names a network, sign-in, rate limit (429), overloaded (529), 5xx or refusal failure.
- The last message is the error "Request not sent: context length exceeded." and the compaction after it failed on such an error, such as a 429.
- The last message is a tool result, user message or tool call with no reply, and it is more than 2 minutes old.
- The last message is an empty model reply that asked for a tool.
- The turn ended on an abort that cut the retry of such an error, or on an abort the daemon wrote when it shut the run's worker down (`worker_stopped`).
- An input the run got (a wake, a brief or any message) has no answering turn, and a worker recovery notice, a daemon shutdown archive or a daemon restart came after it.
- The run shows `working` but did nothing for 30 minutes, or for 120 minutes inside one tool call.

A run whose last two turns both ended in a model refusal is not listed (`refusal_loop`), because its history trips the refusal again on every wake.

## Runs that wait for pi-pool

A run that shows `working` and only waits for pi-pool is listed under `held` and does not count as stopped. That covers a run whose turn sits in `pi-pool queue --json` for a working slot. It also covers a run Prime keeps asleep on a 429 or a token hook hold while `pi-pool who` still holds its tree. Its entry has `reason` `hung`, the hold in `held_by` and the pool time in `pool_at`. An abort would only drop its queue place or meet the same hold.

A run the pool could serve now still counts, and its 429 keeps the `retry_error` mark that lets the job sweep abort and continue it. The mark also covers a run that got a message while it slept on a 429, which Prime ended with "Request was aborted" while the run still shows `working`. A run passed with `--unstuck` that still shows `working` after its abort gets its continue from `--direct` all the same.

On 10-20 every Claude account on the Mac was limited from 23:34Z, and the Mac sessions duty (d1) counted 32 such waiting runs as stopped.

## Aborts

The script leaves a run stopped, and does not list it, when its tool call ends on "Request was aborted" with no archive and no update notice in that turn. That abort has no recorded cause either, and an Esc abort writes the same line.

It lists a run as `daemon_restart` when a daemon restart aborted its turn with no archive, or when `prime-agent update` stopped the turn, even when the turn ran more steps after the update's notice.

## Archives

An archive that stopped the last turn decides the run by the reason on the archive line and by the records around it. A Prime older than stop-provenance writes the line with no reason, and then an owner Stop, a kill, the idle unload and an update discard all write the same line:

1. A recorded stop keeps the run stopped and lists it under `stopped` with the record. The records are the chat's deleted-jobs.json, job-cancels.json (a Stop or Archive the owner or the job's own chat asked for), the owner's archived-chats.json, a delete op for the job's folder or a folder above it in the RLM ledger (`~/.prime/agent/rlm-ledger/<16 hex>.jsonl`), and `"status": "deleted"` in the job's rlm-subagent.json. A delete holds after any later message, because Prime writes the owner's prompt, a resume pass's "continue" and a wake as the same plain user message. Only a later ledger spawn of the same job folder undoes a ledger delete, and rlm-subagent.json keeps "deleted" for good. A chat in archived-chats.json stops a job of its tree only when the archive came after the job's last message, because a hidden chat still answers agent messages and its later jobs are its own work. A job the owner stopped himself, or its chat asked to stop, stays stopped by job-cancels.json.
2. A stop reason on the archive line keeps the run stopped the same way: owner_stop, owner_archive, subagent_deleted, subagent_cancelled, completed, replaced, spawn_failed and draft_discarded. Prime writes owner_stop or owner_archive for every archive the chat service sends too. The chat's `service-archives.json` keeps each such archive as one operation, and once Prime confirmed it, the operation names the id of the one line it wrote. Only that exact line is listed as the chat service's archive with its reason, such as the duty runner's archive of a finished duty job. A refused or failed send names no line, a later owner stop or archive is a line of its own, and a line before the record existed stays the owner's even when service.log shows "queued its archive" just before it, since that shows only an attempt.
3. The idle unload's archive, by its idle_unload reason or by its record (`~/.prime/agent/browser-chat/unloaded.json`) for a line with no reason, is resumed only after a turn that failed on the token hook, a rate limit, a pi-pool hold or a passing provider failure such as a timeout, a connection error, a DNS failure, an overload or a 5xx. Any other run it stopped is listed under `stopped`.
4. Every other archive is listed under `unresolved` with its cause and gets no message, even inside a restart window. That covers a line with no reason and no record, daemon_shutdown, a reason the script does not know, and update_discarded. The discard entry in `~/.prime/agent/update-restarts/` and the archive line share no key, so a discard names its cause only when exactly one entry for the session falls after the transcript's last line before the archive and at or before the archive. A match that is empty_draft or no_session_file counts as stopped, and no update discard is ever resumed. A line with no reason whose timestamp one update's `stoppedBeforeRestore` copies stays unresolved, even when the unload's record follows it, and so does one that two records name.

Only the archive that stopped the last turn counts, so an older archive from before a reopen decides nothing.

## The recheck before each send

Each send reads the stop records and the run's transcript again right before it goes, so a run deleted after the pass found it, or archived later with a stop reason, gets nothing and no record.

A missing record file counts as empty, and so does an rlm-subagent.json the relay answers 404 "no such file" for. A record that cannot be read or parsed is reported under `incomplete`, and the runs it covers get nothing, and so is a ledger line that is not a v1 record. The ledger's last line counts only once it ends in a newline. Another box's ledger and update records are not read through the relay, so there only rlm-subagent.json shows a delete.

A run that a Prime update restart still holds, in its prepared manifest or in a pending recovery record under `~/.prime/agent/daemon-update-restarts/`, gets nothing, because Prime restores it with its queued work. A run whose recovery record there is unresolved is listed under `unresolved`.

## Skips and holds

The script also skips runs older than `--since-minutes` (default 1440), runs whose head got a user message after the stop (not with `--direct`), and runs it already resumed. It records each cut it sent a continue for, and when the last continue went, in `~/.prime/agent/resume-paused-sessions.json`. A later cut counts as resumed too when the run did no working turn since that continue.

It also holds back a run, and lists it under `held`, until `pi-pool who` names an account that can serve its tree and holds the tree in no wait, because an earlier resume fails again at once. A wait whose pi-pool cell comes within 120 s (`POOL_LEAD_S`) holds nothing, so the continue goes out ahead of the cell, unless the cell's account opens no cell by then, such as an unsampled account. A run whose error names a slot pi-pool gave its own session is held until that slot, unless `pi-pool who` asked about that session now lets it in.

A run that stopped on a token hook failure is held back instead until the hook, run once for its tree the way Prime runs it with `PRIME_CREDENTIAL_COMMAND_PROTOCOL=1`, gives a token or a slot within 120 s, and `pi-pool who` then holds the tree in no wait. The token is dropped unread. A `--dry-run` runs no hook, so it lists such a run as interrupted.
