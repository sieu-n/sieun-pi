# How the script reads each box and sends a message

Open this file when a send timed out, a result shows `deliveryMode` or `relayed_through`, a box sits under `incomplete`, you pass `--owners` or `--owed`, or a `prime-agent stop` does not work.

## Reading the daemons

The script lists this box's daemon through the reader `legacy/prime/user-history/src/daemon-cli.mjs`, which gives the rows of `prime-agent list --json` and waits 30 s for the daemon's hello where `prime-agent` waits 3 s. It uses `prime-agent` itself only when the checkout has no node or tsx, or when `PRIME_AGENT_BIN` names a binary.

The script also looks at every other box in `~/.config/sieun-pi/hosts.json`: it lists that box's daemon through `sieun-pi hosts daemon <host> list` and reads its session files and daemon logs through the box's relay (`GET /v1/file`, the tail by Range). So the pass the chat service runs on the chat host covers the jobs of every box. `--this-box` keeps it to the local daemon.

## Heads

Each run maps to its head through `parentActiveSessionId`, else `parentSessionId`. An idle head gets the message plus the list of stopped runs below it. A working head gets the list as a steer note. A working head with no stopped children is skipped.

## `--owners` and `--owed`

The chat service passes `--owners` with the sessions that own an open step of a chat. Each is read even when it has no worker or was archived, an empty aborted reply counts for it, and a job whose worker stopped before its first task reached it gets that task from its rlm-subagent.json instead of `continue`.

With `--owed` a cut run is resumed only while work is still owed to it, such as an open step, an unanswered owner or agent message, or a parent that lists it as a live child, and the rest go under `unowed`.

## A stopped pass

When a SIGTERM stops the script, for example when systemd stops the chat service's unit, it still prints the report of the boxes it finished, names each box it did not finish and the step it was on under `incomplete`, and exits 143. A send that is running when the signal comes finishes and is recorded first. Another box that answers with an error or a malformed list goes under `incomplete` too, and the other boxes still run. The chat service lets a pass run to its end and logs a warning once it takes over 90 s.

## How a message goes

Every message the script sends goes into the chat service's agent outbox through `api/agent/notice` with kind `retry`, on this box or on the chat host of `~/.config/sieun-pi/hosts.json`. The outbox keeps it on disk and sends it to the box that runs the session. Before it sends again after a timeout, it looks for the first copy in the session file and the worker's queue, so a continue lands once.

From 10-19 to 10-22 the script's own `prime-agent send` of "continue" timed out 96 times, and four of those continues reached their job 17 to 107 s after the CLI gave up, while the pass had saved nothing and the next pass could send a second one.

The script records a run as resumed once the outbox holds its message, and the result reads `deliveryMode` `outbox`. Only a box with no chat service and no chat host in hosts.json sends straight to its daemon.

## A subagent the daemon no longer holds

With `--direct --only <session id>` the script reads the subagent from its file under `~/.prime/agent/session-artifacts/<root>/sub-*/`. An archive with no cause, or the idle unload's, does not hide a run you name. A stop record does: an owner stop or archive, a delete, a replacement or any other stop reason keeps a named run stopped, as it keeps any other run.

On 10-20 a `--direct --only` dry run over 15 runs that the idle unload stopped in a credential wait listed 12 as paused, and 9 of them were duty jobs the chat service had archived and rerun.

The agent outbox relays the message to the subagent's parent. On a box with no chat service the script does this itself: the send to the subagent fails, so the script sends its parent a `[relay]` note with the subagent's name, id and last step. The note asks the parent to pass the message on with `agent_message.send(..., receiver_role="child", receiver_name=<name>)`, and that call reopens the subagent in the parent's tree. A parent the daemon does not hold either gets the note through its own parent. The result shows `relayed_through` with the parent's id.

The chat service's wakes, brief keeper and alert bridge send the same way (`legacy/prime/user-history/src/subagent-relay.ts`).

## Stopping a run

`prime-agent stop <12-char id>` sends the daemon's kill, which appends a `session_state` line with status `archived` to the session file, so check it with `tail -n1 <sessionFile>`. Over ssh to the Mac, run it as `zsh -lic 'prime-agent stop <id>'`.

The stop works only on a session that has a worker. A saved session with no worker, whose list id equals its UUID `sessionId`, answers "Unknown active session", and the daemon has no public command to archive it, because the catalog archive runs only when a worker closes.

On 2026-10-18 the Mac relay cleanup archived the ci pools relay this way at 10:53:41Z, and at load 440 on the Mac a stop hung past 120 s while ssh refused new connections.
