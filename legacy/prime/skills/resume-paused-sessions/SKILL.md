---
name: resume-paused-sessions
description: "Use when a network drop, sleep, or restart stopped Prime runs. Finds the interrupted runs and sends \"continue\" to each head session."
---

# Resume paused sessions

An interrupted run sits `idle` and looks finished. Only a heartbeat or a message restarts it.

## Rules

- Resume the head session only. The head gets `continue` plus the list of its stopped runs, and it re-drives its children. Do not message the children too, because they would then work in parallel with a head that does not know they restarted. Pass `--include-children` only when the user asks.
- A message cannot reach a hung run. Abort it first, then pass its full session id with `--unstuck <id,id>`.
- A run under `held` shows `working` and only waits for pi-pool, so it does not count as stopped. An abort would only drop its queue place or meet the same hold.
- A run under `stopped` or `unresolved` gets no message from the script, and no update discard is ever resumed. A stop record keeps a run stopped also when you name it with `--only`.
- A CLI send that times out may still land later, so read the session file before you send again.
- Do not send `continue` to a run whose last message ended with `stopReason: "stop"` or `aborted`. Do not send it to a run that failed on a 400 request error or stopped days ago.

## Where to look

- Open `references/what-counts.md` when the report lists a run under `held`, `stopped`, `unresolved` or `incomplete`, or leaves out a run you expected. It has every interrupted case, the four archive rules with their record files, the recheck before each send, and the pi-pool and token hook holds.
- Open `references/delivery.md` when a send timed out, a result shows `deliveryMode` or `relayed_through`, a box sits under `incomplete`, you pass `--owners` or `--owed`, or a stop does not work. It has how the script reads each box, the agent outbox, the `[relay]` note to a subagent's parent, the SIGTERM report and the Mac form of `prime-agent stop`.

## Run the script

```
python3 ~/.prime/agent/skills/resume-paused-sessions/scripts/resume_paused.py --dry-run
python3 ~/.prime/agent/skills/resume-paused-sessions/scripts/resume_paused.py
```

The script lists this box's daemon and every other box in `~/.config/sieun-pi/hosts.json`, and reads the tail of each live session file. It maps each interrupted run to its head. An idle head gets the message plus the list of stopped runs below it, and a working head gets the list as a steer note.

Every message goes into the chat service's agent outbox, which keeps it on disk and looks for the first copy before it sends again, so a continue lands once. The script records each cut it sent a continue for in `~/.prime/agent/resume-paused-sessions.json`.

It skips runs older than `--since-minutes` (default 1440), runs whose head got a user message after the stop (not with `--direct`), and runs it already resumed.

After 30 to 60 seconds, run `prime-agent list` and check that the heads and their children show `working`. Run the script with `--dry-run` again to see what is still interrupted.

| Flag | What it does |
|---|---|
| `--dry-run` | Shows the targets and sends nothing. It runs no token hook, so it lists a run that stopped on a token hook failure as interrupted. |
| `--message` | Sets the message, `continue` by default. |
| `--since-minutes 0` | Sets no age limit. |
| `--include-children` | Also messages the interrupted children. Use it only when the user asks. |
| `--unstuck <id,id>` | Names the full session ids of hung runs you aborted. |
| `--direct --only <id,id>` | Messages each named run itself and sends no head a list. |
| `--this-box` | Keeps the pass to the local daemon. |
| `--state`, `--json` | Set the state file and print JSON. |
| `--owners`, `--owed` | Are the chat service's flags, and `references/delivery.md` says what each does. |

## Hung runs and dead workers

The sieun-pi chat Resume button does the abort and the `--unstuck` pass of a hung run (`legacy/prime/user-history/src/chat-resume.ts`).

A run whose Prime worker died shows `workerState` `failed` in `prime-agent list --json`. It takes no abort, stop or message, and each one answers "Session worker is failed". The script lists it as `worker_failed` and skips any head whose own worker died. Reopen that head from its saved file with a daemon `create` that passes its `sessionPath`, then run the script again. The daemon drops the dead worker and starts the head on a new one. The chat Resume button and a pinned chat both do the reopen.

## Stopped subagents

The daemon finds a subagent only while its tree's worker holds it. After the chat service's idle unload or a restart drops one, `prime-agent send <id>` answers "Unknown active session". To resume such a subagent, name its full session id:

```
python3 ~/.prime/agent/skills/resume-paused-sessions/scripts/resume_paused.py --direct --only <session id>
```

The script reads the subagent from its file under `~/.prime/agent/session-artifacts/<root>/sub-*/`, and the message reaches it through its parent. The result shows `relayed_through` with the parent's id.

## Manual fallback

`agent_message` cannot reach sessions outside your own family, so use the CLI:

```
prime-agent list --json                       # sessions, sessionFile, parentActiveSessionId
prime-agent send --json <12-char-id> continue # deliveryStatus: delivered, deliveryMode: steer
```

The 12-char id is the last 12 characters of the session UUID.

To stop a run, `prime-agent stop <12-char id>` sends the daemon's kill, and it works only on a session that has a worker. Check it with `tail -n1 <sessionFile>`, which shows a `session_state` line with status `archived`.

## What the report lists

| Where | Which runs | What the script does |
|---|---|---|
| interrupted | The last message is a network, sign-in, rate limit (429), overloaded (529), 5xx or refusal error, a turn cut with no reply for over 2 minutes, an empty reply that asked for a tool, a `worker_stopped` or `daemon_restart` abort, an input with no answering turn, or a run `working` with nothing done for 30 minutes (120 inside one tool call). | It sends the head `continue` with the list. |
| `held` | The run waits for pi-pool or the token hook. The entry has `held_by` and `pool_at`. | It sends nothing until `pi-pool who` names an account that can serve the run's tree and holds the tree in no wait, because an earlier resume fails again at once. |
| `stopped` | A stop record or a stop reason on the archive line stopped it, such as owner_stop, owner_archive, subagent_deleted, completed or replaced. | It sends nothing. |
| `unresolved` | An archive with no reason and no record, daemon_shutdown, update_discarded or an unknown reason stopped it. | It lists the cause and sends nothing. |
| `incomplete` | A stop record could not be read, or a box did not answer or did not finish. | The runs it covers get nothing. |
| `unowed` | With `--owed`, a cut run that no work is owed to. | It sends nothing. |
| not listed | The last two turns both ended in a model refusal (`refusal_loop`), or a tool call ended on "Request was aborted" with no archive and no update notice, which an Esc abort also writes. | It sends nothing. |

A run that a Prime update restart still holds gets nothing, because Prime restores it with its queued work.
