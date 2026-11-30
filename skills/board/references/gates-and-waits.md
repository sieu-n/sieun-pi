# Gates and waits

Read this before you set `go`, `kind`, `requirements` or `target` on a plan item for the first time, when a step's move to doing or done is refused for a go, and when a check-in counts a waiting step as stuck. SKILL.md keeps one line per rule, and this file has each rule in full.

## The owner's go

`go: "needed"` marks a step that ships, ports, deploys, merges into a shared app, or moves work from a demo or preview to a real app or production. That step and its children move to doing or done only after the owner answers a todo linked to it with a go. The mark never clears.

No prod release of the product ships until the owner says go (c269, 2026-11-29: "The 10-22 rule: nothing reaches prod until I say go"). A promote, a prod deploy, or a merge or push to auto-sns-agent's main waits for his answer on a For you todo, which the release owner asks before each promote, and nobody closes that todo or ships that release without his answer. Only crawler, observability dashboard and demo.virev.ai deploys ship to prod without him (c154), and Slack Green PRs merge once checks pass (c214). Until the proper launch a merge or push to main in our own tooling, such as sieun-pi, needs no go and no todo (c74, 2026-10-15). The board keeps the wait on a product release: a step whose text opens with promote, runs `pnpm release --promote-only`, or ships, deploys or releases something to prod needs his go even when unmarked, and so does a marked step that moves something to prod or into the real app. The check-in lists such a step at work with no go as `go_missing` and one done with no go as `merges_without_go`. While the standing go is on, a step that merges numbered PRs or pushes to main or master still moves with no todo, even when marked, and so does a prod deploy of the crawler, the observability stack or demo.virev.ai (c154). A step that sends something outside or publishes to a web store still needs the owner's answer on its todo (c37).

A step whose only target is staging never needs a go, even when marked. Such a step names staging, dev/sieun, dev/sieun-mac or a dev branch, or lands with no PR number, and it names no prod, production, promote, main, master or real app (owner 10-12).

The owner picking a design on a demo is not a go. Offer the go choice first, worded with Go, Ship or Yes, and a hold choice such as Not yet. A go said in chat does not count, so ask the owner to answer the todo. `references/git.md` holds the full merge rule and names `releaseGo.preapproval`, the switch that turns the standing go off after launch.

## Build steps and requirements

1. `kind: "build"` marks a Build step, and text that starts with "Build" counts too. Start it only when its goal's requirements are all met with evidence, or carry a note.
2. `requirements: [{text,status,evidence?,note?}]` on a goal holds one line per owner requirement, quoting the owner's words, with status met, unmet or open.
3. Before a goal's Build step starts, the plan or design job quotes each line of the owner's request word for word and checks it against the design (c28).
4. A met line carries its evidence, and an unmet or open line the owner put off carries a note.

## Targets

`target: {metric,target,unit,current?,measuredAt?,source?,cadence?,direction?}` on a goal at any depth is its measurable target. Give a goal one when it has a measurable outcome. Set `direction` to `"down"` when lower is better, such as a wait or a run time, and to `"up"` when higher is better. Without one, the board stores the direction its numbers show when the target is set, so a target under its current reading is lower is better, and a target of 0 is always lower is better. The stored direction stays on later writes that leave it out, and only an op that names a new direction changes it. Each time you measure, send the whole target with current, measuredAt (ISO) and source together. Use `cadence: "daily"` when a daily duty measures it.

The check-in lists every goal short of its target or not measured. Push the step that closes the largest gap, because waiting steps are not progress (c23).

## Waits

`waitUntil` (an ISO time) or `waitFor` (the event or thread, in a few words) marks a step that waits on purpose. A wait needs something that moves it, or the check-in counts the step in `stuck_steps` from its next run, even when you set the wait a minute before (`endState` in `legacy/prime/user-history/src/checkin-end-state.ts`). One of these moves it:

1. A working job of this chat owns the step, or the first clause of the wait names a working job of this chat or another step (`p123`) that a working job carries. That job may own `p123` itself, even with steps under it, or a step below it, and it may be another chat's thread, such as a release owner.
2. The step's job or thread sleeps on a `board.wake`, or some session sleeps on a `board.wake` for the run, land or thread the wait names.
3. A turn of the step's owner, of the thread the wait names, or of this chat for a step it owns waits in pi-pool's queue.
4. An open For you todo links the step.

sw factory's check-in counts by d9's rule. It credits mover 1 only when the wait names another chat's open step, and mover 2 when the step's job sleeps on a `board.wake` or the agent's work thread owes a wake whose note names the step.

So set the mover in the same turn as the wait, usually a job on the step that calls `board.wake(run=...)` or `board.wake(at=...)` and acts when it wakes. When a `[wake]` comes and the wait still holds, set the next `board.wake` before that turn ends, even when another session said it will message you, because a promise to message is no mover. On 10-23 the job s3int5 install got its wake at 18:16Z, read no clearance from chat-057a in its 18:48Z turn, ended that turn with no new wake, and its goal p900 counted in goal_gaps until a d9 run steered it at 19:19Z. In the 24 h to 14:07Z on 10-23, 82 of the 132 stuck-step flags in the check-ins of the chats outside the owner's Mac were waits with no mover, the largest cause of red check-ins. The step classes still list a wait with no change for 2 h as a stale chase, and after 24 h a stale chase must become a For you todo or a new plan. A wait that a working job carries by rule 1 is no chase and no stalled or blocked step, so leave its owner and place as they are and push the job that carries it. On 10-24 chat-2572's check-in moved p8 and p10 under p6 and tied an unrelated CI probe run to them after 8 runs of "act on it" for waits that p6's live release job carried.
