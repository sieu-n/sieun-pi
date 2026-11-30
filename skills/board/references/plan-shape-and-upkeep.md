# Plan shape and upkeep

Read this before you lay out a new goal with its steps, and when you move, hand over, fold or close a goal or a step. SKILL.md keeps the lines that break something when missed, and this file has all 7 plan shape rules and all 10 upkeep rules. What belongs in the plan and what belongs in a duty is in [plan-and-duties](plan-and-duties.md).

A chat's board holds the plan of goals and steps and the owner's todos. A Prime browser chat's server keeps it in `~/.prime/agent/browser-chat/boards/<chat session id>.json`. An sw factory agent's board is the `chat.board` document of its work thread's root conversation in pi-host, which apps/chat on :5184 serves (`apps/chat/server/boards.ts`).

## Plan shape

1. The plan is a nested checklist where top items are goals and their children are steps.
2. Every goal gets its phases as child steps from the start: Plan (research or design), Decide (only when the owner must choose), Build and Verify. Its note starts with "Done when" and the check the owner would make by hand.
3. Each step carries its real status, including blocked steps nobody works on yet, so the owner sees the whole path.
4. Link a job on the step it does, not on the goal. Goal `Reach chats from a messenger (Slack first)` has Plan (doing, job messenger-bridge-research), Decide (blocked), Build (blocked), Verify (todo).
5. A step's `job` names its owner, which is a job name or another thread as `thread:<id>` or its session name.
6. A goal that is a feature of one app goes under that app's goal as a child, not as a new top-level goal.
7. Keep a few area goals, and move a step filed in the wrong place with plan_update `parent`. A goal with a target stays a goal under an area goal, so it keeps its number and push step, and in a Prime chat its trend. Past 6 open goals a Prime check-in flags only a goal with no number or no live owner job.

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
