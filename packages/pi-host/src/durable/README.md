# Durable threads

pi-host's durable side runs each root thread on `@earendil-works/pi-durable` 1.4.0.
A thread is one SQLite file, `<durable dir>/threads/<id>.sqlite`, holding the root conversation, every child conversation its subagents create, and their entries, tasks and documents.
A crash, an OOM kill or a restart loses nothing that was admitted: the next pi-host reopens the file, and each run, tool call, child task and sleep continues from its last checkpoint.

## How a restart resumes work

```mermaid
sequenceDiagram
participant C as chat
participant H as pi-host
participant I as index.sqlite
participant T as threads/<id>.sqlite
C->>H: durable_submit {thread, text, requestId}
H->>I: mark the thread active
H->>T: admit the input in one commit
T-->>H: onWake {active}
Note over H,T: SIGKILL mid-turn
H->>I: (new process) threads marked active or due
H->>T: open, resume()
T-->>H: the run continues from its checkpoint
C->>H: durable_submit with the same requestId
H-->>C: the same submission, nothing admitted twice
```

1. pi-host marks a thread active in `index.sqlite` before it admits an input, and the Harness's `onWake` keeps the mark current after each commit, so a crash between the two still reopens the file.
2. At start pi-host opens every thread marked active or with a due sleep and calls `resume()`.
3. A thread whose tasks only sleep, such as a pi-pool slot wait, is closed after 10 idle minutes, and one timer for the earliest sleep reopens it when it is due.
   An open file also keeps a timer for its own earliest sleep, because pi-durable arms none once the host takes `onWake`, and a child's turn poll or retry backoff sleeps while the child's `rlm.deliver` task keeps the file active.
4. One pi-host is the only writer of each file, through a lockfile next to it as for Pi session files.
5. A repeated `requestId` returns the first submission, so a client that retries after a restart never doubles an input.
6. From SIGTERM until each file closes, a new model request or tool call waits for the close (`drain-gate.ts`), so the next pi-host sends or runs it once; only those already running are cut.

## Files

| Path | What it holds |
|---|---|
| `threads.ts` | `DurableThreads`: open, recover, submit, wait, abort, watch, tree, entries, documents and idle close. |
| `index-db.ts` | `ThreadIndex`: the thread rows, each thread's last wake, the FTS5 search rows, the usage rows and the outbox, all derived from the thread files. |
| `feed.ts` | The outbox's reading of speaking calls (`speechOf`) and the `durable_feed` streams per connection. |
| `commands.ts` | `DurableCommands`: the `durable_*` socket commands and the watches per connection. |
| `registry.ts` | What every thread runs with: Prime's prompt (or the preamble alone without an agent dir), pi-durable's coding tools in the thread's cwd, the subagent tool, the `send_message` tool, Prime's chat extension and the room tools when the host loaded the chat extension, Prime's `ipython` when the host loaded it, the `rlm.deliver` task, `agent.message` entries and `chat.doc` documents. |
| `pi-extensions.ts` | The adapter that runs a pi coding-agent extension in pi-host: a recording `ExtensionAPI`, its events fired with a thread's pi context, and each registered tool as a pi-durable tool with the extension's own definition. |
| `prime-chat.ts`, `chat-app.ts` | Prime's chat extension (user-history) in a thread's root conversation: `search_history`, `chat_board`, `tell_owner`, `correction_add`, `poteto_mode` and the `[message id]` and `[not from the owner]` wrappers, with `chat_board` and `tell_owner` on apps/chat's board API; `docs/prime-pi-prompt-parity.md` lists each binding and what is skipped. |
| `prime-prompt.ts` | A Prime chat's system prompt, built by prime-agent's own `buildSystemPrompt` from the agent dir's AGENTS.md files, skills, chat brief and corrections ledger, as pi-durable sections; `docs/prime-pi-prompt-parity.md` maps each part. |
| `context-files.ts` | The instruction files each folder gives the prompt: Prime's loader takes one file per folder, and this adds the CLAUDE.md beside an AGENTS.md unless one already holds the other's text. apps/chat's config page lists the files through it. |
| `prime-harness.ts`, `vendor/prime-harness.ts` | Prime's harness digest and its updates from the global store and the thread's local one, sent as messages before the inputs they go with, with Prime's own code copied by `scripts/vendor-prime-harness.mjs`. |
| `agent-profile.ts` | The agent a thread belongs to, read from the `agent.ref` doc of its root conversation, what that agent's folder gives the thread (the brief as a Prime context file and the agent's harness store as the local store), and the tools filter and instructions its role sets on the root conversation. |
| `comm.ts` | A comm thread's link to its agent's work thread: the `comm.hand` task that hands the work thread a task and sends the work-done notice, and the `stop_work` tool. |
| `comm-guard.ts`, `relay-line.ts` | What a comm thread may post: no post after its hand-over in the same turn but a question, no hand-over words, and no progress words on a turn the owner did not start. |
| `comm-reply.ts` | The note pi-host queues once when a DM comm thread's owner turn ended with text, no post and no hand-over, so the owner gets an answer he can see. |
| `open.ts` | `openDurableHost()` for one file and the Prime preamble extension. |
| `@sieun-pi/pi-pool/durable` | `poolProvider()` in `packages/pi-pool/src/durable/pool-provider.ts`: a pi-ai Provider that vends each request's account through pi-pool and turns a slot wait into a stored sleep. |
| `subagent.ts` | The `subagent` tool: the call starts a child conversation through an `rlm.deliver` task and returns at once, and the child's whole answer reaches the parent later as an input. A call from before this change still owns its child and returns its answer. `ForegroundSubagent` keeps the old tool for `openDurableHost`. |
| `rlm.ts`, `children.ts` | Prime's `ipython` on pi-rlm's kernel, one kernel per conversation, with `rlm.spawn`, `agent_message` and `agent_observe` answered from the thread file; the `rlm.child` document and the `rlm.deliver` task. `docs/prime-pi-prompt-parity.md` describes both. |
| `room-tools.ts` | The `room-tools` extension of a thread's root conversation: `set_emoji {message_id, emoji, on}` puts the agent's reaction on a room post or takes it off through apps/chat's `POST /api/threads/<thread>/reactions` and returns the server's one-line answer. `list_for_me_messages` and `mark_message` (`for-me.ts`) read and mark the agent's For list, and `save_message`, `remind_me` and `list_saved_messages` (`later.ts`) keep its Saved list, each item with an optional memo, through `POST` and `GET /api/threads/<thread>/later`; a due reminder wakes the comm thread of the post's room. `read_post {message_id}` (`read-post.ts`) reads one post whole and its thread through `GET /api/threads/<thread>/post?message=<id>`. Every tool that names a post takes the same id forms (`MESSAGE_ID` in `later.ts`): `p12` in the thread's room, `room/p12`, or the owner's `[message id: ...]` value. `search_messages` (`search-messages.ts`) runs the owner's Cmd K search through `GET /api/search` with his filters `from`, `place=channels\|dms\|solo\|threads\|jobs\|tools` (the Cmd K place pills), `in`, `after` and `before`, and prints each hit with where it sits, its id and its link. A job's child conversation drops the extension. |
| `thread-reads.ts` | The `thread-reads` extension, which every conversation of a chat thread keeps, a job's child conversation too: `search_history`, `read_post` and `search_messages` with the root's definitions, so a job reads the past of a room or a session with a tool. In the root the same definitions replace the ones `prime-chat` and `room-tools` registered, at the same places in the tool list. A job gets no tool that posts, edits or reacts (`CHILD_DROPS` in `subagent.ts`). |
| `local-images.ts` | `shipImages` runs before `send_message`, `tell_owner` and `edit_message` reach the room, when the text holds an image file name. It asks apps/chat which embedded paths it can draw (`POST /api/threads/<thread>/local-images`). A thread on another box than the chat server, such as 5180 designer on the owner's Mac, then sends each file's bytes in parts of at most 4 MiB (`POST /api/threads/<thread>/local-image`), and the post keeps the path the agent wrote. A path with no file fails the call with the path named, and nothing is posted. An apps/chat without the route lets the text through. |
| `post-images.ts` | The line that carries the owner's images down as file paths: `withImageLines` adds one line per owner post, such as "Images of his post p12 in #dev: /abs/a.png, /abs/b.png (open each with `await attach_image(path)` before you judge or build from it)", less every path the text already holds, and `turnInputs` reads the message ids of the owner inputs of a conversation's run in progress. `rlm.ts` `withPostImages` adds the line to a comm thread's agent message to another thread (the posts that started its run and the posts the text names) and to a job's brief and a message to a job (the posts the text names), from apps/chat's `POST /api/threads/<thread>/post-images`. Nothing checks that a file was opened, and a text goes out unchanged when apps/chat gives no answer. |
| `send-message.ts` | The `send_message` tool, the one way an agent speaks to people: `{text, to?}`, result "Sent.", no effect outside the thread. |
| `import.ts` | `parseSession()`: a Prime or Pi session file's active branch as entry drafts, for `durable_import`. |

## Threads that belong to an agent

apps/chat writes an `agent.ref` chat.doc into the root conversation of each agent thread through `durable_doc_put`, in one of three shapes.

1. `{agent, dir, role: "work", comm?}` marks the agent's work thread, and `comm` names its DM comm thread once the agent is split.
2. `{agent, dir, role: "job"}` marks a root job thread filed under the agent.
3. `{agent, dir, role: "comm", room, work}` marks the thread that talks with the owner in room `room` (`dm_<slug>`) and hands work to the work thread `work`.

A value of any other shape reads as no agent.
Every conversation of such a thread, its root and each child conversation, differs from a plain thread in four ways.

1. The agent's `<dir>/brief.md` is one more Prime context file after the AGENTS.md and CLAUDE.md files Prime's resource loader found and the CLAUDE.md beside each AGENTS.md (`context-files.ts`), so Prime's own `buildSystemPrompt` renders it in "# Project Context" under its path. That is the `context` section, which is not pinned, so an edit reaches the next request of every thread of the agent as a new `context` section alone, and an unchanged brief sends nothing new. A missing or blank brief adds nothing.
2. The local harness store is the agent's, `<dir>/harness`, in place of the thread's own `session-artifacts/<thread>[-<conversation>]/harness`. Every kernel of the thread gets it as `RLM_HARNESS_STATE_DIR`, so `rlm.harness.create_memory(...)` and `refine.run()` write the agent's memory, and `global_=True` still writes the global store.
3. The digest is the agent's (`prime-harness.ts` `formatDigest`). Prime's two lines that call the local store one session's become lines that call it the agent's memory and say what to keep there and what belongs on the board. The agent's whole store follows as its own block, up to 40 entries of 600 characters each, and Prime's six ranked lines per kind cover the global store alone, and in a work root without the global prompt entries whose title cites a correction id, which its corrections block already prints. Every digest in an agent's thread goes without the refinement log and the "Call contract:" paragraph, which its base prompt already holds. A job's digest is ranked by its task, its first input, and is shorter: its first 10 entries in full and the next 30 as title and 200 characters.
4. The root and every job conversation get `refine.run()`, and Prime's auto-refine runs in each of them (`refine.ts`): after 25 assistant messages or a compaction, 20 minutes apart (Prime's `autoRefine` settings), Prime's review gate decides and the planner writes the agent's store. The planner and the gate are told the store is the agent's memory (pi-harness `agentPolicy`), so they keep owner rules, consoles, commands and how its systems work, and leave progress to the board.

A thread with no ref keeps its own store, whose root conversation is `session-artifacts/<thread>/harness` for both the digest and the root's kernel, and gets no brief. A kernel reads the ref when it starts, so a ref written while a kernel runs reaches that kernel at its next start.

## Comm and work threads

The commit that writes an `agent.ref` also sets the root conversation's agent for the role (`applyAgentRole`), so the next request of the thread uses it. pi-host applies the role again from its own code each time it opens a thread, so after a release that changes a role's text, every thread of that role sends the new text on its next request, and only the `instructions` section of its prompt changes. A role that did not change commits nothing.

| Role | `tools` | `modelTools` | `instructions` |
|---|---|---|---|
| comm | `{remove: ["write", "edit", "bash", "subagent", "list_saved_messages", "poteto_mode", "send_message"]}` | `{add: ["stop_work"]}` | the comm role text, naming the agent, the room and the work thread; a DM (`dm_`) gets the DM text, and a channel (`ch_`) or Solo room (`so_`) gets the group text, which says to speak only when the post concerns the agent or adds something; both ask the agent to put 👀 on the post it starts on with `set_emoji` and take it off once its reply to that post goes out, to post a later result with tell_owner's `reply_to` naming that post so it lands in that post's thread, to keep ✅ for a quick ask a reply would add nothing to, and to react with a fitting emoji such as 👍 in place of a post that only acknowledges |
| work | `{remove: WORK_REMOVED_TOOLS}`: `tell_owner`, `send_message`, `save_message`, `remind_me`, `list_saved_messages` and `poteto_mode` | unset | the work role text, naming the agent and its DM comm thread, with the rule to report to the comm thread that handed the task by the name in its message header; without `comm` it says the comm threads are not made yet |
| job | `{remove: JOB_REMOVED_TOOLS}`: `tell_owner`, `correction_add`, `poteto_mode`, `set_emoji`, `set_room_member`, `save_message`, `remind_me` and `list_saved_messages` | unset | unset |

1. pi-host records each value it wrote in the root's `agent.role` document, and it changes or clears a field only while that field is unset or still holds pi-host's value, so a filter something else set stays.
2. A repeated ref commits no change.
3. A child conversation that `rlm.spawn` creates drops the role fields it copied from its owner (`dropAgentRole`), because a child is neither a comm nor a work thread.

```mermaid
sequenceDiagram
participant C as comm thread
participant H as pi-host
participant W as work thread
C->>H: agent_message.send(task, sibling, work id)
H->>C: comm.hand task, background
C->>W: admit the task (request id agentmsg:<id>)
W-->>C: optional report with agent_message.send
W->>H: the input settles
H->>C: [work-done: no-reply agent:<work name>] unless W reported or edited a post of C's room
```

1. A comm thread's `agent_message.send` to its agent's work thread commits a background `comm.hand` task in the comm thread's root, which admits the task to the work thread and waits for that input to settle.
2. A work thread's agent message to its comm thread is counted in the comm root's `comm.heard` document, and the hand-over compares that count with the one it read before it admitted the task. An `edit_message` call that went through is counted by room in the calling root's `room.edits` document, and the hand-over compares the work thread's count for its own room the same way, because the work thread hands back an answer by editing the comm thread's post and sends no report for it.
3. When the input settles and the work thread sent no agent message and edited no post of that room since, the comm root gets `[work-done: no-reply agent:<work name>]` with the first 2,000 characters of the last text, or `[work-done: cancelled agent:<work name>]` for an aborted input, as an `agent.message` entry `{from: <work thread>, via: "work.done"}` with `whenBusy: "steer"` and request id `n:<work thread>:<submission>`.
4. When the run that settled the input started a job (a conversation under the work root made after the end of the run before it, so a hand-over steered in after the job started counts it too), the notice waits: the task's `follow` phase reads the work thread each time its root has no run after a root input settles, a root task ends or a followed job's `rlm.child` document changes. A reply or edit then ends the task with no notice. Once every followed job is over, the notice goes with the answer of the newest run that a followed job's report or message started or joined, or the task's own run's answer when none came, under request id `n:<work thread>:a<that answer>`. A run for another task or an owner input never gives the text. A job that such a run starts is followed too. A run that only set a `board.wake` notifies at its end.
5. A failed input sends `[work-failed agent:<work name>]` with the error even after a report, as Prime's `[child-failed ...]` does.
6. The task survives a restart: a phase cut by the shutdown reruns, and the request ids keep the task and the notice once. A call to the work thread that fails because pi-host is shutting down holds the phase until the comm file closes, so it never ends the task.
7. `stop_work` aborts the work thread's root conversation. It is a deferred tool that only the comm role loads, and it refuses in any other thread.

### What a comm thread may post

A comm thread posts a result, an answer or a question, never a relay of its own work. `comm-guard.ts` checks each `tell_owner` and `send_message` call of a comm thread's root before it runs (a `ToolTask` hook in `prime-chat.ts`), and a refusal comes back as the call's error.

1. The hand-over notes its time in the comm root's `comm.handed` document, in the commit that creates the `comm.hand` task. A post in the same turn, after the turn's input arrived, is refused unless it asks a question with no relay words, because the agent's 👀 on the post (set with `set_emoji`, as its role text asks) shows it is on it and the result comes once, as the work thread's edit of the post or from its report.
2. A post with hand-over words (`relay-line.ts`: "I passed it to the job", "I'll post the link once it's done") is refused on any turn.
3. A post with progress words ("The vent thread is now listing every panel") is refused on a turn the owner did not start, and allowed on his turn, where it answers his status question.

A room shows only what a speaking call posts, while a Prime chat shows the text of the owner's turn as his reply when no tell_owner went out. So when a DM comm thread's root yields a final answer with text on the owner's turn, with no post since his post and no hand-over in the turn, a `GenerationTask` `onYield` hook in `prime-chat.ts` queues Prime's note for his unanswered message as the thread's next input, a follow-up with one request id per owner post (`comm-reply.ts`: `[check-in] ... The owner's message is still unanswered: "..."`). A run continuation would be dropped when his next post waits at the run's end. The note's turn is his, so the model posts through tell_owner and its guards, or ends with no text when its reaction answered. A group room gets no note, since a post there often needs nothing from the agent. A post the turn was told to drop, by the chat server's test-send notice or his delete notice, gets no note, and neither does the notice (`droppedPost`).

apps/chat's duty helper `scripts/duties/relay-posts.ts` counts the same words in the agent posts of real rooms over 24 h, with a target of 0.

`agent_observe` reads another thread's root through `RlmThread.observeRoot` (`DurableThreads.observe`) without submitting anything to it: its status, `messageCount`, `firstMessage`, `latestMessage`, `recent_messages`, its live rlm children with their progress notes as `children`, and its place in pi-pool's turn queue as `turnQueue`.
`get_agent` and `recent_messages` open a closed file to read it, and `list_agents` reads only the files already open and gives the index row for the rest.

## Socket commands

Each command is one JSON line with `type` and `id`, and the response is a v7 `response` line.

| Command | Fields | Data |
|---|---|---|
| `durable_threads` | `archived?`, `cursor?` | `threads`: id, name, provider, modelId, cwd, createdAt, updatedAt, status (idle, running, sleeping, failed), wakeAt, preview, children. With `cursor` (a string, or null for the first read) it adds `removed`, `cursor` and `full`: `threads` holds only the rows changed since that cursor and `removed` the ids that left the list, or every row with `full: true` when pi-host does not know the cursor. |
| `durable_create` | `thread?` (a uuid for the new thread's id), `name?`, `model?` ("provider/id"), `thinkingLevel?`, `cwd?` | `thread`; with `thread` set and that thread there, the existing thread and nothing made, so a create sent again after a timeout makes one thread |
| `durable_submit` | `thread`, `conversation?`, `text?`, `images?` ({data, mimeType}), `requestId?`, `whenBusy?` (steer, followUp, reject), `entry?` ({kind: "agent.message", data: {from, via?}}), `ownerTurn?` | `submission`, `requestId`, `status`, `ticket` ({session, tree, place}), `owner?` ({state: marked, off or failed, ahead?}); `{dropped, requestId}` and no run for a wake or heartbeat to a job conversation that was removed or does not exist, or to an archived thread. Any other input to an archived thread fails with "is archived and takes no input" |
| `durable_ticket` | `thread`, `conversation?` | `ticket`: the conversation's run in pi-pool's turn queue, read from `turns.json`. |
| `durable_wait` | `thread`, `submission` | `settled`: the submission record once done or unanswered. |
| `durable_watch` | `thread`, `conversation?`, `fromEntry?` | `watch`; then `durable_event` lines. |
| `durable_unwatch` | `watch` | `stopped` |
| `durable_abort` | `thread`, `conversation?` | |
| `durable_tree` | `thread` | `conversations`: id, parent, ownerTask, name, depth, status, model, createdAt. |
| `durable_entries` | `thread`, `conversation?`, `before?`, `after?`, `limit?`, `lean?` (true: image blocks without data, thinking blocks without their signature, and tool result and system text cut at 4000 characters, as `lean.ts` says) | `entries` newest first (oldest first with `after`), `more`. |
| `durable_search` | `q`, `threads?`, `conversation?`, `from?` (author), `by?` ({thread, conversation, id}: what one agent said), `skipAgentMessages?` (a LIKE pattern for agent messages to leave out), `notFrom?` (an author to leave out), `kinds?` and `skipKinds?` (entry kinds to keep or leave out), `skipEntries?` ([{thread, entry}]: entries to leave out, such as the chat's test sends), `demoteKinds?` (kinds that rank after every other match in relevance order), `after?`, `before?`, `limit?`, `offset?`, `sort?` (relevance, recent) | `hits`: one page of thread, conversation, entryId, kind, author, at, snippet with `<mark>`; `total`: the exact count of every match. Copies of one entry (same entry id, kind, author and time) count and show once, from the unarchived, newest thread. |
| `durable_index_read` | `cursor?` (the cursor the last read gave; none reads from the first row) | `rows`: thread, conversation, entryId, kind, author, at and text of each index row after the cursor, up to 10 MB of text a page; `cursor`: where the next read goes on; `more`: rows past this page are already there. The chat reads every box's rows into its one Meilisearch index. |
| `durable_doc_get` | `thread`, `name`, `conversation?` | `value` |
| `durable_doc_put` | `thread`, `name`, `value`, `conversation?`, `newerOnly?` (keep the held doc when its `rev` is above `value.rev`, as apps/chat puts a board) | `written`: false when newerOnly kept the held doc. |
| `durable_set` | `thread`, `name?`, `model?`, `thinkingLevel?`, `archived?`, `cwd?` (an absolute folder on this box; the thread's next request runs its tools, prompt and kernels there) | `thread`. `archived: true` ends the thread after the answer: see "What an archive ends" below. |
| `durable_import` | `path` (a Prime or Pi session JSONL), `name?`, `model?`, `cwd?` | `thread` with `imported` and `skipped` counts. |
| `durable_feed` | `after?` (an outbox seq, default 0) | `feed`, written before any row; then `durable_feed_event` lines. |
| `durable_feed_stop` | `feed` | `stopped` |
| `durable_feed_read` | `after?`, `limit?` (default 500) | `rows`: the outbox rows after `after` in seq order; `more`. |

A `durable_event` line is `{type: "durable_event", thread, watch, event}`, and `event` is one of these.

1. `{type: "events", conversation, events}` carries the agent events of one conversation, starting with a `snapshot` without its entries, then `entry_appended` for each entry after `fromEntry`, then every later batch. pi-durable 1.5 dropped its `watchEvents()`, so `agent-events.ts` derives these events from the conversation's view watch: run_start, run_end, entry_appended, tool_execution_start and _end, message_update without text, auto_retry_start and _end, and deferred_poll.
2. `{type: "conversation", node}` says a subagent created a child conversation, and a watch on the whole file attaches to it.
3. `{type: "status", status, wakeAt?}` follows the thread's wake.
4. `{type: "doc", conversation, name, value}` follows `durable_doc_put`.
5. `{type: "closed", reason}` ends the watch when the file closes at shutdown.

Every entry reaches a watcher once, so a client that reconnects with `fromEntry` set to the newest id it has misses nothing.

## What an archive ends

`durable_set` with `archived: true` writes the row, answers, and then ends the thread (`DurableThreads.endArchived`), so nothing of it runs afterwards.
On 11-29 the archived test agent ag_blind-replies-1128184354mb ran on: the `[bash-done]` input of a `bash()` handle its kernel still held started a turn, which started 12 parallel `mix test` runs.

| What the thread had | What the archive does |
|---|---|
| a run, a queued input or a background task, the root's or a job's | The root's abort crosses background tasks, so every job conversation and delivery stops, and each input settles unanswered. |
| a kernel per conversation | Each kernel takes a snapshot when idle and stops, with its `bash()` handles; a held `[bash-done]` notice is dropped. |
| processes a kernel left in its systemd scope | The scope `pi-rlm-kernel-<id>-*.scope` is stopped (`thread-units.ts`). |
| services started with `systemd-run` | Each transient service that carries the thread's tag `LC_PRIME_SESSION=<thread>@` is stopped. |
| session folders, owned units and paths | Each conversation ends as a removed job does (`DurableRlm.endJob`). |
| a later input | `durable_submit` refuses it: `{dropped}` for a wake or heartbeat, an error for any other sender. |
| a sleep or work left in the file | No timer wakes it, an open of the file does not run it, and a pi-host start ends it. |

`archived: false` waits for a running end and clears the flag.
The thread then takes a new input, and its next cell starts a fresh kernel that revives what the snapshot holds; the stopped run is not resumed.
apps/chat sets the flag on every thread of an archived agent: its work thread, its comm threads and its root job threads (`App.archiveRest`).
A box with no systemd user manager, such as the Mac, stops the kernels and their `bash()` handles only.

## The outbox and durable_feed

`index.sqlite` keeps one `outbox` row for each speaking call that went out, host-wide, so the agent relay forwards it to the chat server as an `event` frame (`components/prime-relay/agents/protocol.ts`, apps/chat/docs/agent-model.md section 4 point 2). `feed.ts` reads entries and keeps the streams.

1. A `send_message` or `tell_owner` call with text in a thread's root conversation counts, as apps/chat `rooms.ts` reads the room feed; a child conversation's calls add no row.
2. The call waits in `outbox_calls` from the commit of its assistant entry until the commit of its result. A result that is not an error and not tell_owner's held note (`TELL_OWNER_HELD`) adds the row, with the result's time as `at`.
3. A row's `requestId` is `m:<thread>:<toolCallId>` and is unique, so a call pi-durable replays after a crash, or a thread whose index rows are read again, adds no second row.
4. Rows are written in the same index transaction as the entries, from both the commit listener and the backfill at open, so a row a crash missed comes in on the thread's next open and needs no hook in pi-durable.
5. A result older than the index's outbox (`outbox_meta.since`) adds no row, so the first release with the outbox and a rebuild of the index never feed old messages to the chat server as new ones.
6. A `durable_feed_event` line is `{type: "durable_feed_event", feed, row}`, and `row` is a `FeedRow`: seq, thread, conversation, entry (the assistant entry), toolCallId, toolName, requestId, text, to?, why?, at. A feed writes its rows after `after` in seq order and then each new row live, with no gap and no row twice, until `durable_feed_stop` or the connection closes. A connection may hold several feeds.

## Speaking through send_message

A root thread on a host that loaded Prime's chat extension speaks to the owner through Prime's `tell_owner`, with Prime's guard, and keeps `send_message` as an alias for channel replies and duty reports (`SEND_MESSAGE_ALIAS_DESCRIPTION`); apps/chat draws both alike. The rest of this section holds for both tools.

Every root thread has `send_message {text, to?}`, and without the chat extension its description carries the rules for talking to people (`SEND_MESSAGE_DESCRIPTION`).

1. The call does nothing outside the thread and returns "Sent.", so it is replay-safe: the call's arguments in the assistant entry are the message.
2. The chat (`apps/chat/server/timeline.ts`) draws each call's text as its own bubble and folds the rest of the turn's text, as private notes, with its thinking and tool steps; a channel turn posts one reply per call. A conversation that has never called it keeps its turn text as the bubble.
3. `to` is only for a turn a channel post started, and names that channel; the chat posts a call aimed at another channel nowhere.
4. A subagent's child conversation is not offered the tool, because its parent reads its final text as the answer.
5. The thread list's preview is the newest sent message, never its "Sent." result.
6. Pi-durable stores extension names, not tools, and every conversation selects every installed extension unless it says otherwise, so a thread whose history predates the tool is offered it from its next model request on, through a new `pi.system` entry; `test/durable/send-message.test.ts` checks this on a file first run without the tool. A child created before this change stored only `remove: ["subagent"]` and is offered the tool too.

## Importing a Prime thread

`durable_import {path}` reads a Prime or Pi session file and writes its active branch into a new thread, and the old file is only read.

1. User, assistant and tool-result messages become `pi.user`, `pi.assistant` and `pi.tool-result` entries.
2. A compaction becomes a `pi.compaction` entry whose head is the entry its first kept line became, so the model sees the summary and the kept messages, as Prime sent them.
3. Prime's custom messages, such as agent messages, task briefs and heartbeats, become `prime.custom` entries the model reads as user text.
4. The thread takes the session's name, cwd, last model and thinking level.
5. Bookkeeping lines, such as `git_state` and `child_usage_attributed`, are counted in `skipped` and not written.

This job's own Prime transcript of 260 lines imported in 138 ms, and claude-opus-5-5 through pi-pool answered a question about it from the imported context.

## When a thread compacts

A durable thread compacts where a Prime chat on the same host does, which `prime-compaction.ts` sets up.

1. Prime and pi-durable both compact when a request's context passes the model's context window minus `compaction.reserveTokens`, 16,384 by default.
2. A model's window comes from the host's Prime `~/.prime/agent/models.json` first, then from `PRIME_WINDOWS` in pi-host, then from Prime's fetched catalog, then from pi-ai's catalog.
3. `PRIME_WINDOWS` holds what models.json set on us-metal02 and the Mac on 11-03, so a new host with no models.json still compacts Claude Opus 5.5 at 483,616 tokens.
4. The reserve, the kept tokens and `enabled` come from `compaction` in Prime's `settings.json`, and both files are read again when they change.
5. pi-durable also starts a background compaction 32,768 tokens before that point, which does not hold the turn.
6. The host log prints each model's point at start, in a line that begins with `durable compaction at window - reserve`.
7. The summary request gets the model's whole output limit, where pi-durable asks for 0.8 x the reserve, 13,107 tokens, which adaptive thinking shares (`summary-room.ts`).
8. A summary that still ends at the limit is asked once for half the length, and a second cut one is placed with a line saying where it stops, so no thread fails every turn on a summary that does not fit, as agent factory's work thread did ten times on 11-23.

## How a request gets its account

```mermaid
sequenceDiagram
participant G as pi.generation task
participant P as poolProvider
participant H as pi-pool-token
participant A as api.anthropic.com
G->>P: streamSimple, sessionId of the conversation
P->>H: --provider anthropic, PI_POOL_SESSION_KEY = the thread's tree
alt token
  H-->>P: sk-ant-oat01 token
  P->>A: the request, through pi-ai's anthropic provider
  A-->>G: the stream; a 429 goes to pi-pool limited
else exit 75 with retryAt
  H-->>P: slot wait
  P-->>G: stopReason deferred, pollAfterMs up to 30 s
  G->>G: commit a sleep until pollAt (survives a restart)
  G->>P: fetchDeferred at pollAt
  P-->>G: still waiting: deferred again; slot open: a retryable error
  G->>P: retry with a fresh vend
end
```

1. One thread is one pool tree: `PI_POOL_SESSION_KEY` carries `pi-durable:<thread id>` as the root and the conversation's `pi.provider` session id as the active session, so a child conversation draws from the root's account. A comm thread runs in its agent's work thread's tree, so it takes the account the work thread holds (`pool-labels.ts`).
2. A poll that finds the slot open ends with a retryable error, because pi-durable's `fetchDeferred` gets only the handle and not the transcript, and the retry sends the request.
3. Each request first takes its run's place in pi-pool's turn queue, the one line every Prime and Pi run on the box waits in, through `TurnQueue` (`admit <session>` under the thread's tree).
4. A queued run is deferred like a slot wait: its stored sleep reads its place in `turns.json` each second and asks again every 30 s, as the pi-pool extension does, and a crash during the wait resumes the poll from the file.
5. When the slot starts, the poll ends with a retryable error and the retry sends the request. pi-pool's `durableSettings` gives pi-durable no retry count, so every error pi-ai calls transient (a slot or turn wait that ends, a 429, a token hook's `lock_wait_timeout`, a 529, a 5xx or a reset connection) sleeps out the backoff, 2 s doubling to 60 s, and sends again until the run answers. A 400 such as a bad image still ends the run at once (`test/durable/pool-limit.test.ts`).
6. A working session renews its lease from its requests every 5 minutes, and pi-host releases the slot when the conversation's input settles, with `--queued-input` when a run goes on. A run that meets an account slot wait releases its slot first, as a Prime run does, so pi-pool keeps its place in `kept` and the retry after the slot asks again. On 11-03 pi-host runs that kept their slots through account waits held 839 slot-minutes in 24 h, and at 08:25Z they held 20 of the box's 40 working slots (pi-pool.log); `packages/pi-pool/test/durable-slot-release.test.ts` covers it.
7. A crash drops the host's queue entries once pi-pool sees the process gone, so a resumed run asks again and keeps its place only through pi-pool's own `kept` rules.
8. `durable_submit {ownerTurn: true}` runs `pi-pool owner-turn <session>` before the admit, as the chat does for an owner prompt to Prime, so the run's first ask starts at once as kind `owner` and counts toward `working_max`, and a run of that conversation already queued starts now as kind `ahead`. A run that already holds its slot takes the owner's input as a steer or follow-up, and no mark is set. Every submit first waits for the slot release of the conversation's last settled input, so an input sent right after a settle never reads the ended run as working and never renews a slot that the release then drops.
9. A ticket's `place` is `{state: "working", kind}`, `{state: "queued", position, total}` in pi-pool's order (lead sessions first, then first asked), `{state: "marked"}` for an owner mark the run has not taken yet, or `{state: "none"}` before the run's first ask and after its release. The ticket in `durable_submit`'s answer is read right after the admit, so the run's first ask may come after it; `durable_ticket` reads it again.
10. pi-host labels each agent's threads the way the chat service labels a Prime chat (`pool-labels.ts`). The agent's work tree and its jobs ask as class `high`, a duty job as `low` and a check-in job (`check-in <agent> HH:MM`) or Wiki dream duty job as `normal`, each set once per process with `pi-pool priority` unless the tree's record holds that class or a hand label. An open comm thread's root session sits on the turn queue's lead list through `pi-pool lead --add` and leaves it with `--drop` when the thread closes.

## Crash tests

1. `test/durable/host-crash.test.ts` starts a real pi-host in a child process, submits through the socket, sends SIGKILL while the subagent streams, while a pool slot wait sleeps or while the run waits in the turn queue, starts a new pi-host on the same folder and checks through the socket that the host reopened the thread by itself and that the input was answered once and the child's answer reached the root once as its own input, plus search, usage and documents after the restart.
   In the turn-queue case it also checks that no token went out before the admit and that every session that asked gave its slot back.
2. `test/durable/owner-turn.test.ts` runs the real `pool/turns.py` queue in its own `PI_POOL_DIR` with one slot held and two runs queued, and checks that an agent input queues third while an owner input with `ownerTurn: true` is admitted as kind `owner` with no wait and answers, with each ticket over the socket and the four costs of its usage row in index.sqlite. `test/durable/owner-turn-settle.test.ts` slows each release by 1 s and checks that an owner input sent right after the last one settled is still admitted as kind `owner` and leaves no mark behind.
3. `test/durable/child-turn.test.ts` runs the real `pool/turns.py` queue with a subagent whose first ask queues behind two blockers after its root's run ended, gives the child a slot, and checks that the child sends its request and the root answers its answer within 15 s.
4. `test/durable/rlm.test.ts` runs Prime's `ipython` on a real kernel: state across turns, `rlm.spawn` at admission with the child's notice as a later input, a steer answered while a subagent child runs for 120 s, and a SIGKILL mid-cell that gives `interrupted` and then a fresh kernel.
5. `test/durable/comm.test.ts` reads a running work thread from a comm thread's status turn with no change to the work conversation's entries, stops it with `stop_work`, checks the role fields, checks that a handed task sends one work-done notice, none after a report, and one across a restart, checks that a task whose run starts a job sends none at that run's end and one with the text of the run the job started, never an owner run's text, none after a later report or edit, and one across a restart, and checks that a Solo room's comm thread gets the notice for the task it handed while the DM comm thread hears nothing.
6. `test/durable/crash.test.ts` runs the crash cases of item 1 on one file without pi-host, with kills mid root stream, mid child stream and in a slot wait.
7. The crash tests run on the faux provider behind the real pool wrapper and `pi-pool/test/fake-pool.mjs`, and `PI_DURABLE_REAL=1` adds a case on the real `claude-opus-5-5` through pi-pool.

```sh
cd packages
node --import tsx --test --test-force-exit "pi-host/test/durable/*.test.ts"
PI_DURABLE_REAL=1 node --import tsx --test --test-force-exit --test-isolation=none --test-name-pattern="real" pi-host/test/durable/host-crash.test.ts
```
