---
name: sw-factory
description: "Use when you build or change sw factory (apps/chat on :5184 and pi-host) or the Prime agent chat, and every time you change how agents write in a room, DM or chat. Says where reply behavior lives and the blind fresh-session check that decides when such a change is done."
---

# sw factory

sw factory is the Slack-like app on :5184, `apps/chat` in sieun-pi, over pi-host's durable threads in `packages/pi-host`.
The Prime agent chat on :5182 is its older sibling, `legacy/prime/user-history`.
Each agent has one comm thread per room that talks there, and a work thread that does the work (`apps/chat/docs/agent-model.md`).

Four rules for live :5184 come first.

- An apps/chat release goes only through `node scripts/release-apps-chat.mjs <sha>`, once the sha is on origin `main`, in a detached unit (`systemd-run --user --unit=<name> --collect --same-dir -E PATH -E HOME sh -c 'node scripts/release-apps-chat.mjs <sha> > <log> 2>&1'`), because a release run inside ipython closes the Python kernel's relay. Within 30 min of the last hand-over, a release joins the one due at the end of those 30 min, and its last line names the unit and log to wake on. Pass `--now` only for a broken live app or a fix the owner waits on. The live server restarts only through a release, never by a hand `systemctl` reload or restart, and a job that needs a restart to reproduce a fault runs a scratch server with its own `--port` and `--data-dir`.
- A chat app release waits at most 15 minutes for a running walk, blind or sweep unit, then goes out. A run that needs an undisturbed server longer than that runs on a scratch server or the rig, and a run on live records the release at its start and end and reruns only what a hand-over spoiled.
- A release goes live on the type checks, `fixture.test.ts` and the boot check. The tests of the files it changed run after the hand-over and stop no release: the log ends with each red file, its failing test, the last commit that changed the test file and up to 5 commits that changed a file it imports, which are the likely causes, the same list is in `<release>/test-reds.json`, and agent factory's Area review counts every file whose last run failed until a later release runs it green. When your release log ends `live, with N red test file(s)`, fix each file it marks `red from this range` and send each one marked `red before this range` to your parent in the same turn. The pre-push hook refuses a push that fails the server type check. `node scripts/release-apps-chat.mjs --checks-only <sha>` runs the page check and the other gates on any commit and changes nothing live.
- A walk of the owner's real rooms on live :5184 runs in a throwaway browser profile and lets only GET through, with `page.route('**/api/**', ...)` set before the first load and every other call answered `{"ok":true}`, because opening a room posts `/api/c/<id>/read`, which moves his read mark, and every page posts `/api/timings` into his speed data.

Two more rules break something when missed.

- Only agent factory's work thread runs `scripts/install-pi-host-box.mjs`, and any other thread sends agent factory the pushed pi-host or pi-rlm sha with one line on what it changes and what could break.
- Any walk on live :5184 that needs an owner send, blind or not, makes its own agent and room with `test: true` (`POST /api/agents`, `POST /api/rooms`) or runs the fixture, never types into a real agent's DM, and archives them after the walk.

The sections "How agents should write in a room", "Reactions and threads", "A behavior change is done when a blind fresh session behaves" and "Agents own their area through duties" are short here, and each names the file under `references/` to open before that work. "Removing a feature" and "Adding no rules nobody asked for" hold for every change, and "Where the chat server keeps its data" ends this file.

## Building the UI

Don't put `backdrop-filter` on an element repeated across a list or grid, because in WebKit, the Mac app's engine, it stalls every frame (12 blurred model pills froze `#/agents` for 8 s or more; fix 45b23e9f).
sw factory's own UI takes every part from `apps/chat/web/src/lib/ui` (c78) and follows this section, so the general `frontend-design` skill, which every session lists since 11-30, applies only where the kit and this section are silent, and never picks a new colour, font or control for a page.

## Code the agent relay loads

Every file the agent relay imports, from `components/prime-relay/agents/main.ts` into apps/chat/server, uses only syntax node's type stripping takes, so no parameter property, enum or namespace.
pi-host-relay.service runs it with plain node, so one such line stops the relay on every start.
`components/prime-relay/test/strip-only.test.mjs` walks that graph, and `scripts/install-pi-host-box.mjs` boots the new release's relay before it switches `current`.

## Running tests while other sessions edit the checkout

About 20 jobs edit `/home/sieun/src/sieun-pi` at once, so run apps/chat server tests and Playwright specs through `node apps/chat/scripts/spec-clean.mjs [--files a.ts,b.ts] -- node --test test/server/x.test.ts` or `-- playwright test test/shell/x.spec.ts` from the repo root with a short TMPDIR such as `/tmp/acr72`. It runs the live release's clean build, the folder `~/.local/share/sieun-pi-apps-chat/current` points at, with every apps/chat file HEAD changed since that release taken from HEAD as committed, plus each file you name in `--files` (relative to apps/chat) taken from the working tree, so another session's uncommitted edits stay out unless you name their file. The header of `apps/chat/scripts/spec-clean.mjs` has the details.
A change to `apps/chat/web` or to a type it imports runs `heavy 8G -- npm run check` in `apps/chat/web` before the push, and a change to a read's path greps `apps/chat/test` for the old path, socket matchers included.

## How agents should write in a room

A room reads like Slack, never like a chat assistant's report.
Every comm thread gets the rules in its role text, and `references/writing-in-rooms.md` holds them for whoever changes or checks that text. Read it whole before you change how agents write a post.

- It has 16 numbered rules with his words: 1 the answer first and each of his questions in his order, 2 one answer is one post, 3 one point on one line, 4 several points as lines or bullets, 5 a first reply within about a minute (c224) with no plan (c234) and no promise (c104), 6 120 words, 7 no labels, 8 no table unless he asked (c225), 9 a reaction alone, 10 no sign-off emoji or pasted JSON, 11 options open with the pick, 12 his words, 13 the poster opens each screenshot first (c118), 14 a design shows in the post (c278), 15 how a thing is built shows a real example in plain words, no file or code (c280), 16 a fault comes with its fix, in words he knows (c138).
- A rule on how agents write or behave holds for every agent, so it goes into this skill and the comm role text, never only one agent's memory. Its section "When the owner corrects how agents write" has the five steps that bring his correction into that file and the role text.
- Its section "Where reply behavior lives" maps each behavior to its code. Put behavior in code defaults and the tools' own text first, and never in a reminder (c130).
- A new rule goes into that file with his words and the post id, and this section takes at most one line for it.
- `references/room-post-examples.md` holds every bad and good pair of real posts and the post he called a model. The role text shows four of them (`ROOM_EXAMPLES` in `packages/pi-host/src/durable/agent-profile.ts`), and `packages/pi-host/test/durable/agent-profile.test.ts` fails when a pair is missing from the references or a fifth enters the role text.

## Reactions and threads

`references/reactions-and-threads.md` has the 9 numbered rules, with the trace behind each and the code that picks the thread. Three of them break the most when missed.

- An agent puts 👀 on a post when it starts on it and keeps it on while that post's work runs, through a first reply, and takes it off in the turn that posts the result or makes the last edit.
- A result posts as a reply in the thread of the post it answers, never as a new post in the channel.
- No code sets or clears an agent's reaction for it (c210), so these rules live in the comm role text and the blind run checks them.

## A behavior change is done when a blind fresh session behaves

A change to how agents write is done only when a blind fresh session, given the owner's real kinds of asks with no steering, replies like the ideal pairs (c84).
`references/blind-check.md` has the 7 steps, each blind script with its `--set` and what it checks, and how to read a fail.

- Never steer the test agent, never tell it it is a test, and never reuse an agent that saw an earlier run, because each of those makes the run no longer blind.
- A test of role text or prompt steps finds a step by its text, never by its index or number.
- A new param on an agent tool gets the same check, and a blind fresh agent must pick it unprompted (c210).
- One passing run alone shows no change, so count how often that check failed in the stored replies before and after a text change.

## Agents own their area through duties

`references/duties.md` has the owner's words, the two common duties and where each is set, agent factory's meta duty, and the main-module check a duty helper needs, so open it before you write a helper.

- Every agent with an area keeps at least one live duty that covers it, without being told.
- When the owner asks an agent to review, check, watch or monitor an area, its work thread adds a duty in that turn. It sends the duty with `POST http://127.0.0.1:5184/api/agents/<agent id>/duties` and `{"action":"set","duty":{"name","text","helper"?}}` after a `GET` there, and a second ask on the same area updates that duty.
- Every agent also has two common duties (c249): the board push every 3 hours, which is the check-in, and the daily "Area review".
- Every agent's duties and alerts flag waste in its own area on day one: a sync that re-copies all its data on a loop, a sudden jump in calls or billed volume, or a paid integration nobody uses. The run that sees it fixes it or hands it to the owner with the numbers the same day, with no ask to the owner.
- A walk's test agent gets the Area review paused, so no throwaway agent starts a daily job.
- When a change alters a tool's args or result, a route, a flow or a store that a page describes, update that page in the same task and stamp its last_verified from `date -u`.

## Removing a feature

When the owner removes a feature, delete its tool, route, code, prompt lines, skill lines, docs and tests, so the code reads as if the feature never existed and was never discussed (#sw-factory-build p187, p188).
Add no refusal path, stub route, guard or "never do X" line for a caller that might still reach for it, and write no history comment about it, because a route that is gone already answers the server's normal 404.

## Adding no rules nobody asked for

Add no priority lane, ordering rule or special case for one kind of caller that the owner did not ask for, and fix the cause that made it look needed. When test agents queued for model accounts, the cause was unpaid and paused accounts, and his answer to a lane for them was "t11; NEVER INTRODUCE UNECESSARY SLOP COMPLEXITY" (dm_agent-factory, mwwlqgml, c250).

## Where the chat server keeps its data

The chat server's data dir is `~/.pi/agent/chat` on us-metal02.
Its `chat.sqlite` holds the agents, rooms, room posts, the outbox, read marks, For lists, channels, caches, host routes, Later, wakes, duties, board writes and the skills DB.
The JSON and JSONL files of each kind that moved, such as `rooms/<room id>.jsonl`, are rollback exports for a week after its move, so read the rows, not those files.
`sw db` lists the kinds chat.sqlite holds right now, and wiki:domains/devops/sw-factory/explanation/storage.html explains every store.
