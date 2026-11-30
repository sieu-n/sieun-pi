# Duties and docs

These two sections of the sw-factory skill moved here whole. "Agents own their area through duties" has the owner's words, how a work thread sets a duty, the two common duties with where each is set, the Area review helper, the waste rule and agent factory's meta duty. "Keeping llm-wiki docs current" has the rule for a page whose code changed and the duty that flags a stale page.

## Agents own their area through duties

Every agent with an area keeps at least one live duty that covers it, without being told. The owner, #dev-api-portal p25: "your duty is to keep watching and monitoring this. think of duty as copy pasting this prompt every day." and p27: "make sure all other agents are well behaved in terms of keeping their responsibilities".
When the owner asks an agent to review, check, watch or monitor an area, its work thread adds a duty in that turn: a name and a few lines of text with his words and their message id first, with no schedule, so each daily run (c66) reruns the ask.
It sends the duty with `POST http://127.0.0.1:5184/api/agents/<agent id>/duties` and `{"action":"set","duty":{"name","text","helper"?}}` after a `GET` there, and a second ask on the same area updates that duty.
The optional helper is a script the agent writes that prints `lights`, a handful of red, amber and green numbers, and each run starts one job of the agent with the text and the lights, as the board skill's `../../board/references/plan-and-duties.md` says in full.
A red light stays the agent's until it reads green or the owner holds it on a For you todo (c75).
The work role text in `packages/pi-host/src/durable/agent-profile.ts` says so, and the comm role text has the hand-over ask for it.

Every agent also has two common duties, which the owner asked for in #sw-factory-build p234 (msg mwwklmfk, c249): "ALL THREADS SHOULD COMMONLY have 2 duties that - every 3 hour push completing tasks in the TODO board - every day checks their area of responsiblity and proactively (as an actual person would) watch and maintain dashboards, identify issues, act on issues, clean up (so product and codebase is always state-of-the-art) and self-improve: llm-wiki, agent file update & stale 쳐내고, common user frustration point들 반복하지 않도록".

| Duty | What runs it | Where it is set |
|---|---|---|
| Board push every 3 hours | The check-in, which pushes each open goal, step and todo to done | `DEFAULT_CHECK_IN_MS` in `apps/chat/server/boards.ts`, from `BOARD_PUSH_EVERY_MS` |
| Daily area review | The stored duty "Area review", whose job reviews the area, acts on issues, cleans up, and updates the agent's llm-wiki pages, agent files and memory | `areaReviewDuty` in `apps/chat/server/common-duties.ts`, set by `App.createAgent` |

The Area review helper, `apps/chat/scripts/duties/area-review.ts`, runs with plain node in the agent's home folder, where its job works too.
It counts the owner's corrections from the agent's rooms that its memory never names, and lists his posts to the agent from the last 24 h.
A helper the server starts by an absolute path through the `sieun-pi-apps-chat/current` symlink checks its main module as `import.meta.url === file://${realpathSync(process.argv[1])}`, because node resolves the module to the release folder. With a plain `process.argv[1]` the script exits 0 with no output, as every agent's first Area review run did on 11-26 (fixed in 42651e578).

Every agent's duties and alerts flag waste in its own area on day one: a sync that re-copies all its data on a loop, a sudden jump in calls or billed volume, or a paid integration nobody uses. The run that sees it fixes it or hands it to the owner with the numbers the same day, with no ask to the owner. The owner, #1124-cost-management p52 (msg mx0b4h6d, 11-28): "멍청한 짓 하지 말라니까? 이런거 있으면 알아서 고쳐야될거 아냐 proactive하게", and p54 (msg mx0b531i): "this is precisely why we define these monitoring & alerts: 이런 문제를 surface하고 고치기." A PostHog warehouse sync had re-copied the whole API call log every hour for 11 days, about $555 of credit, and no duty or alert caught it. Vent's d2 number `vent_call_jumps` (sieun-pi 681bacc93) is one example of such a check.
A walk's test agent gets the Area review paused, so no throwaway agent starts a daily job.
The owner gave agent factory the meta duty: "AND AT A META LEVEL, @agent factory your duty is to make sure all agents are working like this as intended and adjust the sw-factory skills, duties."
Its duty "Agents keep their duties" checks each agent for both common duties and a duty per area, and a red light there changes that agent's duties or this skill.

## Keeping llm-wiki docs current

Every agent owns its llm-wiki pages and keeps them current with its code, because the owner wrote in #sw-factory-build p223 (msg mww1x0do, c245): "keep this (and all related docs, and all agents should be responsible for their llm-wiki docs btw)".
When a change alters a tool's args or result, a route, a flow or a store that a page describes, update that page in the same task and stamp its last_verified from `date -u`.
Each page under domains/devops/sw-factory/ lists the repo files it describes in a `code` field of its meta, and agent factory's duty "sw factory docs match the code" (`apps/chat/scripts/duties/docs-current.ts`) flags a page older than the newest commit to those files.
[sw factory comm tools](wiki:domains/devops/sw-factory/reference/comm-tools.html) shows each room tool's real args and a real call from a thread, so a change to a tool updates its row there.
